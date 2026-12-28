/**
 * scripts/lib/price-fetch.mjs
 *
 * Historical yes-price lookup via data-api.polymarket.com and event-structure
 * fetch via gamma-api.polymarket.com.
 *
 * For backfill, yes_price comes from the CLOB history at the pacing_time
 * instant — not from gamma outcomePrices (which are live).
 */

// ── gamma event fetch ─────────────────────────────────────────────────────────

/**
 * Fetches the event object for a given slug from gamma-api.
 * Returns the first element if the response is an array.
 */
export async function fetchEvent(slug) {
  const url = `https://gamma-api.polymarket.com/events/slug/${encodeURIComponent(slug)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`gamma-api events/slug/${slug}: HTTP ${res.status}`);
  }
  const data = await res.json();
  const event = Array.isArray(data) ? data[0] : data;
  if (!event) throw new Error(`gamma-api: no event for slug "${slug}"`);
  return event;
}

// ── historical yes-price ──────────────────────────────────────────────────────

/**
 * Returns { yes_price, yes_price_cents } at or before pacingMs (UTC ms).
 * Uses data-api.polymarket.com/v2/prices-history?token_id=...&as_of=...
 *
 * `as_of` is epoch seconds.  The API returns the last price point at or
 * before that instant.  If no point is available, returns nulls.
 *
 * Converts yes_price → yes_price_cents the same way n8n does:
 *   Math.round(price * 100)
 */
export async function fetchYesPrice(yesTokenId, pacingMs) {
  const as_of = Math.floor(pacingMs / 1000);
  const url   = `https://data-api.polymarket.com/v2/prices-history` +
                `?token_id=${encodeURIComponent(yesTokenId)}&as_of=${as_of}`;

  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`prices-history (token ${yesTokenId}): HTTP ${res.status}`);
  }
  const data = await res.json();

  // Response is an array of { t, p } points sorted ascending by time.
  if (!Array.isArray(data) || data.length === 0) {
    return { yes_price: null, yes_price_cents: null };
  }

  // Last element is the latest point at or before `as_of`.
  const last = data[data.length - 1];
  // Field name may be `p` or `price` depending on API version.
  const price = parseFloat(last.p ?? last.price ?? 0);
  if (!Number.isFinite(price)) {
    return { yes_price: null, yes_price_cents: null };
  }
  return {
    yes_price:       price,
    yes_price_cents: Math.round(price * 100),
  };
}

// ── UTC ms ↔ epoch seconds ────────────────────────────────────────────────────

/** Converts a pacing_time label ("H:MM AM/PM") + localDate to UTC ms. */
export function pacingLabelToUTCMs(pacingLabel, localDate, tz) {
  const m = String(pacingLabel).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) throw new Error(`Bad pacing_time label: "${pacingLabel}"`);
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ap  = m[3].toUpperCase();
  if (ap === 'PM' && h !== 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;

  // Build UTC from local parts using the same round-trip trick as slots.mjs.
  const [y, mo, d] = localDate.split('-').map(Number);
  const seed = Date.UTC(y, mo - 1, d, h, min, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(seed));
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  const diff = (h * 60 + min - parseInt(p.hour, 10) * 60 - parseInt(p.minute, 10)) * 60_000;
  return seed + diff;
}
