import { cookies } from "next/headers";
import type { BrandContext } from "./data";
import { priorWindow, shortRange, windowFor } from "./period";
import { localToday, parseRange, rangeValue, spanDays, type Range } from "./range";
export const DAYS_COOKIE = "ap_days";
export const acctCookie = (brandId: string) => `ap_acct_${brandId.replace(/-/g, "")}`;

export type Account = BrandContext["accounts"][number];

export interface Scope {
  /** Number of days in the window (1 for today only). */
  days: number;
  range: Range;
  /** The value written to the "days" URL setting and cookie, e.g. "7" or "2026-12-01_2026-12-10". */
  rangeValue: string;
  /** The one ad account in scope, or null for the read-only portfolio of all the brand's accounts. */
  account: Account | null;
  accountIds: string[];
  /** True when several accounts are shown together: reading only, writes need one account. */
  portfolio: boolean;
  tz: string | null;
  w: { since: string; until: string; label: string };
  prev: { since: string; until: string };
  rangeLabel: string;
  prevLabel: string;
}

/** A saved or linked range, checked against today in UTC (a day of slack either side of any zone). */
export function parseSaved(v: string | undefined | null): string | null {
  return parseRange(v, localToday("Pacific/Kiritimati")) ? v! : null;
}

/**
 * The account and date range a page works on. A query parameter wins (bookmarks, redirects, shared
 * links); otherwise the last choice saved by the top bar; otherwise 7 days and, when the brand has a
 * single ad account, that account. Unknown or foreign account ids are ignored, never trusted.
 */
export async function readScope(brandId: string, accounts: Account[], sp: { days?: string; acct?: string } = {}): Promise<Scope> {
  const jar = await cookies();
  const wanted = sp.acct ?? jar.get(acctCookie(brandId))?.value ?? null;
  const account = accounts.length === 1 ? accounts[0] : (accounts.find((a) => a.metaId === wanted) ?? null);
  const tz = account?.timezone ?? accounts[0]?.timezone ?? null;
  const today = localToday(tz);
  const range: Range = parseRange(sp.days, today) ?? parseRange(jar.get(DAYS_COOKIE)?.value, today) ?? { kind: "preset", days: 7 };
  const w = range.kind === "preset"
    ? windowFor(tz, range.days)
    : { since: range.since, until: range.until, label: `${range.since} to ${range.until} (${tz ?? "UTC"})` };
  const days = range.kind === "preset" ? range.days : spanDays(range.since, range.until);
  const prev = priorWindow(w, days);
  return {
    days,
    range,
    rangeValue: rangeValue(range),
    account,
    accountIds: account ? [account.metaId] : accounts.map((a) => a.metaId),
    portfolio: !account && accounts.length > 1,
    tz,
    w,
    prev,
    rangeLabel: shortRange(w.since, w.until),
    prevLabel: shortRange(prev.since, prev.until),
  };
}
