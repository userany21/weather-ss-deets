/**
 * quickcheck.mjs — fast targeted read-only check
 *
 * Run on the server (or locally if MONGO_URI is set):
 *   MONGO_URI="..." node scripts/quickcheck.mjs
 *
 * Answers the three top questions in < 30 s:
 *   Q1: Are missing linear docs truly absent, or present with null weighted_avg?
 *   Q2: What do the asymmetric reciprocal docs look like for those times?
 *   Q3: What was the first date the asymmetry appeared?
 */
import { MongoClient } from "mongodb";

const uri = process.env.MONGO_URI;
if (!uri) { console.error("MONGO_URI not set"); process.exit(1); }

// Known asymmetric city-days from the problem statement
const PROBE_CASES = [
  { city: "miami",        date: "2026-12-26", times: ["10:04 AM", "10:49 AM", "11:51 AM", "12:06 PM", "12:21 PM"] },
  { city: "nyc",          date: "2026-12-26", times: ["8:32 AM", "9:33 AM", "10:32 AM", "11:02 AM", "11:50 AM", "12:20 PM"] },
  { city: "san francisco",date: "2026-12-19", times: ["12:47 PM", "1:03 PM", "1:18 PM", "1:33 PM", "5:03 PM"] },
];

// High-water marks per city (when did asymmetry first appear?)
const SCAN_CITIES = ["miami", "nyc", "san francisco", "seattle", "los angeles", "atlanta"];
const SCAN_SINCE  = "2026-12-01";

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
await client.connect();
const db = client.db("weather");

// ── Q1 + Q2: Probe known bad cases ───────────────────────────────────────────
console.log("\n=== Q1: Are missing linear docs absent, or present-with-null-avg? ===\n");

for (const { city, date, times } of PROBE_CASES) {
  console.log(`\n--- ${city} ${date} ---`);
  for (const pt of times) {
    const ht  = await db.collection("high-temp").findOne({ city, local_date: date, pacing_time: pt });
    const rcp = await db.collection("reciprocal").findOne({ city, local_date: date, pacing_time: pt });

    const htStatus = !ht
      ? "ABSENT (never written)"
      : ht.weighted_avg == null || (typeof ht.weighted_avg === "number" && isNaN(ht.weighted_avg))
        ? `PRESENT but weighted_avg=${ht.weighted_avg}  bracket=${ht.bracket}`
        : `OK  weighted_avg=${ht.weighted_avg}  bracket=${ht.bracket}`;

    const rcpStatus = !rcp
      ? "ABSENT"
      : `OK  weighted_avg=${rcp.weighted_avg}  bracket=${rcp.bracket}`;

    console.log(`  ${pt.padEnd(10)} high-temp: ${htStatus}`);
    console.log(`  ${" ".repeat(10)} reciprocal: ${rcpStatus}`);
  }
}

// ── Q3: First asymmetry date per city ────────────────────────────────────────
console.log("\n\n=== Q3: First date with rcp_only pacing_times per city ===\n");

for (const city of SCAN_CITIES) {
  // Get all distinct pacing_times per date in each collection
  const htPts  = await db.collection("high-temp").aggregate([
    { $match: { city, local_date: { $gte: SCAN_SINCE } } },
    { $group: { _id: "$local_date", pts: { $addToSet: "$pacing_time" } } },
    { $sort: { _id: 1 } },
  ]).toArray();

  const rcpPts = await db.collection("reciprocal").aggregate([
    { $match: { city, local_date: { $gte: SCAN_SINCE } } },
    { $group: { _id: "$local_date", pts: { $addToSet: "$pacing_time" } } },
    { $sort: { _id: 1 } },
  ]).toArray();

  const rcpMap = new Map(rcpPts.map(r => [r._id, new Set(r.pts)]));
  const htMap  = new Map(htPts.map(r => [r._id, new Set(r.pts)]));
  const allDates = new Set([...rcpMap.keys(), ...htMap.keys()]);

  let firstAsym = null;
  let totalAsymDays = 0;
  let totalAsymTicks = 0;

  for (const date of [...allDates].sort()) {
    const rSet = rcpMap.get(date) ?? new Set();
    const hSet = htMap.get(date) ?? new Set();
    const onlyInRcp = [...rSet].filter(p => !hSet.has(p));
    if (onlyInRcp.length > 0) {
      if (!firstAsym) firstAsym = date;
      totalAsymDays++;
      totalAsymTicks += onlyInRcp.length;
    }
  }

  if (firstAsym) {
    console.log(`  ${city.padEnd(16)}  first_asym=${firstAsym}  asym_days=${totalAsymDays}  asym_ticks=${totalAsymTicks}`);
  } else {
    console.log(`  ${city.padEnd(16)}  no asymmetry since ${SCAN_SINCE}`);
  }
}

// ── Q4: Check a sample working vs. failing reciprocal doc ────────────────────
console.log("\n\n=== Q4: Sample reciprocal docs — asym vs normal (looking for pace patterns) ===\n");
// Pull 3 reciprocal docs from an asymmetric gap and 3 from a clean day for miami
const badRcp  = await db.collection("reciprocal")
  .find({ city: "miami", local_date: "2026-12-26", pacing_time: { $in: ["10:04 AM", "10:49 AM", "11:51 AM"] } })
  .project({ _id: 0 }).toArray();
const goodRcp = await db.collection("reciprocal")
  .find({ city: "miami", local_date: "2026-12-25" })
  .project({ _id: 0 }).sort({ captured_at: 1 }).limit(3).toArray();

console.log("miami 12/26 reciprocal (asym gap times):");
for (const d of badRcp)  console.log("  " + JSON.stringify(d));
console.log("\nmiami 12/25 reciprocal (normal day, first 3):");
for (const d of goodRcp) console.log("  " + JSON.stringify(d));

// Same comparison but for high-temp to show structure of a working doc
const goodHt  = await db.collection("high-temp")
  .find({ city: "miami", local_date: "2026-12-25" })
  .project({ _id: 0 }).sort({ captured_at: 1 }).limit(3).toArray();
console.log("\nmiami 12/25 high-temp (normal day, first 3):");
for (const d of goodHt)  console.log("  " + JSON.stringify(d));

// ── Q5: Check 12/19 SF closely ───────────────────────────────────────────────
console.log("\n\n=== Q5: SF 12/19 — hourly breakdown high-temp vs reciprocal ===\n");
const sfHt  = await db.collection("high-temp")
  .find({ city: "san francisco", local_date: "2026-12-19" })
  .project({ _id: 0, pacing_time: 1, weighted_avg: 1, captured_at: 1 })
  .sort({ captured_at: 1 }).toArray();
const sfRcp = await db.collection("reciprocal")
  .find({ city: "san francisco", local_date: "2026-12-19" })
  .project({ _id: 0, pacing_time: 1, weighted_avg: 1, captured_at: 1 })
  .sort({ captured_at: 1 }).toArray();

const sfHtPts  = new Set(sfHt.map(d => d.pacing_time));
const sfRcpPts = new Set(sfRcp.map(d => d.pacing_time));

console.log("high-temp pacing_times :", [...sfHtPts].sort().join(", "));
console.log("reciprocal pacing_times:", [...sfRcpPts].sort().join(", "));
console.log("rcp_only:", [...sfRcpPts].filter(p => !sfHtPts.has(p)).sort().join(", "));
console.log("ht_only :", [...sfHtPts].filter(p => !sfRcpPts.has(p)).sort().join(", "));

await client.close();
console.log("\nDone.");
