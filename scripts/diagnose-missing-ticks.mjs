/**
 * diagnose-missing-ticks.mjs  — READ-ONLY
 *
 * Run from anywhere:
 *   MONGO_URI="mongodb://..." node diagnose-missing-ticks.mjs
 *
 * Outputs:
 *   1. Per-city/day: pacing_times in `reciprocal` but NOT `high-temp`, since 2026-12-01
 *   2. Per-city/day: gaps > 20 min inside each collection
 *   3. For the 3 worst asymmetric gaps: full raw docs from both collections
 *   4. Summary table: first day each asymmetry appeared
 *   5. First/last tick times per city per day (checks early/late-start symptoms)
 *   6. Field audit: flags docs with null/NaN weighted_avg, missing bracket, etc.
 */

import { MongoClient } from "mongodb";

const uri = process.env.MONGO_URI;
if (!uri) { console.error("Set MONGO_URI first."); process.exit(1); }

const SINCE = "2026-12-01";
const GAP_THRESHOLD_MIN = 20;
const TOP_GAPS_TO_AUDIT = 3;

// City → IANA timezone (for local-time display)
const TZ = {
  "san francisco": "America/Los_Angeles",
  seattle: "America/Los_Angeles",
  "los angeles": "America/Los_Angeles",
  nyc: "America/New_York",
  atlanta: "America/New_York",
  miami: "America/New_York",
  "hong kong": "Asia/Hong_Kong",
  shenzhen: "Asia/Shanghai",
  beijing: "Asia/Shanghai",
  shanghai: "Asia/Shanghai",
  tokyo: "Asia/Tokyo",
  seoul: "Asia/Seoul",
  singapore: "Asia/Singapore",
  london: "Europe/London",
  munich: "Europe/Berlin",
  milan: "Europe/Rome",
  amsterdam: "Europe/Amsterdam",
  madrid: "Europe/Madrid",
  paris: "Europe/Paris",
};

function localTime(isoOrDate, city) {
  const tz = TZ[city] ?? "UTC";
  const d = new Date(isoOrDate);
  return d.toLocaleString("en-US", { timeZone: tz, hour12: true, hour: "numeric", minute: "2-digit" });
}

function parsePacing(label) {
  if (!label) return null;
  const m = /^\s*(\d{1,2}):(\d{2})\s*([AaPp])\.?[Mm]\.?\s*$/.exec(String(label));
  if (!m) return null;
  const h12 = Number(m[1]), min = Number(m[2]);
  if (h12 < 1 || h12 > 12 || min > 59) return null;
  const pm = m[3].toLowerCase() === "p";
  return (h12 % 12 + (pm ? 12 : 0)) * 60 + min; // minutes since midnight
}

function minToLabel(m) {
  const h = Math.floor(m / 60) % 12 || 12;
  const mn = m % 60;
  const ap = Math.floor(m / 60) >= 12 ? "PM" : "AM";
  return `${h}:${String(mn).padStart(2,"0")} ${ap}`;
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
await client.connect();
const db = client.db("weather");

const htCol  = db.collection("high-temp");   // linear
const rcpCol = db.collection("reciprocal");  // reciprocal

// ── 1. Load all docs since SINCE ──────────────────────────────────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`LOADING docs since ${SINCE} from both collections …`);

const [htDocs, rcpDocs] = await Promise.all([
  htCol.find({ local_date: { $gte: SINCE } })
       .sort({ city: 1, local_date: 1, captured_at: 1 })
       .project({ city: 1, local_date: 1, pacing_time: 1, captured_at: 1,
                  weighted_avg: 1, bracket: 1, yes_price: 1, _id: 0 })
       .toArray(),
  rcpCol.find({ local_date: { $gte: SINCE } })
        .sort({ city: 1, local_date: 1, captured_at: 1 })
        .project({ city: 1, local_date: 1, pacing_time: 1, captured_at: 1,
                   weighted_avg: 1, bracket: 1, yes_price: 1, _id: 0 })
        .toArray(),
]);
console.log(`  high-temp:  ${htDocs.length} docs`);
console.log(`  reciprocal: ${rcpDocs.length} docs`);

// Index by city|date|pacing_time  (keep earliest per key for dedup)
function indexByKey(docs) {
  const m = new Map(); // city|date -> Set of pacing labels
  const raw = new Map(); // city|date -> [{pacing_time, captured_at, weighted_avg, bracket}]
  for (const d of docs) {
    const k = `${d.city}|${d.local_date}`;
    if (!m.has(k)) { m.set(k, new Set()); raw.set(k, []); }
    if (d.pacing_time) m.get(k).add(d.pacing_time);
    raw.get(k).push(d);
  }
  return { m, raw };
}

const ht  = indexByKey(htDocs);
const rcp = indexByKey(rcpDocs);

// All city|date combos
const allKeys = new Set([...ht.m.keys(), ...rcp.m.keys()]);

// ── 2. Per-city/day asymmetry + gap analysis ───────────────────────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`SYMPTOM A: pacing_times in reciprocal but NOT high-temp\n`);

// { city|date -> [{pt, rcpCapturedAt, htPresent}] }
const asymmetric = new Map();
let asymTotalCount = 0;
// Track when each city first showed asymmetry
const firstAsym = new Map(); // city -> date

for (const key of [...allKeys].sort()) {
  const rcpSet = rcp.m.get(key) ?? new Set();
  const htSet  = ht.m.get(key) ?? new Set();
  const [city, date] = key.split("|");

  // Times only in reciprocal
  const onlyInRcp = [...rcpSet].filter(pt => !htSet.has(pt));
  // Times only in high-temp
  const onlyInHt  = [...htSet].filter(pt => !rcpSet.has(pt));

  if (onlyInRcp.length === 0 && onlyInHt.length === 0) continue;

  asymTotalCount += onlyInRcp.length + onlyInHt.length;
  const gaps = onlyInRcp.map(pt => ({ pt, dir: "rcp_only" }))
                        .concat(onlyInHt.map(pt => ({ pt, dir: "ht_only" })));

  if (!asymmetric.has(key)) asymmetric.set(key, []);
  asymmetric.get(key).push(...gaps);

  if (onlyInRcp.length > 0) {
    if (!firstAsym.has(city) || date < firstAsym.get(city)) firstAsym.set(city, date);
  }
}

// Print per-day summary
for (const [key, gaps] of [...asymmetric.entries()].sort()) {
  const [city, date] = key.split("|");
  const rcpOnly = gaps.filter(g => g.dir === "rcp_only").map(g => g.pt);
  const htOnly  = gaps.filter(g => g.dir === "ht_only").map(g => g.pt);
  if (rcpOnly.length > 0) console.log(`  ${city.padEnd(14)} ${date}  rcp_only (${rcpOnly.length}): ${rcpOnly.slice(0,8).join(", ")}${rcpOnly.length > 8 ? " …" : ""}`);
  if (htOnly.length  > 0) console.log(`  ${city.padEnd(14)} ${date}  ht_only  (${htOnly.length}):  ${htOnly.slice(0,8).join(", ")}${htOnly.length > 8 ? " …" : ""}`);
}
console.log(`\n  Total asymmetric pacing_times: ${asymTotalCount}`);

// ── 3. When did asymmetry first appear per city? ───────────────────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`FIRST ASYMMETRY DATE PER CITY:\n`);
for (const [city, date] of [...firstAsym.entries()].sort((a,b)=>a[1].localeCompare(b[1]))) {
  console.log(`  ${city.padEnd(16)}  first on ${date}`);
}

// ── 4. Gap analysis within each collection ─────────────────────────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`GAPS > ${GAP_THRESHOLD_MIN} min WITHIN high-temp (linear):\n`);

function printGaps(raw, label) {
  let found = 0;
  for (const [key, docs] of [...raw.entries()].sort()) {
    const [city, date] = key.split("|");
    const sorted = [...docs].sort((a,b) => new Date(a.captured_at) - new Date(b.captured_at));
    const mins = sorted
      .map(d => ({ m: parsePacing(d.pacing_time), d }))
      .filter(x => x.m !== null)
      .sort((a,b) => a.m - b.m);
    for (let i = 1; i < mins.length; i++) {
      const gap = mins[i].m - mins[i-1].m;
      if (gap > GAP_THRESHOLD_MIN) {
        found++;
        console.log(`  ${city.padEnd(14)} ${date}  gap ${gap}min  ${minToLabel(mins[i-1].m)} → ${minToLabel(mins[i].m)}`);
      }
    }
    // Check for missing first tick (window opens ~8:15 for US cities)
    if (city in TZ && mins.length > 0) {
      const firstMin = mins[0].m;
      if (["san francisco","seattle","los angeles"].includes(city) && firstMin > 8*60+30) {
        console.log(`  ${city.padEnd(14)} ${date}  LATE START: first tick ${minToLabel(firstMin)} (expected ~8:15-8:25 local)`);
      } else if (["nyc","atlanta","miami"].includes(city) && firstMin > 8*60+30) {
        console.log(`  ${city.padEnd(14)} ${date}  LATE START: first tick ${minToLabel(firstMin)} (expected ~8:15-8:25 local)`);
      }
    }
  }
  if (found === 0) console.log(`  (none)`);
}

printGaps(ht.raw, "high-temp");

console.log(`\n${"=".repeat(72)}`);
console.log(`GAPS > ${GAP_THRESHOLD_MIN} min WITHIN reciprocal:\n`);
printGaps(rcp.raw, "reciprocal");

// ── 5. Field audit on asymmetric high-temp docs ────────────────────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`FIELD AUDIT: high-temp docs with null/NaN weighted_avg (since ${SINCE}):\n`);

const badHt = htDocs.filter(d => d.weighted_avg == null || (typeof d.weighted_avg === "number" && isNaN(d.weighted_avg)));
if (badHt.length === 0) {
  console.log(`  None found — all high-temp docs have a numeric weighted_avg.`);
} else {
  console.log(`  Found ${badHt.length} docs with null/NaN weighted_avg:`);
  for (const d of badHt.slice(0, 20)) {
    console.log(`    ${d.city.padEnd(14)} ${d.local_date}  pacing=${d.pacing_time}  weighted_avg=${d.weighted_avg}  bracket=${d.bracket}`);
  }
  if (badHt.length > 20) console.log(`    … and ${badHt.length - 20} more`);
}

// ── 6. Detailed doc audit for top asymmetric gaps ─────────────────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`STEP 3 AUDIT: Detailed look at the first ${TOP_GAPS_TO_AUDIT} asymmetric city-days\n`);

const toAudit = [];
for (const [key, gaps] of asymmetric.entries()) {
  const rcpOnly = gaps.filter(g => g.dir === "rcp_only");
  if (rcpOnly.length > 0) toAudit.push({ key, rcpOnly });
}
toAudit.sort((a,b) => b.rcpOnly.length - a.rcpOnly.length);

for (const { key, rcpOnly } of toAudit.slice(0, TOP_GAPS_TO_AUDIT)) {
  const [city, date] = key.split("|");
  console.log(`\n--- ${city} / ${date} ---`);
  console.log(`  Pacing times in reciprocal but NOT high-temp (${rcpOnly.length}): ${rcpOnly.slice(0,10).map(g=>g.pt).join(", ")}`);

  // Look up the actual reciprocal docs for these pacing times
  const rcpForPt = (rcp.raw.get(key) ?? [])
    .filter(d => rcpOnly.some(g => g.pt === d.pacing_time))
    .sort((a,b) => new Date(a.captured_at) - new Date(b.captured_at));

  console.log(`\n  reciprocal docs for these times:`);
  for (const d of rcpForPt.slice(0, 5)) {
    console.log(`    pacing=${d.pacing_time}  captured=${new Date(d.captured_at).toISOString()}  weighted_avg=${d.weighted_avg}  bracket=${d.bracket}  yes_price=${d.yes_price}`);
  }

  // Check if any high-temp docs exist with null weighted_avg for these pacing times
  const htForPt = (ht.raw.get(key) ?? [])
    .filter(d => rcpOnly.some(g => g.pt === d.pacing_time));

  if (htForPt.length > 0) {
    console.log(`\n  !! high-temp docs DO EXIST for these pacing_times (null weighted_avg?):`);
    for (const d of htForPt) {
      console.log(`    pacing=${d.pacing_time}  weighted_avg=${d.weighted_avg}  bracket=${d.bracket}`);
    }
  } else {
    console.log(`\n  high-temp has NO documents at all for these pacing_times`);
    console.log(`  → n8n linear branch did not write to high-temp for these ticks`);
  }

  // Show surrounding context: what high-temp ticks ARE present on this day
  const htDay = (ht.raw.get(key) ?? []).sort((a,b) => new Date(a.captured_at) - new Date(b.captured_at));
  console.log(`\n  All high-temp pacing_times on this day (${htDay.length}): ${htDay.map(d=>d.pacing_time).slice(0,20).join(", ")}`);
  const rcpDay = (rcp.raw.get(key) ?? []).sort((a,b) => new Date(a.captured_at) - new Date(b.captured_at));
  console.log(`  All reciprocal pacing_times on this day (${rcpDay.length}): ${rcpDay.map(d=>d.pacing_time).slice(0,20).join(", ")}`);
}

// ── 7. SYMPTOM B: Days where NEITHER collection has ticks ─────────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`SYMPTOM B: Days where both collections are silent (no ticks at all)\n`);

// Build set of all city|date combos we expect (cities with any recent data)
const activeCities = new Set([...ht.m.keys(), ...rcp.m.keys()].map(k => k.split("|")[0]));

// For each city, find the date range they have data for
const cityDateRange = new Map();
for (const key of allKeys) {
  const [city, date] = key.split("|");
  const r = cityDateRange.get(city) ?? { min: date, max: date };
  if (date < r.min) r.min = date;
  if (date > r.max) r.max = date;
  cityDateRange.set(city, r);
}

// Find gaps in date sequence
for (const [city, range] of [...cityDateRange.entries()].sort()) {
  const days = [];
  let d = new Date(range.min + "T12:00:00Z");
  const end = new Date(range.max + "T12:00:00Z");
  while (d <= end) {
    days.push(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() + 86400000);
  }
  const missing = days.filter(dt => !allKeys.has(`${city}|${dt}`));
  if (missing.length > 0) {
    console.log(`  ${city.padEnd(16)} missing dates: ${missing.join(", ")}`);
  }
}

// ── 8. Count ticks per hour per city (find partial-day gaps) ──────────────────
console.log(`\n${"=".repeat(72)}`);
console.log(`HOURLY TICK COUNTS for 2026-12-19 to 2026-12-26 (high-temp only)\n`);

const US_CITIES = ["san francisco", "seattle", "los angeles", "nyc", "atlanta", "miami"];
const targetDates = [];
for (let i = 0; i <= 7; i++) {
  const d = new Date("2026-12-26T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - (7 - i));
  targetDates.push(d.toISOString().slice(0, 10));
}

for (const city of US_CITIES) {
  const cityDocs = htDocs.filter(d => d.city === city && targetDates.includes(d.local_date));
  if (cityDocs.length === 0) { console.log(`  ${city}: no data in this range`); continue; }

  // Group by date and hour
  const byDate = {};
  for (const d of cityDocs) {
    const pt = parsePacing(d.pacing_time);
    if (pt === null) continue;
    const hour = Math.floor(pt / 60);
    const dk = d.local_date;
    if (!byDate[dk]) byDate[dk] = {};
    byDate[dk][hour] = (byDate[dk][hour] ?? 0) + 1;
  }

  for (const dt of targetDates) {
    if (!byDate[dt]) { console.log(`  ${city.padEnd(14)} ${dt}  NO TICKS`); continue; }
    const hourCounts = Object.entries(byDate[dt]).sort((a,b) => a[0]-b[0])
      .map(([h, n]) => `${h}h:${n}`).join("  ");
    console.log(`  ${city.padEnd(14)} ${dt}  ${hourCounts}`);
  }
}

await client.close();
console.log(`\n${"=".repeat(72)}`);
console.log(`Done.`);
