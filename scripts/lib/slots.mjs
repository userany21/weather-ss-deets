/**
 * scripts/lib/slots.mjs
 *
 * City roster, first-slot table, and slot-arithmetic helpers for the backfill.
 *
 * Slot grid is derived from unified-poll.js cadence + tickOffsetMinutes.
 * "Current day only" rule: any date other than the city's current local date
 * is rejected.  Earlier completed-day holes are intentionally left alone.
 */

// ── city roster (copied from unified-poll.js) ─────────────────────────────────

export const ALL_CITIES = [
  // America — Fahrenheit, 15-minute cadence
  { slug: 'sanfrancisco', label: 'san francisco', tz: 'America/Los_Angeles', unit: 'F', cadence: 15, offset: 0,  region: 'america' },
  { slug: 'seattle',      label: 'seattle',       tz: 'America/Los_Angeles', unit: 'F', cadence: 15, offset: 0,  region: 'america' },
  { slug: 'losangeles',   label: 'los angeles',   tz: 'America/Los_Angeles', unit: 'F', cadence: 15, offset: 0,  region: 'america' },
  { slug: 'laguardia',    label: 'nyc',           tz: 'America/New_York',    unit: 'F', cadence: 15, offset: 0,  region: 'america' },
  { slug: 'atlanta',      label: 'atlanta',       tz: 'America/New_York',    unit: 'F', cadence: 15, offset: 0,  region: 'america' },
  { slug: 'miami',        label: 'miami',         tz: 'America/New_York',    unit: 'F', cadence: 15, offset: 0,  region: 'america' },
  // Asia — Celsius
  { slug: 'hongkongobs', label: 'hong kong',  tz: 'Asia/Hong_Kong',  unit: 'C', cadence: 10, offset: 9,  region: 'asia' },
  { slug: 'beijing',     label: 'beijing',    tz: 'Asia/Shanghai',   unit: 'C', cadence: 30, offset: 0,  region: 'asia' },
  { slug: 'shanghai',    label: 'shanghai',   tz: 'Asia/Shanghai',   unit: 'C', cadence: 30, offset: 0,  region: 'asia' },
  { slug: 'shenzhen',    label: 'shenzhen',   tz: 'Asia/Shanghai',   unit: 'C', cadence: 60, offset: 0,  region: 'asia' },
  { slug: 'tokyo',       label: 'tokyo',      tz: 'Asia/Tokyo',      unit: 'C', cadence: 30, offset: 0,  region: 'asia' },
  { slug: 'seoul',       label: 'seoul',      tz: 'Asia/Seoul',      unit: 'C', cadence: 30, offset: 0,  region: 'asia' },
  { slug: 'singapore',   label: 'singapore',  tz: 'Asia/Singapore',  unit: 'C', cadence: 30, offset: 0,  region: 'asia' },
  // Europe — Celsius, 30-minute cadence
  { slug: 'london',    label: 'london',    tz: 'Europe/London',    unit: 'C', cadence: 30, offset: 20, region: 'europe' },
  { slug: 'munich',    label: 'munich',    tz: 'Europe/Berlin',    unit: 'C', cadence: 30, offset: 20, region: 'europe' },
  { slug: 'milan',     label: 'milan',     tz: 'Europe/Rome',      unit: 'C', cadence: 30, offset: 20, region: 'europe' },
  { slug: 'amsterdam', label: 'amsterdam', tz: 'Europe/Amsterdam', unit: 'C', cadence: 30, offset: 25, region: 'europe' },
  { slug: 'madrid',    label: 'madrid',    tz: 'Europe/Madrid',    unit: 'C', cadence: 30, offset: 0,  region: 'europe' },
  { slug: 'parislb',   label: 'paris',     tz: 'Europe/Paris',     unit: 'C', cadence: 30, offset: 0,  region: 'europe' },
];

/** Lookup by label (lowercase). */
export function cityInfo(label) {
  return ALL_CITIES.find(c => c.label === label.toLowerCase()) ?? null;
}

// ── first-slot table (from audit) ─────────────────────────────────────────────
// Minute-of-day for the first expected slot per city.
// HK offset 9 → first slot at 8:09 (label "8:10 AM"); Shenzhen first valid prediction 9:00.

const FIRST_SLOT_MOD = {
  'san francisco': 8 * 60 + 15,
  'seattle':       8 * 60 + 15,
  'los angeles':   8 * 60 + 15,
  'nyc':           8 * 60 + 15,
  'atlanta':       8 * 60 + 15,
  'miami':         8 * 60 + 15,
  'hong kong':     8 * 60 +  9,  // poller offset 9; label shows 8:10
  'beijing':       8 * 60 + 30,
  'shanghai':      8 * 60 + 30,
  'shenzhen':      9 * 60 +  0,  // 8:00 is not a valid first prediction
  'tokyo':         8 * 60 + 30,
  'seoul':         8 * 60 + 30,
  'singapore':     8 * 60 + 30,
  'london':        8 * 60 + 20,
  'munich':        8 * 60 + 20,
  'milan':         8 * 60 + 20,
  'amsterdam':     8 * 60 + 25,
  'madrid':        8 * 60 + 30,
  'paris':         8 * 60 + 30,
};

const END_MOD = 18 * 60; // 6 PM exclusive

// ── local-date helpers ────────────────────────────────────────────────────────

/** Returns "YYYY-MM-DD" for the city's current local date. */
export function cityLocalDate(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
}

/**
 * Returns the UTC millisecond timestamp for a given minute-of-day
 * in the city's timezone on a specific local date.
 *
 * Strategy: sample the tz UTC-offset at noon on localDate (noon UTC is
 * always on the same calendar day as noon local for any tz within ±14h),
 * then apply that offset to the target wall-clock time.
 *
 * The old Newton-step approach used `Date.UTC(y,m,d, targetH,targetM)` as
 * a seed — i.e. it treated the local time as if it were UTC.  For east-of-UTC
 * zones (UTC+8, UTC+9) any slot at or after 16:00 HKT / 15:00 JST would
 * land on the wrong calendar day because 16:00 "UTC" = midnight+8h = next
 * local day → Newton corrects by adding +16h → ends up on the next UTC day.
 */
export function localMinToUTC(localDate, minuteOfDay, tz) {
  const [y, mo, d] = localDate.split('-').map(Number);
  const targetH = Math.floor(minuteOfDay / 60);
  const targetM = minuteOfDay % 60;

  // Sample the offset at noon on localDate.
  const noonUTC = Date.UTC(y, mo - 1, d, 12, 0, 0);
  const fmtParts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(noonUTC));
  const p = Object.fromEntries(fmtParts.map(x => [x.type, x.value]));

  // Express the local noon as if it were UTC, then subtract to get the offset.
  // Result is negative for zones east of UTC (UTC+8 → -28 800 000 ms).
  const noonLocalMs = Date.UTC(
    parseInt(p.year), parseInt(p.month) - 1, parseInt(p.day),
    parseInt(p.hour), parseInt(p.minute), 0
  );
  const tzOffsetMs = noonUTC - noonLocalMs;

  // Target UTC = local wall clock treated as UTC + tz offset.
  return Date.UTC(y, mo - 1, d, targetH, targetM, 0) + tzOffsetMs;
}

// ── slot arithmetic ───────────────────────────────────────────────────────────

/**
 * Returns all expected slot starts for a city on a given local date,
 * as { modDay, utcMs, label } objects.
 *
 *   modDay  — minute-of-day (integer, 0-based)
 *   utcMs   — UTC millisecond timestamp of the slot start
 *   label   — human-readable "H:MM AM/PM"
 */
export function expectedSlots(cityLabel, localDate) {
  const city = cityInfo(cityLabel);
  if (!city) throw new Error(`Unknown city: ${cityLabel}`);

  const firstMod = FIRST_SLOT_MOD[cityLabel.toLowerCase()];
  if (firstMod === undefined) throw new Error(`No first-slot entry for: ${cityLabel}`);

  const slots = [];
  for (let mod = firstMod; mod < END_MOD; mod += city.cadence) {
    const h = Math.floor(mod / 60);
    const m = mod % 60;
    slots.push({
      modDay: mod,
      utcMs:  localMinToUTC(localDate, mod, city.tz),
      label:  formatLabel(h, m),
    });
  }
  return slots;
}

/**
 * Returns the last slot whose full window [slotStart, slotStart+cadence) has
 * passed.  Returns null if no slot's window has closed yet (before 6 PM and
 * before the first slot ends).
 */
export function lastCompletedSlot(cityLabel, nowUTCMs, localDate) {
  const city = cityInfo(cityLabel);
  const slots = expectedSlots(cityLabel, localDate);

  let last = null;
  for (const slot of slots) {
    const windowEnd = slot.utcMs + city.cadence * 60_000;
    if (windowEnd <= nowUTCMs) last = slot;
    else break;
  }
  return last;
}

/**
 * Returns the slot (from expectedSlots) that a given pacing_time string fills,
 * or null if none.
 *
 * A pacing_time fills a slot if its minute-of-day falls in [slotStart.modDay, slotStart.modDay + cadence).
 * The pacing_time is treated as a wall-clock label, so we just parse its H:MM AM/PM.
 */
export function slotForTime(cityLabel, pacingTimeStr, localDate) {
  const city = cityInfo(cityLabel);
  if (!city) return null;

  const mod = pacingLabelToMod(pacingTimeStr);
  if (mod === null) return null;

  const slots = expectedSlots(cityLabel, localDate);
  for (const slot of slots) {
    if (mod >= slot.modDay && mod < slot.modDay + city.cadence) return slot;
  }
  return null;
}

// ── label helpers ─────────────────────────────────────────────────────────────

/** "H:MM AM/PM" from hour24 + minute. */
export function formatLabel(hour24, minute) {
  const ampm = hour24 < 12 ? 'AM' : 'PM';
  const h    = hour24 === 0 ? 12 : hour24 > 12 ? hour24 - 12 : hour24;
  return `${h}:${String(minute).padStart(2, '0')} ${ampm}`;
}

/** Parses "H:MM AM/PM" → minute-of-day, or null on failure. */
export function pacingLabelToMod(str) {
  if (!str || typeof str !== 'string') return null;
  const m = str.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ap  = m[3].toUpperCase();
  if (ap === 'PM' && h !== 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return h * 60 + min;
}

/**
 * Checks that localDate matches the city's current local date.
 * Throws a clear error if the caller passed a different date (yesterday etc.)
 */
export function assertCurrentDay(cityLabel, localDate) {
  const city    = cityInfo(cityLabel);
  const current = cityLocalDate(city.tz);
  if (localDate !== current) {
    throw new Error(
      `Backfill only runs on the current local date for each city.\n` +
      `  ${cityLabel}: current=${current}, requested=${localDate}`
    );
  }
}
