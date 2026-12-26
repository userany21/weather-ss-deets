/* eslint-disable */
import { getDb } from "@/lib/mongodb";
import { getLiveFeatures } from "@/lib/live-features";
import { DIMENSION_REGISTRY_MAP as DIMS, HOUR_LABELS as H, decisionSlot, loadBetRowsForDay,
  rowsMatching, scoreMatchedRows, type FeatureRow } from "@/lib/stats-aggregator";
import * as engine from "./engine";
import { parseDimensions } from "./liveBridge";
import { listEnabledRules } from "./store";

const E: any = engine;
const METHODS = ["combined", "linear", "reciprocal"] as const;
type Method = (typeof METHODS)[number];

export type Cond = { label: string; now: string; state: "met" | "passing" | "failing" };
export type UpRule = { method: string; conds: Cond[]; match: boolean };
export type UpCard = { city: string; bracket: string; decides: string; minutesLeft: number;
  priceCents: number | null; stale: boolean; rules: UpRule[] };
export type Upcoming = { enabled: boolean; cards: UpCard[] };

const cents = (v: number | null | undefined) => (v == null ? "none" : `${+v.toFixed(1)}¢`);

function show(id: string, row: FeatureRow, i: number): string {
  if (id === "leader") return row.is_leader_through_hour[i] ? "Yes" : "No";
  if (id === "rank_at_hour") return row.tick_count_through_hour[i] ? `rank ${row.rank_through_hour[i]}` : "no ticks";
  if (id === "lead_margin") {
    const v = row.lead_margin_through_hour?.[i];
    return v == null ? "no data" : `${+(v * 100).toFixed(1)}%`;
  }
  if (id === "price_at_hour") return cents(row.price_at_hour?.[i]);
  if (id === "price") return cents(row.first_tick_price_cents);
  if (id === "first_tick_hour") return H[row.first_tick_hour ?? -1] ?? "none";
  return "?";
}

async function compute(): Promise<Upcoming> {
  const now = new Date();
  const grace = Number(process.env.AUTOMATION_CLOSE_GRACE_MIN) || 20;
  const maxAge = (Number(process.env.AUTOMATION_MAX_BUILD_AGE_MIN) || 10) * 60_000;

  const rules = (await listEnabledRules()).flatMap((r) => {
    try {
      const cls = E.classifyBy(E.parseBy(r.by_param));
      const dims = parseDimensions(r.by_param);
      const keys = r.criteria_key.split("|");
      const d = decisionSlot(dims);
      if (cls.kind !== "closing" || d.kind !== "slot" || keys.length !== dims.length) return [];
      const mi = dims.findIndex((x) => x.id === "method");
      const wanted: string = mi >= 0 ? keys[mi].replace("method:", "") : r.method;
      const one = METHODS.find((m) => m === wanted);
      const methods: Method[] = one ? [one] : wanted === "all" ? [...METHODS] : ["combined"];
      return [{ r, cls, dims, keys, slot: d.slot, methods }];
    } catch {
      return [];
    }
  });

  const db = await getDb();
  const cards: UpCard[] = [];

  for (const city of Object.keys(E.CITY_SCHEDULE)) {
    const lp = E.localParts(now, E.scheduleFor(city).tz);
    const nowMin: number = lp.hour * 60 + lp.minute;
    if (nowMin < 8 * 60) continue;
    const startOf = (s: number): number => (s + E.FIRST_HOUR24) * 60 + E.closingMinute(city);
    const open = rules.filter((x) =>
      (!x.r.cities?.length || x.r.cities.map(E.cityKey).includes(city)) &&
      E.gate({ cls: x.cls, city, now, ticks: [], closeGraceMin: grace }).state !== "expired");
    if (!open.length) continue;

    const bot = new Map<Method, Map<string, FeatureRow>>();
    const raw = new Map<Method, Map<string, FeatureRow>>();
    let stale = false;
    for (const m of Array.from(new Set(open.flatMap((x) => x.methods)))) {
      const b = await loadBetRowsForDay(city, lp.date, [m]);
      if (b.rows.length && (b.oldestBuiltAtMs === null || Date.now() - b.oldestBuiltAtMs > maxAge)) stale = true;
      bot.set(m, new Map(b.rows.map((r) => [r.bracket.trim(), r])));
      const live = await getLiveFeatures({ cities: [city], method: m });
      raw.set(m, new Map(live.filter((r) => r.local_date === lp.date).map((r) => [r.bracket.trim(), r])));
    }

    const price = new Map<string, number>();
    const docs: any[] = (await Promise.all(["high-temp", "reciprocal"].map((n) =>
      db.collection(n).find({ city, local_date: lp.date },
        { projection: { bracket: 1, captured_at: 1, yes_price_cents: 1 } }).toArray()))).flat();
    docs.sort((a, b) => +new Date(a.captured_at) - +new Date(b.captured_at));
    for (const t of docs)
      if (t.bracket && typeof t.yes_price_cents === "number") price.set(String(t.bracket).trim(), t.yes_price_cents);

    const byCard = new Map<string, UpCard>();
    for (const x of open) {
      const botRows = x.methods.flatMap((m) => Array.from(bot.get(m)!.values()));
      const hits = new Set(scoreMatchedRows(rowsMatching(botRows, x.dims, x.keys), x.dims,
        { requireResolved: false }).map((h) => h.row.bracket.trim()));
      const done = new Set<string>();

      for (const m of x.methods) {
        const brackets = Array.from(new Set([...Array.from(bot.get(m)!.keys()), ...Array.from(raw.get(m)!.keys())]));
        for (const bracket of brackets) {
          if (done.has(bracket)) continue;
          const b = bot.get(m)!.get(bracket);
          const w = raw.get(m)!.get(bracket);
          const conds: Cond[] = [];

          const alive = x.dims.every((spec, i) => {
            if (spec.id === "method") return true;
            const def = DIMS.get(spec.id)!;
            const key = x.keys[i];
            const d = decisionSlot([spec]);
            const s = d.kind === "slot" ? d.slot : -1;
            const label = (spec.id === "price" ? "First price " : "") + def.bucketLabel(key, spec.config);
            const known = s < 0 ? !!b
              : nowMin > startOf(s) + grace || (nowMin >= startOf(s) && b?.gate_open?.[s] === true);
            if (known) {
              if (!b || def.bucket(b, spec.config) !== key) return false;
              conds.push({ label, now: show(spec.id, b, s), state: "met" });
              return true;
            }
            let probe = w;
            if (w && spec.id === "price_at_hour" && w.price_at_hour?.[s] == null) {
              const prices = [...(w.price_at_hour ?? [])];
              prices[s] = price.get(bracket) ?? null;
              probe = { ...w, price_at_hour: prices };
            }
            conds.push({ label, now: probe ? show(spec.id, probe, s) : "no data",
              state: probe && def.bucket(probe, spec.config) === key ? "passing" : "failing" });
            return true;
          });

          const needsFirst = x.dims.some((d) => d.id === "price" || d.id === "first_tick_hour");
          if (!alive || (b && needsFirst && !(b.first_tick_hour != null && b.first_tick_hour <= x.slot))) continue;
          done.add(bracket);

          const id = `${x.slot}|${bracket}`;
          let card = byCard.get(id);
          if (!card) {
            const start = startOf(x.slot);
            card = { city, bracket, decides: E.formatLabel(Math.floor(start / 60), start % 60),
              minutesLeft: start - nowMin, priceCents: price.get(bracket) ?? null, stale, rules: [] };
            byCard.set(id, card);
          }
          card.rules.push({ method: m, conds, match: hits.has(bracket) && conds.every((c) => c.state === "met") });
        }
      }
    }
    cards.push(...Array.from(byCard.values()));
  }

  const failing = (r: UpRule) => r.conds.filter((c) => c.state === "failing").length;
  const pending = (r: UpRule) => r.conds.filter((c) => c.state !== "met").length;
  for (const c of cards) c.rules.sort((a, b) => failing(a) - failing(b) || pending(a) - pending(b));
  cards.sort((a, b) => a.minutesLeft - b.minutesLeft || failing(a.rules[0]) - failing(b.rules[0]) ||
    pending(a.rules[0]) - pending(b.rules[0]) || b.rules.length - a.rules.length);

  return { enabled: process.env.AUTOMATION_ENABLED === "true", cards };
}

let cache: { at: number; p: Promise<Upcoming> } | null = null;

export function getUpcoming(): Promise<Upcoming> {
  if (!cache || Date.now() - cache.at > 45_000) {
    const p = compute();
    cache = { at: Date.now(), p };
    p.catch(() => { cache = null; });
  }
  return cache.p;
}
