import { formatMoney } from "@/lib/money";
import { manilaAt, manilaDate, MANILA } from "./clock";

/**
 * Pure formatters for times and money in the daily cycle, Manila time. They live here so cycle code (the numbers reader) does
 * not depend on UI code; `src/ui/cycle/labels.ts` re-exports them under the same names.
 */

/** "10:00 PM", Manila. */
export const clock = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: MANILA, hour: "numeric", minute: "2-digit", hour12: true }).format(d);

/** "Fri, Dec 12", Manila. */
export const dayLabel = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));

/** "Dec 12" for a date string (YYYY-MM-DD). */
export const shortDate = (date: string) => dayLabel(date).replace(/^\w+, /, "");

/** "6:00 PM" today, "yesterday 6:00 PM", or "Dec 10, 6:00 PM". */
export function when(d: Date, today: string): string {
  const day = manilaDate(d);
  if (day === today) return clock(d);
  const y = manilaDate(new Date(manilaAt(today, "12:00").getTime() - 86_400_000));
  if (day === y) return `yesterday ${clock(d)}`;
  return `${shortDate(day)}, ${clock(d)}`;
}

/** "PHP 5,000" for whole amounts, "PHP 5,000.50" otherwise. */
export const amount = (minor: bigint | number | string, currency: string | null) => formatMoney(BigInt(minor), currency ?? "PHP").replace(/\.0+$/, "");

export const perDay = (minor: bigint | number | string, currency: string | null) => `${amount(minor, currency)}/day`;
