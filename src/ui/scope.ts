import { cookies } from "next/headers";
import type { BrandContext } from "./data";
import { priorWindow, shortRange, windowFor } from "./period";

export const RANGES = [7, 14, 30] as const;
export type RangeDays = (typeof RANGES)[number];
export const DAYS_COOKIE = "ap_days";
export const acctCookie = (brandId: string) => `ap_acct_${brandId.replace(/-/g, "")}`;

export type Account = BrandContext["accounts"][number];

export interface Scope {
  days: RangeDays;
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

export function parseDays(v: string | undefined | null): RangeDays | null {
  const n = Number(v);
  return (RANGES as readonly number[]).includes(n) ? (n as RangeDays) : null;
}

/**
 * The account and date range a page works on. A query parameter wins (bookmarks, redirects, shared
 * links); otherwise the last choice saved by the top bar; otherwise 7 days and, when the brand has a
 * single ad account, that account. Unknown or foreign account ids are ignored, never trusted.
 */
export async function readScope(brandId: string, accounts: Account[], sp: { days?: string; acct?: string } = {}): Promise<Scope> {
  const jar = await cookies();
  const days = parseDays(sp.days) ?? parseDays(jar.get(DAYS_COOKIE)?.value) ?? 7;
  const wanted = sp.acct ?? jar.get(acctCookie(brandId))?.value ?? null;
  const account = accounts.length === 1 ? accounts[0] : (accounts.find((a) => a.metaId === wanted) ?? null);
  const tz = account?.timezone ?? accounts[0]?.timezone ?? null;
  const w = windowFor(tz, days);
  const prev = priorWindow(w, days);
  return {
    days,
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
