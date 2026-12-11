import type { Db } from "@/lib/db";
import { EVENT_ACTION_TYPE } from "@/domain/measurement";

/** The result each test is judged on: its own conversion event (purchases for a shop, registrations or leads otherwise). */
export const RESULT_LABEL: Record<string, { one: string; many: string }> = {
  purchase: { one: "purchase", many: "Purchases" }, registration: { one: "registration", many: "Registrations" }, lead: { one: "lead", many: "Leads" }, landing_page_view: { one: "landing page view", many: "Landing page views" },
};

/**
 * Audience test results, grouped by post and by test (one approved batch = one experiment).
 * Numbers come from synced Meta insights only (aggregated per ad set; no person-level data).
 * Ratios in totals are weighted: computed from summed spend, clicks and purchases, never averaged.
 * Amounts are never added across currencies.
 */

export const MIN_DAYS = 7;
export const PAUSE_MULTIPLE = 2.5;
export const ATTRIBUTION_LAG_DAYS = 7;
/** A leader needs this many results in each compared ad set, and a cost per result this much lower than the runner-up. */
export const MIN_RESULTS = 5;
export const MIN_GAP = 0.2;

export interface AudienceResult {
  audienceId: string; name: string; strategy: string; funnel: string; adsetId: string | null; status: string | null; currency: string; adAccountId: string | null;
  spend: bigint; impressions: bigint; linkClicks: bigint; purchases: bigint; value: bigint; days: number;
  readback: { lines: string[]; checked_at?: string } | null; effective: Record<string, unknown> | null; controls: { strict?: string[]; suggestions?: string[]; expansion?: string };
  decision: { label: string; tone: "ok" | "warn" | "stop" | "neutral"; why: string };
}

export interface Totals { currency: string; spend: bigint; impressions: bigint; linkClicks: bigint; purchases: bigint; value: bigint }

export interface AudienceTestGroup {
  batchId: string; name: string; postId: string | null; status: string; startAt: Date | null; endAt: Date | null; targetCpaMinor: bigint | null; targetRoas: string | null;
  event: string; skillVersion: string | null; planSource: string | null; prospecting: AudienceResult[]; retargeting: AudienceResult[]; totals: Totals[]; lastSync: Date | null;
}

export const ctr = (clicks: bigint, impressions: bigint) => (impressions > 0n ? Number(clicks) / Number(impressions) : null);
export const perUnit = (spend: bigint, n: bigint) => (n > 0n ? spend / n : null);
export const roas = (value: bigint, spend: bigint) => (spend > 0n ? Number(value) / Number(spend) : null);

/**
 * What the decision rules say about one ad set. Suggestions only: pausing or moving budget is a change
 * that goes through the review panel and needs approval.
 */
export function decide(r: Pick<AudienceResult, "funnel" | "spend" | "purchases" | "days" | "status">, opts: { targetCpaMinor: bigint | null; best: boolean; ended: boolean; event?: string; unclear?: boolean }): AudienceResult["decision"] {
  const one = RESULT_LABEL[opts.event ?? "purchase"]?.one ?? "result";
  if (r.funnel === "retargeting") return { label: "Read on its own", tone: "neutral", why: "Retargeting reaches people who already know you, so it is never compared with the new-people audiences." };
  if (opts.targetCpaMinor && r.purchases === 0n && r.spend >= (opts.targetCpaMinor * BigInt(Math.round(PAUSE_MULTIPLE * 10))) / 10n) {
    return { label: "Pause candidate", tone: "stop", why: `Spent at least ${PAUSE_MULTIPLE}× the target cost per ${one} with no ${one}. Pausing needs your approval in the review panel.` };
  }
  if (r.days < MIN_DAYS && !opts.ended) return { label: `Too early (${r.days} of ${MIN_DAYS} days)`, tone: "neutral", why: `Judged only after ${MIN_DAYS} days of delivery; numbers in the last ${ATTRIBUTION_LAG_DAYS} days can still change.` };
  if (r.purchases === 0n) return { label: `No ${one}s yet`, tone: "warn", why: opts.targetCpaMinor ? "Not yet at the pause threshold." : `Set a target cost per ${one} to get a pause threshold.` };
  if (opts.unclear) return { label: "No clear difference yet", tone: "neutral", why: `A leader needs at least ${MIN_RESULTS} ${one}s in each audience and a cost per ${one} ${Math.round(MIN_GAP * 100)}% lower than the next. Keep running to the end date.` };
  if (opts.best) return { label: `Lowest cost per ${one}`, tone: "ok", why: "Among the new-people audiences in this test. Observational: ad sets compete in the same auction and audiences can overlap." };
  return { label: "Keep running", tone: "neutral", why: "Within the rules; compare again as more days settle." };
}

export function totalsOf(rows: AudienceResult[]): Totals[] {
  const by = new Map<string, Totals>();
  for (const r of rows) {
    const t = by.get(r.currency) ?? { currency: r.currency, spend: 0n, impressions: 0n, linkClicks: 0n, purchases: 0n, value: 0n };
    t.spend += r.spend; t.impressions += r.impressions; t.linkClicks += r.linkClicks; t.purchases += r.purchases; t.value += r.value;
    by.set(r.currency, t);
  }
  return [...by.values()];
}

export async function attributionChoices(tx: Db, brandId: string): Promise<string[]> {
  const rows = await tx<{ a: string }[]>`select distinct attribution_setting as a from insights_daily where brand_id = ${brandId} and level = 'adset' order by 1`;
  return rows.length ? rows.map((r) => r.a) : ["account_default"];
}

export async function audienceTests(tx: Db, brandId: string, opts: { campaignMetaId?: string; accountIds: string[]; since: string; until: string; attribution: string; now?: Date }): Promise<AudienceTestGroup[]> {
  const raw = await tx<{
    batch_id: string; batch_name: string | null; batch_status: string; event: string | null; target_cpa_minor: bigint | null; target_roas: string | null; start_at: Date | null; end_at: Date | null; skill_version: string | null; plan_source: string | null;
    id: string; name: string; strategy: string; funnel: string; adset_meta_id: string | null; effective_status: string | null; ad_account_meta_id: string | null; currency: string | null; post_id: string | null;
    readback: AudienceResult["readback"]; effective_targeting: Record<string, unknown> | null; controls: AudienceResult["controls"];
    spend: bigint | null; impressions: bigint | null; link_clicks: bigint | null; purchases: bigint | null; value: bigint | null; days: number; fetched: Date | null; icur: string | null;
  }[]>`
    select b.id as batch_id, b.name as batch_name, b.status as batch_status, t.conversion_event as event, b.target_cpa_minor, b.target_roas::text as target_roas, t.start_at, t.end_at, mp.skill_version, mp.source as plan_source,
      a.id, a.name, a.strategy, a.funnel, a.adset_meta_id, o.effective_status, o.ad_account_meta_id, t.currency, it.source_post_id as post_id, a.readback, a.effective_targeting, a.controls,
      i.spend, i.impressions, i.link_clicks, i.purchases, i.value, coalesce(i.days, 0)::int as days, i.fetched, i.currency as icur
    from launch_audiences a
    join schedule_batches b on b.id = a.batch_id
    left join launch_templates t on t.id = b.template_id
    left join media_plans mp on mp.id = b.plan_id
    left join meta_objects o on o.brand_id = a.brand_id and o.level = 'adset' and o.meta_id = a.adset_meta_id
    left join lateral (select source_post_id from schedule_items where audience_row_id = a.id order by created_at limit 1) it on true
    left join lateral (
      select sum(d.spend_minor)::bigint as spend, sum(d.impressions)::bigint as impressions, sum(d.link_clicks)::bigint as link_clicks,
        sum(coalesce((d.actions->>coalesce((${tx.json(EVENT_ACTION_TYPE)}::jsonb)->>t.conversion_event, 'purchase'))::bigint, 0))::bigint as purchases, sum(coalesce((d.action_values->>'purchase')::bigint, 0))::bigint as value,
        count(*) filter (where coalesce(d.spend_minor, 0) > 0) as days, max(d.fetched_at) as fetched, max(d.currency) as currency
      from insights_daily d where d.brand_id = a.brand_id and d.level = 'adset' and d.object_meta_id = a.adset_meta_id
        and d.attribution_setting = ${opts.attribution} and d.date between ${opts.since} and ${opts.until}
    ) i on true
    where a.brand_id = ${brandId} and a.included and a.adset_meta_id is not null and b.purpose = 'audience_test'
      and (o.ad_account_meta_id is null or o.ad_account_meta_id = any(${opts.accountIds}))
      and (${opts.campaignMetaId ?? null}::text is null or o.campaign_meta_id = ${opts.campaignMetaId ?? null})
    order by b.created_at desc, (a.funnel = 'retargeting'), a.created_at`;

  const now = opts.now ?? new Date();
  const groups = new Map<string, AudienceTestGroup>();
  for (const r of raw) {
    let g = groups.get(r.batch_id);
    if (!g) {
      g = { batchId: r.batch_id, name: r.batch_name ?? "Audience test", postId: r.post_id, status: r.batch_status, startAt: r.start_at, endAt: r.end_at, targetCpaMinor: r.target_cpa_minor, targetRoas: r.target_roas, event: r.event ?? "purchase",
        skillVersion: r.skill_version, planSource: r.plan_source, prospecting: [], retargeting: [], totals: [], lastSync: null };
      groups.set(r.batch_id, g);
    }
    if (r.fetched && (!g.lastSync || r.fetched > g.lastSync)) g.lastSync = r.fetched;
    const row: AudienceResult = {
      audienceId: r.id, name: r.name, strategy: r.strategy, funnel: r.funnel, adsetId: r.adset_meta_id, status: r.effective_status, currency: r.icur ?? r.currency ?? "?", adAccountId: r.ad_account_meta_id,
      spend: r.spend ?? 0n, impressions: r.impressions ?? 0n, linkClicks: r.link_clicks ?? 0n, purchases: r.purchases ?? 0n, value: r.value ?? 0n, days: r.days,
      readback: r.readback, effective: r.effective_targeting, controls: r.controls ?? {}, decision: { label: "", tone: "neutral", why: "" },
    };
    (r.funnel === "retargeting" ? g.retargeting : g.prospecting).push(row);
  }
  for (const g of groups.values()) {
    const ended = !!g.endAt && g.endAt <= now;
    // the lowest cost per purchase among prospecting ad sets that are past the minimum, per currency
    const eligible = g.prospecting.filter((r) => r.purchases > 0n && (r.days >= MIN_DAYS || ended));
    const best = new Set<string>();
    const unclear = new Set<string>();
    for (const cur of new Set(eligible.map((r) => r.currency))) {
      const same = eligible.filter((r) => r.currency === cur);
      if (same.length < 2) continue; // a winner needs something to beat
      same.sort((x, y) => Number(perUnit(x.spend, x.purchases)! - perUnit(y.spend, y.purchases)!));
      const [a, b] = same.map((r) => Number(perUnit(r.spend, r.purchases)!));
      const clear = same.every((r) => r.purchases >= BigInt(MIN_RESULTS)) && a <= b * (1 - MIN_GAP);
      if (clear) best.add(same[0].audienceId);
      else for (const r of same) unclear.add(r.audienceId);
    }
    for (const r of [...g.prospecting, ...g.retargeting]) r.decision = decide(r, { targetCpaMinor: g.targetCpaMinor, best: best.has(r.audienceId), unclear: unclear.has(r.audienceId), ended, event: g.event });
    g.totals = totalsOf(g.prospecting);
  }
  return [...groups.values()];
}
