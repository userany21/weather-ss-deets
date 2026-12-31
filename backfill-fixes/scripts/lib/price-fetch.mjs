/**
 * scripts/lib/price-fetch.mjs
 * Gamma event structure + historical Yes price from the Data API (v2).
 */
export async function fetchEvent(slug) {
  const url = `https://gamma-api.polymarket.com/events/slug/${encodeURIComponent(slug)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`gamma-api events/slug/${slug}: HTTP ${res.status}`);
  const data = await res.json();
  const event = Array.isArray(data) ? data[0] : data;
  if (!event) throw new Error(`gamma-api: no event for slug "${slug}"`);
  return event;
}

const NO_PRICE = Object.freeze({ yes_price: null, yes_price_cents: null });

/** Body shape: {"data":[{"timestamp":<sec>,"price":<0..1>}],"pagination":{…}} */
export function parsePriceHistory(body, asOfSec, maxAgeSec = 30 * 60) {
  let last = null;
  for (const p of Array.isArray(body?.data) ? body.data : []) {
    const ts = Number(p.timestamp);
    if (!(ts <= asOfSec) || p.price === null || p.price === undefined) continue;
    if (!last || ts > Number(last.timestamp)) last = p;
  }
  if (!last || asOfSec - Number(last.timestamp) > maxAgeSec) return NO_PRICE;
  const price = Number(last.price);
  if (!Number.isFinite(price)) return NO_PRICE;
  return { yes_price: price, yes_price_cents: Math.round(price * 100) };
}

/** Price at or before atMs. Never returns a later price. */
export async function fetchYesPrice(yesTokenId, atMs) {
  const asOf = Math.floor(atMs / 1000);
  const url = `https://data-api.polymarket.com/v2/prices-history` +
              `?token_id=${encodeURIComponent(yesTokenId)}&as_of=${asOf}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`prices-history: HTTP ${res.status}`);
  return parsePriceHistory(await res.json(), asOf);
}
