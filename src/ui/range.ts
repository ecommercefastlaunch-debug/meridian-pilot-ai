/**
 * Date ranges for reports. Pure (safe in the browser and on the server).
 *   preset: the last N days to today in the ad account's time zone ("1d" is today only, partial);
 *   custom: any From–To dates, written "2026-12-01_2026-12-10" in the same "days" setting the presets
 *           use, so every link and the saved cookie carry it unchanged.
 * A custom range is limited to 92 days and to the last 400 days, and cannot end after today.
 */
export const MAX_LOOKBACK_DAYS = 400;
/** "Max": everything stored, as far back as reports go. */
export const MAX_DAYS = MAX_LOOKBACK_DAYS;
export const PRESETS = [1, 3, 7, 14, 30, 90, MAX_DAYS] as const;
/** The quick choices under the calendar. 14, 30 and 90 days stay valid for old links but are not offered. */
export const QUICK: { days: number; label: string; title: string }[] = [
  { days: 1, label: "1D", title: "Today so far" },
  { days: 3, label: "3D", title: "Last 3 days, today included" },
  { days: 7, label: "7D", title: "Last 7 days, today included" },
  { days: MAX_DAYS, label: "Max", title: `Everything stored, up to the last ${MAX_DAYS} days` },
];
/** "Today", "Last 7 days", "Max" for a preset. */
export function presetLabel(days: number): string {
  return days === 1 ? "Today" : days === MAX_DAYS ? "Max" : `Last ${days} days`;
}
export const MAX_CUSTOM_DAYS = 92;

export type Range = { kind: "preset"; days: number } | { kind: "custom"; since: string; until: string };

const ISO = /^\d{4}-\d{2}-\d{2}$/;
export function isIsoDate(v: string): boolean {
  if (!ISO.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Days from since to until, both included. */
export function spanDays(since: string, until: string): number {
  return Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Why a custom range is refused, or null when it is fine. `today` is the account's local date. */
export function customRangeProblem(since: string, until: string, today: string): string | null {
  if (!isIsoDate(since) || !isIsoDate(until)) return "Pick both dates.";
  if (since > until) return "The start date is after the end date.";
  if (until > today) return "The end date is in the future.";
  if (spanDays(since, until) > MAX_CUSTOM_DAYS) return `Pick ${MAX_CUSTOM_DAYS} days or fewer.`;
  if (since < addDays(today, -MAX_LOOKBACK_DAYS)) return `Pick dates within the last ${MAX_LOOKBACK_DAYS} days.`;
  return null;
}

export function parseRange(v: string | null | undefined, today: string): Range | null {
  if (!v) return null;
  const n = Number(v);
  if ((PRESETS as readonly number[]).includes(n)) return { kind: "preset", days: n };
  const m = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/.exec(v);
  if (m && customRangeProblem(m[1], m[2], today) === null) return { kind: "custom", since: m[1], until: m[2] };
  return null;
}

export function rangeValue(r: Range): string {
  return r.kind === "preset" ? String(r.days) : `${r.since}_${r.until}`;
}

/** The account's local date, from an IANA time zone. */
export function localToday(tz: string | null, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** "Dec 5 – Dec 11", or "Dec 11" for one day; with years when the range crosses one ("Nov 16, 2025 – Dec 20, 2026"). */
export function shortRange(since: string, until: string) {
  const years = since.slice(0, 4) !== until.slice(0, 4);
  const f = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(years ? { year: "numeric" } : {}), timeZone: "UTC" });
  return since === until ? f(since) : `${f(since)} – ${f(until)}`;
}
