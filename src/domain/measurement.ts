import type { Db } from "@/lib/db";

/**
 * Measurement rules:
 *  - Ratios are ratios of totals (sum(spend)/sum(conversions)), never averages of daily ratios.
 *  - Exactly one Meta action type per business event; overlapping action types are never summed
 *    (e.g. "purchase" already includes "offsite_conversion.fb_pixel_purchase").
 *  - Reach and frequency come from Meta for the exact window and level; they are never summed.
 *  - Different currencies are kept apart; combining needs an explicit dated FX rate.
 *  - Missing/suppressed metrics are null ("unavailable"), never zero.
 *  - Meta-attributed revenue, reconciled (CRM/payment) revenue and contribution are separate numbers.
 */

export type Preset = "ecommerce" | "leadgen" | "paid_training";

/** One canonical Meta action type per business event. */
export const EVENT_ACTION_TYPE: Record<string, string> = {
  purchase: "purchase",
  lead: "lead",
  registration: "complete_registration",
  landing_page_view: "landing_page_view",
};

export interface PresetDef {
  label: string;
  primary: { event: string; source: "meta" | "crm"; label: string; costLabel: string };
  secondary: Array<{ event: string; source: "meta" | "crm"; label: string }>;
  metaOptimizationEvent: string; // custom_event_type for the ad set
  optimizationGoal: string;
  objective: string;
  valueMetric: "roas" | null;
}

export function presetDef(preset: Preset, opts: { crmQualifiedLeads?: boolean; paymentTracking?: boolean } = {}): PresetDef {
  switch (preset) {
    case "ecommerce":
      return {
        label: "Ecommerce",
        primary: { event: "purchase", source: "meta", label: "Purchases", costLabel: "Cost per purchase" },
        secondary: [{ event: "landing_page_view", source: "meta", label: "Landing page views" }],
        metaOptimizationEvent: "PURCHASE",
        optimizationGoal: "OFFSITE_CONVERSIONS",
        objective: "OUTCOME_SALES",
        valueMetric: "roas",
      };
    case "leadgen":
      return opts.crmQualifiedLeads
        ? {
            label: "Lead generation",
            primary: { event: "qualified_lead", source: "crm", label: "Qualified leads (CRM)", costLabel: "Cost per qualified lead" },
            secondary: [{ event: "lead", source: "meta", label: "Raw leads (Meta)" }],
            metaOptimizationEvent: "LEAD",
            optimizationGoal: "OFFSITE_CONVERSIONS",
            objective: "OUTCOME_LEADS",
            valueMetric: null,
          }
        : {
            label: "Lead generation",
            primary: { event: "lead", source: "meta", label: "Raw leads", costLabel: "Raw CPL (no CRM quality data)" },
            secondary: [],
            metaOptimizationEvent: "LEAD",
            optimizationGoal: "OFFSITE_CONVERSIONS",
            objective: "OUTCOME_LEADS",
            valueMetric: null,
          };
    case "paid_training":
      return {
        label: "Paid training",
        primary: opts.paymentTracking === false
          ? { event: "registration", source: "meta", label: "Registrations (payment tracking not connected)", costLabel: "Cost per registration" }
          : { event: "paid_enrollment", source: "crm", label: "Paid enrollments", costLabel: "Cost per paid enrollment" },
        secondary: [{ event: "registration", source: "meta", label: "Registrations" }],
        metaOptimizationEvent: "COMPLETE_REGISTRATION",
        optimizationGoal: "OFFSITE_CONVERSIONS",
        objective: "OUTCOME_LEADS",
        valueMetric: null,
      };
  }
}

export interface MetricDefinition {
  key: string;
  label: string;
  definition: string;
  source: string;
  delay: string;
}

export const METRIC_DEFINITIONS: MetricDefinition[] = [
  { key: "spend", label: "Spend", definition: "Amount spent in the account currency during the period.", source: "Meta Insights `spend`", delay: "Up to ~15 min; final after 28 days" },
  { key: "impressions", label: "Impressions", definition: "Times ads were on screen.", source: "Meta Insights", delay: "~15 min" },
  { key: "reach", label: "Reach", definition: "Unique people reached, deduplicated by Meta for this exact window and level. Never summed across days or objects.", source: "Meta Insights (window query)", delay: "~15 min; 13-month history for unique metrics" },
  { key: "frequency", label: "Frequency", definition: "Impressions ÷ reach for the same window and level.", source: "Derived from Meta reach", delay: "as reach" },
  { key: "cpm", label: "CPM", definition: "Spend ÷ impressions × 1,000 (ratio of totals).", source: "Derived", delay: "as spend" },
  { key: "outbound_clicks", label: "Outbound clicks", definition: "Clicks that take people off Meta to the destination.", source: "Meta `outbound_clicks`", delay: "~15 min" },
  { key: "ctr", label: "Outbound CTR", definition: "Outbound clicks ÷ impressions (ratio of totals).", source: "Derived", delay: "as clicks" },
  { key: "cpc", label: "CPC (outbound)", definition: "Spend ÷ outbound clicks. Uses outbound clicks, not all clicks.", source: "Derived", delay: "as clicks" },
  { key: "landing_page_views", label: "Landing page views", definition: "Loads of the destination after an ad click (needs the pixel).", source: "Meta action `landing_page_view`", delay: "Hours" },
  { key: "conversions", label: "Results", definition: "The preset's primary business event, one action type only.", source: "Meta action or CRM import", delay: "Days; recent days re-fetched until mature" },
  { key: "cpa", label: "Cost per result", definition: "Spend ÷ primary results (ratio of totals).", source: "Derived", delay: "as results" },
  { key: "roas", label: "Meta-attributed ROAS", definition: "Meta-attributed purchase value ÷ spend. Not reconciled revenue.", source: "Meta `action_values`", delay: "Days" },
  { key: "reconciled_revenue", label: "Reconciled revenue", definition: "Revenue from the signed CRM/payment import matched to ads.", source: "CRM import", delay: "As imported" },
  { key: "video_3s", label: "3-second plays", definition: "Plays of at least 3 seconds (Meta action `video_view`).", source: "Meta Insights", delay: "~15 min" },
  { key: "thruplays", label: "ThruPlays", definition: "Plays to completion or ≥15 s.", source: "Meta `video_thruplay_watched_actions`", delay: "~15 min" },
  { key: "hook_rate", label: "Hook rate", definition: "3-second plays ÷ impressions.", source: "Derived", delay: "~15 min" },
];

export interface Totals {
  currency: string;
  spendMinor: bigint;
  impressions: bigint;
  outboundClicks: bigint;
  landingPageViews: bigint;
  video3s: bigint;
  thruplays: bigint;
  p25: bigint;
  p50: bigint;
  p75: bigint;
  p100: bigint;
  actions: Record<string, number>;
  valueMinor: Record<string, bigint>;
  unavailable: Set<string>;
  days: number;
}

export function emptyTotals(currency: string): Totals {
  return { currency, spendMinor: 0n, impressions: 0n, outboundClicks: 0n, landingPageViews: 0n, video3s: 0n, thruplays: 0n, p25: 0n, p50: 0n, p75: 0n, p100: 0n, actions: {}, valueMinor: {}, unavailable: new Set(), days: 0 };
}

interface InsightDbRow {
  currency: string;
  date: Date | string;
  spend_minor: bigint | null;
  impressions: bigint | null;
  outbound_clicks: bigint | null;
  landing_page_views: bigint | null;
  video_3s_plays: bigint | null;
  video_thruplays: bigint | null;
  video_p25: bigint | null;
  video_p50: bigint | null;
  video_p75: bigint | null;
  video_p100: bigint | null;
  actions: Record<string, number>;
  action_values: Record<string, string>;
  unavailable: string[];
}

export function accumulate(t: Totals, r: InsightDbRow): Totals {
  if (r.currency !== t.currency) throw new Error("accumulate called across currencies");
  const add = (cur: bigint, v: bigint | null, key: string) => {
    if (v === null) {
      t.unavailable.add(key);
      return cur;
    }
    return cur + v;
  };
  t.spendMinor = add(t.spendMinor, r.spend_minor, "spend");
  t.impressions = add(t.impressions, r.impressions, "impressions");
  t.outboundClicks = add(t.outboundClicks, r.outbound_clicks, "outbound_clicks");
  t.landingPageViews = add(t.landingPageViews, r.landing_page_views, "landing_page_views");
  t.video3s = add(t.video3s, r.video_3s_plays, "video_3s");
  t.thruplays = add(t.thruplays, r.video_thruplays, "thruplays");
  t.p25 = add(t.p25, r.video_p25, "p25");
  t.p50 = add(t.p50, r.video_p50, "p50");
  t.p75 = add(t.p75, r.video_p75, "p75");
  t.p100 = add(t.p100, r.video_p100, "p100");
  for (const [k, v] of Object.entries(r.actions ?? {})) t.actions[k] = (t.actions[k] ?? 0) + Number(v);
  for (const [k, v] of Object.entries(r.action_values ?? {})) t.valueMinor[k] = (t.valueMinor[k] ?? 0n) + BigInt(v);
  for (const u of r.unavailable ?? []) t.unavailable.add(u);
  t.days += 1;
  return t;
}

/** Ratio helpers return null when the denominator is zero or the inputs are unavailable. */
export function ratio(num: bigint | number | null, den: bigint | number | null): number | null {
  if (num === null || den === null) return null;
  const d = Number(den);
  if (d === 0) return null;
  return Number(num) / d;
}

export interface Derived {
  cpm: number | null; // minor units per 1000 impressions
  ctr: number | null;
  cpcMinor: number | null;
  conversions: number | null;
  cpaMinor: number | null;
  valueMinor: bigint | null;
  roas: number | null;
  hookRate: number | null;
}

export function derive(t: Totals, primaryEvent: string, conversionsOverride?: number | null): Derived {
  const actionType = EVENT_ACTION_TYPE[primaryEvent];
  const conversions = conversionsOverride !== undefined ? conversionsOverride : actionType ? (t.actions[actionType] ?? 0) : null;
  const value = actionType ? (t.valueMinor[actionType] ?? null) : null;
  return {
    cpm: ratio(t.spendMinor * 1000n, t.impressions),
    ctr: ratio(t.outboundClicks, t.impressions),
    cpcMinor: ratio(t.spendMinor, t.outboundClicks),
    conversions,
    cpaMinor: conversions === null ? null : ratio(t.spendMinor, conversions),
    valueMinor: value,
    roas: value === null ? null : ratio(value, t.spendMinor),
    hookRate: ratio(t.video3s, t.impressions),
  };
}

export interface BrandMetrics {
  byCurrency: Map<string, Totals>;
  daily: Map<string, Array<{ date: string; spendMinor: bigint; conversions: number }>>;
  reach: Map<string, { reach: bigint | null; frequencyMilli: bigint | null }>;
  crm: Record<string, { count: number; valueMinor: bigint; matched: number; currency: string | null }>;
}

export function isoDate(d: Date | string): string {
  return typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10);
}

/** Read stored snapshots only. Never calls Meta. */
export async function brandMetrics(db: Db, brandId: string, since: string, until: string, opts: { level?: string; objectIds?: string[]; primaryEvent?: string } = {}): Promise<BrandMetrics> {
  const level = opts.level ?? "account";
  const rows = await db<(InsightDbRow & { object_meta_id: string })[]>`
    select object_meta_id, currency, date, spend_minor, impressions, outbound_clicks, landing_page_views, video_3s_plays, video_thruplays,
      video_p25, video_p50, video_p75, video_p100, actions, action_values, unavailable
    from insights_daily where brand_id = ${brandId} and level = ${level} and date between ${since} and ${until}
      ${opts.objectIds ? db`and object_meta_id = any(${opts.objectIds})` : db``}
    order by date`;
  const byCurrency = new Map<string, Totals>();
  const daily = new Map<string, Array<{ date: string; spendMinor: bigint; conversions: number }>>();
  const actionType = EVENT_ACTION_TYPE[opts.primaryEvent ?? "purchase"] ?? "purchase";
  for (const r of rows) {
    const t = byCurrency.get(r.currency) ?? emptyTotals(r.currency);
    byCurrency.set(r.currency, accumulate(t, r));
    const series = daily.get(r.currency) ?? [];
    const d = isoDate(r.date);
    const last = series[series.length - 1];
    if (last && last.date === d) {
      last.spendMinor += r.spend_minor ?? 0n;
      last.conversions += Number(r.actions?.[actionType] ?? 0);
    } else series.push({ date: d, spendMinor: r.spend_minor ?? 0n, conversions: Number(r.actions?.[actionType] ?? 0) });
    daily.set(r.currency, series);
  }
  const reachRows = await db<{ object_meta_id: string; reach: bigint | null; frequency_milli: bigint | null }[]>`
    select object_meta_id, reach, frequency_milli from insights_window where brand_id = ${brandId} and level = ${level} and since = ${since} and until = ${until}`;
  const reach = new Map(reachRows.map((r) => [r.object_meta_id, { reach: r.reach, frequencyMilli: r.frequency_milli }]));
  const crmRows = await db<{ event_type: string; n: bigint; value: bigint | null; matched: bigint; currency: string | null }[]>`
    select event_type, count(*)::bigint as n, sum(value_minor)::bigint as value, count(*) filter (where match_method <> 'none')::bigint as matched, min(currency) as currency
    from crm_events where brand_id = ${brandId} and occurred_at >= ${since}::date and occurred_at < (${until}::date + 1)
    group by event_type`;
  const crm: BrandMetrics["crm"] = {};
  for (const c of crmRows) crm[c.event_type] = { count: Number(c.n), valueMinor: c.value ?? 0n, matched: Number(c.matched), currency: c.currency };
  return { byCurrency, daily, reach, crm };
}

/** Paid outcomes per ad from the CRM/payment import (matched rows only). */
export async function crmOutcomesByAd(db: Db, brandId: string, eventType: string, since: Date, until: Date): Promise<Map<string, number>> {
  const rows = await db<{ ad_meta_id: string; n: bigint }[]>`
    select ad_meta_id, count(*)::bigint as n from crm_events
    where brand_id = ${brandId} and event_type = ${eventType} and ad_meta_id is not null and occurred_at between ${since} and ${until}
    group by ad_meta_id`;
  return new Map(rows.map((r) => [r.ad_meta_id, Number(r.n)]));
}

/**
 * Tracking health for CRM-sourced outcomes: if spend continues and no events of a tracked type
 * arrived for `staleHours`, the signal is 'down'. A tracked signal with no data is never read as zero.
 */
export async function evaluateTrackingHealth(db: Db, brandId: string, signal: string, eventType: string, staleHours: number, now = new Date()): Promise<"healthy" | "down" | "unknown"> {
  const [last] = await db<{ last: Date | null }[]>`select max(occurred_at) as last from crm_events where brand_id = ${brandId} and event_type = ${eventType}`;
  const [spend] = await db<{ s: bigint | null }[]>`select sum(spend_minor)::bigint as s from insights_daily where brand_id = ${brandId} and level = 'account' and date >= (now() - interval '2 days')::date`;
  let status: "healthy" | "down" | "unknown" = "unknown";
  let detail = "No events received yet";
  if (last.last) {
    const ageH = (now.getTime() - last.last.getTime()) / 3_600_000;
    status = ageH > staleHours && (spend.s ?? 0n) > 0n ? "down" : "healthy";
    detail = `Last ${eventType} event ${Math.round(ageH)}h ago`;
  }
  // a manual 'down' set by the owner wins until they clear it
  const [cur] = await db<{ status: string; detail: string }[]>`select status, detail from tracking_health where brand_id = ${brandId} and signal = ${signal}`;
  if (cur?.detail.startsWith("Manually marked")) return cur.status as "down";
  await db`insert into tracking_health (brand_id, signal, status, detail, last_event_at, checked_at) values (${brandId}, ${signal}, ${status}, ${detail}, ${last.last}, now())
    on conflict (brand_id, signal) do update set status = excluded.status, detail = excluded.detail, last_event_at = excluded.last_event_at, checked_at = now()`;
  const { raiseAlert, resolveAlert } = await import("./audit");
  if (status === "down") {
    await raiseAlert(db, {
      brandId, severity: "critical", kind: "tracking_down", dedupeKey: `tracking_down:${signal}`,
      title: `${eventType.replace(/_/g, " ")} tracking stopped`,
      body: `${detail} while ads are still spending. Results so far are kept, but budget increases are blocked and ${eventType.replace(/_/g, " ")} counts are treated as unknown until events arrive again.`,
      suggestedAction: "Check the payment or CRM webhook and the last successful event.",
    });
  } else if (status === "healthy") await resolveAlert(db, brandId, `tracking_down:${signal}`);
  return status;
}

// ------------------------------------------------------------------------------- portfolio & currencies

export interface PortfolioSummary {
  byCurrency: Array<{ currency: string; spendMinor: bigint; brands: number }>;
  /** Only present when every currency has a dated FX rate into `reportCurrency` for `fxDate`. */
  combined: { currency: string; spendMinor: bigint; fxDate: string; rates: Record<string, string> } | null;
  combinedUnavailableReason: string | null;
}

/**
 * Spend across brands. Currencies stay separate; a combined figure is produced only from explicit,
 * dated FX rates entered by a person (fx_rates), and the rate date is shown with it.
 */
export async function portfolioSummary(db: Db, brandIds: string[], since: string, until: string, reportCurrency?: string, fxDate?: string): Promise<PortfolioSummary> {
  const rows = await db<{ currency: string; spend: bigint; brands: bigint }[]>`
    select currency, coalesce(sum(spend_minor),0)::bigint as spend, count(distinct brand_id)::bigint as brands from insights_daily
    where brand_id = any(${brandIds}) and level = 'account' and date between ${since} and ${until} group by currency order by currency`;
  const byCurrency = rows.map((r) => ({ currency: r.currency, spendMinor: r.spend, brands: Number(r.brands) }));
  if (byCurrency.length <= 1) {
    const only = byCurrency[0];
    return { byCurrency, combined: null, combinedUnavailableReason: only ? null : "No data" };
  }
  if (!reportCurrency || !fxDate) return { byCurrency, combined: null, combinedUnavailableReason: "Multiple currencies: shown separately. Enter dated FX rates to see a combined total." };
  let total = 0n;
  const rates: Record<string, string> = {};
  for (const c of byCurrency) {
    if (c.currency === reportCurrency) {
      total += c.spendMinor;
      continue;
    }
    const [fx] = await db<{ rate_micros: bigint }[]>`select rate_micros from fx_rates where rate_date = ${fxDate} and from_currency = ${c.currency} and to_currency = ${reportCurrency}`;
    if (!fx) return { byCurrency, combined: null, combinedUnavailableReason: `No ${c.currency}→${reportCurrency} rate for ${fxDate}` };
    const { convert } = await import("@/lib/money");
    total += convert({ minor: c.spendMinor, currency: c.currency }, reportCurrency, fx.rate_micros).minor;
    rates[`${c.currency}->${reportCurrency}`] = (Number(fx.rate_micros) / 1e6).toString();
  }
  return { byCurrency, combined: { currency: reportCurrency, spendMinor: total, fxDate, rates }, combinedUnavailableReason: null };
}

// ------------------------------------------------------------------------------- breakdowns

/** Breakdown combinations the app offers, and metrics Meta does not return for them. */
export const BREAKDOWN_COMBINATIONS: Record<string, { label: string; unavailable: string[] }> = {
  age: { label: "Age", unavailable: [] },
  gender: { label: "Gender", unavailable: [] },
  "age,gender": { label: "Age × gender", unavailable: [] },
  country: { label: "Country", unavailable: [] },
  region: { label: "Region", unavailable: [] },
  publisher_platform: { label: "Platform", unavailable: [] },
  "platform_position,publisher_platform": { label: "Placement", unavailable: [] },
  device_platform: { label: "Device", unavailable: [] },
  hourly_stats_aggregated_by_advertiser_time_zone: { label: "Hour of day", unavailable: ["reach", "frequency"] },
};

export function checkBreakdown(breakdowns: string[], metrics: string[]): { ok: boolean; key: string; unavailableMetrics: string[]; problem: string | null } {
  const key = [...breakdowns].sort().join(",");
  const combo = BREAKDOWN_COMBINATIONS[key];
  if (!combo) return { ok: false, key, unavailableMetrics: metrics, problem: `Meta does not support the breakdown combination "${breakdowns.join(" + ")}" in this dashboard. Choose one of: ${Object.values(BREAKDOWN_COMBINATIONS).map((c) => c.label).join(", ")}.` };
  const unavailableMetrics = metrics.filter((m) => combo.unavailable.includes(m));
  return { ok: true, key, unavailableMetrics, problem: unavailableMetrics.length ? `${unavailableMetrics.join(", ")} not available with ${combo.label}; shown as unavailable.` : null };
}
