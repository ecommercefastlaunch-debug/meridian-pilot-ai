import type { Db } from "@/lib/db";
import { minorUnitDigits } from "@/lib/money";
import { PHP_PER_UNIT, REPORTING_CURRENCY, rateLabel } from "@/ui/fx";
import { organicSourceStates } from "@/library/organic";

/**
 * Read side of the creative library: one row per creative (videos, images, Page posts and multi-asset
 * ads as a single row), with results added up from every ad that used it in the selected ad accounts.
 *
 * Ratios are weighted (totals divided by totals), never averages of per-ad ratios. A row with no
 * results at all shows "—"; a row that delivered and got none shows a real 0.
 */

export const TABS = ["all", "never_run", "needs_approval", "scheduled", "running", "previously_run"] as const;
export type Tab = (typeof TABS)[number];
export const TAB_LABEL: Record<Tab, string> = {
  all: "All",
  never_run: "Never run",
  needs_approval: "Needs approval",
  scheduled: "Scheduled",
  running: "Running",
  previously_run: "Previously run",
};

export const SORTS = ["added", "name", "spend", "purchases", "cpp", "ctr", "cpc", "roas", "impressions", "link_clicks", "leads", "cpl", "value", "thruplays"] as const;
export type Sort = (typeof SORTS)[number];

/** Purchases are Meta's "purchase" result: every purchase source, already de-duplicated by Meta. */
export const PURCHASE_ACTION = "purchase";
export const PURCHASE_LABEL = "Purchases: Meta's purchase result (website, app and offline, de-duplicated by Meta), account's default attribution setting";
export const LEAD_ACTION = "lead";

export interface LibraryFilters {
  accountIds: string[];
  since: string | null; // null = all history
  until: string;
  tab: Tab;
  q?: string;
  kind?: string;
  source?: string;
  campaign?: string;
  sort: Sort;
  dir: "asc" | "desc";
  page: number;
  pageSize: number;
}

export interface LibraryRow {
  id: string;
  kind: "video" | "image" | "post" | "group" | "unknown";
  source: "meta" | "page_post" | "drive" | "upload";
  name: string;
  thumbnailKey: string | null;
  thumbnailUrl: string | null;
  thumbnailKind: string;
  availability: string;
  availabilityDetail: string | null;
  videoId: string | null;
  addedAt: Date | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  adCount: number;
  accounts: string[];
  /** delivery */
  running: boolean;
  metaScheduled: boolean;
  metaScheduledAt: Date | null;
  everDelivered: boolean;
  lastDeliveredOn: string | null;
  /** Ads Pilot's own drafts and schedule (not yet confirmed by Meta) */
  needsApproval: boolean;
  localScheduled: boolean;
  localScheduledAt: Date | null;
  localTimezone: string | null;
  /** results; null = no data for the range */
  hasData: boolean;
  spendMinor: bigint | null;
  impressions: bigint | null;
  reach: bigint | null;
  linkClicks: bigint | null;
  clicks: bigint | null;
  purchases: number | null;
  valueMinor: bigint | null;
  leads: number | null;
  video3s: bigint | null;
  thruplays: bigint | null;
  p25: bigint | null;
  p50: bigint | null;
  p75: bigint | null;
  p100: bigint | null;
  download: { status: string; quality: string | null; bytesDone: number | null; bytesTotal: number | null } | null;
  /** a card inside a multi-asset ad (its results are on the ad's row) */
  inGroup: boolean;
}

export interface LibraryPage {
  rows: LibraryRow[];
  total: number;
  counts: Record<Tab, number>;
  uniqueCreatives: number;
  currency: string;
  converted: string | null; // rate label when currencies were combined
  unconvertible: string[];
}

const digits = (c: string) => {
  try {
    return minorUnitDigits(c);
  } catch {
    return 2;
  }
};

/** Multiplier from each currency's minor units to PHP minor units (display only; see ui/fx). */
function phpFactors(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [c, rate] of Object.entries(PHP_PER_UNIT)) out[c] = Number(rate) * 10 ** (digits(REPORTING_CURRENCY) - digits(c));
  return out;
}

export async function scopeCurrencies(tx: Db, brandId: string, accountIds: string[]): Promise<string[]> {
  const rows = await tx<{ currency: string }[]>`select distinct ma.currency from asset_grants ag join meta_assets ma on ma.id = ag.asset_id
    where ag.brand_id = ${brandId} and ag.kind = 'ad_account' and ag.meta_id = any(${accountIds}) and ma.currency is not null`;
  return rows.map((r) => r.currency).sort();
}

const ORDER: Record<Sort, string> = {
  added: "added_at",
  name: "lower(name)",
  spend: "spend_minor",
  purchases: "purchases",
  cpp: "cpp",
  ctr: "ctr",
  cpc: "cpc",
  roas: "roas",
  impressions: "impressions",
  link_clicks: "link_clicks",
  leads: "leads",
  cpl: "cpl",
  value: "value_minor",
  thruplays: "thruplays",
};

export async function listLibrary(tx: Db, brandId: string, f: LibraryFilters): Promise<LibraryPage> {
  const currencies = await scopeCurrencies(tx, brandId, f.accountIds);
  const factors = phpFactors();
  const single = currencies.length <= 1;
  const currency = single ? (currencies[0] ?? REPORTING_CURRENCY) : REPORTING_CURRENCY;
  const unconvertible = single ? [] : currencies.filter((c) => factors[c] === undefined);
  // one currency: amounts as they are. Several: each converted to PHP; a currency with no rate is left out and named.
  const fx = single ? null : factors;
  const q = f.q?.trim() || null;
  const like = q ? `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;

  const rows = await tx<Record<string, unknown>[]>`
    with scoped_ads as (
      select la.asset_id, la.ad_account_meta_id, la.ad_meta_id, o.effective_status, o.campaign_meta_id, s.start_time as set_start, s.end_time as set_end
      from library_ads la
      left join meta_objects o on o.ad_account_meta_id = la.ad_account_meta_id and o.level = 'ad' and o.meta_id = la.ad_meta_id
      left join meta_objects s on s.ad_account_meta_id = o.ad_account_meta_id and s.level = 'adset' and s.meta_id = o.parent_meta_id
      where la.brand_id = ${brandId} and la.ad_account_meta_id = any(${f.accountIds})
    ),
    perf as (
      select a.asset_id,
        count(*) as day_rows,
        sum(d.spend_minor * ${fx ? tx`(${tx.json(fx as never)}->>d.currency)::numeric` : tx`1`}) as spend_minor,
        sum(d.impressions) as impressions, sum(d.link_clicks) as link_clicks, sum(d.clicks) as clicks,
        bool_or(d.clicks is null) as clicks_partial,
        sum(coalesce((d.actions->>${PURCHASE_ACTION})::numeric, 0)) as purchases,
        sum(coalesce((d.action_values->>${PURCHASE_ACTION})::numeric, 0) * ${fx ? tx`(${tx.json(fx as never)}->>d.currency)::numeric` : tx`1`}) as value_minor,
        sum(coalesce((d.actions->>${LEAD_ACTION})::numeric, 0)) as leads,
        sum(d.video_3s_plays) as video3s, sum(d.video_thruplays) as thruplays,
        sum(d.video_p25) as p25, sum(d.video_p50) as p50, sum(d.video_p75) as p75, sum(d.video_p100) as p100
      from scoped_ads a
      join insights_daily d on d.ad_account_meta_id = a.ad_account_meta_id and d.level = 'ad' and d.object_meta_id = a.ad_meta_id
        and d.attribution_setting = 'account_default'
        and d.date <= ${f.until}::date ${f.since ? tx`and d.date >= ${f.since}::date` : tx``}
        ${fx ? tx`and d.currency = any(${Object.keys(fx)})` : tx``}
      group by a.asset_id
    ),
    ever as (
      select a.asset_id, max(d.date)::text as last_on
      from scoped_ads a join insights_daily d on d.ad_account_meta_id = a.ad_account_meta_id and d.level = 'ad' and d.object_meta_id = a.ad_meta_id and d.impressions > 0
      group by a.asset_id
    ),
    delivery as (
      select asset_id, count(*) as ads, array_agg(distinct ad_account_meta_id) as accounts,
        bool_or(effective_status = 'ACTIVE' and (set_start is null or set_start <= now()) and (set_end is null or set_end > now())) as running,
        bool_or(effective_status in ('ACTIVE','PENDING_REVIEW','IN_PROCESS','PREAPPROVED') and set_start > now()) as meta_scheduled,
        min(set_start) filter (where effective_status in ('ACTIVE','PENDING_REVIEW','IN_PROCESS','PREAPPROVED') and set_start > now()) as meta_scheduled_at,
        array_agg(distinct campaign_meta_id) filter (where campaign_meta_id is not null) as campaigns
      from scoped_ads group by asset_id
    ),
    reach as (
      -- reach cannot be added across ads or days; shown only where Meta gave it for exactly this range and the creative ran in one ad
      select a.asset_id, max(w.reach) as reach
      from scoped_ads a join insights_window w on w.ad_account_meta_id = a.ad_account_meta_id and w.level = 'ad' and w.object_meta_id = a.ad_meta_id
        and w.until = ${f.until}::date and w.since = ${f.since ?? "1970-01-01"}::date
      group by a.asset_id having count(*) = 1
    ),
    local as (
      select la.id as asset_id,
        bool_or(i.status in ('draft','review_pending') and b.status in ('preparing','awaiting_approval')) as needs_approval,
        bool_or(i.status in ('queued','awaiting_capacity','paused_draft_verified')) as local_scheduled,
        min(i.slot_start) filter (where i.status in ('queued','awaiting_capacity','paused_draft_verified')) as local_at,
        min(i.timezone) filter (where i.status in ('queued','awaiting_capacity','paused_draft_verified')) as local_tz,
        bool_or(i.status in ('meta_scheduled','eligible')) as meta_confirmed,
        min(i.slot_start) filter (where i.status in ('meta_scheduled','eligible')) as meta_confirmed_at
      from library_assets la
      join schedule_items i on i.video_id = la.video_id
      join schedule_batches b on b.id = i.batch_id
      where la.brand_id = ${brandId} and la.video_id is not null
      group by la.id
    ),
    base as (
      select a.id, a.kind, a.source, a.name, a.thumbnail_key, a.thumbnail_url, a.thumbnail_kind, a.availability, a.availability_detail, a.video_id,
        coalesce(a.meta_created_at, a.created_at) as added_at, a.duration_ms, a.width, a.height,
        coalesce(dl.ads, 0)::int as ad_count, coalesce(dl.accounts, array[]::text[]) as accounts, dl.campaigns,
        coalesce(dl.running, false) as running,
        coalesce(dl.meta_scheduled, false) or coalesce(lo.meta_confirmed, false) as meta_scheduled,
        least(dl.meta_scheduled_at, lo.meta_confirmed_at) as meta_scheduled_at,
        ev.asset_id is not null as ever_delivered, ev.last_on,
        coalesce(lo.needs_approval, false) as needs_approval, coalesce(lo.local_scheduled, false) as local_scheduled, lo.local_at, lo.local_tz,
        p.asset_id is not null as has_data, p.spend_minor, p.impressions, r.reach, p.link_clicks, case when p.clicks_partial then null else p.clicks end as clicks,
        p.purchases, p.value_minor, p.leads, p.video3s, p.thruplays, p.p25, p.p50, p.p75, p.p100,
        case when p.link_clicks > 0 then p.link_clicks::numeric * 100 / nullif(p.impressions, 0) end as ctr,
        case when p.link_clicks > 0 then p.spend_minor / p.link_clicks end as cpc,
        case when p.purchases > 0 then p.spend_minor / p.purchases end as cpp,
        case when p.spend_minor > 0 then p.value_minor / p.spend_minor end as roas,
        case when p.leads > 0 then p.spend_minor / p.leads end as cpl,
        exists (select 1 from library_asset_keys k join library_creatives c on c.ad_account_meta_id = k.ad_account_meta_id and c.is_multi_asset
            and c.child_keys @> jsonb_build_array(jsonb_build_object('kind', k.key_kind, 'key', k.meta_key))
          where k.asset_id = a.id) as in_group,
        md.status as dl_status, md.quality as dl_quality, md.bytes_done as dl_done, md.bytes_total as dl_total
      from library_assets a
      left join delivery dl on dl.asset_id = a.id
      left join ever ev on ev.asset_id = a.id
      left join perf p on p.asset_id = a.id
      left join reach r on r.asset_id = a.id
      left join local lo on lo.asset_id = a.id
      left join media_downloads md on md.asset_id = a.id and md.target = 'cache'
      where a.brand_id = ${brandId} and a.merged_into is null
        -- in scope: used in a selected account, held in a selected account's media library, or ours (uploads, Drive, Page posts)
        and (dl.asset_id is not null or a.ad_account_meta_id = any(${f.accountIds}) or a.ad_account_meta_id is null)
        ${f.kind ? tx`and a.kind = ${f.kind}` : tx``}
        ${f.source ? tx`and a.source = ${f.source}` : tx``}
        ${f.campaign ? tx`and ${f.campaign} = any(dl.campaigns)` : tx``}
        ${like ? tx`and (a.name ilike ${like} or a.id::text = ${q}
            or exists (select 1 from library_asset_keys k where k.asset_id = a.id and k.meta_key = ${q})
            or exists (select 1 from library_creatives c where c.asset_id = a.id and (c.creative_meta_id = ${q} or c.name ilike ${like}))
            or exists (select 1 from library_ads x where x.asset_id = a.id and x.ad_meta_id = ${q})
            or exists (select 1 from videos v where v.id = a.video_id and v.original_filename ilike ${like}))` : tx``}
    ),
    flagged as (
      -- a card inside a multi-asset ad is not "never run": its results belong to the ad's own row
      select *, (not ever_delivered and not running and not in_group) as never_run,
        (ever_delivered and not running) as previously_run,
        (local_scheduled or meta_scheduled) as scheduled
      from base
    ),
    counted as (
      select *, count(*) over () as n_all,
        count(*) filter (where never_run) over () as n_never_run,
        count(*) filter (where needs_approval) over () as n_needs_approval,
        count(*) filter (where scheduled) over () as n_scheduled,
        count(*) filter (where running) over () as n_running,
        count(*) filter (where previously_run) over () as n_previously_run
      from flagged
    )
    select *, count(*) over () as n_tab from counted
    where ${f.tab === "all" ? tx`true` : tx.unsafe(f.tab)}
    order by ${tx.unsafe(ORDER[f.sort])} ${tx.unsafe(f.dir === "asc" ? "asc" : "desc")} nulls last, id
    limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`;

  let counts = Object.fromEntries(TABS.map((t) => [t, 0])) as Record<Tab, number>;
  let total = 0;
  if (rows[0]) {
    const r = rows[0];
    counts = Object.fromEntries(TABS.map((t) => [t, Number(r[`n_${t}`])])) as Record<Tab, number>;
    total = Number(r.n_tab);
  } else if (f.page > 1 || f.tab !== "all") {
    // empty page or empty tab: counts still come from the whole set
    const again = await listLibrary(tx, brandId, { ...f, tab: "all", page: 1, pageSize: 1 });
    counts = again.counts;
  }
  const big = (v: unknown) => (v === null || v === undefined ? null : BigInt(String(v).split(".")[0]));
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    rows: rows.map((r) => ({
      id: r.id as string,
      kind: r.kind as LibraryRow["kind"],
      source: r.source as LibraryRow["source"],
      name: r.name as string,
      thumbnailKey: r.thumbnail_key as string | null,
      thumbnailUrl: r.thumbnail_url as string | null,
      thumbnailKind: r.thumbnail_kind as string,
      availability: r.availability as string,
      availabilityDetail: r.availability_detail as string | null,
      videoId: r.video_id as string | null,
      addedAt: r.added_at as Date | null,
      durationMs: r.duration_ms as number | null,
      width: r.width as number | null,
      height: r.height as number | null,
      adCount: r.ad_count as number,
      accounts: r.accounts as string[],
      running: r.running as boolean,
      metaScheduled: r.meta_scheduled as boolean,
      metaScheduledAt: r.meta_scheduled_at as Date | null,
      everDelivered: r.ever_delivered as boolean,
      lastDeliveredOn: r.last_on as string | null,
      needsApproval: r.needs_approval as boolean,
      localScheduled: r.local_scheduled as boolean,
      localScheduledAt: r.local_at as Date | null,
      localTimezone: r.local_tz as string | null,
      hasData: r.has_data as boolean,
      spendMinor: big(r.spend_minor),
      impressions: big(r.impressions),
      reach: big(r.reach),
      linkClicks: big(r.link_clicks),
      clicks: big(r.clicks),
      purchases: num(r.purchases),
      valueMinor: big(r.value_minor),
      leads: num(r.leads),
      video3s: big(r.video3s),
      thruplays: big(r.thruplays),
      p25: big(r.p25),
      p50: big(r.p50),
      p75: big(r.p75),
      p100: big(r.p100),
      inGroup: r.in_group as boolean,
      download: r.dl_status ? { status: r.dl_status as string, quality: r.dl_quality as string | null, bytesDone: num(r.dl_done), bytesTotal: num(r.dl_total) } : null,
    })),
    total,
    counts,
    uniqueCreatives: counts.all,
    currency,
    converted: single ? null : rateLabel(currencies.filter((c) => factors[c] !== undefined)),
    unconvertible,
  };
}

// ------------------------------------------------------------------------------- weighted ratios (shared with the UI)

export const ratio = {
  ctr: (r: Pick<LibraryRow, "linkClicks" | "impressions">) => (r.linkClicks !== null && r.impressions ? (Number(r.linkClicks) * 100) / Number(r.impressions) : null),
  ctrAll: (r: Pick<LibraryRow, "clicks" | "impressions">) => (r.clicks !== null && r.impressions ? (Number(r.clicks) * 100) / Number(r.impressions) : null),
  cpc: (r: Pick<LibraryRow, "spendMinor" | "linkClicks">) => (r.spendMinor !== null && r.linkClicks ? Number(r.spendMinor) / Number(r.linkClicks) : null),
  cpcAll: (r: Pick<LibraryRow, "spendMinor" | "clicks">) => (r.spendMinor !== null && r.clicks ? Number(r.spendMinor) / Number(r.clicks) : null),
  cpp: (r: Pick<LibraryRow, "spendMinor" | "purchases">) => (r.spendMinor !== null && r.purchases ? Number(r.spendMinor) / r.purchases : null),
  roas: (r: Pick<LibraryRow, "spendMinor" | "valueMinor">) => (r.valueMinor !== null && r.spendMinor ? Number(r.valueMinor) / Number(r.spendMinor) : null),
  cpl: (r: Pick<LibraryRow, "spendMinor" | "leads">) => (r.spendMinor !== null && r.leads ? Number(r.spendMinor) / r.leads : null),
  frequency: (r: Pick<LibraryRow, "impressions" | "reach">) => (r.reach && r.impressions !== null ? Number(r.impressions) / Number(r.reach) : null),
};

// ------------------------------------------------------------------------------- coverage (sync progress)

export interface CoverageRow {
  key: string;
  kind: string;
  lastSuccessAt: Date | null;
  lastAttemptAt: Date | null;
  lastError: string | null;
  pages: number;
  items: number;
  /** Rows read so far this run, and Meta's total when known: shown as "133/159". */
  read: number;
  total: number | null;
  complete: boolean;
  note: string | null;
  /** A plain reason the owner can act on (the import itself succeeded): counted with the sources that need attention. */
  attention: string | null;
  historySince: string | null;
  floor: string | null;
}

/** The import sources to show as needing attention: a failed read, or a completed one the owner can make whole. */
export function sourcesNeedingAttention<R extends Pick<CoverageRow, "lastError" | "attention">>(rows: R[]): R[] {
  return rows.filter((r) => r.lastError || r.attention);
}

export async function libraryCoverage(tx: Db, brandId: string): Promise<{ rows: CoverageRow[]; running: boolean; queued: number; lastRefresh: Date | null }> {
  const rows = await tx<{ ad_account_meta_id: string; kind: string; last_success_at: Date | null; last_attempt_at: Date | null; last_error: string | null; cursor: Record<string, unknown> | null }[]>`
    select ad_account_meta_id, kind, last_success_at, last_attempt_at, last_error, cursor from sync_state where brand_id = ${brandId} and kind like 'library_%' order by ad_account_meta_id, kind`;
  const [j] = await tx<{ n: number }[]>`select count(*)::int as n from jobs where brand_id = ${brandId} and kind in ('library_sync','library_history','library_thumbs') and status in ('queued','running')`;
  const done = rows.filter((r) => r.kind === "library_creatives" && r.last_success_at).map((r) => r.last_success_at!.getTime());
  // one row per organic source (published Page posts, Instagram media): what it holds and what it is missing.
  // Lost access is the row's error (it needs attention, never reads as healthy); "Complete" dates from the last
  // COMPLETE pass, never from an incremental one that only checked the newest posts.
  const organic: CoverageRow[] = (await organicSourceStates(tx, brandId)).map((s) => {
    const lost = s.access !== "ok";
    return {
      key: s.ownerId, kind: `organic_${s.platform}`, lastSuccessAt: s.lastCompleteAt, lastAttemptAt: null, lastError: lost ? s.note : null,
      pages: 0, items: s.posts, read: s.posts, total: s.posts, complete: s.completeness === "complete" && !!s.lastCompleteAt, note: lost ? null : s.note, attention: null,
      historySince: null, floor: null,
    };
  });
  return {
    rows: [...rows.map((r) => ({
      key: r.ad_account_meta_id,
      kind: r.kind,
      lastSuccessAt: r.last_success_at,
      lastAttemptAt: r.last_attempt_at,
      lastError: r.last_error,
      pages: Number(r.cursor?.pages ?? 0),
      items: Number(r.cursor?.items ?? 0),
      read: Number(r.cursor?.read ?? r.cursor?.items ?? 0),
      total: typeof r.cursor?.total === "number" ? (r.cursor.total as number) : null,
      complete: Boolean(r.cursor?.complete ?? r.last_success_at),
      note: (r.cursor?.note as string | null) ?? null,
      attention: typeof r.cursor?.attention === "string" ? (r.cursor.attention as string) : null,
      historySince: (r.cursor?.historySince as string | null) ?? null,
      floor: (r.cursor?.floor as string | null) ?? null,
    })), ...organic],
    running: j.n > 0,
    queued: j.n,
    lastRefresh: done.length ? new Date(Math.min(...done)) : null,
  };
}

// ------------------------------------------------------------------------------- detail

export async function libraryDetail(tx: Db, brandId: string, assetId: string, accountIds: string[], since: string | null, until: string) {
  const [asset] = await tx<Record<string, unknown>[]>`select a.*, v.original_filename, v.storage_key, v.transcript, v.status as video_status
    from library_assets a left join videos v on v.id = a.video_id where a.id = ${assetId} and a.brand_id = ${brandId}`;
  if (!asset) return null;
  if (asset.merged_into) return { mergedInto: asset.merged_into as string };
  const creatives = await tx<{ creative_meta_id: string; ad_account_meta_id: string; name: string | null; primary_text: string | null; headline: string | null; description: string | null; cta_type: string | null; link_url: string | null; is_multi_asset: boolean; child_keys: Array<{ kind: string; key: string }>; thumbnail_url: string | null }[]>`
    select creative_meta_id, ad_account_meta_id, name, primary_text, headline, description, cta_type, link_url, is_multi_asset, child_keys, thumbnail_url
    from library_creatives where asset_id = ${assetId} order by last_synced_at desc limit 20`;
  const ads = await tx<Record<string, unknown>[]>`
    select la.ad_account_meta_id, la.ad_meta_id, la.insights_only, la.creative_meta_id, o.name as ad_name, o.effective_status, o.status, o.meta_created_time,
      s.name as adset_name, s.start_time, s.end_time, c.name as campaign_name, c.meta_id as campaign_meta_id, ma.currency, ma.timezone_name,
      (select jsonb_build_object('spend', sum(d.spend_minor), 'impressions', sum(d.impressions), 'link_clicks', sum(d.link_clicks),
          'purchases', sum(coalesce((d.actions->>${PURCHASE_ACTION})::numeric, 0)), 'value', sum(coalesce((d.action_values->>${PURCHASE_ACTION})::numeric, 0)), 'days', count(*),
          'first', min(d.date)::text, 'last', max(d.date)::text)
        from insights_daily d where d.ad_account_meta_id = la.ad_account_meta_id and d.level = 'ad' and d.object_meta_id = la.ad_meta_id
          and d.date <= ${until}::date ${since ? tx`and d.date >= ${since}::date` : tx``}) as perf
    from library_ads la
    left join meta_objects o on o.ad_account_meta_id = la.ad_account_meta_id and o.level = 'ad' and o.meta_id = la.ad_meta_id
    left join meta_objects s on s.ad_account_meta_id = o.ad_account_meta_id and s.level = 'adset' and s.meta_id = o.parent_meta_id
    left join meta_objects c on c.ad_account_meta_id = o.ad_account_meta_id and c.level = 'campaign' and c.meta_id = o.campaign_meta_id
    left join asset_grants ag on ag.brand_id = la.brand_id and ag.kind = 'ad_account' and ag.meta_id = la.ad_account_meta_id
    left join meta_assets ma on ma.id = ag.asset_id
    where la.asset_id = ${assetId} and la.ad_account_meta_id = any(${accountIds})
    order by o.meta_created_time desc nulls last limit 50`;
  const trend = await tx<{ week: string; currency: string; spend: string; impressions: string; link_clicks: string; purchases: string }[]>`
    select date_trunc('week', d.date)::date::text as week, d.currency, sum(d.spend_minor)::text as spend, sum(d.impressions)::text as impressions,
      sum(d.link_clicks)::text as link_clicks, sum(coalesce((d.actions->>${PURCHASE_ACTION})::numeric, 0))::text as purchases
    from library_ads la join insights_daily d on d.ad_account_meta_id = la.ad_account_meta_id and d.level = 'ad' and d.object_meta_id = la.ad_meta_id
    where la.asset_id = ${assetId} and la.ad_account_meta_id = any(${accountIds}) and d.date <= ${until}::date ${since ? tx`and d.date >= ${since}::date` : tx``}
    group by 1, 2 order by 1 limit 160`;
  const history = await tx<{ at: Date; target: string; from: string | null; to: string | null }[]>`
    select l.created_at as at, l.target, l.detail->>'from' as from, l.detail->>'to' as to from audit_log l
    where l.brand_id = ${brandId} and l.action = 'object.status_changed'
      and l.target in (select 'ad:' || ad_meta_id from library_ads where asset_id = ${assetId})
    order by l.created_at desc limit 30`;
  const schedule = asset.video_id
    ? await tx<{ id: string; status: string; slot_start: Date | null; slot_end: Date | null; timezone: string; batch_id: string; batch_status: string; ad_meta_id: string | null; ad_account_meta_id: string | null }[]>`
        select i.id, i.status, i.slot_start, i.slot_end, i.timezone, i.batch_id, b.status as batch_status, i.ad_meta_id, t.ad_account_meta_id
        from schedule_items i join schedule_batches b on b.id = i.batch_id left join launch_templates t on t.id = b.template_id
        where i.video_id = ${asset.video_id as string} order by i.created_at desc limit 10`.catch(() => [])
    : [];
  const downloads = await tx<{ id: string; target: string; status: string; quality: string | null; mime: string | null; width: number | null; height: number | null; duration_ms: number | null; sha256: string | null; bytes_total: string | null; bytes_done: string | null; error: string | null; storage_key: string | null; drive_file_id: string | null; updated_at: Date }[]>`
    select id, target, status, quality, mime, width, height, duration_ms, sha256, bytes_total::text, bytes_done::text, error, storage_key, drive_file_id, updated_at
    from media_downloads where asset_id = ${assetId} order by target`;
  const keys = await tx<{ ad_account_meta_id: string; key_kind: string; meta_key: string }[]>`select ad_account_meta_id, key_kind, meta_key from library_asset_keys where asset_id = ${assetId} order by key_kind, meta_key`;
  return { asset, creatives, ads, trend, history, schedule, downloads, keys };
}
