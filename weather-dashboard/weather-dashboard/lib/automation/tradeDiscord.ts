import type { NewFill } from "./store";

/**
 * Posts one filled trade to the trade-channel webhook.
 * DISCORD_TRADE_WEBHOOK_URL is created inside that channel. Leave it empty to skip.
 * Do not point this at DISCORD_WEBHOOK_URL; n8n turns that channel into weather ticks.
 */

let warnedMissingUrl = false;

export function formatTradeMessage(fill: NewFill): string {
  const lines = [
    `**Bought** ${displayCity(fill.city)} · ${fill.local_date}`,
    fill.bracket,
    `$${fill.spent_usd.toFixed(2)} spent · ${fill.shares.toFixed(2)} shares @ ${formatAvgCents(fill.avg_price)}`,
    `Rule: ${fill.rule_label}`,
  ];
  if (fill.order_id) lines.push(`Order: ${fill.order_id}`);
  return lines.join("\n");
}

/** A fraction at or below 1 is a dollar price. Anything above 1 is already cents. */
function formatAvgCents(avgPrice: number): string {
  const cents = avgPrice <= 1 ? avgPrice * 100 : avgPrice;
  const rounded = Math.round(cents * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : trimZeros(rounded.toFixed(2));
  return `${text}¢`;
}

function trimZeros(value: string): string {
  return value.replace(/0+$/, "").replace(/\.$/, "");
}

function displayCity(city: string): string {
  if (city.toLowerCase() === "nyc") return "NYC";
  return city.replace(/(^|\s)\S/g, (ch) => ch.toUpperCase());
}

export async function postTradeDiscord(fill: NewFill): Promise<void> {
  const url = process.env.DISCORD_TRADE_WEBHOOK_URL?.trim();
  if (!url) {
    if (!warnedMissingUrl) {
      warnedMissingUrl = true;
      console.warn("[automation] DISCORD_TRADE_WEBHOOK_URL is unset; trade alerts skipped");
    }
    return;
  }

  const res = await fetch(`${url}?wait=true`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: formatTradeMessage(fill) }),
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Discord webhook failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { id?: unknown };
  if (!data || !data.id) {
    throw new Error("Discord response missing message id — send not confirmed");
  }
}
