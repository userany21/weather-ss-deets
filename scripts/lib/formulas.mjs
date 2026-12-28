/**
 * scripts/lib/formulas.mjs
 *
 * Exact ports of the two n8n formula nodes plus their bracket matchers.
 *
 *   Linear    → "Code in JavaScript"  +  "Code in JavaScript2"
 *   Reciprocal→ "Code in JavaScript (Reciprocal)"  +  "Code in JavaScript6"
 *
 * For backfill, getYesPrice is replaced by fetchYesPrice() from price-fetch.mjs
 * (historical price at pacing_time, not gamma outcomePrices).
 */

// ── pace parsing ──────────────────────────────────────────────────────────────

/**
 * Returns a number, or null when the pace is not usable ("—", "", undefined).
 * Exact copy from both n8n nodes.
 */
export function parsePaceSafe(pace) {
  if (typeof pace === 'number') return pace;
  if (typeof pace === 'string') {
    const rangeMatch = pace.match(/(-?\+?\d+(\.\d+)?)\s*to\s*(-?\+?\d+(\.\d+)?)/i);
    if (rangeMatch) {
      const lo = parseFloat(rangeMatch[1]);
      const hi = parseFloat(rangeMatch[3]);
      return (lo + hi) / 2;
    }
    const single = parseFloat(pace);
    if (!Number.isNaN(single)) return single;
  }
  return null;
}

const MIN_USABLE = 3;

// ── linear formula ────────────────────────────────────────────────────────────

/**
 * n8n "Code in JavaScript" (linear weighted average).
 * - drop models with no usable pace
 * - throw if fewer than 3 usable
 * - sort by rank, renumber 1..N
 * - weight (n+1)−rank, adjustedHigh = high + paceValue
 * - Math.round(weighted/weights * 10) / 10
 *
 * Returns the weighted_avg (number, 1 decimal).
 */
export function computeLinear(models) {
  const usable = models
    .map(m => ({ ...m, paceValue: parsePaceSafe(m.pace) }))
    .filter(m => m.paceValue !== null);

  if (usable.length < MIN_USABLE) {
    throw new Error(
      `Only ${usable.length} of ${models.length} models have a usable pace`
    );
  }

  const ranked = [...usable]
    .sort((a, b) => a.rank - b.rank)
    .map((m, i) => ({ ...m, rank: i + 1 }));

  const n = ranked.length;
  let sumWeighted = 0, sumWeights = 0;
  for (const m of ranked) {
    const adjustedHigh = m.high + m.paceValue;
    const weight = (n + 1) - m.rank;
    sumWeighted += adjustedHigh * weight;
    sumWeights  += weight;
  }
  return Math.round((sumWeighted / sumWeights) * 10) / 10;
}

// ── reciprocal formula ────────────────────────────────────────────────────────

const PACE_DAMPING   = 0.65;
const TRIM_EACH_SIDE = 1;

/**
 * n8n "Code in JavaScript (Reciprocal)".
 * - drop null-pace, throw if < 3 usable
 * - sort by rank, renumber 1..N
 * - adjustedHigh = high + paceValue * 0.65
 * - if (N - 2) >= 3: sort by adjustedHigh, drop 1 from each end
 * - weight 1/rank
 * - Math.round(weighted/weights * 10) / 10
 *
 * Returns the weighted_avg (number, 1 decimal).
 */
export function computeReciprocal(models) {
  const usable = models
    .map(m => ({ ...m, paceValue: parsePaceSafe(m.pace) }))
    .filter(m => m.paceValue !== null);

  if (usable.length < MIN_USABLE) {
    throw new Error(
      `Only ${usable.length} of ${models.length} models have a usable pace`
    );
  }

  const ranked = [...usable]
    .sort((a, b) => a.rank - b.rank)
    .map((m, i) => ({ ...m, rank: i + 1 }));

  const adjusted = ranked.map(m => ({
    rank: m.rank,
    adjustedHigh: m.high + m.paceValue * PACE_DAMPING,
  }));

  let pool = adjusted;
  if (adjusted.length - TRIM_EACH_SIDE * 2 >= MIN_USABLE) {
    const sorted = [...adjusted].sort((a, b) => a.adjustedHigh - b.adjustedHigh);
    pool = sorted.slice(TRIM_EACH_SIDE, sorted.length - TRIM_EACH_SIDE);
  }

  let sumWeighted = 0, sumWeights = 0;
  for (const m of pool) {
    const weight = 1 / m.rank;
    sumWeighted += m.adjustedHigh * weight;
    sumWeights  += weight;
  }
  return Math.round((sumWeighted / sumWeights) * 10) / 10;
}

// ── slug ──────────────────────────────────────────────────────────────────────

const MONTH_NAMES = [
  'january','february','march','april','may','june',
  'july','august','september','october','november','december',
];

/**
 * Builds the Polymarket event slug.
 * e.g. "highest-temperature-in-los-angeles-on-december-28-2026"
 */
export function buildSlug(city, localDate) {
  const citySlug = city.toLowerCase().replace(/\s+/g, '-');
  const [year, month, day] = localDate.split('-');
  const monthName = MONTH_NAMES[parseInt(month, 10) - 1];
  const dayNum    = parseInt(day, 10);
  return `highest-temperature-in-${citySlug}-on-${monthName}-${dayNum}-${year}`;
}

// ── pace-string formatting ────────────────────────────────────────────────────

/**
 * Formats a pace value (or range) as the string stored in the PACE column.
 *   single:  +1.2  or  -0.5
 *   range:   +1.0 to +2.0
 */
export function formatPaceString(loOrSingle, hiOrUndefined) {
  const fmt = (v) => (v >= 0 ? '+' : '') + Number(v).toFixed(1);
  if (hiOrUndefined === undefined || loOrSingle === hiOrUndefined) {
    return fmt(loOrSingle);
  }
  const lo = Math.min(loOrSingle, hiOrUndefined);
  const hi = Math.max(loOrSingle, hiOrUndefined);
  return `${fmt(lo)} to ${fmt(hi)}`;
}

// ── linear bracket matching (n8n "Code in JavaScript2") ──────────────────────

/**
 * Parses a Polymarket groupItemTitle into a bracket shape.
 * Returns { type: 'below'|'above'|'range'|'exact', low, high }
 */
export function parseBracket(market) {
  const title = market.groupItemTitle;

  if (title.includes('or below') || title.includes('or lower')) {
    const num = parseInt(title.match(/-?\d+/)[0], 10);
    return { type: 'below', low: -Infinity, high: num };
  }
  if (title.includes('or higher') || title.includes('or above')) {
    const num = parseInt(title.match(/-?\d+/)[0], 10);
    return { type: 'above', low: num, high: Infinity };
  }
  const rangeMatch = title.match(/(-?\d+)\s*(?:°[CF])?\s*(?:to|-|–)\s*(-?\d+)/i);
  if (rangeMatch) {
    return { type: 'range', low: parseInt(rangeMatch[1], 10), high: parseInt(rangeMatch[2], 10) };
  }
  const num = parseInt(title.match(/-?\d+/)[0], 10);
  return { type: 'exact', low: num, high: num };
}

export function bracketMatches(bracket, value) {
  switch (bracket.type) {
    case 'below': return value <= bracket.high;
    case 'above': return value >= bracket.low;
    case 'range': return value >= bracket.low && value <= bracket.high;
    case 'exact': return value === bracket.low;
  }
}

const INVALID_PRICE_THRESHOLD = 0.01;

/**
 * Match a rounded weighted_avg against event markets (linear branch).
 * Returns { market, yesPrice, yesTokenId, bumped } or throws if no match.
 *
 * Replicates the bump-up logic from "Code in JavaScript2".
 */
export function matchBracketLinear(markets, weightedAvg) {
  const rounded = Math.round(weightedAvg);

  let matched = null;
  for (const market of markets) {
    const bracket = parseBracket(market);
    if (bracketMatches(bracket, rounded)) { matched = market; break; }
  }
  if (!matched) {
    throw new Error(`No bracket matched ${weightedAvg} (rounded ${rounded})`);
  }

  const { yesPrice: initPrice, yesTokenId: initToken } = _yesFromOutcomePrices(matched);
  if (initPrice >= INVALID_PRICE_THRESHOLD) {
    return { market: matched, yesPrice: initPrice, yesTokenId: initToken, bumped: false };
  }

  // Dead bracket — walk up to find a live price
  const sorted = [...markets].sort((a, b) => parseBracket(a).low - parseBracket(b).low);
  const startIdx = sorted.findIndex(m => m.groupItemTitle === matched.groupItemTitle);
  for (let i = startIdx + 1; i < sorted.length; i++) {
    const { yesPrice, yesTokenId } = _yesFromOutcomePrices(sorted[i]);
    if (yesPrice >= INVALID_PRICE_THRESHOLD) {
      return { market: sorted[i], yesPrice, yesTokenId, bumped: true };
    }
  }

  // Fallback: return the original even if dead
  return { market: matched, yesPrice: initPrice, yesTokenId: initToken, bumped: false };
}

// ── reciprocal bracket matching (n8n "Code in JavaScript6") ──────────────────

/**
 * Full ladder matcher from "Code in JavaScript6".
 * Validates completeness, converts units, finds the bracket.
 * Returns { market, yesPrice, yesTokenId, bumped, bracket: string } or throws.
 *
 * dataUnit: 'F' or 'C' (from the calc.unit field).
 */
export function matchBracketReciprocal(markets, weightedAvg, dataUnit) {
  const MAX_OUTSIDE_LADDER = { F: 15, C: 8 };

  function fail(msg) { throw new Error(msg); }

  if (!markets?.length) fail('No markets in API response');

  function toUnit(value) {
    const m = String(value ?? '').trim().match(/^°?\s*(c|celsius|f|fahrenheit)$/i);
    return m ? m[1][0].toUpperCase() : null;
  }

  function getMarketUnit(mkts) {
    const units = new Set(mkts.map(m => m.groupItemTitle.match(/°\s*([CF])/i)?.[1].toUpperCase()));
    if (units.size !== 1 || units.has(undefined)) fail('Cannot tell market unit from bracket titles');
    return [...units][0];
  }

  function parseBracketR(market) {
    const title = market.groupItemTitle.replace(/−/g, '-').trim();
    const range = title.match(/(-?\d+)\s*(?:°[CF])?\s*(?:to|-|–)\s*(-?\d+)/i);
    if (range) return { market, low: Number(range[1]), high: Number(range[2]) };

    const single = title.match(/^(-?\d+)\s*(?:°[CF])?\s*(or below|or lower|or higher|or above)?$/i);
    if (!single) fail(`Unrecognized bracket title "${market.groupItemTitle}"`);

    const num    = Number(single[1]);
    const suffix = (single[2] || '').toLowerCase();
    if (/below|lower/.test(suffix)) return { market, low: -Infinity, high: num };
    if (suffix)                      return { market, low: num, high: Infinity };
    return { market, low: num, high: num };
  }

  function getYesPriceR(market) {
    const clobTokenIds  = JSON.parse(market.clobTokenIds);
    const outcomes      = JSON.parse(market.outcomes);
    const outcomePrices = JSON.parse(market.outcomePrices);
    const yesIndex      = outcomes.indexOf('Yes');
    if (yesIndex === -1) fail(`No "Yes" outcome in market: ${market.question}`);
    return { yesPrice: parseFloat(outcomePrices[yesIndex]), yesTokenId: clobTokenIds[yesIndex] };
  }

  const ladder = markets.map(parseBracketR).sort((a, b) => a.low - b.low);

  const complete =
    ladder[0].low === -Infinity &&
    ladder[ladder.length - 1].high === Infinity &&
    ladder.every((b, i) => i === 0 || b.low === ladder[i - 1].high + 1);
  if (!complete) {
    fail(`Bracket gap or overlap: ${ladder.map(b => b.market.groupItemTitle).join(', ')}`);
  }

  const marketUnit = getMarketUnit(markets);
  const dUnit      = toUnit(dataUnit) ?? fail(`Unknown dataUnit "${dataUnit}"`);

  let temp = Number.parseFloat(weightedAvg);
  if (!Number.isFinite(temp)) fail(`Bad weighted_avg "${weightedAvg}"`);
  if (dUnit === 'C' && marketUnit === 'F') temp = temp * 9 / 5 + 32;
  if (dUnit === 'F' && marketUnit === 'C') temp = (temp - 32) * 5 / 9;
  const rounded = Math.round(temp);

  const margin = MAX_OUTSIDE_LADDER[marketUnit];
  if (rounded < ladder[0].high - margin || rounded > ladder[ladder.length - 1].low + margin) {
    fail(`${weightedAvg} labeled ${dUnit} is implausible for this ${marketUnit} market`);
  }

  let index = ladder.findIndex(b => rounded >= b.low && rounded <= b.high);
  let { yesPrice, yesTokenId } = getYesPriceR(ladder[index].market);
  let bumped = false;

  if (yesPrice < INVALID_PRICE_THRESHOLD) {
    for (let i = index + 1; i < ladder.length; i++) {
      const next = getYesPriceR(ladder[i].market);
      if (next.yesPrice >= INVALID_PRICE_THRESHOLD) {
        ({ yesPrice, yesTokenId } = next);
        index  = i;
        bumped = true;
        break;
      }
    }
  }

  const matched = ladder[index].market;
  return {
    market:     matched,
    bracket:    matched.groupItemTitle.replace(/°[CF] to /, '-'),
    yesPrice,
    yesTokenId,
    bumped,
  };
}

// ── internal helpers ──────────────────────────────────────────────────────────

function _yesFromOutcomePrices(market) {
  const clobTokenIds  = JSON.parse(market.clobTokenIds);
  const outcomes      = JSON.parse(market.outcomes);
  const outcomePrices = JSON.parse(market.outcomePrices);
  const yesIndex      = outcomes.indexOf('Yes');
  if (yesIndex === -1) throw new Error(`No "Yes" outcome in market: ${market.question}`);
  return {
    yesPrice:   parseFloat(outcomePrices[yesIndex]),
    yesTokenId: clobTokenIds[yesIndex],
  };
}
