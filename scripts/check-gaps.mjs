/**
 * scripts/check-gaps.mjs  — READ-ONLY
 *
 * Prints a gap report for every roster city (or a single --city) on its
 * current local date.  Uses test.raw-ticks to classify each gap as REPLAY
 * (a raw-tick exists in that slot but was never inserted to weather.*) or
 * REBUILD (no raw-tick at all; chart scrape needed).
 *
 * Usage:
 *   MONGO_URI="..." node scripts/check-gaps.mjs
 *   MONGO_URI="..." node scripts/check-gaps.mjs --city "los angeles"
 *
 * Counts are shown per collection (weather.high-temp and weather.reciprocal).
 * Both are reported; they should match under normal operation.
 */

import 'dotenv/config';
import { MongoClient } from 'mongodb';
import {
  ALL_CITIES, cityLocalDate, expectedSlots, lastCompletedSlot,
  cityInfo, slotForTime, pacingLabelToMod,
} from './lib/slots.mjs';

// ── arg parsing ───────────────────────────────────────────────────────────────

const args  = process.argv.slice(2);
const cidx  = args.indexOf('--city');
const FILTER_CITY = cidx !== -1 ? args[cidx + 1]?.toLowerCase() : null;

// ── main ──────────────────────────────────────────────────────────────────────

const uri = process.env.MONGO_URI;
if (!uri) { console.error('MONGO_URI not set.'); process.exit(1); }

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
await client.connect();
const db = client.db();             // 'test' (same as unified-poll.js default)
const dbW = client.db('weather');   // weather.high-temp + weather.reciprocal

const nowUTCMs = Date.now();

const cities = FILTER_CITY
  ? ALL_CITIES.filter(c => c.label === FILTER_CITY)
  : ALL_CITIES;

if (cities.length === 0) {
  console.error(`Unknown city: ${FILTER_CITY}`);
  await client.close();
  process.exit(1);
}

// Header
console.log('\n=== Backfill Gap Report ===\n');
console.log(`Generated at: ${new Date().toISOString()}`);
console.log(`Checking ${cities.length} city(ies)\n`);

let grandTotal = 0;

for (const city of cities) {
  const localDate = cityLocalDate(city.tz);
  const slots     = expectedSlots(city.label, localDate);
  const lastSlot  = lastCompletedSlot(city.label, nowUTCMs, localDate);

  if (!lastSlot) {
    console.log(`${city.label} [${localDate}]: no completed slots yet`);
    continue;
  }

  // Only count slots up to and including the last completed one.
  const completedSlots = slots.filter(s => s.modDay <= lastSlot.modDay);

  // ── load existing ticks from both collections ─────────────────────────
  const [htDocs, rcpDocs] = await Promise.all([
    dbW.collection('high-temp').find(
      { city: city.label, local_date: localDate },
      { projection: { _id: 0, pacing_time: 1 } }
    ).toArray(),
    dbW.collection('reciprocal').find(
      { city: city.label, local_date: localDate },
      { projection: { _id: 0, pacing_time: 1 } }
    ).toArray(),
  ]);

  const htFilled  = new Set(htDocs.map(d => d.pacing_time).filter(Boolean));
  const rcpFilled = new Set(rcpDocs.map(d => d.pacing_time).filter(Boolean));

  // ── load raw-ticks for today ──────────────────────────────────────────
  const rawDocs = await db.collection('raw-ticks').find(
    { city: city.label, local_date: localDate },
    { projection: { _id: 0, pacing_time: 1 } }
  ).toArray();

  // Build a set of slots that raw-ticks cover.
  const rawSlotMods = new Set();
  for (const rt of rawDocs) {
    const slot = slotForTime(city.label, rt.pacing_time, localDate);
    if (slot) rawSlotMods.add(slot.modDay);
  }

  // ── classify each slot ────────────────────────────────────────────────
  const slotRows = [];
  for (const slot of completedSlots) {
    const htFill  = slotsFilledBy(city.label, slot, htFilled,  localDate, city.cadence);
    const rcpFill = slotsFilledBy(city.label, slot, rcpFilled, localDate, city.cadence);

    const htMissing  = !htFill;
    const rcpMissing = !rcpFill;
    const hasRawTick = rawSlotMods.has(slot.modDay);

    if (htMissing || rcpMissing) {
      const kind = hasRawTick ? 'REPLAY' : 'REBUILD';
      slotRows.push({ slot, htMissing, rcpMissing, kind });
    }
  }

  grandTotal += slotRows.length;

  if (slotRows.length === 0) {
    console.log(`✓ ${city.label.padEnd(16)} [${localDate}]  all ${completedSlots.length} slots filled`);
    continue;
  }

  console.log(`\n${city.label} [${localDate}]`);
  console.log(
    `  Completed slots: ${completedSlots.length}  |  ` +
    `Missing: ${slotRows.length}  ` +
    `(REPLAY: ${slotRows.filter(r => r.kind === 'REPLAY').length}  ` +
    `REBUILD: ${slotRows.filter(r => r.kind === 'REBUILD').length})`
  );
  console.log(`  ${'Slot'.padEnd(10)} ${'Kind'.padEnd(8)} ${'high-temp'.padEnd(12)} reciprocal`);
  console.log(`  ${'-'.repeat(44)}`);
  for (const r of slotRows) {
    const htCol  = r.htMissing  ? 'MISSING' : 'filled';
    const rcpCol = r.rcpMissing ? 'MISSING' : 'filled';
    console.log(
      `  ${r.slot.label.padEnd(10)} ${r.kind.padEnd(8)} ${htCol.padEnd(12)} ${rcpCol}`
    );
  }
}

console.log(`\n${'─'.repeat(50)}`);
console.log(`Total missing slot-collection pairs: ${grandTotal}`);
console.log('');

await client.close();

// ── helpers ───────────────────────────────────────────────────────────────────

/**
 * Returns true if any of the filled pacing_times falls within the slot's window.
 * A tick fills a slot if pacingLabelToMod(pt) ∈ [slot.modDay, slot.modDay+cadence).
 */
function slotsFilledBy(cityLabel, slot, filledSet, localDate, cadence) {
  for (const pt of filledSet) {
    const mod = pacingLabelToMod(pt);
    if (mod !== null && mod >= slot.modDay && mod < slot.modDay + cadence) {
      return true;
    }
  }
  return false;
}
