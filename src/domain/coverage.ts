import type { Db } from "@/lib/db";
import { MetaApiError } from "@/meta/errors";
import type { InsightRow } from "@/meta/types";

/**
 * The one record of which daily Insights results are complete (table insights_coverage). The dashboard import and the
 * Creative Library import both go through it, so a day that one of them stored is never downloaded again by the other.
 *
 * A day is claimed before it is asked of Meta and marked complete in the same transaction that stores its rows, so a
 * crash leaves either both or neither. Two fetches that want the same day cannot both claim it: one fetches, the other
 * finds the day complete afterwards. A claim expires on its own (a crashed worker never blocks a day for good).
 */
export type Level = InsightRow["level"];
export const LEVELS: readonly Level[] = ["account", "campaign", "adset", "ad"];

export interface Scope {
  brandId: string;
  adAccountId: string;
  level: Level;
  /** What was asked of Meta (see dailyReport). A different field set, breakdown or attribution is a different report. */
  report: string;
}

/** Longer than the worker's 15-minute job lease, so a running job never loses its days to another fetch. */
export const CLAIM_LEASE_MS = 20 * 60_000;

/**
 * The identity of the daily report both importers ask for: every field of the adapter's INSIGHT_FIELDS ("full"), no
 * breakdowns, results reported on the day of the impression, each ad set's own attribution setting, in the account's
 * currency. Migration 0018 writes the same text for the days existing installs already hold.
 */
export function dailyReport(currency: string): string {
  return `daily|full|-|impression|unified|${currency}`;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Sorted, de-duplicated dates as runs of consecutive days, each at most `maxDays` long. */
export function toRanges(dates: string[], maxDays = 30): Array<readonly [string, string]> {
  const sorted = [...new Set(dates)].sort();
  const out: Array<[string, string]> = [];
  let n = 0;
  for (const d of sorted) {
    const last = out.at(-1);
    if (last && addDays(last[1], 1) === d && n < maxDays) {
      last[1] = d;
      n += 1;
    } else {
      out.push([d, d]);
      n = 1;
    }
  }
  return out;
}

export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export interface ClaimResult {
  /** Days this fetch now holds and must ask Meta for. */
  claimed: string[];
  /** Days another fetch holds right now: its result will serve both. */
  held: string[];
  /** Days already complete that this request did not need to read again. */
  covered: string[];
  /** Days still missing that were left for a later run (`limitDays`). */
  remaining: string[];
}

/**
 * Claim the days of [from, to] that still need reading, atomically.
 *   reopen      also claim complete days (the refresh re-reads recent days: a later purchase changes an earlier day).
 *               Days whose stored result was asked of Meta at or after `reuseSince` are left as covered.
 *   limitDays   claim at most this many days, the newest first (older history fills in batch by batch).
 */
export async function claimDates(
  tx: Db, s: Scope, from: string, to: string,
  o: { claimId: string; reopen?: boolean; reuseSince?: Date | null; limitDays?: number },
): Promise<ClaimResult> {
  if (from > to) return { claimed: [], held: [], covered: [], remaining: [] };
  const reopen = o.reopen === true;
  const reuseSince = o.reuseSince ?? null;
  const limit = o.limitDays ?? 100_000;
  const claimed = await tx<{ date: string }[]>`
    with days as (select g::date as date from generate_series(${from}::date, ${to}::date, interval '1 day') g),
    cand as (
      select d.date from days d
      left join insights_coverage c on c.brand_id = ${s.brandId} and c.ad_account_meta_id = ${s.adAccountId} and c.level = ${s.level} and c.report = ${s.report} and c.date = d.date
      where c.date is null
         or ((c.claim_id is null or c.claimed_until <= now())
             and (c.status = 'pending' or (${reopen}::boolean and (${reuseSince}::timestamptz is null or c.requested_at is null or c.requested_at < ${reuseSince}::timestamptz))))
      order by d.date desc limit ${limit}
    )
    insert into insights_coverage (brand_id, ad_account_meta_id, level, report, date, status, claim_id, claimed_until)
    select ${s.brandId}, ${s.adAccountId}, ${s.level}, ${s.report}, cand.date, 'pending', ${o.claimId}::uuid, now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000})
    from cand
    on conflict (brand_id, ad_account_meta_id, level, report, date) do update
      set claim_id = excluded.claim_id, claimed_until = excluded.claimed_until
      where (insights_coverage.claim_id is null or insights_coverage.claimed_until <= now())
        and (insights_coverage.status = 'pending' or (${reopen}::boolean and (${reuseSince}::timestamptz is null or insights_coverage.requested_at is null or insights_coverage.requested_at < ${reuseSince}::timestamptz)))
    returning date::text as date`;
  const mine = new Set(claimed.map((r) => r.date));
  // what the rest of the range looks like now (a day another fetch took in the meantime shows as held)
  const rows = await tx<{ date: string; status: string; held: boolean }[]>`
    select date::text as date, status, (claim_id is not null and claimed_until > now() and claim_id <> ${o.claimId}::uuid) as held
    from insights_coverage
    where brand_id = ${s.brandId} and ad_account_meta_id = ${s.adAccountId} and level = ${s.level} and report = ${s.report} and date between ${from}::date and ${to}::date`;
  const state = new Map(rows.map((r) => [r.date, r]));
  const out: ClaimResult = { claimed: [...mine].sort(), held: [], covered: [], remaining: [] };
  for (const d of datesBetween(from, to)) {
    if (mine.has(d)) continue;
    const r = state.get(d);
    if (r?.held && (r.status === "pending" || reopen)) out.held.push(d);
    else if (r?.status === "complete") out.covered.push(d);
    else out.remaining.push(d);
  }
  return out;
}

/** Raised when a result arrives for an ad account the brand may no longer read (disconnected, revoked or deleted). */
export class GrantGone extends MetaApiError {
  constructor() {
    super("permission", "This ad account is no longer connected to the brand; the result was discarded");
    this.name = "GrantGone";
  }
}

/**
 * The brand may still read this ad account: the mapping exists and its Meta connection is active. Checked in the
 * transaction that stores a result, so a response that arrives after a disconnect or a deletion is never written.
 * The lock keeps a disconnect from committing between this check and the write.
 */
export async function assertGrantActive(tx: Db, brandId: string, adAccountId: string): Promise<void> {
  const rows = await tx`
    select 1 from asset_grants ag join meta_assets ma on ma.id = ag.asset_id join meta_connections mc on mc.id = ma.connection_id
    where ag.brand_id = ${brandId} and ag.kind = 'ad_account' and ag.meta_id = ${adAccountId} and mc.status = 'active'
    for share of mc`;
  if (!rows.length) throw new GrantGone();
}

/**
 * Mark days complete for a result that was asked of Meta at `requestedAt` (real time, never the simulated clock: it only
 * orders results). Returns the days that were accepted: a day
 * whose stored result was asked later than this one is left alone, and the caller must not store this result's rows for it.
 * `rowsByDate` holds how many rows the result has per day; a day without an entry is complete with 0 rows.
 */
export async function commitDates(tx: Db, s: Scope, claimId: string, dates: string[], requestedAt: Date, rowsByDate: Map<string, number>): Promise<string[]> {
  if (!dates.length) return [];
  const counts = dates.map((d) => rowsByDate.get(d) ?? 0);
  const done = await tx<{ date: string }[]>`
    insert into insights_coverage (brand_id, ad_account_meta_id, level, report, date, status, requested_at, row_count)
    select ${s.brandId}, ${s.adAccountId}, ${s.level}, ${s.report}, x.date, 'complete', ${requestedAt}, x.n
    from unnest(${dates}::date[], ${counts}::int[]) as x(date, n)
    on conflict (brand_id, ad_account_meta_id, level, report, date) do update
      set status = 'complete', requested_at = excluded.requested_at, row_count = excluded.row_count,
          claim_id = case when insights_coverage.claim_id = ${claimId}::uuid then null else insights_coverage.claim_id end,
          claimed_until = case when insights_coverage.claim_id = ${claimId}::uuid then null else insights_coverage.claimed_until end
      where insights_coverage.requested_at is null or insights_coverage.requested_at <= excluded.requested_at
    returning date::text as date`;
  // a day that was not accepted keeps its newer result; this fetch no longer holds it either way
  await tx`update insights_coverage set claim_id = null, claimed_until = null
    where brand_id = ${s.brandId} and ad_account_meta_id = ${s.adAccountId} and level = ${s.level} and report = ${s.report}
      and date = any(${dates}::date[]) and claim_id = ${claimId}::uuid`;
  return done.map((r) => r.date);
}

/** Give back every day a fetch still holds (it failed or was cut short): another fetch may take them at once. */
export async function releaseClaim(tx: Db, claimId: string): Promise<void> {
  await tx`update insights_coverage set claim_id = null, claimed_until = null where claim_id = ${claimId}::uuid`;
}

/** Days of [from, to] with no complete result, whoever may be fetching them. */
export async function missingDates(tx: Db, s: Scope, from: string, to: string): Promise<string[]> {
  if (from > to) return [];
  const rows = await tx<{ date: string }[]>`
    select g::date::text as date from generate_series(${from}::date, ${to}::date, interval '1 day') g
    where not exists (select 1 from insights_coverage c where c.brand_id = ${s.brandId} and c.ad_account_meta_id = ${s.adAccountId}
      and c.level = ${s.level} and c.report = ${s.report} and c.date = g::date and c.status = 'complete')
    order by 1`;
  return rows.map((r) => r.date);
}

/**
 * The first day of the unbroken run of complete days that ends at the newest complete day, for one level. Null when no
 * day is complete. A hole in the middle is never papered over: the run starts after it.
 */
export async function completeSince(tx: Db, s: Scope): Promise<string | null> {
  const [r] = await tx<{ since: string | null }[]>`
    with c as (
      select date, date - (row_number() over (order by date))::int as grp from insights_coverage
      where brand_id = ${s.brandId} and ad_account_meta_id = ${s.adAccountId} and level = ${s.level} and report = ${s.report} and status = 'complete'
    )
    select min(date)::text as since from c where grp = (select grp from c order by date desc limit 1)`;
  return r?.since ?? null;
}

/**
 * Reopen days for an explicit repair (a known reporting correction, or a range an owner selected): they count as missing
 * again and the next import reads them once. Stored rows stay visible until the new result replaces them.
 */
export async function reopenDates(tx: Db, brandId: string, adAccountId: string, from: string, to: string, levels: readonly Level[] = LEVELS): Promise<number> {
  const rows = await tx`update insights_coverage set status = 'pending', claim_id = null, claimed_until = null
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and level = any(${[...levels]}::text[]) and date between ${from}::date and ${to}::date
    returning 1`;
  return rows.length;
}
