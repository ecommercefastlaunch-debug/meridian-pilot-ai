import { accountLocalDate } from "@/domain/executor";

export function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Reporting windows are in the ad account's own time zone, matching Meta's day boundaries. */
export function windowFor(tz: string | null, days: 7 | 30) {
  const until = accountLocalDate(tz ?? "UTC");
  return { since: addDays(until, -(days - 1)), until, label: `Last ${days} days to ${until} (${tz ?? "UTC"}, today is partial)` };
}
