#!/usr/bin/env python3
"""
Refresh DIM2 .. DIM10 (tables in the DuckDB file dims.duckdb) from fresh bet_features data.

What one run does
  1. Asks Mongo for the newest resolved local_date. If that is older than
     --max-stale-days the builder is stuck, so it stops before burning hours.
     Otherwise every search is pinned to one cutoff date (newest resolved day
     minus --lag-days). The searches take hours, so without a pin DIM2 and DIM10
     could be computed on different data.
  2. Runs combo_search_fast.py once per --max-dims value in --all-dates mode.
     Each run writes <out>/bet_combos_all_dates_dim{N}.csv.
  3. Only if EVERY search succeeded: builds a brand-new dims.duckdb.new with one
     table per DIM (dim{N}), compares row counts with the live file, then
     renames it over dims.duckdb in one step. A failure anywhere leaves the old
     file exactly as it was. DIMs not in this run, and the refresh log, are
     copied forward from the old file.
  4. Appends one row per DIM to the dim_refresh_log table (rows before and
     after, data_through, when) so you can see how fresh the numbers are.

Put this next to combo_search_fast.py (the weather-stats repo) and run it there.
The search flags must match how the existing DIM tables were built. The log
prints old -> new row counts per table, so a mismatch shows up right away:

    python refresh_dims.py
    python refresh_dims.py --search-args "--workers 2"

Try the upload path alone, using CSVs you already have:

    python refresh_dims.py --dims 3 --skip-search

Env vars (the same .env the search script already reads):
    MONGO_URI, DB_NAME (optional, default "weather")

    pip install python-dotenv pymongo duckdb

Query the result (always open read-only so the nightly rebuild is never blocked):
    duckdb -readonly dims.duckdb
"""
import argparse
import csv
import os
import shlex
import subprocess
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from dotenv import load_dotenv

# Column order of bet_combos_all_dates_dim{N}.csv (the DIM tables rename "by" to group_by).
EXPECTED = [
    "city", "method", "base", "by", "bucket", "has_hour", "parent",
    "n", "city_days", "win", "avg_price", "avg_edge", "se", "edge_lower",
    "total_profit", "t", "edge_over_parent", "n_nocap", "edge_nocap",
]
LOCK = Path(__file__).with_name("refresh_dims.lock")


def parse_dims(text):
    if "-" in text:
        lo, hi = text.split("-")
        return list(range(int(lo), int(hi) + 1))
    return [int(x) for x in text.split(",")]


def arg_value(tokens, flag):
    """Value of --flag in a token list, for both '--flag v' and '--flag=v'."""
    for i, tok in enumerate(tokens):
        if tok == flag and i + 1 < len(tokens):
            return tokens[i + 1]
        if tok.startswith(flag + "="):
            return tok.split("=", 1)[1]
    return None


def pick_cutoff(lag_days, max_stale_days):
    """(cutoff, newest): newest resolved local_date in Mongo, and that minus lag_days."""
    from pymongo import MongoClient  # the search script needs it too

    uri = os.environ.get("MONGO_URI")
    if not uri:
        sys.exit("Set MONGO_URI (the search script reads the same variable).")
    client = MongoClient(uri, serverSelectionTimeoutMS=20000)
    try:
        coll = client[os.environ.get("DB_NAME", "weather")]["bet_features"]
        doc = coll.find_one(
            {"resolved": True, "won": {"$ne": None}}, {"local_date": 1}, sort=[("local_date", -1)]
        )
    finally:
        client.close()
    if not doc:
        sys.exit("no resolved rows in bet_features: wrong DB_NAME, or the builder never ran")
    newest = date.fromisoformat(str(doc["local_date"]))
    age = (datetime.now(timezone.utc).date() - newest).days
    if age > max_stale_days:
        sys.exit(
            f"newest resolved day in bet_features is {newest} ({age} days old, limit {max_stale_days}). "
            "The builder or the winner resolution looks stuck; fix that first, or raise --max-stale-days."
        )
    return (newest - timedelta(days=lag_days)).isoformat(), newest.isoformat()


def run_search(script, n, out, extra):
    cmd = [sys.executable, str(script), "--all-dates", "--max-dims", str(n), "--out", str(out), *extra]
    print("running:", " ".join(cmd), flush=True)
    t0 = time.time()
    subprocess.run(cmd, check=True, cwd=script.parent)
    print(f"  dim{n} search finished in {(time.time() - t0) / 60:.1f} min", flush=True)


def check_csv(path):
    with open(path, newline="", encoding="utf-8") as fh:
        header = next(csv.reader(fh), [])
        rows = sum(1 for _ in fh)
    if header != EXPECTED:
        sys.exit(f"{path.name}: unexpected columns.\n  got      {header}\n  expected {EXPECTED}")
    if rows == 0:
        sys.exit(f"{path.name} has no data rows; refusing to overwrite the table with nothing.")
    return rows


NULL_TOKENS = ["", "nan", "NaN", "inf", "-inf"]  # same NULL_IF the Snowflake COPY used
TEXT_COLS = ["city", "method", "base", "by", "bucket", "parent"]  # forced to text so types can't drift run to run


def _q(value):
    """SQL string literal."""
    return "'" + str(value).replace("'", "''") + "'"


def build_duckdb(db_path, files, data_through, search_args, min_ratio, force):
    """Build every DIM table in a NEW DuckDB file, then rename it over db_path.

    Any failure (bad CSV, empty table, shrink guard) leaves the live file untouched, which keeps
    the old all-or-nothing behaviour. DIMs not in `files` and the refresh log are copied forward
    from the live file. Returns {n: (rows_before, rows_after)}.
    """
    import duckdb  # imported here so --no-upload works without it installed

    db_path = Path(db_path)
    new_path = db_path.with_name(db_path.name + ".new")
    new_wal = new_path.with_name(new_path.name + ".wal")
    new_path.unlink(missing_ok=True)
    new_wal.unlink(missing_ok=True)

    select_list = ", ".join('"by" AS group_by' if c == "by" else f'"{c}"' for c in EXPECTED)
    types = ", ".join(f"{_q(c)}: 'VARCHAR'" for c in TEXT_COLS)
    nulls = ", ".join(_q(t) for t in NULL_TOKENS)

    con = duckdb.connect(str(new_path))
    ok = False
    try:
        con.execute("SET memory_limit = '512MB'")  # small droplet; the auto-buy server shares it
        prev_tables = set()
        if db_path.exists():
            con.execute(f"ATTACH {_q(db_path)} AS prev (READ_ONLY)")
            prev_tables = {r[0] for r in con.execute(
                "SELECT table_name FROM duckdb_tables() WHERE database_name = 'prev'").fetchall()}

        counts = {}
        for n, p in files.items():
            before = (con.execute(f"SELECT COUNT(*) FROM prev.dim{n}").fetchone()[0]
                      if f"dim{n}" in prev_tables else 0)
            con.execute(f"""
                CREATE TABLE dim{n} AS
                SELECT {select_list}
                FROM read_csv({_q(p.as_posix())}, header = true, nullstr = [{nulls}],
                              types = {{{types}}}, sample_size = -1)
            """)
            after = con.execute(f"SELECT COUNT(*) FROM dim{n}").fetchone()[0]
            if after == 0:
                raise RuntimeError(f"dim{n} is empty after load; leaving {db_path.name} untouched")
            counts[n] = (before, after)
            print(f"DIM{n}: loaded {after:,} rows (live file has {before:,})", flush=True)

        if not force:
            shrunk = [f"DIM{n}: {b:,} -> {a:,}" for n, (b, a) in counts.items() if b and a < b * min_ratio]
            if shrunk:
                raise RuntimeError(
                    "refusing to swap, these would shrink below "
                    f"{min_ratio:g}x of the current rows: {'; '.join(shrunk)}. "
                    "Check the search flags match how the tables were built, or use --force."
                )

        # carry forward anything this run didn't rebuild (other DIMs, scratch tables)
        rebuilt = {f"dim{n}" for n in counts} | {"dim_refresh_log"}
        for t in sorted(prev_tables - rebuilt):
            con.execute(f'CREATE TABLE "{t}" AS SELECT * FROM prev."{t}"')

        con.execute("""
            CREATE TABLE dim_refresh_log (
                refreshed_at_utc TIMESTAMP, dim INTEGER, rows_before BIGINT, rows_after BIGINT,
                data_through DATE, search_args VARCHAR)
        """)
        if "dim_refresh_log" in prev_tables:
            con.execute("INSERT INTO dim_refresh_log SELECT * FROM prev.dim_refresh_log")
        stamp = datetime.now(timezone.utc).replace(tzinfo=None)
        through = date.fromisoformat(data_through) if data_through else None
        for n, (b, a) in counts.items():
            con.execute("INSERT INTO dim_refresh_log VALUES (?, ?, ?, ?, ?, ?)",
                        [stamp, n, b, a, through, search_args])

        con.close()  # checkpoints everything into the file
        con = None
        os.replace(new_path, db_path)  # atomic on Linux; readers keep the old file until they close it
        ok = True
        return counts
    finally:
        if con is not None:
            con.close()
        if not ok:
            new_path.unlink(missing_ok=True)
            new_wal.unlink(missing_ok=True)


def main():
    load_dotenv()
    if hasattr(os, "nice"):  # Linux: lowest priority for this process and the search it launches
        os.nice(19)
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--search-script", default="combo_search_fast.py", help="path to the combo search script")
    ap.add_argument("--search-args", default="", help='extra flags for every search, e.g. "--workers 2"')
    ap.add_argument("--dims", default="2-10", help="e.g. 2-10 or 3,5")
    ap.add_argument("--out", default="combo_out")
    ap.add_argument("--duckdb", default=str(Path(__file__).with_name("dims.duckdb")),
                    help="DuckDB file to rebuild (default: dims.duckdb next to this script)")
    ap.add_argument("--lag-days", type=int, default=1,
                    help="stay this many days behind the newest resolved day, so cities that resolve late are settled")
    ap.add_argument("--max-stale-days", type=int, default=3,
                    help="abort if the newest resolved day in Mongo is older than this")
    ap.add_argument("--min-ratio", type=float, default=0.5,
                    help="abort the swap if any table would shrink below this fraction of its current rows")
    ap.add_argument("--force", action="store_true", help="skip the --min-ratio check")
    ap.add_argument("--lock-hours", type=float, default=12,
                    help="a lock file older than this is treated as left over from a crash")
    ap.add_argument("--skip-search", action="store_true", help="build from existing CSVs only")
    ap.add_argument("--no-upload", action="store_true", help="run the searches, skip the DuckDB build")
    args = ap.parse_args()

    if LOCK.exists() and time.time() - LOCK.stat().st_mtime < args.lock_hours * 3600:
        sys.exit(f"another refresh looks active ({LOCK.name} is under {args.lock_hours:g}h old); exiting")
    LOCK.write_text(str(os.getpid()))
    t_start = time.time()
    try:
        dims = parse_dims(args.dims)
        out = Path(args.out).resolve()
        out.mkdir(parents=True, exist_ok=True)

        data_through = None
        extra = shlex.split(args.search_args)
        if not args.skip_search:
            script = Path(args.search_script).resolve()
            if not script.exists():
                sys.exit(f"search script not found: {script} (use --search-script)")
            data_through = arg_value(extra, "--max-date")
            if data_through is None:
                data_through, newest = pick_cutoff(args.lag_days, args.max_stale_days)
                extra += ["--max-date", data_through]
                print(f"newest resolved day {newest}; all searches pinned to --max-date {data_through}", flush=True)
            for n in dims:  # any failure raises here, before anything is uploaded
                run_search(script, n, out, extra)

        files = {n: out / f"bet_combos_all_dates_dim{n}.csv" for n in dims}
        for n, p in files.items():
            if not p.exists():
                sys.exit(f"missing {p}")
            print(f"{p.name}: {check_csv(p):,} rows", flush=True)
        if args.no_upload:
            return

        counts = build_duckdb(args.duckdb, files, data_through, args.search_args, args.min_ratio, args.force)
        for n, (before, after) in counts.items():
            print(f"DIM{n}: {before:,} -> {after:,} rows", flush=True)
        print(f"done in {(time.time() - t_start) / 60:.1f} min, data through {data_through or 'unknown'}")
    finally:
        LOCK.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
