/**
 * scripts/backfill-ticks.mjs — hand-run, current-day missing-tick backfill.
 *
 *   node scripts/backfill-ticks.mjs [--city "los angeles"] [--verify]
 *
 * Dry-run by default. --write stays blocked until the auto-buy guard is deployed.
 * Replays test.raw-ticks first, rebuilds the rest from the wethr model chart.
 * The live poller has priority: while .poll.lock is fresh this waits, with no browser open.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { MongoClient } from 'mongodb';

import {
  ALL_CITIES, cityLocalDate, expectedSlots, lastCompletedSlot,
  slotForTime, pacingLabelToMod, localMinToUTC,
} from './lib/slots.mjs';
import {
  parsePaceSafe, computeLinear, computeReciprocal, buildSlug,
  matchBracketLinear, matchBracketReciprocal,
} from './lib/formulas.mjs';
import { fetchEvent, fetchYesPrice } from './lib/price-fetch.mjs';
import { launchBrowser, loginPage, closeBrowser, scrapeCity } from './lib/chart-scrape.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = path.join(root, '.poll.lock');
const STALE_MS = 15 * 60 * 1000;
const MAX_WAIT_MS = 20 * 60 * 1000;
const VERIFY_SLOTS = 3;

const args = process.argv.slice(2);
const cidx = args.indexOf('--city');
const FILTER_CITY = cidx !== -1 ? args[cidx + 1]?.toLowerCase() : null;
const FORCE_VERIFY = args.includes('--verify');
const WRITE = args.includes('--write');

if (WRITE) {
  console.error('\n⛔  --write is blocked until the auto-buy guard is deployed and confirmed.\n');
  process.exit(1);
}
const DRY_RUN = !WRITE;

// ── poller lock and browser ──────────────────────────────────────────────────

const lockHeld = () => {
  try { return Date.now() - fs.statSync(LOCK_PATH).mtimeMs < STALE_MS; } catch { return false; }
};

let browser = null, page = null;
async function shutBrowser() {
  if (browser) await closeBrowser(browser).catch(() => {});
  browser = page = null;
}
async function ensureBrowser() {
  if (browser) return;
  console.log('  Opening browser...');
  ({ browser, page } = await launchBrowser());
  await loginPage(page);
}
async function waitForPoller() {
  if (!lockHeld()) return;
  await shutBrowser(); // never sit on a second Chromium while the poller runs
  console.log('  ⏸  poller is running, waiting...');
  const started = Date.now();
  while (lockHeld()) {
    if (Date.now() - started > MAX_WAIT_MS) throw new Error('.poll.lock held for over 20 minutes');
    await new Promise(r => setTimeout(r, 5000));
  }
}

// ── MongoDB ──────────────────────────────────────────────────────────────────

if (!process.env.MONGO_URI) { console.error('MONGO_URI not set.'); process.exit(1); }
const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15_000 });
await client.connect();
const rawCol = client.db().collection('raw-ticks'); // 'test'
const htCol = client.db('weather').collection('high-temp');
const rcpCol = client.db('weather').collection('reciprocal');

const cities = FILTER_CITY ? ALL_CITIES.filter(c => c.label === FILTER_CITY) : ALL_CITIES;
if (cities.length === 0) {
  console.error(`Unknown city: ${FILTER_CITY}`);
  await client.close();
  process.exit(1);
}

const storedProjection = { _id: 0, pacing_time: 1, weighted_avg: 1, bracket: 1, yes_price_cents: 1 };
const inSlot = (label, slot, cadence) => {
  const mod = pacingLabelToMod(label);
  return mod !== null && mod >= slot.modDay && mod < slot.modDay + cadence;
};

async function loadDay(city, localDate) {
  const q = { city: city.label, local_date: localDate };
  const [ht, rcp, raw] = await Promise.all([
    htCol.find(q, { projection: storedProjection }).toArray(),
    rcpCol.find(q, { projection: storedProjection }).toArray(),
    rawCol.find(q, { projection: { _id: 0, pacing_time: 1, payload: 1, created_at: 1 } }).toArray(),
  ]);

  const rawTicks = [];
  for (const r of raw) {
    const slot = slotForTime(city.label, r.pacing_time, localDate);
    if (!slot) continue;
    try {
      rawTicks.push({ ...JSON.parse(r.payload), _pacingTime: r.pacing_time, _createdAt: r.created_at, _slotMod: slot.modDay });
    } catch { /* unreadable payload: ignore */ }
  }
  rawTicks.sort((a, b) => pacingLabelToMod(a._pacingTime) - pacingLabelToMod(b._pacingTime));

  const last = lastCompletedSlot(city.label, Date.now(), localDate);
  const slots = last ? expectedSlots(city.label, localDate).filter(s => s.modDay <= last.modDay) : [];
  const missing = [];
  for (const slot of slots) {
    const needsHT = !ht.some(d => inSlot(d.pacing_time, slot, city.cadence));
    const needsRcp = !rcp.some(d => inSlot(d.pacing_time, slot, city.cadence));
    if (needsHT || needsRcp) {
      missing.push({ slot, needsHT, needsRcp, raw: rawTicks.find(r => r._slotMod === slot.modDay) ?? null });
    }
  }
  return { ht, rcp, rawTicks, slots, missing };
}

// ── compute one tick ─────────────────────────────────────────────────────────

async function computeDocs({ city, localDate, pacingTime, capturedAt, models, extras, event }) {
  const atMs = localMinToUTC(localDate, pacingLabelToMod(pacingTime), city.tz);
  const linearAvg = computeLinear(models);
  const reciprocalAvg = computeReciprocal(models);

  const cache = new Map();
  const priceOf = market => {
    const token = JSON.parse(market.clobTokenIds)[JSON.parse(market.outcomes).indexOf('Yes')];
    if (!cache.has(token)) {
      cache.set(token, fetchYesPrice(token, atMs).then(r => r.yes_price, e => {
        console.warn(`    price lookup failed (${market.groupItemTitle}): ${e.message}`);
        return null;
      }));
    }
    return cache.get(token);
  };
  const lin = await matchBracketLinear(event.markets, linearAvg, priceOf);
  const rcp = await matchBracketReciprocal(event.markets, reciprocalAvg, city.unit, priceOf);

  // The nine fields n8n inserts, plus the backfill columns.
  const doc = (avg, bracket, price) => ({
    city: city.label, local_date: localDate, pacing_time: pacingTime, unit: city.unit,
    weighted_avg: avg, bracket,
    yes_price: price, yes_price_cents: price === null ? null : Math.round(price * 100),
    captured_at: capturedAt,
    backfilled: true, backfill_reason: 'missing_tick', backfilled_at: new Date().toISOString(),
    ...extras,
  });
  return {
    htDoc: doc(linearAvg, lin.market.groupItemTitle, lin.yesPrice),
    rcpDoc: doc(reciprocalAvg, rcp.bracket, rcp.yesPrice),
  };
}

// ── checks against real ticks ────────────────────────────────────────────────

/** Formula check: the real tick's own payload against the doc n8n stored for that same pacing_time. */
function validateFormulas(day) {
  let ok = 0;
  const bad = [];
  for (const tick of day.rawTicks) {
    for (const [name, docs, fn] of [['linear', day.ht, computeLinear], ['reciprocal', day.rcp, computeReciprocal]]) {
      const stored = docs.find(d => d.pacing_time === tick._pacingTime && d.backfilled !== true);
      if (!stored) continue;
      try {
        const value = fn(tick.models);
        if (value === stored.weighted_avg) ok++;
        else bad.push(`${tick._pacingTime} ${name}: stored ${stored.weighted_avg}, computed ${value}`);
      } catch (e) { bad.push(`${tick._pacingTime} ${name}: ${e.message}`); }
    }
  }
  console.log(`  Formula check: ${ok} match, ${bad.length} differ`);
  bad.forEach(b => console.log(`    ⚠ ${b}`));
}

/** Rebuild check: chart-built paces against the real tick captured at that same minute. */
function validateRebuild(result, real, day) {
  let same = 0;
  const diffs = [];
  for (const m of real.models) {
    const truth = parsePaceSafe(m.pace);
    if (truth === null) continue;
    const built = result.models.find(b => b.model === m.model);
    const value = built ? parsePaceSafe(built.pace) : null;
    if (value !== null && Math.abs(value - truth) < 0.051) same++;
    else diffs.push(`${m.model}: live ${m.pace} / chart ${built ? built.pace : 'no line'}`);
  }
  let avgs = '';
  try {
    const stored = day.ht.find(d => d.pacing_time === real._pacingTime);
    avgs = `  linear live=${stored?.weighted_avg ?? computeLinear(real.models)} chart=${computeLinear(result.models)}`;
  } catch (e) { avgs = `  (${e.message})`; }
  console.log(`  Rebuild check ${real._pacingTime}: ${same}/${same + diffs.length} models match${avgs}`);
  diffs.forEach(d => console.log(`      ${d}`));
}

// ── main ─────────────────────────────────────────────────────────────────────

let filled = 0, skipped = 0;
console.log(DRY_RUN ? 'DRY-RUN (nothing is written)\n' : '');

try {
  for (const city of cities) {
    const localDate = cityLocalDate(city.tz);
    console.log(`\n═══ ${city.label.toUpperCase()}  [${localDate}]`);
    try {
      await waitForPoller();
      const day = await loadDay(city, localDate);
      if (day.slots.length === 0) { console.log('  No completed slots yet.'); continue; }
      console.log(`  Completed slots: ${day.slots.length}  |  Missing: ${day.missing.length}`);
      validateFormulas(day);

      const replay = day.missing.filter(m => m.raw);
      const rebuild = day.missing.filter(m => !m.raw);
      let event = null;
      const getEvent = async () => (event ??= await fetchEvent(buildSlug(city.label, localDate)));

      const emit = async (gap, kind, pacingTime, capturedAt, models, extras) => {
        try {
          const usable = models.filter(m => parsePaceSafe(m.pace) !== null).length;
          if (usable < 3) throw new Error(`only ${usable} usable paces`);
          const { htDoc, rcpDoc } = await computeDocs({
            city, localDate, pacingTime, capturedAt, models, extras, event: await getEvent(),
          });
          console.log(`  ${kind} ${gap.slot.label} @ ${pacingTime}`);
          for (const [need, name, col, doc] of [[gap.needsHT, 'linear', htCol, htDoc], [gap.needsRcp, 'reciprocal', rcpCol, rcpDoc]]) {
            if (!need) continue;
            console.log(`    ${name.padEnd(10)} avg=${doc.weighted_avg} bracket=${doc.bracket} price=${doc.yes_price_cents ?? 'none'}`);
            if (DRY_RUN) continue;
            const current = await col.find({ city: city.label, local_date: localDate }, { projection: { pacing_time: 1 } }).toArray();
            if (current.some(d => inSlot(d.pacing_time, gap.slot, city.cadence))) continue;
            await col.insertOne(doc).catch(e => { if (e.code !== 11000) throw e; });
          }
          if (extras.missing_models.length) console.log(`    missing_models: ${extras.missing_models.join(', ')}`);
          if (extras.high_unconfirmed.length) console.log(`    high_unconfirmed: ${extras.high_unconfirmed.join(', ')}`);
          filled++;
        } catch (e) {
          console.log(`  ✗ ${gap.slot.label}: ${e.message} — skipped`);
          skipped++;
        }
      };

      for (const gap of replay) {
        const captured = new Date(gap.raw._createdAt).toISOString();
        await emit(gap, 'REPLAY', gap.raw._pacingTime, captured, gap.raw.models,
          { runs_used: [], missing_models: [], high_unconfirmed: [] });
      }

      // Verification rides on the same page load as the rebuild.
      const verify = [];
      if (rebuild.length || FORCE_VERIFY) {
        const missingMods = new Set(day.missing.map(m => m.slot.modDay));
        for (const slot of day.slots.filter(s => !missingMods.has(s.modDay)).reverse()) {
          const real = day.rawTicks.find(r => r._slotMod === slot.modDay);
          if (!real) continue;
          verify.push({ ...slot, atMs: localMinToUTC(localDate, pacingLabelToMod(real._pacingTime), city.tz), real });
          if (verify.length === VERIFY_SLOTS) break;
        }
      }
      if (!rebuild.length && !verify.length) continue;

      await waitForPoller();
      await ensureBrowser();
      const results = await scrapeCity(page, city.label, [...verify, ...rebuild.map(m => m.slot)], day.rawTicks);

      for (const slot of verify) {
        const result = results.find(r => r.slot === slot);
        if (result) validateRebuild(result, slot.real, day);
      }
      for (const gap of rebuild) {
        const r = results.find(x => x.slot === gap.slot);
        if (!r) { console.log(`  ✗ ${gap.slot.label}: no observation — skipped`); skipped++; continue; }
        await emit(gap, 'REBUILD', r.pacingTime, r.capturedAt, r.models,
          { runs_used: r.runs_used, missing_models: r.missing_models, high_unconfirmed: r.high_unconfirmed });
      }
    } catch (e) {
      console.log(`  ✗ ${city.label} failed: ${e.message}`);
      skipped++;
      await shutBrowser(); // start clean for the next city
    }
  }
} finally {
  await shutBrowser();
  await client.close();
}

console.log(`\n${DRY_RUN ? 'DRY-RUN complete. Would fill' : 'Filled'}: ${filled} slots   Skipped: ${skipped}`);
