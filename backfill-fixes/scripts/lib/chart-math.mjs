/**
 * Pure chart math for the backfill. No browser, no network, so it is unit-tested.
 *
 * Pace is defined the way wethr's table defines it:
 *     pace = ACTUAL (observation) − MODEL (forecast line at that minute)
 * US stations show ACTUAL as a range (Obs Min..Obs Max), so pace is a range too.
 */
import { formatPaceString, parsePaceSafe } from './formulas.mjs';

/** Chart labels carry the run time: "HRRR (9 AM)". */
export const RUN_TAG = /\([^)]*\b(?:AM|PM)\)/i;

/** "AIFS (12Z)6h" → "AIFS", "HRRR_PREV (8 AM)" → "HRRR_PREV". */
export const baseName = name => String(name ?? '').replace(/\s*\(.*$/, '').trim();

export const toMs = x => (typeof x === 'number' ? x : Date.parse(x));

/** Null y means "no data". Number(null) is 0, so it must be dropped, not converted. */
export function cleanPoints(data) {
  return (data || [])
    .filter(p => p && p.y !== null && p.y !== undefined && p.y !== '')
    .map(p => ({ x: toMs(p.x), y: Number(p.y) }))
    .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))
    .sort((a, b) => a.x - b.x);
}

export function prepareDatasets(raw) {
  return (raw || []).map(d => {
    const base = baseName(d.label);
    return {
      label: String(d.label ?? ''),
      key: base.replace(/_PREV$/i, '').toLowerCase(),
      prev: /_PREV$/i.test(base),
      pts: cleanPoints(d.data),
    };
  });
}

/** Straight line between the two surrounding points. Never extrapolates. */
export function interpolate(pts, t) {
  const i = pts.findIndex(p => p.x >= t);
  if (i === -1) return null;
  if (pts[i].x === t) return pts[i].y;
  if (i === 0) return null;
  const a = pts[i - 1], b = pts[i];
  return a.y + ((b.y - a.y) * (t - a.x)) / (b.x - a.x);
}

export function latestAtOrBefore(pts, t, maxAgeMs = 60 * 60_000) {
  let found = null;
  for (const p of pts) {
    if (p.x > t) break;
    found = p;
  }
  return found && t - found.x <= maxAgeMs ? found.y : null;
}

export const observationTimes = sets =>
  (sets.find(d => d.label === 'Obs Max')?.pts ?? []).map(p => p.x);

/** Earliest real observation inside [start, end). */
export function pickObsTime(times, start, end) {
  const inSlot = times.filter(t => t >= start && t < end);
  return inSlot.length ? Math.min(...inSlot) : null;
}

/** Newest line that has a value at t, else the _PREV line, else null. */
export function findModelValue(sets, modelName, t) {
  const key = baseName(modelName).toLowerCase();
  const matches = sets.filter(d => d.key === key);
  for (const d of [...matches.filter(d => !d.prev), ...matches.filter(d => d.prev)]) {
    const value = interpolate(d.pts, t);
    if (value !== null) return { value, label: d.label };
  }
  return null;
}

/**
 * refModels: [{model, rank, high, pace}] from the nearest real tick (or the table).
 * highFor(ref) → { high, unconfirmed }
 */
export function buildModels({ sets, refModels, t, highFor }) {
  const lo = latestAtOrBefore(sets.find(d => d.label === 'Obs Min')?.pts ?? [], t);
  const hi = latestAtOrBefore(sets.find(d => d.label === 'Obs Max')?.pts ?? [], t);
  if (lo === null || hi === null) return null;

  const models = [], missing_models = [], high_unconfirmed = [], runs_used = [];
  for (const ref of refModels) {
    // Models with no pace on the live table (WETHR-D) are not "missing": n8n drops them anyway.
    if (parsePaceSafe(ref.pace) === null) {
      models.push({ model: ref.model, rank: ref.rank, high: ref.high, pace: ref.pace });
      continue;
    }
    const line = findModelValue(sets, ref.model, t);
    if (!line) { missing_models.push(ref.model); continue; }

    const value = Math.round(line.value * 10) / 10; // the table shows 1 decimal
    const { high, unconfirmed } = highFor(ref);
    if (unconfirmed) high_unconfirmed.push(ref.model);
    models.push({ model: ref.model, rank: ref.rank, high, pace: formatPaceString(lo - value, hi - value) });
    runs_used.push(line.label);
  }
  return { models, missing_models, high_unconfirmed, runs_used, actual: { lo, hi } };
}
