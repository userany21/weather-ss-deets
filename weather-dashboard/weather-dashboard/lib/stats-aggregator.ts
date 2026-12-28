/**
 * lib/stats-aggregator.ts
 *
 * Registry-driven analytics aggregator for the Stats Explorer page.
 *
 * Adding a new dimension:
 *   1. Implement DimensionDef (bucket + bucketLabel functions + optional configSchema).
 *   2. Push it onto DIMENSION_REGISTRY.
 *   3. Done — the API and UI pick it up automatically with zero other changes.
 */

import { getDb } from "./mongodb";
import { CITIES } from "./cities-config";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FeatureRow {
  city: string;
  local_date: string;
  bracket: string;
  method: "linear" | "reciprocal" | "combined";
  first_tick_price_cents: number | null;
  first_tick_hour: number | null;
  has_price: boolean;
  tick_count_through_hour: number[];   // length 10, index = hourN bucket
  rank_through_hour: (number | null)[]; // length 10, sequential 1-indexed rank
  is_leader_through_hour: boolean[];   // length 10, true when tied for rank 1
  /** First yes_price_cents seen within each hour bucket for this bracket (null = no tick that hour) */
  price_at_hour?: (number | null)[];
  /** (rank1_ticks − rank2_ticks) / total_ticks per hour — city-day level signal */
  lead_margin_through_hour?: number[];
  final_tick_count: number;
  final_rank: number | null;
  resolved: boolean;
  won: boolean | null;
  edge_cents: number | null;
  computed_at: Date;
  /** bet_features only. Price at each hour's closing tick (null = this bracket had no priced tick there). */
  close_price_cents?: (number | null)[];
  /** bet_features only. true when the worker would have a ready closing tick for that hour. */
  gate_open?: (boolean | null)[];
  /** bet_features only. */
  first_tick_gate_open?: boolean;
}

export interface DimensionConfigSchema {
  key: string;
  type: "number" | "select";
  options?: number[];
  default: number;
}

/**
 * Every dimension in the registry must implement this interface.
 * `bucket` returns a stable string key for the bucket this row falls into,
 * or null to exclude the row from bucketing (e.g. when has_price is false).
 * `bucketLabel` turns that key into a human-readable label for the UI.
 */
export interface DimensionDef {
  id: string;
  label: string;
  /**
   * When the information behind this dimension becomes known:
   *   "hour"       – at hour N (config.n): you can only enter at hour N or later
   *   "end_of_day" – only after the day ends: no valid entry time exists
   *   (omitted)    – known at or before the first tick of the day
   */
  timing?: "hour" | "end_of_day";
  configSchema?: DimensionConfigSchema;
  bucket(row: FeatureRow, config: Record<string, number>): string | null;
  bucketLabel(key: string, config: Record<string, number>): string;
}

export interface DimensionSpec {
  id: string;
  config: Record<string, number>;
}

export interface StatsFilters {
  cities?: string[];
  regions?: string[];
  dateFrom?: string;
  dateTo?: string;
  methods?: string[];
  minCount?: number;
  resolvedOnly?: boolean;
  /** Collapse Combined/Linear/Reciprocal rows on the same city+date+bracket into one bet. Default true. */
  dedupe?: boolean;
}

export interface BucketResult {
  key: string;
  label: string;
  count: number;      // unique bets
  raw_count: number;  // rows before dedupe
  resolved: number;
  win_rate: number | null;
  avg_edge_cents: number | null;
  /** bet_features source only: city-day clustered statistics, same formula as combo_search_fast.py. */
  city_days?: number;
  se_cents?: number | null;
  t?: number | null;
  edge_lower_cents?: number | null;
}

/** One raw `stats_features` doc, flattened for the drill-down sub-table. */
export interface DrillRow {
  city: string;
  local_date: string;
  bracket: string;
  method: string;
  first_tick_price_cents: number | null;
  /** Price used for the edge: the entry price at the same moment as the filters. */
  entry_price_cents: number | null;
  /** e.g. "1PM price" or "first-tick price" */
  entry_label: string;
  won: boolean | null;
  /** Edge at the entry price above (not at the first-tick price). */
  edge_cents: number | null;
  final_rank: number | null;
  resolved: boolean;
  winning_bracket: string | null;
  /** Every method that picked this exact bet, best-priority first. */
  methods: string[];
  /** Raw rows collapsed into this one (1 = no duplicates). */
  dup_count: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const cityRegionMap = new Map(CITIES.map((c) => [c.city, c.region as string]));

export const HOUR_LABELS = ["8AM", "9AM", "10AM", "11AM", "12PM", "1PM", "2PM", "3PM", "4PM", "5PM"];

function clampHour(n: number): number {
  return Math.min(Math.max(Math.round(n), 0), 9);
}

function clampRank(rank: number): string {
  return rank >= 4 ? "4+" : String(rank);
}

/**
 * Hour-N signals use only data known BEFORE hour N starts: everything through the
 * end of hour N-1. Returns -1 when there is no earlier hour (N = 0).
 * Entry price is NOT shifted: it is still the bracket's first priced tick in hour N.
 */
function asof(n: number): number {
  return clampHour(n) - 1;
}

/** Rows without the legacy arrays (e.g. feature_version 2 rows) are skipped, never thrown on. */
function hasLegacyArrays(row: FeatureRow): boolean {
  return (
    Array.isArray(row.rank_through_hour) &&
    Array.isArray(row.tick_count_through_hour) &&
    Array.isArray(row.is_leader_through_hour)
  );
}

// ---------------------------------------------------------------------------
// Dimension Registry
// ---------------------------------------------------------------------------

export const DIMENSION_REGISTRY: DimensionDef[] = [
  // ------------------------------------------------------------------
  // price: first_tick_price_cents bucketed by configurable width (¢)
  // ------------------------------------------------------------------
  {
    id: "price",
    label: "First-Tick Price",
    configSchema: {
      key: "width",
      type: "select",
      options: [10, 20, 25, 50],
      default: 20,
    },
    bucket(row, { width = 20 }) {
      if (!row.has_price || row.first_tick_price_cents == null) return null;
      const lo = Math.floor(row.first_tick_price_cents / width) * width;
      const hi = lo + width - 1;
      return `price:${lo}:${hi}`;
    },
    bucketLabel(key) {
      const parts = key.split(":");
      return `${parts[1]}–${parts[2]}¢`;
    },
  },

  // ------------------------------------------------------------------
  // leader: is_leader_through_hour[N] — configurable hour window N
  // ------------------------------------------------------------------
  {
    id: "leader",
    label: "Leader before Hour-N",
    timing: "hour",
    configSchema: {
      key: "n",
      type: "select",
      options: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      default: 1,
    },
    bucket(row, { n = 1 }) {
      const idx = asof(n); // data through the end of hour N-1
      if (idx < 0 || !hasLegacyArrays(row)) return null;
      const raw = row.is_leader_through_hour[idx] as boolean | null | undefined;
      if (raw == null) return null; // slot not built (bet_features: no ready closing tick)
      const val = raw ? "true" : "false";
      return `leader:${clampHour(n)}:${val}`;
    },
    bucketLabel(key) {
      const parts = key.split(":");
      const idx = Number(parts[1]);
      const isLeader = parts[2] === "true";
      return `Leader before ${HOUR_LABELS[idx] ?? `H${idx}`}: ${isLeader ? "Yes" : "No"}`;
    },
  },

  // ------------------------------------------------------------------
  // city: the city field verbatim
  // ------------------------------------------------------------------
  {
    id: "city",
    label: "City",
    bucket(row) {
      return `city:${row.city}`;
    },
    bucketLabel(key) {
      const city = key.slice("city:".length);
      return city.replace(/\b\w/g, (c) => c.toUpperCase());
    },
  },

  // ------------------------------------------------------------------
  // method: linear / reciprocal / combined
  // ------------------------------------------------------------------
  {
    id: "method",
    label: "Method",
    bucket(row) {
      return `method:${row.method}`;
    },
    bucketLabel(key) {
      const m = key.slice("method:".length);
      return m.charAt(0).toUpperCase() + m.slice(1);
    },
  },

  // ------------------------------------------------------------------
  // final_rank: rank at end of full day, clamped to 1/2/3/4+
  // ------------------------------------------------------------------
  {
    id: "final_rank",
    label: "Final Rank",
    timing: "end_of_day",
    bucket(row) {
      if (row.final_rank == null) return null;
      return `final_rank:${clampRank(row.final_rank)}`;
    },
    bucketLabel(key) {
      const r = key.slice("final_rank:".length);
      return `Final Rank ${r}`;
    },
  },

  // ------------------------------------------------------------------
  // first_tick_hour: which clock hour the first tick landed in (0-9)
  // ------------------------------------------------------------------
  {
    id: "first_tick_hour",
    label: "First-Tick Hour",
    bucket(row) {
      if (row.first_tick_hour == null) return null;
      const label = HOUR_LABELS[row.first_tick_hour] ?? `H${row.first_tick_hour}`;
      return `ft_hour:${row.first_tick_hour}:${label}`;
    },
    bucketLabel(key) {
      const parts = key.split(":");
      return `First tick @${parts[2] ?? key}`;
    },
  },

  // ------------------------------------------------------------------
  // day_of_week: derived from local_date (UTC Sunday=0..Saturday=6)
  // ------------------------------------------------------------------
  {
    id: "day_of_week",
    label: "Day of Week",
    bucket(row) {
      // Parse date as UTC noon to avoid DST edge cases
      const d = new Date(row.local_date + "T12:00:00Z");
      const dow = d.getUTCDay();
      const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      return `dow:${dow}:${names[dow]}`;
    },
    bucketLabel(key) {
      const parts = key.split(":");
      return parts[2] ?? key;
    },
  },

  // ------------------------------------------------------------------
  // region: derived from city via CITIES config
  // ------------------------------------------------------------------
  {
    id: "region",
    label: "Region",
    bucket(row) {
      const region = cityRegionMap.get(row.city) ?? "unknown";
      return `region:${region}`;
    },
    bucketLabel(key) {
      const r = key.slice("region:".length);
      return r.charAt(0).toUpperCase() + r.slice(1);
    },
  },

  // ------------------------------------------------------------------
  // rank_at_hour: rank_through_hour[N] clamped to 1/2/3/4+, configurable N
  // ------------------------------------------------------------------
  {
    id: "rank_at_hour",
    label: "Rank before Hour-N",
    timing: "hour",
    configSchema: {
      key: "n",
      type: "select",
      options: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      default: 1,
    },
    bucket(row, { n = 1 }) {
      const idx = asof(n); // data through the end of hour N-1
      if (idx < 0 || !hasLegacyArrays(row)) return null;
      // A bracket with zero votes by then has no real rank
      if ((row.tick_count_through_hour[idx] ?? 0) === 0) return null;
      const rank = row.rank_through_hour[idx];
      if (rank == null) return null;
      return `rank_h:${clampHour(n)}:${clampRank(rank)}`;
    },
    bucketLabel(key, { n = 0 }) {
      const parts = key.split(":");
      const idx = Number(parts[1]);
      const r = parts[2];
      return `Rank ${r} before ${HOUR_LABELS[idx] ?? `H${idx}`}`;
    },
  },

  // ------------------------------------------------------------------
  // price_at_hour: first yes_price_cents seen in hour bucket N, 20¢ wide buckets
  // ------------------------------------------------------------------
  {
    id: "price_at_hour",
    label: "Price at Hour-N",
    timing: "hour",
    configSchema: {
      key: "n",
      type: "select",
      options: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      default: 2,
    },
    bucket(row, { n = 2 }) {
      const idx = clampHour(n);
      const price = (row.price_at_hour ?? [])[idx] ?? null;
      if (price == null) return null;
      const width = 20;
      const lo = Math.floor(price / width) * width;
      const hi = lo + width - 1;
      return `pah:${idx}:${lo}:${hi}`;
    },
    bucketLabel(key) {
      const parts = key.split(":");
      const idx = Number(parts[1]);
      return `Price@${HOUR_LABELS[idx] ?? `H${idx}`}: ${parts[2]}–${parts[3]}¢`;
    },
  },

  // ------------------------------------------------------------------
  // lead_margin: normalised (rank1_ticks - rank2_ticks) / total_ticks at hour N
  // Tiered: tight (<15%), moderate (15-40%), decisive (>40%)
  // ------------------------------------------------------------------
  {
    id: "lead_margin",
    label: "Lead Margin before Hour-N",
    timing: "hour",
    configSchema: {
      key: "n",
      type: "select",
      options: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      default: 1,
    },
    bucket(row, { n = 1 }) {
      const idx = asof(n); // data through the end of hour N-1
      if (idx < 0 || !hasLegacyArrays(row)) return null;
      const margin = (row.lead_margin_through_hour ?? [])[idx] ?? null;
      // Exclude rows with no ticks at all before hour N
      if (margin == null || row.tick_count_through_hour[idx] === 0) return null;
      const tier =
        margin < 0.15 ? "tight" :
        margin < 0.40 ? "moderate" :
        "decisive";
      return `lm:${clampHour(n)}:${tier}`;
    },
    bucketLabel(key) {
      const parts = key.split(":");
      const idx = Number(parts[1]);
      const tier = parts[2];
      const label =
        tier === "tight"    ? "Tight (<15%)"       :
        tier === "moderate" ? "Moderate (15–40%)"  :
                              "Decisive (>40%)";
      return `Lead Margin before ${HOUR_LABELS[idx] ?? `H${idx}`}: ${label}`;
    },
  },

  // ------------------------------------------------------------------
  // rank_trend: direction of rank change between hour N-2 and hour N
  // rising = improved rank (lower number), falling = worsened, stable = same
  // Options start at 2 so there's always a prior window to compare against
  // ------------------------------------------------------------------
  {
    id: "rank_trend",
    label: "Rank Trend before Hour-N",
    timing: "hour",
    configSchema: {
      key: "n",
      type: "select",
      options: [3, 4, 5, 6, 7, 8, 9],
      default: 4,
    },
    bucket(row, { n = 4 }) {
      const idx = asof(n);       // end of hour N-1
      const prevIdx = idx - 2;   // end of hour N-3
      if (idx < 0 || prevIdx < 0 || !hasLegacyArrays(row)) return null;
      // Both snapshots need real votes, otherwise the rank is meaningless
      if ((row.tick_count_through_hour[idx] ?? 0) === 0) return null;
      if ((row.tick_count_through_hour[prevIdx] ?? 0) === 0) return null;
      const nowRank = row.rank_through_hour[idx];
      const prevRank = row.rank_through_hour[prevIdx];
      if (nowRank == null || prevRank == null) return null;
      const trend =
        nowRank < prevRank ? "rising"  :
        nowRank > prevRank ? "falling" :
        "stable";
      return `rt:${clampHour(n)}:${trend}`;
    },
    bucketLabel(key) {
      const parts = key.split(":");
      const idx = Number(parts[1]);
      const trend = parts[2];
      const arrow =
        trend === "rising"  ? "↑" :
        trend === "falling" ? "↓" : "→";
      return `Rank Trend before ${HOUR_LABELS[idx] ?? `H${idx}`}: ${arrow} ${trend.charAt(0).toUpperCase() + trend.slice(1)}`;
    },
  },

  // ------------------------------------------------------------------
  // final_tick_count: total ticks for this bracket across the full day
  // Bucketed into sparse/present/strong/dominant
  // ------------------------------------------------------------------
  {
    id: "final_tick_count",
    label: "Final Tick Count",
    timing: "end_of_day",
    bucket(row) {
      const c = row.final_tick_count;
      if (!c) return null;
      const range =
        c <= 3  ? "1–3"  :
        c <= 8  ? "4–8"  :
        c <= 16 ? "9–16" :
        "17+";
      return `ftc:${range}`;
    },
    bucketLabel(key) {
      const range = key.slice("ftc:".length);
      return `Final Ticks: ${range}`;
    },
  },
];

export const DIMENSION_REGISTRY_MAP = new Map(
  DIMENSION_REGISTRY.map((d) => [d.id, d])
);

/**
 * Serializable registry metadata (no functions) — included in every API response
 * so the frontend can build its dimension picker without a separate round-trip.
 */
export function serializeRegistry() {
  return DIMENSION_REGISTRY.map((d) => ({
    id: d.id,
    label: d.label,
    timing: d.timing ?? null,
    configSchema: d.configSchema ?? null,
  }));
}

// ---------------------------------------------------------------------------
// Entry rule — price and edge from the SAME moment as the filters
// ---------------------------------------------------------------------------

export type Entry =
  | { kind: "first_tick" }
  | { kind: "hour"; n: number }
  | { kind: "none" }; // a filter uses end-of-day data: no tradeable entry exists

/**
 * You can only buy at or after the latest moment any filter needs.
 *   - any end-of-day dimension → no entry (edge is not defined)
 *   - any hour-N dimension     → hour max(N)
 *   - otherwise                → first tick of the day
 * The Live Scanner calls this same function, so scan and backtest cannot drift.
 */
export function resolveEntry(dimensions: DimensionSpec[]): Entry {
  let hour = -1;
  for (const spec of dimensions) {
    const def = DIMENSION_REGISTRY_MAP.get(spec.id);
    if (!def?.timing) continue;
    if (def.timing === "end_of_day") return { kind: "none" };
    const key = def.configSchema?.key ?? "n";
    const n = spec.config[key] ?? def.configSchema?.default ?? 0;
    hour = Math.max(hour, clampHour(n));
  }
  return hour >= 0 ? { kind: "hour", n: hour } : { kind: "first_tick" };
}

export function entryLabel(entry: Entry): string {
  if (entry.kind === "hour") return `${HOUR_LABELS[entry.n] ?? `H${entry.n}`} price`;
  if (entry.kind === "first_tick") return "first-tick price";
  return "none (end-of-day filter)";
}

function edgeFor(row: FeatureRow, price: number | null): number | null {
  if (price == null || !row.resolved || row.won == null) return null;
  return row.won ? 100 - price : -price;
}

/** Entry price + edge for one row under the given entry rule. */
export function entryFor(
  row: FeatureRow,
  entry: Entry
): { price: number | null; edge: number | null } {
  let price: number | null = null;
  if (entry.kind === "hour") {
    price = row.price_at_hour?.[entry.n] ?? null;
  } else if (entry.kind === "first_tick") {
    price = row.has_price ? row.first_tick_price_cents : null;
  } else {
    return { price: null, edge: null };
  }
  return { price, edge: edgeFor(row, price) };
}

// ---------------------------------------------------------------------------
// First-prediction filter
// ---------------------------------------------------------------------------
//
// `stats_features` holds one doc per (city, local_date, bracket, method), and each
// doc's first_tick_price_cents is that BRACKET's own first tick. When the model
// changes its mind during the day, the new bracket gets its own "first tick" and
// shows up as a second row for the same city-day.
//
// The intended grain is ONE row per (city, local_date, method): the bracket from the
// city's FIRST prediction of the day. We enforce that here on read, straight from the
// raw tick collections, so no stats_features data has to change.
//
//   - "First" = earliest parsed pacing_time of the city-day (tie → earlier captured_at).
//   - It must land inside the city's first-tick window below. If it doesn't (e.g. the
//     8:30 AM tick was missed and the earliest is 9:00 AM) the city-day is dropped.
//   - combined only counts when the linear (high-temp) and reciprocal first predictions
//     are valid AND land on the same bracket.
//   - The stored bracket is trusted as-is (n8n already rounds weighted_avg).
//
// Applied ONLY when a first-tick dimension is selected (First-Tick Price / First-Tick
// Hour), since those are the dimensions whose meaning depends on "the first prediction".
// Every other dimension (Rank at Hour-N, Leader, etc.) still sees every bracket row,
// exactly as before.
// Flip FIRST_PREDICTION_ONLY to false to turn the filter off entirely.
const FIRST_PREDICTION_ONLY = true;
const FIRST_TICK_DIMENSION_IDS = new Set(["price", "first_tick_hour"]);

const hm = (h: number, m: number): number => h * 60 + m;

/**
 * Per-city window [start, end] (minutes since local midnight) in which the day's
 * first prediction must land. Keys are normalised city names (lowercase, letters
 * only), so "hong kong", "hong-kong" and "Hong_Kong" all resolve to "hongkong".
 */
const FIRST_TICK_WINDOWS: Record<string, [number, number]> = {
  // Asia
  tokyo: [hm(8, 30), hm(8, 30)],
  shenzhen: [hm(9, 0), hm(9, 0)],
  seoul: [hm(8, 30), hm(8, 30)],
  beijing: [hm(8, 30), hm(8, 30)],
  shanghai: [hm(8, 30), hm(8, 30)],
  hongkong: [hm(8, 10), hm(8, 10)],
  singapore: [hm(8, 30), hm(8, 30)],
  // Europe
  london: [hm(8, 20), hm(8, 20)],
  munich: [hm(8, 20), hm(8, 20)],
  milan: [hm(8, 20), hm(8, 20)],
  amsterdam: [hm(8, 25), hm(8, 25)],
  madrid: [hm(8, 30), hm(8, 30)],
  paris: [hm(8, 30), hm(8, 30)],
  // US (first prediction varies 8:15-8:25 AM)
  sanfrancisco: [hm(8, 15), hm(8, 25)],
  seattle: [hm(8, 15), hm(8, 25)],
  losangeles: [hm(8, 15), hm(8, 25)],
  nyc: [hm(8, 15), hm(8, 25)],
  newyork: [hm(8, 15), hm(8, 25)],
  newyorkcity: [hm(8, 15), hm(8, 25)],
  atlanta: [hm(8, 15), hm(8, 25)],
  miami: [hm(8, 15), hm(8, 25)],
};

interface RawTickLite {
  city: string;
  local_date: string;
  bracket: string | null;
  pacing_time: string | null;
  captured_at: string | Date | null;
}

interface FirstPrediction {
  bracket: string;
  minutes: number;
  captured_at: string;
}

function normCityKey(city: string): string {
  return String(city ?? "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

/** "8:30 AM" → minutes since local midnight. Never compare pacing_time as a string. */
function pacingTimeToMinutes(pt: string | null): number | null {
  if (!pt) return null;
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(pt).trim());
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  const meridiem = m[3].toUpperCase();
  if (meridiem === "PM" && hour !== 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  return hour * 60 + minute;
}

function capKey(v: string | Date | null): string {
  if (v == null) return "";
  return typeof v === "string" ? v : v instanceof Date ? v.toISOString() : String(v);
}

async function fetchRawTicks(collectionName: string): Promise<RawTickLite[]> {
  const db = await getDb();
  return (await db
    .collection(collectionName)
    .find(
      {
        bracket: { $ne: null, $exists: true },
        // Exclude only ticks whose missing_models is a non-empty array.
        // Complete backfilled ticks (missing_models: [] or absent) are kept.
        $or: [
          { missing_models: { $exists: false } },
          { missing_models: { $size: 0 } },
        ],
      },
      {
        projection: {
          city: 1,
          local_date: 1,
          bracket: 1,
          pacing_time: 1,
          captured_at: 1,
        },
      }
    )
    .toArray()) as unknown as RawTickLite[];
}

/** Each city-day's earliest tick (by parsed pacing_time) that falls inside the city's window. */
function firstPredictionsInWindow(ticks: RawTickLite[]): Map<string, FirstPrediction> {
  const earliest = new Map<string, FirstPrediction>();
  for (const t of ticks) {
    if (t.bracket == null) continue;
    const bracket = String(t.bracket).trim();
    if (!bracket) continue;
    const minutes = pacingTimeToMinutes(t.pacing_time);
    if (minutes === null) continue;

    const key = `${t.city}|${t.local_date}`;
    const ca = capKey(t.captured_at);
    const cur = earliest.get(key);
    if (
      !cur ||
      minutes < cur.minutes ||
      (minutes === cur.minutes && ca < cur.captured_at)
    ) {
      earliest.set(key, { bracket, minutes, captured_at: ca });
    }
  }

  // The earliest tick of the day must be inside the city's window, else skip the day.
  const valid = new Map<string, FirstPrediction>();
  for (const [key, fp] of earliest) {
    const city = key.slice(0, key.indexOf("|"));
    const win = FIRST_TICK_WINDOWS[normCityKey(city)];
    if (!win) continue; // unknown city
    if (fp.minutes < win[0] || fp.minutes > win[1]) continue; // missed / out of window
    valid.set(key, fp);
  }
  return valid;
}

/**
 * Builds the set of allowed row keys "city|date|method|bracket" — exactly one per
 * valid city-day and method.
 */
async function computeAllowedFirstPredictionKeys(): Promise<Set<string>> {
  const [linearTicks, reciprocalTicks] = await Promise.all([
    fetchRawTicks("high-temp"),
    fetchRawTicks("reciprocal"),
  ]);

  const linear = firstPredictionsInWindow(linearTicks);
  const reciprocal = firstPredictionsInWindow(reciprocalTicks);

  const allowed = new Set<string>();
  for (const [cdKey, fp] of linear) {
    allowed.add(`${cdKey}|linear|${fp.bracket}`);
  }
  for (const [cdKey, fp] of reciprocal) {
    allowed.add(`${cdKey}|reciprocal|${fp.bracket}`);
  }
  // combined: both methods valid AND same bracket
  for (const [cdKey, lf] of linear) {
    const rf = reciprocal.get(cdKey);
    if (rf && rf.bracket === lf.bracket) {
      allowed.add(`${cdKey}|combined|${lf.bracket}`);
    }
  }
  return allowed;
}

// Cached so a stats-page load doesn't rescan the raw tick collections every time.
const FIRST_PRED_TTL_MS = 5 * 60 * 1000;
let firstPredCache: { at: number; allowed: Set<string> } | null = null;
let firstPredInflight: Promise<Set<string>> | null = null;

async function getAllowedFirstPredictionKeys(): Promise<Set<string>> {
  const now = Date.now();
  if (firstPredCache && now - firstPredCache.at < FIRST_PRED_TTL_MS) {
    return firstPredCache.allowed;
  }
  if (!firstPredInflight) {
    firstPredInflight = computeAllowedFirstPredictionKeys()
      .then((allowed) => {
        firstPredCache = { at: Date.now(), allowed };
        return allowed;
      })
      .finally(() => {
        firstPredInflight = null;
      });
  }
  try {
    return await firstPredInflight;
  } catch (err) {
    // Prefer slightly stale data over failing the whole page.
    if (firstPredCache) return firstPredCache.allowed;
    throw err;
  }
}

function rowKey(row: FeatureRow): string {
  return `${row.city}|${row.local_date}|${row.method}|${String(row.bracket).trim()}`;
}

// ---------------------------------------------------------------------------
// Same-bet dedupe
// ---------------------------------------------------------------------------
//
// A real position is city + local_date + bracket. Combined, Linear and Reciprocal
// rows with that key are the SAME bet, so they count once. Different brackets stay
// separate. Representative row: combined > linear > reciprocal (fixed, so stable).
// Pass enabled=false to get raw rows back (one "bet" per row).

const METHOD_PRIORITY: Record<string, number> = { combined: 0, linear: 1, reciprocal: 2 };
const methodPriority = (m: string): number => METHOD_PRIORITY[m] ?? 99;

export function betKey(
  row: Pick<FeatureRow, "city" | "local_date" | "bracket">
): string {
  return `${row.city}|${row.local_date}|${String(row.bracket).trim()}`;
}

export function dedupeBets<T>(
  items: T[],
  getRow: (item: T) => Pick<FeatureRow, "city" | "local_date" | "bracket" | "method">,
  enabled = true
): Array<{ item: T; methods: string[]; dup_count: number }> {
  if (!enabled) {
    return items.map((item) => ({ item, methods: [getRow(item).method], dup_count: 1 }));
  }
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = betKey(getRow(item));
    const g = groups.get(k);
    if (g) g.push(item);
    else groups.set(k, [item]);
  }
  const out: Array<{ item: T; methods: string[]; dup_count: number }> = [];
  for (const g of groups.values()) {
    g.sort((a, b) => methodPriority(getRow(a).method) - methodPriority(getRow(b).method));
    out.push({
      item: g[0],
      methods: [...new Set(g.map((x) => getRow(x).method))],
      dup_count: g.length,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Aggregator
// ---------------------------------------------------------------------------

/** Builds the shared Mongo match object from StatsFilters — used by both
 * `aggregate()` and `getRowsForBucket()` so the two can never drift apart. */
function buildMongoMatch(filters: StatsFilters): Record<string, unknown> {
  const match: Record<string, unknown> = {};

  if (filters.cities?.length) {
    match.city = { $in: filters.cities };
  } else if (filters.regions?.length) {
    const citiesInRegions = CITIES.filter((c) =>
      filters.regions!.includes(c.region)
    ).map((c) => c.city);
    if (citiesInRegions.length) match.city = { $in: citiesInRegions };
  }

  if (filters.dateFrom || filters.dateTo) {
    const dateFilter: Record<string, string> = {};
    if (filters.dateFrom) dateFilter.$gte = filters.dateFrom;
    if (filters.dateTo) dateFilter.$lte = filters.dateTo;
    match.local_date = dateFilter;
  }

  if (filters.methods?.length) {
    match.method = { $in: filters.methods };
  }

  if (filters.resolvedOnly) {
    match.resolved = true;
  }

  return match;
}

/**
 * Loads the candidate `stats_features` rows for a filter set. When a first-tick
 * dimension is selected, keeps only the first-prediction row of each city-day/method.
 * Shared by `aggregate()` and `getRowsForBucket()` so the table and the drill-down
 * always see the same rows.
 */
async function loadFeatureRows(
  match: Record<string, unknown>,
  dimensions: DimensionSpec[]
): Promise<FeatureRow[]> {
  const db = await getDb();
  const col = db.collection<FeatureRow>("stats_features");
  const rows = (await col.find(match).toArray()) as unknown as FeatureRow[];
  if (!FIRST_PREDICTION_ONLY) return rows;
  if (!dimensions.some((d) => FIRST_TICK_DIMENSION_IDS.has(d.id))) return rows;

  const allowed = await getAllowedFirstPredictionKeys();
  return rows.filter((r) => allowed.has(rowKey(r)));
}

export async function aggregate(
  filters: StatsFilters,
  dimensions: DimensionSpec[]
): Promise<{
  buckets: BucketResult[];
  totalRows: number;
  computedAt: Date | null;
}> {
  if (dimensions.length === 0) return aggregateLanding(filters);
  if (statsSource() === "bet_features") return aggregateFromBets(filters, dimensions);
  const db = await getDb();
  const col = db.collection<FeatureRow>("stats_features");

  const match = buildMongoMatch(filters);

  const rows = await loadFeatureRows(match, dimensions);
  const totalRows = rows.length;

  // Latest computed_at across all docs in this collection (not filter-scoped)
  const latestDoc = await col.findOne(
    {},
    { sort: { computed_at: -1 }, projection: { computed_at: 1 } }
  );
  const computedAt = (latestDoc as unknown as { computed_at?: Date } | null)
    ?.computed_at ?? null;

  if (dimensions.length === 0 || rows.length === 0) {
    return { buckets: [], totalRows, computedAt };
  }

  // Resolve all dimension defs up front
  const dimDefs = dimensions.map((spec) => {
    const def = DIMENSION_REGISTRY_MAP.get(spec.id);
    if (!def) throw new Error(`Unknown dimension: "${spec.id}"`);
    return { def, config: spec.config };
  });

  const entry = resolveEntry(dimensions);
  const dedupe = filters.dedupe !== false;

  // Group rows into buckets. Each row keeps its entry-aligned edge.
  type Item = { row: FeatureRow; edge: number | null };
  const bucketMap = new Map<string, Item[]>();

  for (const row of rows) {
    const parts: string[] = [];
    let exclude = false;
    for (const { def, config } of dimDefs) {
      const b = def.bucket(row, config);
      if (b === null) {
        exclude = true;
        break;
      }
      parts.push(b);
    }
    if (exclude) continue;

    // Entry price + edge come from the SAME moment as the filters (see resolveEntry).
    // A row with no entry price could not have been bought, so it is skipped:
    // Count, Win Rate and Avg Edge all use the same rows.
    const { price: entryPrice, edge: entryEdge } = entryFor(row, entry);
    if (entry.kind !== "none" && entryPrice == null) continue;

    const key = parts.join("|");
    let list = bucketMap.get(key);
    if (!list) {
      list = [];
      bucketMap.set(key, list);
    }
    list.push({ row, edge: entryEdge });
  }

  // Dedupe INSIDE each bucket, then compute stats from the unique bets only.
  const minCount = filters.minCount ?? 0;
  const buckets: BucketResult[] = [];

  for (const [key, items] of bucketMap) {
    const unique = dedupeBets(items, (it) => it.row, dedupe);
    if (unique.length < minCount) continue; // minCount now means unique bets

    let wins = 0;
    let resolved = 0;
    let edgeSum = 0;
    let edgeCount = 0;
    for (const { item } of unique) {
      if (item.row.resolved) {
        resolved++;
        if (item.row.won) wins++;
      }
      if (item.edge !== null) {
        edgeSum += item.edge;
        edgeCount++;
      }
    }

    const parts = key.split("|");
    const labelParts = parts.map((p, i) =>
      dimDefs[i].def.bucketLabel(p, dimDefs[i].config)
    );
    buckets.push({
      key,
      label: labelParts.join(" × "),
      count: unique.length,
      raw_count: items.length,
      resolved,
      win_rate: resolved > 0 ? wins / resolved : null,
      avg_edge_cents: edgeCount > 0 ? edgeSum / edgeCount : null,
    });
  }

  // Default sort: avg_edge_cents descending (nulls last), then win_rate descending
  buckets.sort((a, b) => {
    if (a.avg_edge_cents !== null && b.avg_edge_cents !== null) {
      return b.avg_edge_cents - a.avg_edge_cents;
    }
    if (a.avg_edge_cents !== null) return -1;
    if (b.avg_edge_cents !== null) return 1;
    if (a.win_rate !== null && b.win_rate !== null) return b.win_rate - a.win_rate;
    return 0;
  });

  return { buckets, totalRows, computedAt };
}

// ---------------------------------------------------------------------------
// Drill-down — raw rows behind a single bucket
// ---------------------------------------------------------------------------

/**
 * Given the same filters + dimensions used to build a bucket, plus that
 * bucket's composite `key` (pipe-separated, one part per dimension, in the
 * same order as `dimensions`), returns every raw `stats_features` doc that
 * was folded into it. Runs each candidate row through the exact same
 * `bucket()` functions the aggregator used, so the drill-down can never
 * drift from what the table counted.
 */
export async function getRowsForBucket(
  filters: StatsFilters,
  dimensions: DimensionSpec[],
  bucketKey: string
): Promise<{ rows: DrillRow[]; bucketLabel: string }> {
  if (dimensions.length === 0) {
    throw new Error("No dimensions specified");
  }

  const targetParts = bucketKey.split("|");
  if (targetParts.length !== dimensions.length) {
    throw new Error(
      `bucketKey has ${targetParts.length} part(s) but ${dimensions.length} dimension(s) specified`
    );
  }

  if (statsSource() === "bet_features") {
    return getRowsForBucketFromBets(filters, dimensions, targetParts);
  }

  const db = await getDb();
  const col = db.collection<FeatureRow>("stats_features");

  const match = buildMongoMatch(filters);
  const rows = await loadFeatureRows(match, dimensions);

  // Resolve all dimension defs up front
  const dimDefs = dimensions.map((spec) => {
    const def = DIMENSION_REGISTRY_MAP.get(spec.id);
    if (!def) throw new Error(`Unknown dimension: "${spec.id}"`);
    return { def, config: spec.config };
  });

  const entry = resolveEntry(dimensions);

  // Keep only rows whose composite bucket key matches the target exactly
  const matched: FeatureRow[] = [];
  for (const row of rows) {
    let isMatch = true;
    for (let i = 0; i < dimDefs.length; i++) {
      const part = dimDefs[i].def.bucket(row, dimDefs[i].config);
      if (part !== targetParts[i]) {
        isMatch = false;
        break;
      }
    }
    // Same rule as aggregate(): no entry price = not tradeable = not in the bucket
    if (isMatch && (entry.kind === "none" || entryFor(row, entry).price != null)) {
      matched.push(row);
    }
  }

  const dedupe = filters.dedupe !== false;
  const unique = dedupeBets(matched, (r) => r, dedupe);

  // Resolve winning_bracket per (city, local_date, method) with a single
  // secondary query rather than one lookup per row.
  // NOTE: this deliberately queries stats_features directly (NOT through the
  // first-prediction filter): the winning bracket's doc is usually a different
  // bracket than the first-predicted one, and we still need it for the
  // "Winning Bracket" column on losing days.
  const cities = new Set<string>();
  const dates = new Set<string>();
  const methods = new Set<FeatureRow["method"]>();
  for (const row of matched) {
    cities.add(row.city);
    dates.add(row.local_date);
    methods.add(row.method);
  }

  const winnerMap = new Map<string, string>();
  if (matched.length > 0) {
    const winnerDocs = (await col
      .find(
        {
          city: { $in: [...cities] },
          local_date: { $in: [...dates] },
          method: { $in: [...methods] },
          won: true,
        },
        {
          projection: { city: 1, local_date: 1, method: 1, bracket: 1 },
        }
      )
      .toArray()) as unknown as Pick<
      FeatureRow,
      "city" | "local_date" | "method" | "bracket"
    >[];

    for (const doc of winnerDocs) {
      winnerMap.set(`${doc.city}|${doc.local_date}|${doc.method}`, doc.bracket);
    }
  }

  const entryText = entryLabel(entry);
  const drillRows: DrillRow[] = unique.map(({ item: row, methods, dup_count }) => {
    const { price, edge } = entryFor(row, entry);
    // The winning bracket is the same real outcome for every method, so try each one.
    const winning_bracket =
      methods
        .map((m) => winnerMap.get(`${row.city}|${row.local_date}|${m}`))
        .find((w) => w != null) ?? null;
    return {
      // `row` is the representative kept by dedupeBets, so this is that bet's city.
      city: row.city,
      local_date: row.local_date,
      bracket: row.bracket,
      method: row.method,
      first_tick_price_cents: row.first_tick_price_cents,
      entry_price_cents: price,
      entry_label: entryText,
      won: row.won,
      edge_cents: edge,
      final_rank: row.final_rank,
      resolved: row.resolved,
      winning_bracket,
      methods,
      dup_count,
    };
  });

  // Most recent first
  drillRows.sort((a, b) => {
    if (a.local_date !== b.local_date) {
      return a.local_date < b.local_date ? 1 : -1;
    }
    return a.bracket.localeCompare(b.bracket);
  });

  const bucketLabel = dimDefs
    .map((d, i) => d.def.bucketLabel(targetParts[i], d.config))
    .join(" × ");

  return { rows: drillRows, bucketLabel };
}

// ---------------------------------------------------------------------------
// bet_features source: ONE table for the Stats page, the drill-down and the live scan
// ---------------------------------------------------------------------------
//
// bet_features is built by pipeline/build_bet_features.py. combo_search_fast.py reads
// the same table. This section scores it with the same rules as that script (R1 to R14):
//   - The decision slot is the highest slot a filter reads. As-of filters (rank, leader,
//     lead margin, rank trend) read slot N-1. Price at hour N reads slot N.
//   - Entry price is close_price_cents[decision slot]. It is NOT the first tick of hour N.
//   - A bet needs gate_open[decision slot] (the worker would have a ready closing tick).
//   - Count the distinct brackets that match in one city-day. More than 3 drops the whole
//     city-day. Count BEFORE the gate and price checks.
//   - One bet per city + date + bracket. Dedupe runs AFTER the cap, gate and price checks.
//   - First-Tick Hour and First-Tick Price keep only brackets whose first tick is at or
//     before the decision slot (R7). There is no first-prediction window here.
// Switches (env): STATS_SOURCE=bet_features for the page, drill-down and backtest.
//                 LIVE_SOURCE=bet_features for the live scan and the worker.

export const BRACKET_CAP = 3;

export function statsSource(): "stats_features" | "bet_features" {
  return process.env.STATS_SOURCE === "bet_features" ? "bet_features" : "stats_features";
}

/** "legacy" rebuilds the day from raw ticks (old way). "bet_features" reads the table. */
export function liveSource(): "legacy" | "bet_features" {
  return process.env.LIVE_SOURCE === "bet_features" ? "bet_features" : "legacy";
}

interface BetFeatureDoc {
  city: string;
  local_date: string;
  bracket: string;
  method: FeatureRow["method"];
  first_tick_price_cents: number | null;
  first_tick_hour: number | null;
  has_price: boolean;
  final_tick_count: number | null;
  final_rank: number | null;
  resolved: boolean;
  won: boolean | null;
  first_tick_gate_open?: boolean;
  close_price_cents?: (number | null)[];
  hour_first_price_cents?: (number | null)[];
  rank?: (number | null)[];
  is_leader?: (boolean | null)[];
  lead_margin?: (number | null)[];
  tick_count?: (number | null)[];
  gate_open?: (boolean | null)[];
  computed_at?: string;
}

function slots<T>(v: (T | null)[] | undefined | null): (T | null)[] {
  const out: (T | null)[] = new Array(10).fill(null);
  if (Array.isArray(v)) {
    for (let i = 0; i < 10 && i < v.length; i++) out[i] = v[i] ?? null;
  }
  return out;
}

/**
 * Shapes a bet_features doc like a legacy FeatureRow, so the registry bucket() functions
 * read it with no change. A slot with no ready closing tick stays null, and bucket()
 * returns null for it.
 */
export function betDocToRow(d: BetFeatureDoc): FeatureRow {
  return {
    city: d.city,
    local_date: String(d.local_date),
    bracket: String(d.bracket),
    method: d.method,
    first_tick_price_cents: d.first_tick_price_cents ?? null,
    first_tick_hour: d.first_tick_hour ?? null,
    has_price: !!d.has_price,
    tick_count_through_hour: slots<number>(d.tick_count).map((v) => v ?? 0),
    rank_through_hour: slots<number>(d.rank),
    is_leader_through_hour: slots<boolean>(d.is_leader) as unknown as boolean[],
    price_at_hour: slots<number>(d.hour_first_price_cents),
    lead_margin_through_hour: slots<number>(d.lead_margin) as unknown as number[],
    final_tick_count: d.final_tick_count ?? 0,
    final_rank: d.final_rank ?? null,
    // Same test as the script: resolved AND won is not null.
    resolved: !!d.resolved && d.won != null,
    won: d.won ?? null,
    edge_cents: null,
    computed_at: d.computed_at ? new Date(d.computed_at) : new Date(0),
    close_price_cents: slots<number>(d.close_price_cents),
    gate_open: slots<boolean>(d.gate_open),
    first_tick_gate_open: !!d.first_tick_gate_open,
  };
}

const ASOF_DIMENSION_IDS = new Set(["leader", "rank_at_hour", "lead_margin", "rank_trend"]);

export type DecisionSlot =
  | { kind: "slot"; slot: number } // buy at the closing tick of this slot (0 = 8AM ... 9 = 5PM)
  | { kind: "first_tick" } // no hour filter: entry is the first tick (not bot-tradable)
  | { kind: "none" }; // an end-of-day filter: no entry exists

/** R5: the highest slot any filter reads. */
export function decisionSlot(dimensions: DimensionSpec[]): DecisionSlot {
  let slot = -1;
  for (const spec of dimensions) {
    const def = DIMENSION_REGISTRY_MAP.get(spec.id);
    if (!def?.timing) continue;
    if (def.timing === "end_of_day") return { kind: "none" };
    const key = def.configSchema?.key ?? "n";
    const n = clampHour(spec.config[key] ?? def.configSchema?.default ?? 0);
    slot = Math.max(slot, ASOF_DIMENSION_IDS.has(spec.id) ? n - 1 : n);
  }
  return slot >= 0 ? { kind: "slot", slot } : { kind: "first_tick" };
}

/** R10: drop every city-day that has more than BRACKET_CAP distinct matched brackets. */
function dropBroadCityDays(rows: FeatureRow[]): FeatureRow[] {
  const brackets = new Map<string, Set<string>>();
  for (const r of rows) {
    const k = `${r.city}|${r.local_date}`;
    let s = brackets.get(k);
    if (!s) {
      s = new Set<string>();
      brackets.set(k, s);
    }
    s.add(String(r.bracket).trim());
  }
  return rows.filter((r) => (brackets.get(`${r.city}|${r.local_date}`)?.size ?? 0) <= BRACKET_CAP);
}

export interface ScoredBet {
  row: FeatureRow;
  price: number | null;
  edge: number | null;
  methods: string[];
  dup_count: number;
}

function usable(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * R7, R10, R8, R9, R11 and R12 for ONE bucket. `matched` holds the rows whose
 * dimensions all matched. requireResolved=false is for the live path (no result yet).
 */
export function scoreMatchedRows(
  matched: FeatureRow[],
  dimensions: DimensionSpec[],
  opts: { requireResolved: boolean; dedupe?: boolean }
): ScoredBet[] {
  const d = decisionSlot(dimensions);
  const dedupe = opts.dedupe !== false;
  let rows = matched;

  // R7
  if (d.kind === "slot" && dimensions.some((x) => FIRST_TICK_DIMENSION_IDS.has(x.id))) {
    const last = d.slot;
    rows = rows.filter(
      (r) => r.first_tick_hour != null && r.first_tick_hour >= 0 && r.first_tick_hour <= last
    );
  }

  if (d.kind === "none") {
    return dedupeBets(rows, (r) => r, dedupe).map(({ item, methods, dup_count }) => ({
      row: item,
      price: null,
      edge: null,
      methods,
      dup_count,
    }));
  }

  // R10
  rows = dropBroadCityDays(rows);

  // R9, R6, R8
  const ok: Array<{ row: FeatureRow; price: number }> = [];
  for (const r of rows) {
    if (opts.requireResolved && !(r.resolved && r.won != null)) continue;
    const price =
      d.kind === "slot"
        ? usable(r.close_price_cents?.[d.slot])
        : r.has_price
          ? usable(r.first_tick_price_cents)
          : null;
    if (price == null) continue;
    const gate = d.kind === "slot" ? r.gate_open?.[d.slot] === true : r.first_tick_gate_open === true;
    if (!gate) continue;
    ok.push({ row: r, price });
  }

  // R11, R12
  return dedupeBets(ok, (x) => x.row, dedupe).map(({ item, methods, dup_count }) => ({
    row: item.row,
    price: item.price,
    edge:
      item.row.resolved && item.row.won != null
        ? item.row.won
          ? 100 - item.price
          : -item.price
        : null,
    methods,
    dup_count,
  }));
}

/** Rows whose bucket key matches `keys` on every dimension (same order as `dimensions`). */
export function rowsMatching(
  rows: FeatureRow[],
  dimensions: DimensionSpec[],
  keys: string[]
): FeatureRow[] {
  const defs = dimensions.map((spec) => {
    const def = DIMENSION_REGISTRY_MAP.get(spec.id);
    if (!def) throw new Error(`Unknown dimension: "${spec.id}"`);
    return { def, config: spec.config };
  });
  return rows.filter((row) => defs.every(({ def, config }, i) => def.bucket(row, config) === keys[i]));
}

/** City-day clustered standard error of the mean edge. Same formula as combo_search_fast.py. */
function clusterStats(bets: ScoredBet[]): { cityDays: number; se: number | null; t: number | null } {
  const edged = bets.filter((b) => b.edge !== null);
  const n = edged.length;
  if (n === 0) return { cityDays: 0, se: null, t: null };
  let total = 0;
  for (const b of edged) total += b.edge as number;
  const mean = total / n;
  const days = new Map<string, { sum: number; count: number }>();
  for (const b of edged) {
    const k = `${b.row.city}|${b.row.local_date}`;
    const cur = days.get(k);
    if (cur) {
      cur.sum += b.edge as number;
      cur.count += 1;
    } else {
      days.set(k, { sum: b.edge as number, count: 1 });
    }
  }
  const g = days.size;
  if (g < 2) return { cityDays: g, se: null, t: null };
  let ss = 0;
  for (const { sum, count } of days.values()) {
    const resid = sum - mean * count;
    ss += resid * resid;
  }
  const se = Math.sqrt((ss * g) / (g - 1)) / n;
  return { cityDays: g, se, t: se > 0 ? mean / se : null };
}

/** Same filters as buildMongoMatch, but resolved is NOT filtered here: R9 runs after the cap. */
function buildBetMatch(filters: StatsFilters): Record<string, unknown> {
  const match = buildMongoMatch(filters);
  delete match.resolved;
  return match;
}

const BET_FIELDS = [
  "city", "local_date", "bracket", "method", "first_tick_price_cents",
  "first_tick_hour", "has_price", "final_tick_count", "final_rank",
  "resolved", "won", "first_tick_gate_open", "close_price_cents",
  "hour_first_price_cents", "rank", "is_leader", "lead_margin",
  "tick_count", "gate_open", "computed_at",
] as const;

const BET_PROJECTION: Record<string, 0 | 1> = { _id: 0 };
for (const f of BET_FIELDS) BET_PROJECTION[f] = 1;

const BET_CACHE_TTL_MS = 5 * 60 * 1000;
const BET_CACHE_MAX = 3;
const betRowCache = new Map<string, { at: number; rows: FeatureRow[] }>();
const betRowInflight = new Map<string, Promise<FeatureRow[]>>();

/** Loads bet_features rows once per filter set. Dimensions are not part of the key. */
async function loadBetRows(filters: StatsFilters): Promise<FeatureRow[]> {
  const match = buildBetMatch(filters);
  const key = JSON.stringify(match);
  const hit = betRowCache.get(key);
  if (hit && Date.now() - hit.at < BET_CACHE_TTL_MS) return hit.rows;

  let pending = betRowInflight.get(key);
  if (!pending) {
    pending = (async () => {
      const db = await getDb();
      const col = db.collection<BetFeatureDoc>("bet_features");
      const rows: FeatureRow[] = [];
      const cursor = col.find(match, { projection: BET_PROJECTION }).batchSize(5000);
      for await (const doc of cursor) rows.push(betDocToRow(doc));
      betRowCache.delete(key);
      betRowCache.set(key, { at: Date.now(), rows });
      while (betRowCache.size > BET_CACHE_MAX) {
        const oldest = betRowCache.keys().next().value;
        if (oldest === undefined) break;
        betRowCache.delete(oldest);
      }
      return rows;
    })().finally(() => betRowInflight.delete(key));
    betRowInflight.set(key, pending);
  }
  try {
    return await pending;
  } catch (err) {
    if (hit) return hit.rows; // stale data is better than a failed page
    throw err;
  }
}

let betComputedAtCache: { at: number; value: Date | null } | null = null;

async function latestBetComputedAt(): Promise<Date | null> {
  if (betComputedAtCache && Date.now() - betComputedAtCache.at < 60_000) {
    return betComputedAtCache.value;
  }
  const db = await getDb();
  const latest = (await db
    .collection<BetFeatureDoc>("bet_features")
    .findOne({}, { sort: { computed_at: -1 }, projection: { computed_at: 1 } })) as unknown as
    | { computed_at?: string }
    | null;
  const value = latest?.computed_at ? new Date(latest.computed_at) : null;
  betComputedAtCache = { at: Date.now(), value };
  return value;
}

/** No dimension selected: count only. Never load the rows. */
async function aggregateLanding(
  filters: StatsFilters
): Promise<{ buckets: BucketResult[]; totalRows: number; computedAt: Date | null }> {
  const db = await getDb();
  if (statsSource() === "bet_features") {
    const match = buildBetMatch(filters);
    const col = db.collection<BetFeatureDoc>("bet_features");
    const [totalRows, computedAt] = await Promise.all([
      Object.keys(match).length === 0 ? col.estimatedDocumentCount() : col.countDocuments(match),
      latestBetComputedAt(),
    ]);
    return { buckets: [], totalRows, computedAt };
  }
  const match = buildMongoMatch(filters);
  const col = db.collection<FeatureRow>("stats_features");
  const [totalRows, latestDoc] = await Promise.all([
    Object.keys(match).length === 0 ? col.estimatedDocumentCount() : col.countDocuments(match),
    col.findOne({}, { sort: { computed_at: -1 }, projection: { computed_at: 1 } }),
  ]);
  const computedAt =
    (latestDoc as unknown as { computed_at?: Date } | null)?.computed_at ?? null;
  return { buckets: [], totalRows, computedAt };
}

async function aggregateFromBets(
  filters: StatsFilters,
  dimensions: DimensionSpec[]
): Promise<{ buckets: BucketResult[]; totalRows: number; computedAt: Date | null }> {
  const rows = await loadBetRows(filters);
  const totalRows = rows.length;
  const computedAt = await latestBetComputedAt();

  if (dimensions.length === 0 || rows.length === 0) {
    return { buckets: [], totalRows, computedAt };
  }

  const dimDefs = dimensions.map((spec) => {
    const def = DIMENSION_REGISTRY_MAP.get(spec.id);
    if (!def) throw new Error(`Unknown dimension: "${spec.id}"`);
    return { def, config: spec.config };
  });

  const groups = new Map<string, FeatureRow[]>();
  for (const row of rows) {
    const parts: string[] = [];
    let exclude = false;
    for (const { def, config } of dimDefs) {
      const b = def.bucket(row, config);
      if (b === null) {
        exclude = true;
        break;
      }
      parts.push(b);
    }
    if (exclude) continue;
    const key = parts.join("|");
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  const minCount = filters.minCount ?? 0;
  const dedupe = filters.dedupe !== false;
  const buckets: BucketResult[] = [];
  for (const [key, matched] of groups) {
    const bets = scoreMatchedRows(matched, dimensions, { requireResolved: true, dedupe });
    if (bets.length < minCount) continue;

    let wins = 0;
    let resolved = 0;
    let edgeSum = 0;
    let edgeCount = 0;
    for (const b of bets) {
      if (b.row.resolved) {
        resolved++;
        if (b.row.won) wins++;
      }
      if (b.edge !== null) {
        edgeSum += b.edge;
        edgeCount++;
      }
    }
    const avg = edgeCount > 0 ? edgeSum / edgeCount : null;
    const cs = clusterStats(bets);
    const parts = key.split("|");
    buckets.push({
      key,
      label: parts.map((p, i) => dimDefs[i].def.bucketLabel(p, dimDefs[i].config)).join(" × "),
      count: bets.length,
      raw_count: bets.reduce((a, b) => a + b.dup_count, 0),
      resolved,
      win_rate: resolved > 0 ? wins / resolved : null,
      avg_edge_cents: avg,
      city_days: cs.cityDays,
      se_cents: cs.se,
      t: cs.t,
      edge_lower_cents: avg !== null && cs.se !== null ? avg - 2 * cs.se : null,
    });
  }

  buckets.sort((a, b) => {
    if (a.avg_edge_cents !== null && b.avg_edge_cents !== null) {
      return b.avg_edge_cents - a.avg_edge_cents;
    }
    if (a.avg_edge_cents !== null) return -1;
    if (b.avg_edge_cents !== null) return 1;
    if (a.win_rate !== null && b.win_rate !== null) return b.win_rate - a.win_rate;
    return 0;
  });

  return { buckets, totalRows, computedAt };
}

async function getRowsForBucketFromBets(
  filters: StatsFilters,
  dimensions: DimensionSpec[],
  targetParts: string[]
): Promise<{ rows: DrillRow[]; bucketLabel: string }> {
  const db = await getDb();
  const col = db.collection<BetFeatureDoc>("bet_features");
  const bets = scoreMatchedRows(
    rowsMatching(await loadBetRows(filters), dimensions, targetParts),
    dimensions,
    { requireResolved: true, dedupe: filters.dedupe !== false }
  );

  const d = decisionSlot(dimensions);
  const entryText =
    d.kind === "slot"
      ? `${HOUR_LABELS[d.slot] ?? `H${d.slot}`} close`
      : d.kind === "first_tick"
        ? "first-tick price"
        : "none (end-of-day filter)";

  // Winning bracket per (city, date, method). One query for all bets.
  const winnerMap = new Map<string, string>();
  if (bets.length > 0) {
    const cities = new Set<string>();
    const dates = new Set<string>();
    const methods = new Set<string>();
    for (const b of bets) {
      cities.add(b.row.city);
      dates.add(b.row.local_date);
      for (const m of b.methods) methods.add(m);
    }
    const winnerDocs = (await col
      .find(
        {
          city: { $in: [...cities] },
          local_date: { $in: [...dates] },
          method: { $in: [...methods] as FeatureRow["method"][] },
          won: true,
        },
        { projection: { city: 1, local_date: 1, method: 1, bracket: 1 } }
      )
      .toArray()) as unknown as Pick<FeatureRow, "city" | "local_date" | "method" | "bracket">[];
    for (const doc of winnerDocs) {
      winnerMap.set(`${doc.city}|${doc.local_date}|${doc.method}`, doc.bracket);
    }
  }

  const drillRows: DrillRow[] = bets.map(({ row, price, edge, methods, dup_count }) => ({
    city: row.city,
    local_date: row.local_date,
    bracket: row.bracket,
    method: row.method,
    first_tick_price_cents: row.first_tick_price_cents,
    entry_price_cents: price,
    entry_label: entryText,
    won: row.won,
    edge_cents: edge,
    final_rank: row.final_rank,
    resolved: row.resolved,
    winning_bracket:
      methods
        .map((m) => winnerMap.get(`${row.city}|${row.local_date}|${m}`))
        .find((w) => w != null) ?? null,
    methods,
    dup_count,
  }));

  drillRows.sort((a, b) => {
    if (a.local_date !== b.local_date) return a.local_date < b.local_date ? 1 : -1;
    return a.bracket.localeCompare(b.bracket);
  });

  const bucketLabel = dimensions
    .map((spec, i) => {
      const def = DIMENSION_REGISTRY_MAP.get(spec.id);
      if (!def) throw new Error(`Unknown dimension: "${spec.id}"`);
      return def.bucketLabel(targetParts[i], spec.config);
    })
    .join(" × ");
  return { rows: drillRows, bucketLabel };
}

/**
 * Today's (or one day's) bet_features rows for the live path, plus the OLDEST computed_at
 * among them. The builder rewrites every row of the window on each run, so the oldest
 * value is the time of the last full run. null = a row has no usable computed_at.
 */
export async function loadBetRowsForDay(
  city: string,
  localDate: string,
  methods: string[]
): Promise<{ rows: FeatureRow[]; oldestBuiltAtMs: number | null }> {
  const db = await getDb();
  const docs = (await db
    .collection<BetFeatureDoc>("bet_features")
    .find({ city, local_date: localDate, method: { $in: methods as FeatureRow["method"][] } })
    .toArray()) as unknown as BetFeatureDoc[];
  let oldest: number | null = null;
  for (const d of docs) {
    const ms = d.computed_at ? Date.parse(d.computed_at) : NaN;
    if (!Number.isFinite(ms)) return { rows: docs.map(betDocToRow), oldestBuiltAtMs: null };
    if (oldest === null || ms < oldest) oldest = ms;
  }
  return { rows: docs.map(betDocToRow), oldestBuiltAtMs: oldest };
}

/** Every bet ONE rule scores, as combo_search_fast.py scores it. For the parity test and the admin page. */
export async function betsForRule(
  dimensions: DimensionSpec[],
  keys: string[],
  opts: { maxDate?: string; requireResolved?: boolean } = {}
): Promise<ScoredBet[]> {
  const db = await getDb();
  const query: Record<string, unknown> = {};
  if (opts.maxDate) query.local_date = { $lte: opts.maxDate };
  const docs = (await db
    .collection<BetFeatureDoc>("bet_features")
    .find(query)
    .toArray()) as unknown as BetFeatureDoc[];
  return scoreMatchedRows(rowsMatching(docs.map(betDocToRow), dimensions, keys), dimensions, {
    requireResolved: opts.requireResolved !== false,
  });
}
