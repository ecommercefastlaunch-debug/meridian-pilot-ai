import { randomUUID } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { isSizeError, MetaApiError, ReportFailed } from "@/meta/errors";
import type { InsightRow, MetaAdapter } from "@/meta/types";
import { assertGrantActive, claimDates, commitDates, dailyReport, datesBetween, releaseClaim, toRanges, type Level, type Scope } from "./coverage";

/**
 * The one way daily Insights results are read from Meta and stored, for the dashboard import and the Creative Library
 * import alike. It asks Meta only for days the shared coverage record does not hold (or, for the refresh, days that are
 * still inside the correction window), in runs of at most 30 days, and stores each run's rows and its coverage in one
 * transaction: after a crash a day is either stored and complete, or not stored and still missing.
 */

/** Days asked of Meta in one report at most (a month: the first import reads the last 30 days and today in one report); a range Meta calls too large is halved until it fits. */
export const MAX_RANGE_DAYS = 31;
/** A report submitted this recently for the same days is polled again instead of being submitted a second time. */
export const RESUME_WINDOW_MS = 15 * 60_000;
/** Rows written per statement. */
const STORE_BATCH = 400;

export interface FetchDailyInput {
  brandId: string;
  adAccountId: string;
  currency: string;
  adapter: MetaAdapter;
  level: Level;
  from: string;
  to: string;
  /** Read complete days again (the refresh's correction window). */
  reopen?: boolean;
  /** With `reopen`: days whose stored result was asked of Meta at or after this time are not read again. */
  reuseSince?: Date | null;
  /** Read at most this many missing days, the newest first. */
  limitDays?: number;
}

export interface FetchDailyResult {
  rows: number;
  /** The date ranges that were asked of Meta. */
  fetched: Array<readonly [string, string]>;
  /** Days another fetch is reading right now. */
  held: string[];
  /** Days that were already complete and were not read. */
  covered: string[];
  /** Missing days left for a later run. */
  remaining: string[];
}

export async function fetchDaily(i: FetchDailyInput): Promise<FetchDailyResult> {
  const scope: Scope = { brandId: i.brandId, adAccountId: i.adAccountId, level: i.level, report: dailyReport(i.currency) };
  const claimId = randomUUID();
  const claim = await withSystem((tx) => claimDates(tx, scope, i.from, i.to, { claimId, reopen: i.reopen, reuseSince: i.reuseSince, limitDays: i.limitDays }));
  const fetched: Array<readonly [string, string]> = [];
  let rows = 0;
  try {
    for (const [from, to] of toRanges(claim.claimed, MAX_RANGE_DAYS)) rows += await fetchRange(i, scope, claimId, from, to, fetched);
  } catch (err) {
    // the days this fetch still holds go back at once; what it already stored stays stored and complete
    await withSystem((tx) => releaseClaim(tx, claimId)).catch(() => undefined);
    throw err;
  }
  return { rows, fetched, held: claim.held, covered: claim.covered, remaining: claim.remaining };
}

async function fetchRange(i: FetchDailyInput, scope: Scope, claimId: string, from: string, to: string, fetched: Array<readonly [string, string]>): Promise<number> {
  const days = datesBetween(from, to);
  // Two clocks. Which result is newer is decided on real time (`requestedAt`): two fetches of the same day are ordered by
  // when each was asked of Meta. What a stored row shows as its download time (`fetchedAt`) is the application clock,
  // which is real time live and the simulated clock in demo mode.
  const plan = await withSystem(async (tx) => {
    const [stats] = await tx<{ rows_per_day: string; last_mode: string | null; last_ms: number | null }[]>`
      select rows_per_day::text, last_mode, last_ms from insights_report_stats
      where brand_id = ${scope.brandId} and ad_account_meta_id = ${scope.adAccountId} and level = ${scope.level} and report = ${scope.report}`;
    const [pending] = await tx<{ report_run_id: string; requested_at: Date }[]>`
      select report_run_id, requested_at from insights_report_runs
      where brand_id = ${scope.brandId} and ad_account_meta_id = ${scope.adAccountId} and level = ${scope.level} and report = ${scope.report}
        and since = ${from}::date and until = ${to}::date and status = 'pending' and requested_at > ${new Date(Date.now() - RESUME_WINDOW_MS)}
      order by requested_at desc limit 1`;
    return { appNow: await appNow(tx), stats, pending };
  });
  const expectedRows = scope.level === "account" ? days.length : plan.stats ? Math.ceil(Number(plan.stats.rows_per_day) * days.length * 1.25) : undefined;
  // a plain GET that took long last time goes back to a report, which does not hold a connection open
  const slowSync = plan.stats?.last_mode === "sync" && (plan.stats.last_ms ?? 0) > 30_000;
  let requestedAt = plan.pending?.requested_at ?? new Date();
  // a resumed report holds the data as of when it was submitted
  let fetchedAt = plan.pending ? new Date(plan.appNow.getTime() - (Date.now() - plan.pending.requested_at.getTime())) : plan.appNow;
  let read: { mode: "sync" | "async"; ms: number; rows: number } | null = null;
  let data: InsightRow[];
  try {
    data = await i.adapter.getInsightsDaily(scope.adAccountId, scope.level, from, to, {
      mode: slowSync ? "async" : "auto",
      expectedRows,
      pendingRunId: plan.pending?.report_run_id ?? null,
      onReportStarted: async (runId) => {
        // a report submitted now (also when it replaces a run Meta no longer has): the result is as of this moment
        requestedAt = new Date();
        fetchedAt = await withSystem(async (tx) => {
          await tx`insert into insights_report_runs (brand_id, ad_account_meta_id, level, report, since, until, report_run_id, requested_at)
            values (${scope.brandId}, ${scope.adAccountId}, ${scope.level}, ${scope.report}, ${from}, ${to}, ${runId.slice(0, 100)}, ${requestedAt})`;
          return appNow(tx);
        });
      },
      onReportSettled: async (runId, outcome) => {
        await withSystem((tx) => tx`update insights_report_runs set status = ${outcome}, finished_at = now()
          where brand_id = ${scope.brandId} and ad_account_meta_id = ${scope.adAccountId} and report_run_id = ${runId.slice(0, 100)} and status = 'pending'`);
      },
      onRead: (info) => { read = info; },
    });
  } catch (err) {
    // too large for one request, or the report failed at Meta: the same days in two halves, down to single days
    if ((isSizeError(err) || err instanceof ReportFailed) && from < to) {
      const mid = days[Math.floor((days.length - 1) / 2)];
      const first = await fetchRange(i, scope, claimId, from, mid, fetched);
      return first + (await fetchRange(i, scope, claimId, days[days.indexOf(mid) + 1], to, fetched));
    }
    throw err;
  }
  fetched.push([from, to]);
  const perDay = new Map<string, number>();
  for (const r of data) {
    if (r.currency && r.currency !== i.currency) throw new MetaApiError("invalid", `Insights currency ${r.currency} differs from account currency ${i.currency}`);
    if (r.date < from || r.date > to) throw new MetaApiError("invalid", `Meta returned a result for ${r.date}, outside the days asked for`);
    perDay.set(r.date, (perDay.get(r.date) ?? 0) + 1);
  }
  const info = read as { mode: "sync" | "async"; ms: number; rows: number } | null;
  return withSystem(async (tx) => {
    // a result that arrives after a disconnect or a deletion is discarded here, in the transaction that would store it
    await assertGrantActive(tx, scope.brandId, scope.adAccountId);
    const accepted = new Set(await commitDates(tx, scope, claimId, days, requestedAt, perDay));
    const keep = data.filter((r) => accepted.has(r.date));
    await storeInsightRows(tx, scope.brandId, scope.adAccountId, i.currency, keep, fetchedAt);
    await tx`insert into insights_report_stats (brand_id, ad_account_meta_id, level, report, rows_per_day, last_mode, last_ms, updated_at)
      values (${scope.brandId}, ${scope.adAccountId}, ${scope.level}, ${scope.report}, ${data.length / days.length}, ${info?.mode ?? null}, ${info?.ms ?? null}, now())
      on conflict (brand_id, ad_account_meta_id, level, report) do update set
        rows_per_day = greatest(excluded.rows_per_day, insights_report_stats.rows_per_day * 0.5),
        last_mode = coalesce(excluded.last_mode, insights_report_stats.last_mode), last_ms = coalesce(excluded.last_ms, insights_report_stats.last_ms), updated_at = now()`;
    return keep.length;
  });
}

const COLUMNS = [
  "brand_id", "ad_account_meta_id", "level", "object_meta_id", "date", "currency", "spend_minor", "impressions", "reach", "outbound_clicks", "link_clicks", "clicks",
  "landing_page_views", "video_3s_plays", "video_thruplays", "video_p25", "video_p50", "video_p75", "video_p95", "video_p100", "actions", "action_values", "unavailable", "fetched_at",
] as const;
/** Metrics Meta may leave out of a row. A value that is already stored is never replaced by "not reported". */
const KEEP_IF_ABSENT = ["spend_minor", "impressions", "reach", "outbound_clicks", "link_clicks", "clicks", "landing_page_views", "video_3s_plays", "video_thruplays",
  "video_p25", "video_p50", "video_p75", "video_p95", "video_p100"] as const;

/**
 * Upsert daily rows (any level) in bounded batches, one statement per batch. `fetchedAt` is when the result was asked of
 * Meta, on the application clock. A metric Meta left out of this result keeps its stored value (absent is "not
 * reported", not zero). Which of two results for the same day is stored is decided before this, by the coverage record
 * (commitDates): rows are only handed here for days whose result was accepted.
 */
export async function storeInsightRows(tx: Db, brandId: string, adAccountId: string, currency: string, rows: InsightRow[], fetchedAt: Date): Promise<void> {
  for (let at = 0; at < rows.length; at += STORE_BATCH) {
    const batch = rows.slice(at, at + STORE_BATCH).map((r) => ({
      brand_id: brandId, ad_account_meta_id: adAccountId, level: r.level, object_meta_id: r.objectMetaId, date: r.date, currency,
      spend_minor: big(r.spendMinor), impressions: big(r.impressions), reach: big(r.reach), outbound_clicks: big(r.outboundClicks), link_clicks: big(r.linkClicks),
      clicks: big(r.clicks ?? null), landing_page_views: big(r.landingPageViews), video_3s_plays: big(r.video3sPlays), video_thruplays: big(r.videoThruplays),
      video_p25: big(r.videoP25), video_p50: big(r.videoP50), video_p75: big(r.videoP75), video_p95: big(r.videoP95), video_p100: big(r.videoP100),
      actions: tx.json(r.actions as never), action_values: tx.json(r.actionValuesMinor as never), unavailable: r.unavailable, fetched_at: fetchedAt,
    }));
    await tx`insert into insights_daily ${tx(batch as never, ...COLUMNS)}
      on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting) do update set
        ${tx.unsafe(KEEP_IF_ABSENT.map((c) => `${c} = coalesce(excluded.${c}, insights_daily.${c})`).join(", "))},
        actions = excluded.actions, action_values = excluded.action_values, unavailable = excluded.unavailable, fetched_at = excluded.fetched_at`;
  }
}

/** bigint columns travel as text: exact, and the same in a one-row and a many-row statement. */
const big = (v: bigint | null | undefined): string | null => (v === null || v === undefined ? null : v.toString());

export type { Level };
