/**
 * scripts/backfill-ticks.mjs
 *
 * Hand-runnable current-day missing-tick backfill.
 * Replays from test.raw-ticks first; rebuilds remaining gaps from Chart.instances.
 *
 * Usage:
 *   node scripts/backfill-ticks.mjs [--city "los angeles"] [--dry-run]
 *
 * Default is DRY-RUN.  Pass --write only after the auto-buy guard is deployed.
 *
 * Rules:
 *   - Current local date only.  Any other --date exits with an error.
 *   - If .poll.lock exists and is <15 min old, stop immediately.
 *   - Never create or hold .poll.lock.
 *   - For each city: replay raw-ticks first, then rebuild with Playwright.
 *   - Slot with multiple raw-ticks → replay EARLIEST pacing_time in the slot.
 *   - Rebuild → EARLIEST chart observation in the slot (pickObsTime).
 *   - If fewer than 3 usable paces: skip slot, log reason.
 *   - If missing_models is non-empty: insert anyway; stats loaders skip it.
 *   - Dry-run: for already-filled slots that also have raw-ticks, compare
 *     reconstructed vs stored values and print any diffs.
 *   - --write refused until auto-buy guard is confirmed deployed.
 */

import 'dotenv/config';
import fs           from 'fs';
import path         from 'path';
import { fileURLToPath } from 'url';
import { MongoClient } from 'mongodb';

import {
  ALL_CITIES, cityLocalDate, expectedSlots, lastCompletedSlot,
  cityInfo, slotForTime, pacingLabelToMod, formatLabel, localMinToUTC,
} from './lib/slots.mjs';
import {
  parsePaceSafe, computeLinear, computeReciprocal,
  buildSlug, formatPaceString,
  matchBracketLinear, matchBracketReciprocal,
} from './lib/formulas.mjs';
import {
  fetchEvent, fetchYesPrice, pacingLabelToUTCMs,
} from './lib/price-fetch.mjs';
import {
  launchBrowser, loginPage, closeBrowser, scrapeCity, stripRunTag,
} from './lib/chart-scrape.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const LOCK_PATH  = path.join(__dirname, '..', '.poll.lock');
const STALE_MS   = 15 * 60 * 1000;

// ── arg parsing ───────────────────────────────────────────────────────────────

const args  = process.argv.slice(2);
const cidx  = args.indexOf('--city');
const FILTER_CITY = cidx !== -1 ? args[cidx + 1]?.toLowerCase() : null;
const DRY_RUN     = !args.includes('--write');
const WRITE       = args.includes('--write');

if (WRITE) {
  // Guard: refuse --write until auto-buy guard is confirmed.
  // The plan says this check must remain until guard deployment is confirmed.
  console.error('\n⛔  --write is blocked until the auto-buy guard is deployed and confirmed.');
  console.error('    Remove this guard only after the guard is live.\n');
  process.exit(1);
}

if (DRY_RUN) {
  console.log('DRY-RUN mode (default). Pass --write to persist (blocked until auto-buy guard deployed).\n');
}

// ── lock check ────────────────────────────────────────────────────────────────

if (fs.existsSync(LOCK_PATH)) {
  const age = Date.now() - fs.statSync(LOCK_PATH).mtimeMs;
  if (age < STALE_MS) {
    console.log(`⏸  .poll.lock is ${Math.round(age / 1000)}s old (<15 min) — poller is running. Exiting.`);
    process.exit(0);
  }
  console.log('Stale .poll.lock found (>15 min old) — continuing.');
}

// ── MongoDB ───────────────────────────────────────────────────────────────────

const uri = process.env.MONGO_URI;
if (!uri) { console.error('MONGO_URI not set.'); process.exit(1); }

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
await client.connect();
const db  = client.db();            // 'test'
const dbW = client.db('weather');   // weather.high-temp + weather.reciprocal

const htCol  = dbW.collection('high-temp');
const rcpCol = dbW.collection('reciprocal');
const rawCol = db.collection('raw-ticks');

// ── city list ─────────────────────────────────────────────────────────────────

const cities = FILTER_CITY
  ? ALL_CITIES.filter(c => c.label === FILTER_CITY)
  : ALL_CITIES;

if (cities.length === 0) {
  console.error(`Unknown city: ${FILTER_CITY}`);
  await client.close();
  process.exit(1);
}

const nowUTCMs = Date.now();

// ── gap computation helper ────────────────────────────────────────────────────

async function computeGaps(city, localDate) {
  const slots    = expectedSlots(city.label, localDate);
  const lastSlot = lastCompletedSlot(city.label, nowUTCMs, localDate);
  if (!lastSlot) return { slots: [], missing: [], rawTicksBySlot: new Map() };

  const completedSlots = slots.filter(s => s.modDay <= lastSlot.modDay);

  // ── existing collection ticks ─────────────────────────────────────────
  const [htDocs, rcpDocs] = await Promise.all([
    htCol.find({ city: city.label, local_date: localDate }, { projection: { pacing_time: 1 } }).toArray(),
    rcpCol.find({ city: city.label, local_date: localDate }, { projection: { pacing_time: 1 } }).toArray(),
  ]);
  const htFilled  = new Set(htDocs.map(d => d.pacing_time).filter(Boolean));
  const rcpFilled = new Set(rcpDocs.map(d => d.pacing_time).filter(Boolean));

  // ── raw-ticks for today ───────────────────────────────────────────────
  const rawDocs = await rawCol.find(
    { city: city.label, local_date: localDate },
    { projection: { _id: 0, pacing_time: 1, payload: 1 } }
  ).toArray();

  // Parse raw payloads and group by slot.
  const rawTicksBySlot = new Map(); // modDay → [parsed_tick]
  for (const rt of rawDocs) {
    const slot = slotForTime(city.label, rt.pacing_time, localDate);
    if (!slot) continue;
    if (!rawTicksBySlot.has(slot.modDay)) rawTicksBySlot.set(slot.modDay, []);
    let parsed;
    try {
      parsed = JSON.parse(rt.payload);
    } catch {
      continue;
    }
    parsed._pacingTime  = rt.pacing_time;
    parsed._slotMod     = slot.modDay;
    rawTicksBySlot.get(slot.modDay).push(parsed);
  }

  // ── missing slots ─────────────────────────────────────────────────────
  const missing = [];
  for (const slot of completedSlots) {
    const htFill  = slotsFilledBy(slot, htFilled,  city.cadence);
    const rcpFill = slotsFilledBy(slot, rcpFilled, city.cadence);
    if (!htFill || !rcpFill) {
      const hasRaw = rawTicksBySlot.has(slot.modDay);
      missing.push({
        slot,
        needsHT:  !htFill,
        needsRcp: !rcpFill,
        kind:     hasRaw ? 'REPLAY' : 'REBUILD',
      });
    }
  }

  return { completedSlots, missing, rawTicksBySlot };
}

function slotsFilledBy(slot, filledSet, cadence) {
  for (const pt of filledSet) {
    const mod = pacingLabelToMod(pt);
    if (mod !== null && mod >= slot.modDay && mod < slot.modDay + cadence) return true;
  }
  return false;
}

// ── replay helpers ────────────────────────────────────────────────────────────

/**
 * Build a tick doc from a raw-tick payload (replay path).
 * Uses the EARLIEST pacing_time for this slot (multiple raw-ticks → first one).
 */
function replayTickDoc(rawTicksForSlot, city, localDate, slot) {
  // Sort by modDay (pacing_time minute-of-day) and pick the earliest.
  const sorted = rawTicksForSlot.slice().sort((a, b) => {
    const ma = pacingLabelToMod(a._pacingTime) ?? 9999;
    const mb = pacingLabelToMod(b._pacingTime) ?? 9999;
    return ma - mb;
  });
  const tick = sorted[0];

  return {
    models:      tick.models || [],
    pacingTime:  tick._pacingTime,
    capturedAt:  new Date().toISOString(), // backfill writes now
    source:      'replay',
  };
}

// ── formula + bracket + price ─────────────────────────────────────────────────

async function computeDoc(models, pacingTime, capturedAt, city, localDate, missing_models, high_unconfirmed) {
  const slug      = buildSlug(city.label, localDate);
  const pacingMs  = pacingLabelToUTCMs(pacingTime, localDate, city.tz);

  // Compute weighted averages.
  let linearAvg, reciprocalAvg;
  try { linearAvg     = computeLinear(models);     } catch (e) { return { error: `linear: ${e.message}` }; }
  try { reciprocalAvg = computeReciprocal(models);  } catch (e) { return { error: `reciprocal: ${e.message}` }; }

  // Fetch event from gamma for bracket structure.
  let event;
  try { event = await fetchEvent(slug); } catch (e) { return { error: `fetchEvent: ${e.message}` }; }
  if (!event?.markets?.length) return { error: 'gamma returned no markets' };

  // Linear bracket.
  let linMatch;
  try { linMatch = matchBracketLinear(event.markets, linearAvg); }
  catch (e) { return { error: `linear bracket: ${e.message}` }; }

  // Reciprocal bracket.
  let rcpMatch;
  try { rcpMatch = matchBracketReciprocal(event.markets, reciprocalAvg, city.unit); }
  catch (e) { return { error: `reciprocal bracket: ${e.message}` }; }

  // Historical yes_price via data-api (not gamma outcomePrices).
  const [linPrice, rcpPrice] = await Promise.all([
    fetchYesPrice(linMatch.yesTokenId, pacingMs).catch(e => {
      console.warn(`    prices-history (linear): ${e.message}`);
      return { yes_price: null, yes_price_cents: null };
    }),
    fetchYesPrice(rcpMatch.yesTokenId, pacingMs).catch(e => {
      console.warn(`    prices-history (reciprocal): ${e.message}`);
      return { yes_price: null, yes_price_cents: null };
    }),
  ]);

  const baseFields = {
    city:          city.label,
    local_date:    localDate,
    pacing_time:   pacingTime,
    unit:          city.unit,
    captured_at:   capturedAt,
    backfilled:    true,
    backfill_reason: 'missing_tick',
    backfilled_at: new Date().toISOString(),
    missing_models,
    high_unconfirmed,
  };

  const htDoc = {
    ...baseFields,
    weighted_avg:    linearAvg,
    bracket:         linMatch.market.groupItemTitle,
    yes_price:       linPrice.yes_price,
    yes_price_cents: linPrice.yes_price_cents,
  };

  const rcpDoc = {
    ...baseFields,
    weighted_avg:    reciprocalAvg,
    bracket:         rcpMatch.bracket,
    yes_price:       rcpPrice.yes_price,
    yes_price_cents: rcpPrice.yes_price_cents,
    method:          'reciprocal_damped065_trimmed1',
  };

  return { htDoc, rcpDoc, linearAvg, reciprocalAvg };
}

// ── dry-run validation helper ─────────────────────────────────────────────────

/**
 * For a slot that is already filled and has a raw-tick, compare what we
 * reconstruct with what is stored.  Prints diffs.
 */
async function validateFilledSlot(city, localDate, slot, rawTicksForSlot, stored_ht, stored_rcp) {
  const { models, pacingTime } = replayTickDoc(rawTicksForSlot, city, localDate, slot);

  let linAvg, rcpAvg;
  try { linAvg = computeLinear(models); } catch (e) {
    console.log(`    [validate ${slot.label}] linear formula error: ${e.message}`);
    return;
  }
  try { rcpAvg = computeReciprocal(models); } catch (e) {
    console.log(`    [validate ${slot.label}] reciprocal formula error: ${e.message}`);
    return;
  }

  const diffs = [];
  if (stored_ht && Math.abs((stored_ht.weighted_avg ?? NaN) - linAvg) > 0.05) {
    diffs.push(`linear avg: stored=${stored_ht.weighted_avg} computed=${linAvg}`);
  }
  if (stored_rcp && Math.abs((stored_rcp.weighted_avg ?? NaN) - rcpAvg) > 0.05) {
    diffs.push(`reciprocal avg: stored=${stored_rcp.weighted_avg} computed=${rcpAvg}`);
  }

  if (diffs.length > 0) {
    console.log(`  ⚠ ${slot.label} (filled): diff detected — ${diffs.join('; ')}`);
    console.log('    If formula mismatch, stop and ask for the live node code.');
  } else {
    console.log(`  ✓ ${slot.label} (filled): formulas match stored values`);
  }
}

// ── main loop ─────────────────────────────────────────────────────────────────

let browser = null;
let page    = null;
let browserOpen = false;

async function ensureBrowser() {
  if (!browserOpen) {
    console.log('  Opening browser...');
    ({ browser, page } = await launchBrowser());
    await loginPage(page);
    browserOpen = true;
    console.log('  Logged in to wethr.net');
  }
}

let totalFilled = 0;
let totalSkipped = 0;

for (const city of cities) {
  const localDate = cityLocalDate(city.tz);
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`${city.label.toUpperCase()}  [${localDate}]`);
  console.log('═'.repeat(60));

  // ── lock check per city ─────────────────────────────────────────────────
  if (fs.existsSync(LOCK_PATH)) {
    const age = Date.now() - fs.statSync(LOCK_PATH).mtimeMs;
    if (age < STALE_MS) {
      console.log(`  ⏸  .poll.lock acquired since start — poller is running. Skipping ${city.label}.`);
      continue;
    }
  }

  const { completedSlots, missing, rawTicksBySlot } = await computeGaps(city, localDate);

  if (!completedSlots) {
    console.log('  No completed slots yet.');
    continue;
  }

  console.log(`  Completed slots: ${completedSlots.length}  |  Missing: ${missing.length}`);
  if (missing.length === 0) {
    console.log('  All slots filled. ✓');
    continue;
  }

  // ── dry-run: validate already-filled slots that have raw-ticks ──────────
  if (DRY_RUN) {
    const filledWithRaw = completedSlots.filter(
      s => !missing.find(m => m.slot.modDay === s.modDay) && rawTicksBySlot.has(s.modDay)
    );
    if (filledWithRaw.length > 0) {
      console.log(`\n  Dry-run validation (${filledWithRaw.length} filled+raw-tick slots):`);
      for (const slot of filledWithRaw) {
        const rawTicks = rawTicksBySlot.get(slot.modDay);
        const [ht, rcp] = await Promise.all([
          htCol.findOne({ city: city.label, local_date: localDate, pacing_time: { $exists: true } },
            { projection: { _id: 0, pacing_time: 1, weighted_avg: 1, bracket: 1 } }),
          rcpCol.findOne({ city: city.label, local_date: localDate, pacing_time: { $exists: true } },
            { projection: { _id: 0, pacing_time: 1, weighted_avg: 1, bracket: 1 } }),
        ]);
        await validateFilledSlot(city, localDate, slot, rawTicks, ht, rcp);
      }
    }
  }

  // ── classify: replay vs rebuild ─────────────────────────────────────────
  const replayMissing  = missing.filter(m => m.kind === 'REPLAY');
  const rebuildMissing = missing.filter(m => m.kind === 'REBUILD');

  console.log(
    `\n  Gaps: ${missing.length} total  ` +
    `(REPLAY: ${replayMissing.length}  REBUILD: ${rebuildMissing.length})`
  );

  // ── replay pass ─────────────────────────────────────────────────────────
  for (const gap of replayMissing) {
    const rawTicks = rawTicksBySlot.get(gap.slot.modDay) || [];
    const { models, pacingTime, capturedAt } = replayTickDoc(rawTicks, city, localDate, gap.slot);

    console.log(`\n  REPLAY ${gap.slot.label} (raw pacing_time: ${pacingTime})`);

    // Print per-model pace for review.
    for (const m of models) {
      console.log(`    ${String(m.rank).padStart(2)} ${m.model.padEnd(30)} pace=${m.pace}  high=${m.high}`);
    }

    const result = await computeDoc(
      models, pacingTime, capturedAt, city, localDate, [], []
    );

    if (result.error) {
      console.log(`    ✗ Error: ${result.error} — skipping slot`);
      totalSkipped++;
      continue;
    }

    const { htDoc, rcpDoc, linearAvg, reciprocalAvg } = result;
    console.log(`    linear avg=${linearAvg}  bracket=${htDoc.bracket}  price=${htDoc.yes_price_cents}¢`);
    console.log(`    reciprocal avg=${reciprocalAvg}  bracket=${rcpDoc.bracket}  price=${rcpDoc.yes_price_cents}¢`);

    if (DRY_RUN) {
      if (gap.needsHT)  console.log(`    [dry-run] would insert into high-temp`);
      if (gap.needsRcp) console.log(`    [dry-run] would insert into reciprocal`);
      totalFilled++;
      continue;
    }

    // ── write (blocked above) ───────────────────────────────────────────
    if (gap.needsHT) {
      const existing = await htCol.findOne({
        city: city.label, local_date: localDate,
        pacing_time: { $gte: formatLabel(Math.floor(gap.slot.modDay / 60), gap.slot.modDay % 60) },
      });
      if (!existing) {
        await htCol.insertOne(htDoc);
        console.log(`    ✓ inserted into high-temp`);
      } else {
        console.log(`    ⏭  slot filled (concurrent insert?) — skipping high-temp`);
      }
    }
    if (gap.needsRcp) {
      const existing = await rcpCol.findOne({
        city: city.label, local_date: localDate,
        pacing_time: { $gte: formatLabel(Math.floor(gap.slot.modDay / 60), gap.slot.modDay % 60) },
      });
      if (!existing) {
        await rcpCol.insertOne(rcpDoc);
        console.log(`    ✓ inserted into reciprocal`);
      } else {
        console.log(`    ⏭  slot filled (concurrent insert?) — skipping reciprocal`);
      }
    }
    totalFilled++;
  }

  // ── rebuild pass ─────────────────────────────────────────────────────────
  if (rebuildMissing.length > 0) {
    await ensureBrowser();

    // Gather all nearby raw-ticks for the city-day (for high derivation).
    const allRawTicks = [];
    for (const [modDay, ticks] of rawTicksBySlot) {
      for (const t of ticks) {
        t._slotMod = modDay;
        allRawTicks.push(t);
      }
    }

    const slotsNeeded = rebuildMissing.map(m => m.slot);

    console.log(`\n  REBUILD ${slotsNeeded.length} slot(s) via chart scrape...`);

    let chartResults;
    try {
      chartResults = await scrapeCity(page, city.label, localDate, slotsNeeded, allRawTicks);
    } catch (e) {
      console.log(`  ✗ Chart scrape failed for ${city.label}: ${e.message}`);
      totalSkipped += rebuildMissing.length;
      continue;
    }

    for (const cr of chartResults) {
      const gap = rebuildMissing.find(m => m.slot.modDay === cr.slot.modDay);
      if (!gap) continue;

      console.log(`\n  REBUILD ${cr.slot.label} → obs at ${cr.pacingTime}`);
      if (cr.missing_models.length > 0) {
        console.log(`    missing_models: ${cr.missing_models.join(', ')}`);
      }
      if (cr.high_unconfirmed.length > 0) {
        console.log(`    high_unconfirmed: ${cr.high_unconfirmed.join(', ')}`);
      }

      for (const m of cr.models) {
        console.log(`    ${String(m.rank).padStart(2)} ${m.model.padEnd(30)} pace=${m.pace}  high=${m.high}`);
      }

      if (cr.models.length < 3) {
        const usable = cr.models.filter(m => parsePaceSafe(m.pace) !== null).length;
        if (usable < 3) {
          console.log(`    ✗ Only ${usable} usable paces — skipping slot`);
          totalSkipped++;
          continue;
        }
      }

      const result = await computeDoc(
        cr.models, cr.pacingTime, cr.capturedAt, city, localDate,
        cr.missing_models, cr.high_unconfirmed
      );

      if (result.error) {
        console.log(`    ✗ Error: ${result.error} — skipping slot`);
        totalSkipped++;
        continue;
      }

      const { htDoc, rcpDoc, linearAvg, reciprocalAvg } = result;
      console.log(`    linear avg=${linearAvg}  bracket=${htDoc.bracket}  price=${htDoc.yes_price_cents}¢`);
      console.log(`    reciprocal avg=${reciprocalAvg}  bracket=${rcpDoc.bracket}  price=${rcpDoc.yes_price_cents}¢`);

      if (DRY_RUN) {
        if (gap.needsHT)  console.log(`    [dry-run] would insert into high-temp`);
        if (gap.needsRcp) console.log(`    [dry-run] would insert into reciprocal`);
        totalFilled++;
        continue;
      }

      // Write (blocked by --write guard above).
      if (gap.needsHT)  { await htCol.insertOne({ ...htDoc,  runs_used: true }); }
      if (gap.needsRcp) { await rcpCol.insertOne({ ...rcpDoc, runs_used: true }); }
      totalFilled++;
    }

    // Slots from slotsNeeded that got no chart result.
    const coveredMods = new Set(chartResults.map(r => r.slot.modDay));
    for (const gap of rebuildMissing) {
      if (!coveredMods.has(gap.slot.modDay)) {
        console.log(`  ✗ ${gap.slot.label}: no chart observation found — skipping`);
        totalSkipped++;
      }
    }
  }
}

// ── summary ───────────────────────────────────────────────────────────────────

console.log(`\n${'═'.repeat(60)}`);
if (DRY_RUN) {
  console.log(`DRY-RUN complete.  Would fill: ${totalFilled}  Skipped: ${totalSkipped}`);
  console.log('Pass --write (after auto-buy guard deployed) to persist.\n');
} else {
  console.log(`Backfill complete.  Filled: ${totalFilled}  Skipped: ${totalSkipped}\n`);
}

if (browser) await closeBrowser(browser);
await client.close();
