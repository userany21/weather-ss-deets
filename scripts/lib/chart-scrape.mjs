/**
 * scripts/lib/chart-scrape.mjs — Playwright side of the rebuild.
 * All math lives in chart-math.mjs.
 */
import { chromium } from 'playwright';
import { cityInfo, formatLabel, pacingLabelToMod } from './slots.mjs';
import {
  baseName, buildModels, observationTimes, pickObsTime, prepareDatasets,
} from './chart-math.mjs';

export async function launchBrowser() {
  const browser = await chromium.launch({ args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.route('**/*', route =>
    ['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue());
  return { browser, page };
}

export async function loginPage(page) {
  if (!process.env.WETHR_EMAIL || !process.env.WETHR_PASSWORD) {
    throw new Error('WETHR_EMAIL / WETHR_PASSWORD not set');
  }
  await page.goto('https://wethr.net/login');
  await page.fill('input[type="email"]', process.env.WETHR_EMAIL);
  await page.fill('input[type="password"]', process.env.WETHR_PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForLoadState('networkidle');
}

export const closeBrowser = browser => browser.close();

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

async function assertAviationWeatherSource(page) {
  const box = page.locator('.resolution-toggle-container[data-awc-exchanges*="Polymarket"]:visible').first();
  await box.waitFor({ timeout: 10000 });
  const selected = box.locator('.resolution-chip').filter({ hasText: 'AviationWeather.gov' });
  if (!(await selected.count())) {
    throw new Error('resolution source is not AviationWeather.gov');
  }
}

/** Datasets of the model chart only (never mixed with the other charts on the page). */
export async function extractModelChart(page) {
  await page.waitForFunction(() => {
    const tagged = l => /\([^)]*\b(AM|PM)\)/i.test(String(l));
    return window.Chart && Object.values(window.Chart.instances || {}).some(c => {
      const ds = c.data?.datasets || [];
      return ds.some(d => d.label === 'Obs Max' && d.data?.length) && ds.some(d => tagged(d.label) && d.data?.length);
    });
  }, null, { timeout: 30_000 });

  return page.evaluate(() => {
    const tagged = l => /\([^)]*\b(AM|PM)\)/i.test(String(l));
    const chart = Object.values(window.Chart.instances).find(c => {
      const ds = c.data?.datasets || [];
      return ds.some(d => d.label === 'Obs Max') && ds.some(d => tagged(d.label));
    });
    return chart.data.datasets.map(d => ({
      label: String(d.label ?? ''),
      data: (d.data || [])
        .filter(p => p && typeof p === 'object')
        .map(p => ({ x: p.x instanceof Date ? p.x.getTime() : p.x, y: p.y })),
    }));
  });
}

/** Same columns as unified-poll.js scrapeAndSend. */
async function readTable(page) {
  const table = page.locator('div, section')
    .filter({ hasText: 'Model Details' })
    .filter({ has: page.locator('table') })
    .last()
    .locator('table');
  const out = [];
  for (const row of await table.locator('tbody tr').all()) {
    const cells = await row.locator('td').allTextContents();
    if (cells.length < 10) continue;
    const rank = parseInt(cells[1].trim().replace('#', ''), 10);
    if (Number.isNaN(rank)) continue;
    out.push({
      model: cells[0].trim().replace(/\s*\(.*?\)\s*$/, '').trim(),
      rank,
      high: parseFloat(cells[2].trim().replace('°', '')),
      pace: cells[9].trim(),
    });
  }
  return out;
}

const sameModel = name => m => baseName(m.model).toLowerCase() === baseName(name).toLowerCase();

/** High rule: compare the captured ticks before and after the slot with the current HIGH column. */
export function deriveHigh(name, current, slotMod, ticks, cadence) {
  const before = ticks.filter(t => t._slotMod < slotMod).sort((a, b) => b._slotMod - a._slotMod)[0];
  const after = ticks.filter(t => t._slotMod > slotMod).sort((a, b) => a._slotMod - b._slotMod)[0];
  const hb = before?.models?.find(sameModel(name))?.high ?? null;
  const ha = after?.models?.find(sameModel(name))?.high ?? null;

  if (hb !== null && ha !== null) {
    if (hb === ha) return { high: hb, unconfirmed: false };
    if (ha === current) return { high: ha, unconfirmed: false };
  } else if (hb !== null || ha !== null) {
    const only = hb ?? ha;
    const gap = Math.abs((hb !== null ? before : after)._slotMod - slotMod);
    if (only === current) return { high: only, unconfirmed: gap > cadence };
  }
  return { high: current, unconfirmed: true };
}

const localMinute = (ms, tz) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
};

/** Pure: build one payload per requested slot from already-scraped data. */
export function buildSlotResults({ city, slotsNeeded, rawTicks, datasets, table }) {
  const sets = prepareDatasets(datasets);
  const times = observationTimes(sets);
  const results = [];

  for (const slot of slotsNeeded) {
    // atMs is set for verification: rebuild at exactly the real tick's minute.
    const t = slot.atMs ?? pickObsTime(times, slot.utcMs, slot.utcMs + city.cadence * 60_000);
    if (t === null) {
      console.log(`  [chart] ${city.label} ${slot.label}: no observation in slot — skipping`);
      continue;
    }

    // Model list and rank: nearest real tick outside this slot, else the live table.
    const nearest = rawTicks
      .filter(r => r._slotMod !== slot.modDay)
      .sort((a, b) => Math.abs(a._slotMod - slot.modDay) - Math.abs(b._slotMod - slot.modDay))[0];
    const refModels = nearest?.models ?? table;

    const built = buildModels({
      sets, refModels, t,
      highFor: ref => deriveHigh(
        ref.model, table.find(sameModel(ref.model))?.high ?? ref.high, slot.modDay, rawTicks, city.cadence),
    });
    if (!built) {
      console.log(`  [chart] ${city.label} ${slot.label}: no Obs Min/Max at that time — skipping`);
      continue;
    }

    const mod = localMinute(t, city.tz);
    results.push({
      slot,
      pacingTime: formatLabel(Math.floor(mod / 60), mod % 60),
      capturedAt: new Date(t).toISOString(),
      ...built,
    });
  }
  return results;
}

/** Load the city page once and build every requested slot from it. */
export async function scrapeCity(page, cityLabel, slotsNeeded, rawTicks) {
  const city = cityInfo(cityLabel);
  if (!city) throw new Error(`Unknown city: ${cityLabel}`);

  await page.goto(`https://wethr.net/market/${city.slug}`, { waitUntil: 'networkidle' });
  if (city.slug !== 'hongkongobs') {
    try {
      await ensurePolymarketSource(page);
    } catch (err) {
      throw new Error(`Polymarket source not confirmed: ${err.message}`);
    }
  }
  await page.waitForSelector('text=Model Details', { timeout: 30_000 });
  await page.waitForSelector('text=/PACING FROM/i', { timeout: 30_000 });
  const datasets = await extractModelChart(page);
  const table = await readTable(page);
  if (table.length === 0) throw new Error('Model Details table is empty (logged out?)');
  if (city.slug !== 'hongkongobs') await assertAviationWeatherSource(page);

  return buildSlotResults({ city, slotsNeeded, rawTicks, datasets, table });
}

export { pacingLabelToMod };
