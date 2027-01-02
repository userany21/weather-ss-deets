// unified-poll.js
//
// Single poller for ALL cities (america + asia + europe).
// Replaces europe-poll.js, america-poll.js, and asia-poll.js.
//
// Key difference from the old setup: only ONE Chromium browser ever runs at a
// time. The old scripts each had their own lock file, so europe-poll and
// america-poll could (and did) both launch a browser simultaneously at the
// Europe-end / America-start crossover — causing 100% CPU and server crashes.
// This script has a single .poll.lock, so a second cron invocation while the
// first is still running exits immediately without touching a browser.

require('dotenv').config();
const { chromium }   = require('playwright');
const { MongoClient } = require('mongodb');
const fs   = require('fs');
const path = require('path');
const fetch = require('node-fetch');
const { DateTime } = require('luxon');

// ---------------------------------------------------------------------------
// Tiny utility
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// MongoDB — module-level client, initialised once in run()
// ---------------------------------------------------------------------------
let _db = null;
let _client = null;

async function connectDb() {
  if (!process.env.MONGO_URI) {
    console.warn('MONGO_URI not set — running without outbox');
    return;
  }
  // ── 1. Connect (fatal if this fails) ───────────────────────────────────────
  try {
    _client = new MongoClient(process.env.MONGO_URI);
    await _client.connect();
    _db = _client.db();
  } catch (err) {
    console.error('MongoDB connect failed, running without outbox:', err.message);
    return;
  }
  // ── 2. Drop the stale target_time index.  New rows have no target_time, so
  //       the unique constraint collapses every row to (city, date, null) and
  //       allows only one row per city per day — findOne misses all subsequent
  //       ticks.  Drop it once; the new pacing_time index takes over. ─────────
  try {
    await _db.collection('sent_ticks').dropIndex('city_1_local_date_1_target_time_1');
    console.log('sent_ticks: dropped stale target_time index');
  } catch (_) { /* index already gone — fine */ }
  // ── 3. Ensure dedup index (non-fatal, partial filter skips null rows) ──────
  try {
    await _db.collection('sent_ticks').createIndex(
      { city: 1, local_date: 1, pacing_time: 1 },
      {
        unique: true,
        name: 'city_1_local_date_1_pacing_time_1',
        partialFilterExpression: { pacing_time: { $type: 'string' } },
      }
    );
  } catch (err) {
    console.warn('sent_ticks dedup index not ready (dedup via findOne only):', err.message);
  }
  console.log('MongoDB connected (raw-ticks outbox + sent_ticks dedup active)');
}

// ---------------------------------------------------------------------------
// Sent-tick dedupe — shared across all processes and restarts.
// key = city label + local_date + pacing_time (the page-scraped value, same
//       field n8n indexes on).  Checked INSIDE scrapeAndSend once we have the
//       real pacing string off the page.
// ---------------------------------------------------------------------------
async function isSentTick(city, localDate, pacingTime) {
  if (!_db) return false;
  const doc = await _db.collection('sent_ticks').findOne({ city, local_date: localDate, pacing_time: pacingTime });
  return !!doc;
}

async function markTickSent(city, localDate, pacingTime) {
  if (!_db) return;
  try {
    await _db.collection('sent_ticks').insertOne({
      city,
      local_date:  localDate,
      pacing_time: pacingTime,
      sent_at:     new Date(),
    });
  } catch (err) {
    if (err.code === 11000) return; // another process beat us to it — that's fine
    throw err;
  }
}

// ---------------------------------------------------------------------------
// City roster — all 19 cities, one place
// ---------------------------------------------------------------------------
const ALL_CITIES = [
  // America — Fahrenheit, 15-minute cadence
  { slug: 'sanfrancisco', label: 'san francisco', tz: 'America/Los_Angeles', unit: 'F', cadenceMinutes: 15, tickOffsetMinutes: 0, region: 'america' },
  { slug: 'seattle',      label: 'seattle',       tz: 'America/Los_Angeles', unit: 'F', cadenceMinutes: 15, tickOffsetMinutes: 0, region: 'america' },
  { slug: 'losangeles',   label: 'los angeles',   tz: 'America/Los_Angeles', unit: 'F', cadenceMinutes: 15, tickOffsetMinutes: 0, region: 'america' },
  { slug: 'laguardia',    label: 'nyc',           tz: 'America/New_York',    unit: 'F', cadenceMinutes: 15, tickOffsetMinutes: 0, region: 'america' },
  { slug: 'atlanta',      label: 'atlanta',       tz: 'America/New_York',    unit: 'F', cadenceMinutes: 15, tickOffsetMinutes: 0, region: 'america' },
  { slug: 'miami',        label: 'miami',         tz: 'America/New_York',    unit: 'F', cadenceMinutes: 15, tickOffsetMinutes: 0, region: 'america' },

  // Asia — Celsius
  { slug: 'hongkongobs', label: 'hong kong', tz: 'Asia/Hong_Kong',  unit: 'C', cadenceMinutes: 10, tickOffsetMinutes: 9, region: 'asia' },
  { slug: 'beijing',     label: 'beijing',   tz: 'Asia/Shanghai',   unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 0, region: 'asia' },
  { slug: 'shanghai',    label: 'shanghai',  tz: 'Asia/Shanghai',   unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 0, region: 'asia' },
  { slug: 'shenzhen',    label: 'shenzhen',  tz: 'Asia/Shanghai',   unit: 'C', cadenceMinutes: 60, tickOffsetMinutes: 0, region: 'asia' },
  { slug: 'tokyo',       label: 'tokyo',     tz: 'Asia/Tokyo',      unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 0, region: 'asia' },
  { slug: 'seoul',       label: 'seoul',     tz: 'Asia/Seoul',      unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 0, region: 'asia' },
  { slug: 'singapore',   label: 'singapore', tz: 'Asia/Singapore',  unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 0, region: 'asia' },

  // Europe — Celsius, 30-minute cadence
  { slug: 'london',    label: 'london',    tz: 'Europe/London',    unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 20, region: 'europe' },
  { slug: 'munich',    label: 'munich',    tz: 'Europe/Berlin',    unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 20, region: 'europe' },
  { slug: 'milan',     label: 'milan',     tz: 'Europe/Rome',      unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 20, region: 'europe' },
  { slug: 'amsterdam', label: 'amsterdam', tz: 'Europe/Amsterdam', unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 25, region: 'europe' },
  { slug: 'madrid',    label: 'madrid',    tz: 'Europe/Madrid',    unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 0,  region: 'europe' },
  { slug: 'parislb',   label: 'paris',     tz: 'Europe/Paris',     unit: 'C', cadenceMinutes: 30, tickOffsetMinutes: 0,  region: 'europe' },
];

const START_HOUR = 8;
const END_HOUR   = 18;

const STATE_PATH = path.join(__dirname, 'state-poll.json');
const OUT_DIR    = path.join(__dirname, 'screenshots');
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR);

// ---------------------------------------------------------------------------
// Global lock — ONE lock for ALL regions combined
// ---------------------------------------------------------------------------
const LOCK_PATH    = path.join(__dirname, '.poll.lock');
const STALE_LOCK_MS = 15 * 60 * 1000; // 15 min — enough time even if many cities are due

if (fs.existsSync(LOCK_PATH)) {
  const lockAge = Date.now() - fs.statSync(LOCK_PATH).mtimeMs;
  if (lockAge < STALE_LOCK_MS) {
    console.log('Previous run still in progress (lock held), skipping this poll.');
    process.exit(0);
  } else {
    console.log('Stale lock found (>15 min old), previous run likely crashed — clearing and proceeding.');
  }
}

fs.writeFileSync(LOCK_PATH, String(process.pid));

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------
function loadState() {
  if (!fs.existsSync(STATE_PATH)) return {};
  return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------------
// Tick scheduling (identical logic from all three old scripts)
// ---------------------------------------------------------------------------
function getTicksForDay(dayStartLocal, cadenceMinutes, tickOffsetMinutes) {
  const windowStart = dayStartLocal.set({ hour: START_HOUR, minute: 0, second: 0, millisecond: 0 });
  const windowEnd   = dayStartLocal.set({ hour: END_HOUR,   minute: 0, second: 0, millisecond: 0 });
  const ticks = [];

  for (let hour = START_HOUR; hour < END_HOUR; hour++) {
    for (let m = tickOffsetMinutes % cadenceMinutes; m < 60; m += cadenceMinutes) {
      const t = dayStartLocal.set({ hour, minute: m, second: 0, millisecond: 0 });
      if (t >= windowStart && t < windowEnd) ticks.push(t);
    }
  }
  return ticks.sort((a, b) => a.toMillis() - b.toMillis());
}

function computeNextTarget(nowLocal, cadenceMinutes, tickOffsetMinutes) {
  const dayStart    = nowLocal.startOf('day');
  const ticks       = getTicksForDay(dayStart, cadenceMinutes, tickOffsetMinutes);
  const windowStart = dayStart.set({ hour: START_HOUR, minute: 0 });
  const reference   = nowLocal < windowStart ? windowStart : nowLocal;
  return ticks.find((t) => t >= reference) || null;
}

function nextTickAfter(time, cadenceMinutes, tickOffsetMinutes) {
  const ticks = getTicksForDay(time.startOf('day'), cadenceMinutes, tickOffsetMinutes);
  return ticks.find((t) => t > time) || null;
}

function isSameLocalDay(isoA, nowLocal) {
  if (!isoA) return false;
  const a = DateTime.fromISO(isoA, { setZone: true });
  return a.hasSame(nowLocal, 'day');
}

// ---------------------------------------------------------------------------
// Polymarket source
// ---------------------------------------------------------------------------
// Polymarket (not Polymarket US) settles on AviationWeather.gov METAR.
// Static chip (London) = only source. Dropdown (LA) = switch if needed.
// Throws if it can't confirm, so the city is skipped.
async function ensurePolymarketSource(page) {
  const box = page.locator('.resolution-toggle-container[data-awc-exchanges*="Polymarket"]:visible').first();
  await box.waitFor({ timeout: 10000 });

  const selected = box.locator('.resolution-chip').filter({ hasText: 'AviationWeather.gov' });
  if (await selected.count()) return;

  await box.locator('.resolution-dropdown-trigger').click({ timeout: 5000 });
  await box.locator('.resolution-dropdown-item[data-mode="awc"]').click({ timeout: 5000 });
  await selected.waitFor({ timeout: 10000 });
  await page.waitForTimeout(2000); // let the page redraw
}

// ---------------------------------------------------------------------------
// Pacing time reader
// ---------------------------------------------------------------------------
async function getPagePacingTime(page) {
  const text  = await page.locator('text=/PACING FROM/i').first().textContent();
  const match = text.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) return null;

  let [, hh, mm, ampm] = match;
  hh = parseInt(hh, 10);
  mm = parseInt(mm, 10);
  if (ampm.toUpperCase() === 'PM' && hh !== 12) hh += 12;
  if (ampm.toUpperCase() === 'AM' && hh === 12) hh = 0;
  return { hour: hh, minute: mm };
}

// ---------------------------------------------------------------------------
// Discord sender
// ---------------------------------------------------------------------------
async function sendToDiscord(payload) {
  const url = `${process.env.DISCORD_WEBHOOK_URL}?wait=true`;
  const res  = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: JSON.stringify(payload) }),
  });

  if (!res.ok) throw new Error(`Discord webhook failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  if (!data || !data.id) throw new Error('Discord response missing message id — send not confirmed');
}

// ---------------------------------------------------------------------------
// n8n webhook sender — retries up to 2 times, 10 s timeout each attempt.
// Always independent of Discord: a Discord failure does not prevent this.
// ---------------------------------------------------------------------------
async function sendToN8n(payloadStr, tickId, extraHeaders = {}) {
  const url = process.env.N8N_WEBHOOK_URL;
  const key = process.env.N8N_WEBHOOK_KEY;
  if (!url || !key) {
    console.warn('  N8N_WEBHOOK_URL / N8N_WEBHOOK_KEY not set, skipping n8n delivery');
    return;
  }

  const MAX_RETRIES = 2;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(2000 * attempt);
    try {
      const res = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': key, ...extraHeaders },
        body:    JSON.stringify({ content: payloadStr }),
        timeout: 10_000,
      });
      if (res.ok) {
        if (_db) {
          await _db.collection('raw-ticks').updateOne(
            { tick_id: tickId },
            { $set: { delivered: true, delivered_at: new Date() } }
          );
        }
        console.log(`  n8n delivered: ${tickId}`);
        return;
      }
      console.warn(`  n8n attempt ${attempt + 1} failed: ${res.status} ${await res.text()}`);
    } catch (err) {
      console.warn(`  n8n attempt ${attempt + 1} error: ${err.message}`);
    }
  }
  console.error(`  n8n delivery failed after ${MAX_RETRIES + 1} attempts for ${tickId}`);
}

// ---------------------------------------------------------------------------
// Outbox resend — called at the top of every run().
// Only resends ticks whose local_date still matches today for that city.
// Cross-day ticks are skipped (n8n would timestamp them as today, not tick day).
// ---------------------------------------------------------------------------
async function resendUndelivered() {
  if (!_db) return;

  const undelivered = await _db.collection('raw-ticks').find({ delivered: false }).toArray();
  if (undelivered.length === 0) return;

  console.log(`Outbox: ${undelivered.length} undelivered tick(s), checking...`);

  for (const tick of undelivered) {
    const todayLocal = new Intl.DateTimeFormat('en-CA', { timeZone: tick.tz }).format(new Date());
    if (tick.local_date !== todayLocal) {
      console.log(`  Skipping cross-day tick: ${tick.tick_id} (was ${tick.local_date}, today is ${todayLocal})`);
      continue;
    }
    console.log(`  Resending: ${tick.tick_id}`);
    await sendToN8n(tick.payload, tick.tick_id, { 'x-n8n-late': 'true' });
    // Mark late on the outbox record once delivered (sendToN8n sets delivered:true)
    if (_db) {
      await _db.collection('raw-ticks').updateOne(
        { tick_id: tick.tick_id, delivered: true },
        { $set: { late: true } }
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Scraper (identical logic from all three old scripts)
// ---------------------------------------------------------------------------
async function scrapeAndSend(page, slug, label, unit, timezone, region) {
  await page.waitForSelector('text=Model Details', { timeout: 15000 });

  const header      = page.locator('th[onclick*="sortModelTable"]').filter({ hasText: '7D HI' }).first();
  const onclickCode = await header.getAttribute('onclick');
  await page.evaluate((code) => { eval(code); }, onclickCode);
  await page.waitForTimeout(300);
  await page.evaluate((code) => { eval(code); }, onclickCode);
  await page.waitForTimeout(500);

  const table = page.locator('div, section')
    .filter({ hasText: 'Model Details' })
    .filter({ has: page.locator('table') })
    .last()
    .locator('table');

  const snap = await table.evaluateAll(tables => ({
    pacing: document.body.textContent.match(/PACING FROM\s*(\d{1,2}:\d{2}\s*(?:AM|PM))/i)?.[1] ?? null,
    rows: tables.flatMap(t => [...t.querySelectorAll('tbody tr')]
      .map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent))),
  }));
  const pacingTimeText = snap.pacing ? snap.pacing.replace(/\s+/g, ' ').toUpperCase() : null;

  const models = [];
  for (const cells of snap.rows) {
    if (cells.length < 10) continue;

    const modelName = cells[0].trim().replace(/\s*\(.*?\)\s*$/, '').trim();
    const rank      = parseInt(cells[1].trim().replace('#', ''), 10);
    if (Number.isNaN(rank)) continue;

    const high = parseFloat(cells[2].trim().replace('°', ''));
    const pace = cells[9].trim();

    models.push({ model: modelName, rank, high, pace });
  }

  const payload    = { city: label, unit, region, timezone, pacing_time: pacingTimeText, models };
  const payloadStr = JSON.stringify(payload);
  const localDate  = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  const tickId     = `${label}|${localDate}|${pacingTimeText}`;

  // 0. Dedupe: if this exact city|date|pacing_time was already sent (by this
  //    process in a prior run, or by a concurrent process), skip everything.
  //    This is the real guard — keyed on the page-scraped pacing_time, same
  //    field n8n indexes on weather.reciprocal.
  if (await isSentTick(label, localDate, pacingTimeText)) {
    console.log(`  ⏭ ${label} ${pacingTimeText}: already sent — skipping Discord/n8n`);
    return;
  }

  // 1. Save to outbox BEFORE any delivery attempt.
  //    $setOnInsert means a second scrape for the same tick won't reset delivered:true.
  if (_db) {
    await _db.collection('raw-ticks').updateOne(
      { tick_id: tickId },
      {
        $setOnInsert: {
          city:         label,
          local_date:   localDate,
          pacing_time:  pacingTimeText,
          tz:           timezone,
          payload:      payloadStr,
          delivered:    false,
          late:         false,
          created_at:   new Date(),
        },
      },
      { upsert: true }
    );
  }

  // 2. Discord — failure is logged but does NOT block n8n delivery.
  try {
    await sendToDiscord(payload);
  } catch (err) {
    console.error(`  Discord send failed for ${label} ${pacingTimeText}:`, err.message);
  }

  // 3. n8n webhook (with retry + outbox mark-delivered on 2xx).
  await sendToN8n(payloadStr, tickId);

  // 4. Mark as sent in the shared dedup store — only reached if both sends
  //    above didn't throw, so no tick is ever silently lost.
  await markTickSent(label, localDate, pacingTimeText);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function run() {
  // Connect to MongoDB for outbox (non-fatal if unavailable).
  await connectDb();

  const state = loadState();

  // Resend any ticks that weren't delivered in a previous run.
  // Runs before the browser is launched — it's just HTTP calls.
  await resendUndelivered();

  // Cheaply determine which cities are due — no browser needed yet
  const dueCities = [];
  for (const city of ALL_CITIES) {
    const now = DateTime.now().setZone(city.tz);
    if (now.hour < START_HOUR || now.hour >= END_HOUR) continue;

    let entry = state[city.slug];
    if (!entry || !isSameLocalDay(entry.dayStart, now)) {
      const target = computeNextTarget(now, city.cadenceMinutes, city.tickOffsetMinutes);
      entry = { dayStart: now.startOf('day').toISO(), nextTarget: target ? target.toISO() : null };
      state[city.slug] = entry;
    }

    if (!entry.nextTarget) continue;
    const target = DateTime.fromISO(entry.nextTarget).setZone(city.tz);
    if (now >= target) dueCities.push({ city, now, target });
  }

  saveState(state); // persist freshly-initialised targets even if nothing else runs

  if (dueCities.length === 0) {
    console.log('Nothing due this poll.');
    return;
  }

  console.log(`Due this run: ${dueCities.map((d) => d.city.slug).join(', ')}`);

  // Launch ONE browser for all due cities this run
  const browser = await chromium.launch({
    args: [
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-sandbox',              // safe when running as root on a server
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page    = await context.newPage();

  // Block images, fonts, and media — these are the heavy resources we don't
  // need for text scraping. Stylesheets are intentionally kept: without them
  // the site's header loses its positioning and overlaps the login button.
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'media', 'font'].includes(type)) {
      route.abort();
    } else {
      route.continue();
    }
  });

  // Wrap everything from browser open onward in try/finally so the browser
  // is always closed — even if login or a scrape throws an error. Without
  // this, a failed run leaks the Chromium process and it stays alive until
  // the server is restarted.
  try {
    // Login once, then visit each due city sequentially in the same tab
    await page.goto('https://wethr.net/login');
    await page.fill('input[type="email"]',    process.env.WETHR_EMAIL);
    await page.fill('input[type="password"]', process.env.WETHR_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForLoadState('networkidle');

    for (const { city, target } of dueCities) {
      try {
        await page.goto(`https://wethr.net/market/${city.slug}`, { waitUntil: 'networkidle' });
        if (city.slug !== 'hongkongobs') await ensurePolymarketSource(page);
        const pacing = await getPagePacingTime(page);

        const pacingDateTime = pacing
          ? target.set({ hour: pacing.hour, minute: pacing.minute, second: 0, millisecond: 0 })
          : null;

        if (!pacingDateTime || pacingDateTime < target) {
          console.log(
            `⏳ ${city.slug}: pacing not yet at ${target.toFormat('h:mm a')} ` +
            `(site shows ${pacing ? pacingDateTime.toFormat('h:mm a') : 'unreadable'}), will recheck next poll`
          );
          continue;
        }

        // A pacing time later than the clock is left over from yesterday. Capturing it would
        // label it as today.
        if (pacingDateTime > DateTime.now().setZone(city.tz).plus({ minutes: 10 })) {
          console.log(`⏳ ${city.slug}: site still shows ${pacingDateTime.toFormat('h:mm a')} from the previous day`);
          continue;
        }

        console.log(`→ ${city.slug}: pacing reached/passed ${target.toFormat('h:mm a')}, capturing now`);
        await scrapeAndSend(page, city.slug, city.label, city.unit, city.tz, city.region);

        // scrapeAndSend stays on the already-loaded city page; re-read the pacing it captured
        const sent   = (await getPagePacingTime(page)) || pacing;
        const sentAt = target.set({ hour: sent.hour, minute: sent.minute });

        // Advance from the captured time, not the old target, to drop any backlog.
        // The clock cap stops a stale page reading from skipping the rest of the day.
        const capturedAt = DateTime.min(sentAt, DateTime.now().setZone(city.tz).plus({ minutes: 1 }));
        const nextTarget = nextTickAfter(capturedAt, city.cadenceMinutes, city.tickOffsetMinutes);

        state[city.slug].nextTarget = nextTarget ? nextTarget.toISO() : null;
        saveState(state);

        console.log(
          `✓ ${city.slug} captured at pacing ${sentAt.toFormat('h:mm a')}, ` +
          `next target ${nextTarget ? nextTarget.toFormat('h:mm a') : 'none (past window)'}`
        );
      } catch (err) {
        console.error(`✗ ${city.slug} failed:`, err.message);
      }
    }
  } finally {
    await browser.close();
  }
}

// Kill any hung run before its lock counts as stale (15 min)
setTimeout(() => {
  console.error('Run exceeded 12 min, exiting');
  fs.rmSync(LOCK_PATH, { force: true });
  process.exit(1);
}, 12 * 60 * 1000).unref();

run()
  .catch((err) => console.error('Fatal error:', err))
  .finally(async () => {
    await _client?.close().catch(() => {});
    fs.rmSync(LOCK_PATH, { force: true });
    process.exit(0);
  });
