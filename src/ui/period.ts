import { accountLocalDate } from "@/domain/executor";

export function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Reporting windows are in the ad account's own time zone, matching Meta's day boundaries. */
export function windowFor(tz: string | null, days: number, now?: Date) {
  const until = accountLocalDate(tz ?? "UTC", now);
  return { since: addDays(until, -(days - 1)), until, label: days === 1 ? `Today, ${until} (${tz ?? "UTC"}, partial)` : `Last ${days} days to ${until} (${tz ?? "UTC"}, today is partial)` };
}

/** The equal-length window right before `w`, for prior-period comparisons. */
export function priorWindow(w: { since: string; until: string }, days: number) {
  return { since: addDays(w.since, -days), until: addDays(w.since, -1) };
}

export { shortRange } from "./range";
