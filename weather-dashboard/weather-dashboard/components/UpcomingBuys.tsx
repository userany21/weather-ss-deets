"use client";

import { useState } from "react";
import useSWR from "swr";
import type { Upcoming, UpCard, UpRule } from "@/lib/automation/watchlist";

const ICON = { met: "✓", passing: "●", failing: "○" };
const COLOR = { met: "text-green-400", passing: "text-amber-400", failing: "text-subtext" };

async function load(url: string): Promise<Upcoming | null> {
  const res = await fetch(url, { cache: "no-store" });
  if (res.status === 401 || res.status === 403) return null;
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

function Rule({ r }: { r: UpRule }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs mt-2">
      <span className="text-subtext">{r.method}</span>
      {r.conds.map((c) => (
        <span key={c.label} className={COLOR[c.state]}>
          {ICON[c.state]} {c.label} ({c.state === "met" ? c.now : `now ${c.now}`})
        </span>
      ))}
    </div>
  );
}

function UpcomingCard({ c }: { c: UpCard }) {
  const m = c.minutesLeft;
  const when = m <= 0 ? "window open" : m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)}h ${m % 60}m`;
  return (
    <div className="card">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium"><span className="capitalize">{c.city}</span> · {c.bracket}</h3>
        <span className={`text-xs ${m <= 0 ? "text-green-400" : "text-subtext"}`}>{when}</span>
      </div>
      <div className="text-subtext text-xs">
        Decides {c.decides} local · price {c.priceCents ?? "?"}¢ · rules alive: {c.rules.length}
      </div>
      {c.rules.some((r) => r.match) && <div className="text-green-400 text-xs mt-1">Rule match in bot data</div>}
      {c.stale && <div className="text-amber-400 text-xs mt-1">Bot data is stale</div>}
      {c.rules.slice(0, 2).map((r, i) => <Rule key={i} r={r} />)}
      {c.rules.length > 2 && (
        <details className="mt-2">
          <summary className="text-subtext text-xs cursor-pointer">{c.rules.length - 2} more</summary>
          {c.rules.slice(2).map((r, i) => <Rule key={i} r={r} />)}
        </details>
      )}
    </div>
  );
}

export default function UpcomingBuys() {
  const [all, setAll] = useState(false);
  const { data, error } = useSWR("/api/automation/upcoming", load, { refreshInterval: 60_000, errorRetryCount: 3 });

  if (!data) {
    // A network error here usually means "not signed in", so show nothing.
    return error && !(error instanceof TypeError)
      ? <div className="text-amber-400 text-sm mb-4">Upcoming: {error.message}</div>
      : null;
  }

  return (
    <section className="mb-8">
      <h2 className="font-semibold">Upcoming</h2>
      <p className="text-subtext text-xs mb-3">✓ passed · ● passes now, can change · ○ does not pass now</p>
      {!data.enabled && <p className="text-amber-400 text-sm mb-2">Auto-buy is off.</p>}
      {data.cards.length === 0 && <p className="text-subtext text-sm">No rule is waiting now.</p>}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {(all ? data.cards : data.cards.slice(0, 8)).map((c) => (
          <UpcomingCard key={`${c.city}|${c.bracket}|${c.decides}`} c={c} />
        ))}
      </div>
      {data.cards.length > 8 && (
        <button onClick={() => setAll(!all)} className="text-subtext text-xs underline mt-3">
          {all ? "Show fewer" : `Show all ${data.cards.length}`}
        </button>
      )}
    </section>
  );
}
