/**
 * scripts/lib/chart-scrape.mjs
 *
 * Playwright helpers for chart-based tick rebuilding.
 *
 * Key design points from the plan:
 *
 *   - Reuses login from unified-poll.js (no second login per city).
 *   - Does NOT take .poll.lock (backfill-ticks.mjs just checks it).
 *   - Chart.instances x values are real UTC milliseconds; convert to local.
 *   - pickObsTime → EARLIEST observation timestamp in [slotStart, slotEnd).
 *   - Model line choice: newest dataset covering that instant, then _PREV,
 *     then missing_models.
 *   - Strip run tags from dataset labels (e.g. "(00Z)6h").
 *   - High derivation uses nearest raw-ticks on each side + current column.
 *   - Rank comes from nearest captured raw-tick, else current table.
 *   - Pace is derived from chart y value: pace = chartY − Math.round(high).
 *
 * Exported:
 *   launchBrowser()          → { browser, page }
 *   loginPage(page)          → void
 *   closeBrowser(browser)    → void
 *   scrapeCity(page, city, localDate, slotsNeeded, nearbyRawTicks)
 *                            → SlotResult[]
 */

import { chromium } from 'playwright';
import { cityInfo, formatLabel, pacingLabelToMod, localMinToUTC } from './slots.mjs';
import { formatPaceString } from './formulas.mjs';

// ── browser lifecycle ─────────────────────────────────────────────────────────

export async function launchBrowser() {
  const browser = await chromium.launch({
    args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page    = await context.newPage();

  // Block heavy resources (same as unified-poll.js).
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'media', 'font'].includes(type)) route.abort();
    else route.continue();
  });

  return { browser, page };
}

export async function loginPage(page) {
  // Lines 438-442 of unified-poll.js
  await page.goto('https://wethr.net/login');
  await page.fill('input[type="email"]',    process.env.WETHR_EMAIL);
  await page.fill('input[type="password"]', process.env.WETHR_PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForLoadState('networkidle');
}

export async function closeBrowser(browser) {
  await browser.close();
}

// ── chart data extraction ─────────────────────────────────────────────────────

/**
 * Waits for Chart.instances to have model datasets on the current page,
 * then returns a normalised representation.
 *
 * Returns:
 *   {
 *     datasets: [{ labelRaw, labelStripped, data: [{x, y}] }],
 *     // x is UTC milliseconds, y is the chart y-axis value at that time.
 *   }
 */
export async function extractChartData(page) {
  // Wait up to 20 s for Chart.instances to populate with real data.
  await page.waitForFunction(
    () => {
      if (!window.Chart || !Chart.instances) return false;
      const instances = Object.values(Chart.instances);
      return instances.some(c =>
        c.data?.datasets?.some(ds => ds.data && ds.data.length > 0)
      );
    },
    { timeout: 20_000 }
  );

  const raw = await page.evaluate(() => {
    const result = [];
    for (const chart of Object.values(Chart.instances)) {
      if (!chart.data?.datasets?.length) continue;

      // x labels may live in chart.data.labels (non-time axis) or in each
      // data point's .x property (time axis).  Support both.
      const globalLabels = (chart.data.labels || []).map(v => Number(v)).filter(isFinite);

      for (const ds of chart.data.datasets) {
        const pts = [];
        const rawData = ds.data || [];
        for (let i = 0; i < rawData.length; i++) {
          const pt = rawData[i];
          let x, y;
          if (pt !== null && typeof pt === 'object') {
            x = Number(pt.x);
            y = Number(pt.y);
          } else {
            x = globalLabels[i] ?? NaN;
            y = Number(pt);
          }
          if (isFinite(x) && isFinite(y)) pts.push({ x, y });
        }
        if (pts.length > 0) {
          result.push({ labelRaw: String(ds.label ?? ''), hidden: !!ds.hidden, pts });
        }
      }
    }
    return result;
  });

  // Strip run-tags like "(00Z)6h" and trailing spaces from labels.
  const datasets = raw.map(ds => ({
    ...ds,
    labelStripped: ds.labelRaw.replace(/\s*\([^)]*\)\s*\S*\s*$/, '').trim(),
  }));

  return { datasets };
}

// ── observation time picker ───────────────────────────────────────────────────

/**
 * Returns the EARLIEST observation timestamp (UTC ms) that falls in
 * [slotStartUTC, slotEndUTC), or null if none.
 *
 * Amendment 3: use earliest (not latest) to match the live poller behaviour
 * (captures as soon as the page shows the right pacing time).
 */
export function pickObsTime(observations, slotStartUTC, slotEndUTC) {
  const inSlot = observations.filter(t => t >= slotStartUTC && t < slotEndUTC);
  if (inSlot.length === 0) return null;
  return Math.min(...inSlot);
}

// ── model matching ────────────────────────────────────────────────────────────

/** Strip run-tags (same regex as above) from a raw model name. */
export function stripRunTag(name) {
  return String(name).replace(/\s*\([^)]*\)\s*\S*\s*$/, '').trim();
}

/**
 * Find the best dataset for a model at obsTimeUTC.
 *
 * Priority:
 *   1. Newest (non-_PREV) dataset whose data covers obsTimeUTC.
 *   2. Any _PREV dataset whose data covers obsTimeUTC.
 *   3. null → model goes into missing_models.
 *
 * "Covers" = has at least one data point within ±cadence/2 of obsTimeUTC,
 * or bracketing data points on both sides.
 */
function findDatasetForModel(modelNameStripped, datasets, obsTimeUTC, cadenceMs) {
  const half = cadenceMs / 2;

  function covers(ds) {
    return ds.pts.some(pt => Math.abs(pt.x - obsTimeUTC) <= half) ||
      (ds.pts.some(pt => pt.x < obsTimeUTC) && ds.pts.some(pt => pt.x > obsTimeUTC));
  }

  const matches = datasets.filter(ds =>
    ds.labelStripped.toLowerCase() === modelNameStripped.toLowerCase() &&
    !ds.hidden
  );

  // Try non-PREV first, then PREV.
  const main = matches.filter(ds => !ds.labelRaw.includes('_PREV') && covers(ds));
  if (main.length > 0) return main[main.length - 1]; // newest (highest index)

  const prev = matches.filter(ds => ds.labelRaw.includes('_PREV') && covers(ds));
  if (prev.length > 0) return prev[prev.length - 1];

  return null;
}

/**
 * Interpolate or look up y value at obsTimeUTC from a dataset.
 * Returns { yLo, yHi } where yLo===yHi means exact/single-side.
 *
 * yLo and yHi are the y values of the two nearest chart points
 * that bracket obsTimeUTC.  If only one side exists, both equal that y.
 */
function yAtObs(ds, obsTimeUTC) {
  const before = ds.pts.filter(pt => pt.x <= obsTimeUTC);
  const after  = ds.pts.filter(pt => pt.x >  obsTimeUTC);

  if (before.length === 0 && after.length === 0) return null;

  const yBefore = before.length > 0 ? before[before.length - 1].y : null;
  const yAfter  = after.length  > 0 ? after[0].y                   : null;

  if (yBefore === null) return { yLo: yAfter,  yHi: yAfter };
  if (yAfter  === null) return { yLo: yBefore, yHi: yBefore };

  // Both sides exist: return the range.
  const lo = Math.min(yBefore, yAfter);
  const hi = Math.max(yBefore, yAfter);
  return { yLo: lo, yHi: hi };
}

// ── high derivation ───────────────────────────────────────────────────────────

/**
 * Determine the high value for a model using the nearest raw-ticks
 * on each side of the slot plus the current page HIGH column.
 *
 * nearbyRawTicks: array of raw-tick payloads for this city-day, sorted
 * ascending by pacing_time slot (minute-of-day).
 *
 * Returns { high, highUnconfirmed: boolean }
 */
function deriveHigh(modelName, currentHigh, slotModDay, nearbyRawTicks, cadence) {
  // Find the nearest tick before and after the slot.
  const before = nearbyRawTicks
    .filter(t => t._slotMod !== undefined && t._slotMod < slotModDay)
    .sort((a, b) => b._slotMod - a._slotMod)[0];
  const after = nearbyRawTicks
    .filter(t => t._slotMod !== undefined && t._slotMod > slotModDay)
    .sort((a, b) => a._slotMod - b._slotMod)[0];

  const findModelHigh = (tick) => {
    const m = tick.models?.find(
      m2 => stripRunTag(m2.model).toLowerCase() === stripRunTag(modelName).toLowerCase()
    );
    return m ? m.high : null;
  };

  const hBefore = before ? findModelHigh(before) : null;
  const hAfter  = after  ? findModelHigh(after)  : null;

  // Rule 1: before and after both exist and agree → use that value.
  if (hBefore !== null && hAfter !== null && hBefore === hAfter) {
    return { high: hBefore, highUnconfirmed: false };
  }

  // Rule 2: they differ → use after if it matches current.
  if (hBefore !== null && hAfter !== null) {
    if (hAfter === currentHigh) return { high: hAfter, highUnconfirmed: false };
    // Fall through to rule 4.
  }

  // Rule 3: only one side exists.
  if (hBefore !== null && hAfter === null) {
    if (hBefore === currentHigh) {
      const isAdjacent = before._slotMod >= slotModDay - cadence;
      return { high: hBefore, highUnconfirmed: !isAdjacent };
    }
  }
  if (hAfter !== null && hBefore === null) {
    if (hAfter === currentHigh) {
      const isAdjacent = after._slotMod <= slotModDay + cadence;
      return { high: hAfter, highUnconfirmed: !isAdjacent };
    }
  }

  // Rule 4: use current and flag as unconfirmed.
  return { high: currentHigh, highUnconfirmed: true };
}

// ── main scrape function ──────────────────────────────────────────────────────

/**
 * Navigate to the city page, extract chart data, and build a payload for
 * each slot in `slotsNeeded`.
 *
 * slotsNeeded: [{ modDay, utcMs, label }]  (from expectedSlots)
 * nearbyRawTicks: array of parsed raw-tick docs for this city-day (may be empty).
 *   Each doc should have .models [], .pacing_time (label string), and
 *   ._slotMod (pre-computed minute-of-day for its slot start, added by caller).
 *
 * Returns:
 *   [{ slot, pacingTime, capturedAt, models, missing_models, high_unconfirmed }]
 *   One entry per slot that had an observation.  Slots with no chart observation
 *   are omitted (logged).
 */
export async function scrapeCity(page, cityLabel, localDate, slotsNeeded, nearbyRawTicks) {
  const city = cityInfo(cityLabel);
  if (!city) throw new Error(`Unknown city: ${cityLabel}`);

  await page.goto(`https://wethr.net/market/${city.slug}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=Model Details', { timeout: 15_000 });

  // ── read the current Model Details table ─────────────────────────────────
  // Click the 7D HI column header twice (sort ascending then reset).
  const header = page.locator('th[onclick*="sortModelTable"]').filter({ hasText: '7D HI' }).first();
  const onclickCode = await header.getAttribute('onclick');
  await page.evaluate((code) => { eval(code); }, onclickCode); // eslint-disable-line no-eval
  await page.waitForTimeout(300);
  await page.evaluate((code) => { eval(code); }, onclickCode); // eslint-disable-line no-eval
  await page.waitForTimeout(500);

  const table = page.locator('div, section')
    .filter({ hasText: 'Model Details' })
    .filter({ has: page.locator('table') })
    .last()
    .locator('table');

  const rows = await table.locator('tbody tr').all();
  const currentTable = [];
  for (const row of rows) {
    const cells = await row.locator('td').allTextContents();
    if (cells.length < 10) continue;
    const rawName = cells[0].trim();
    const rank    = parseInt(cells[1].trim().replace('#', ''), 10);
    if (Number.isNaN(rank)) continue;
    const high = parseFloat(cells[2].trim().replace('°', ''));
    const pace = cells[9].trim();
    currentTable.push({ model: rawName, rank, high, pace });
  }

  // ── read the current pacing time from the page ────────────────────────────
  const pacingRaw   = await page.locator('text=/PACING FROM/i').first().textContent();
  const pacingMatch = pacingRaw.match(/(\d{1,2}:\d{2}\s*(?:AM|PM))/i);
  const currentPacingTime = pacingMatch ? pacingMatch[1].toUpperCase() : null;

  // ── extract chart data ────────────────────────────────────────────────────
  const { datasets } = await extractChartData(page);

  // All unique observation timestamps across all datasets.
  const allTimestamps = [...new Set(datasets.flatMap(ds => ds.pts.map(p => p.x)))].sort((a, b) => a - b);

  const cadenceMs = city.cadence * 60_000;

  // ── determine model list ──────────────────────────────────────────────────
  // Use the nearest raw-tick for today as the authoritative model list.
  // If no raw-tick today, fall back to the current table.
  let referenceModels;
  if (nearbyRawTicks.length > 0) {
    // Use the most recent raw-tick's model list.
    const latestRaw = nearbyRawTicks[nearbyRawTicks.length - 1];
    referenceModels = (latestRaw.models || []).map(m => ({
      ...m,
      modelStripped: stripRunTag(m.model),
    }));
  } else {
    referenceModels = currentTable.map(m => ({
      ...m,
      modelStripped: stripRunTag(m.model),
    }));
  }

  const results = [];

  for (const slot of slotsNeeded) {
    const slotEndUTC = slot.utcMs + cadenceMs;
    const obsTimeUTC = pickObsTime(allTimestamps, slot.utcMs, slotEndUTC);

    if (obsTimeUTC === null) {
      console.log(
        `  [chart-scrape] ${cityLabel} slot ${slot.label}: no chart observation — skipping`
      );
      continue;
    }

    // Convert obsTimeUTC → pacing_time label in the city's timezone.
    const obsLocal = new Intl.DateTimeFormat('en-US', {
      timeZone: city.tz,
      hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(obsTimeUTC));
    const pacingTime = obsLocal.toUpperCase().replace(/\s+/g, ' ');
    const capturedAt = new Date(obsTimeUTC).toISOString();

    const models         = [];
    const missing_models = [];
    const high_unconfirmed_models = [];

    for (const ref of referenceModels) {
      const ds = findDatasetForModel(ref.modelStripped, datasets, obsTimeUTC, cadenceMs);

      if (!ds) {
        missing_models.push(ref.model);
        continue;
      }

      const yRange = yAtObs(ds, obsTimeUTC);
      if (!yRange) {
        missing_models.push(ref.model);
        continue;
      }

      // Determine rank from nearest raw-tick, else current table.
      const nearestRaw = nearbyRawTicks.find(t =>
        t.models?.some(m => stripRunTag(m.model).toLowerCase() === ref.modelStripped.toLowerCase())
      );
      const rank = nearestRaw
        ? (nearestRaw.models.find(m =>
            stripRunTag(m.model).toLowerCase() === ref.modelStripped.toLowerCase()
          )?.rank ?? ref.rank)
        : ref.rank;

      // Determine high from surrounding raw-ticks.
      const currentHighRow = currentTable.find(
        t => stripRunTag(t.model).toLowerCase() === ref.modelStripped.toLowerCase()
      );
      const currentHigh = currentHighRow?.high ?? ref.high;

      const { high, highUnconfirmed } = deriveHigh(
        ref.model, currentHigh, slot.modDay, nearbyRawTicks, city.cadence
      );

      if (highUnconfirmed) high_unconfirmed_models.push(ref.model);

      // Pace: chart y value represents the model's adjusted prediction.
      // pace = chartY − Math.round(high)
      // If yLo === yHi (single chart point): single-value pace.
      // Else: pace range from both sides.
      const paceLo = yRange.yLo - Math.round(high);
      const paceHi = yRange.yHi - Math.round(high);
      const pace   = formatPaceString(paceLo, paceHi);

      models.push({ model: ref.model, rank, high, pace });
    }

    results.push({
      slot,
      pacingTime,
      capturedAt,
      models,
      missing_models,
      high_unconfirmed: high_unconfirmed_models,
      currentPacingTime,
    });
  }

  return results;
}
