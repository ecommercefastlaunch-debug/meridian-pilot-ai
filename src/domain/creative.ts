import type { Db } from "@/lib/db";
import { EVENT_ACTION_TYPE } from "./measurement";

/**
 * Creative comparison (Motion-style): every launched ad tied back to its variant, video and
 * footage group, with attention metrics that always carry their denominator. Paid outcomes come
 * from the CRM only when payment tracking is healthy; otherwise they are unknown, never zero.
 */
export interface CreativeRow {
  ad_meta_id: string;
  variant_id: string;
  video_id: string;
  footage_group: string;
  filename: string;
  hook_tag: string | null;
  headline: string;
  opening_line: string | null;
  first3s: string | null;
  thumbnail_key: string | null;
  spend_minor: bigint;
  currency: string | null;
  impressions: number;
  v3s: number | null;
  thruplays: number | null;
  p100: number | null;
  link_clicks: number;
  registrations: number;
  paid: number | null;
  flags: string[];
}

export async function creativeReport(db: Db, brandId: string, since: string, until: string): Promise<{ rows: CreativeRow[]; paidTracking: string; medians: { hookRate: number | null; paidPerMille: number | null } }> {
  const rows = await db<Omit<CreativeRow, "flags" | "paid">[]>`
    select ls.meta_id as ad_meta_id, va.id as variant_id, v.id as video_id, coalesce(v.source_group_id, v.id)::text as footage_group, v.original_filename as filename,
      va.hook_tag, va.headline, v.opening_line, v.first3s_description as first3s, v.thumbnail_key,
      coalesce(sum(i.spend_minor), 0)::bigint as spend_minor, max(i.currency) as currency, coalesce(sum(i.impressions), 0)::int as impressions,
      sum(i.video_3s_plays)::int as v3s, sum(i.video_thruplays)::int as thruplays, sum(i.video_p100)::int as p100, coalesce(sum(i.link_clicks), 0)::int as link_clicks,
      coalesce(sum((i.actions->>${EVENT_ACTION_TYPE.registration})::int), 0)::int as registrations
    from launch_steps ls join launches l on l.id = ls.launch_id
      join variants va on va.id = split_part(ls.step_key, ':', 2)::uuid join videos v on v.id = va.video_id
      left join insights_daily i on i.level = 'ad' and i.object_meta_id = ls.meta_id and i.date between ${since} and ${until}
    where l.brand_id = ${brandId} and ls.step_key like 'ad:%' and ls.status = 'done'
    group by ls.meta_id, va.id, v.id order by spend_minor desc`;
  const [th] = await db<{ status: string }[]>`select status from tracking_health where brand_id = ${brandId} and signal in ('crm:paid_enrollment','crm:purchase') order by checked_at desc limit 1`;
  const paidTracking = th?.status ?? "not_connected";
  const paidBy = new Map<string, number>();
  if (paidTracking === "healthy") {
    const c = await db<{ ad: string; n: number }[]>`select ad_meta_id as ad, count(*)::int as n from crm_events where brand_id = ${brandId} and event_type in ('paid_enrollment','purchase')
      and ad_meta_id is not null and occurred_at >= ${since}::date and occurred_at < (${until}::date + 1) group by ad_meta_id`;
    for (const r of c) paidBy.set(r.ad, r.n);
  }
  const out: CreativeRow[] = rows.map((r) => ({ ...r, paid: paidTracking === "healthy" ? paidBy.get(r.ad_meta_id) ?? 0 : null, flags: [] }));
  const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
  const hookRates = out.filter((r) => r.impressions >= 500 && r.v3s !== null).map((r) => r.v3s! / r.impressions);
  const paidRates = out.filter((r) => r.impressions >= 500 && r.paid !== null).map((r) => (r.paid! / r.impressions) * 1000);
  const medians = { hookRate: median(hookRates), paidPerMille: median(paidRates) };
  for (const r of out) {
    const hr = r.impressions >= 500 && r.v3s !== null ? r.v3s / r.impressions : null;
    if (hr !== null && medians.hookRate !== null && hr >= medians.hookRate * 1.2) {
      if (r.paid === null) r.flags.push("High attention; paid enrollments unknown while payment tracking is not healthy");
      else if (medians.paidPerMille !== null && (r.paid / r.impressions) * 1000 < medians.paidPerMille * 0.5) r.flags.push("High attention but few paid enrollments");
    }
    if (r.impressions < 500) r.flags.push("Under 500 impressions: too early to compare");
  }
  return { rows: out, paidTracking, medians };
}

/**
 * Profit reconciliation (Triple Whale-style, without invented attribution). Meta-attributed revenue
 * and CRM/payment revenue are separate columns. Contribution is shown only when the owner entered
 * fees and variable costs; CPA only for matured days. No customer data leaves this function.
 */
export interface Reconciliation {
  currency: string;
  spendMinor: bigint;
  metaRevenueMinor: bigint | null;
  crmRevenueMinor: bigint;
  refundsMinor: bigint;
  crmSales: number;
  refunds: number;
  matchedToAd: number;
  coveragePct: number | null;
  otherCurrencies: string[];
  feesMinor: bigint | null;
  variableCostMinor: bigint | null;
  contributionMinor: bigint | null;
  maturedCpaMinor: bigint | null;
  missing: string[];
  tracking: string;
}

/**
 * `orders`: the instants the order window starts and ends (end exclusive), for a caller comparing orders with account-local
 * spend days (the numbers reader passes the ad accounts' own midnights). Without it the order days are cut at the dates as the
 * database reads them, as before (the Costs and margin page).
 */
export async function reconcile(db: Db, brandId: string, offerId: string | null, since: string, until: string, maturityDays = 7, orders?: { from: Date; to: Date }): Promise<Reconciliation[]> {
  const spend = await db<{ currency: string; spend: bigint; value: bigint | null }[]>`select currency, coalesce(sum(spend_minor), 0)::bigint as spend,
      sum((action_values->>'purchase')::bigint)::bigint as value from insights_daily where brand_id = ${brandId} and level = 'account' and date between ${since} and ${until} group by currency`;
  const crm = await db<{ currency: string | null; event_type: string; n: number; value: bigint | null; matched: number }[]>`select currency, event_type, count(*)::int as n, sum(value_minor)::bigint as value,
      count(*) filter (where match_method = 'ad_id')::int as matched from crm_events where brand_id = ${brandId} and event_type in ('paid_enrollment','purchase','refund')
      and ${orders ? db`occurred_at >= ${orders.from} and occurred_at < ${orders.to}` : db`occurred_at >= ${since}::date and occurred_at < (${until}::date + 1)`} group by currency, event_type`;
  const costs = offerId ? await db<{ currency: string; payment_fee_bp: number | null; payment_fee_fixed_minor: bigint | null; variable_cost_minor: bigint | null }[]>`select * from offer_costs where offer_id = ${offerId}` : [];
  const [th] = await db<{ status: string }[]>`select status from tracking_health where brand_id = ${brandId} and signal in ('crm:paid_enrollment','crm:purchase') order by checked_at desc limit 1`;
  const matureUntil = new Date(`${until}T00:00:00Z`);
  matureUntil.setUTCDate(matureUntil.getUTCDate() - maturityDays);
  const currencies = [...new Set([...spend.map((s) => s.currency), ...crm.map((c) => c.currency).filter((c): c is string => !!c)])];
  return currencies.map((cur) => {
    const s = spend.find((x) => x.currency === cur);
    const sales = crm.filter((c) => c.currency === cur && c.event_type !== "refund");
    const refunds = crm.filter((c) => c.currency === cur && c.event_type === "refund");
    const crmRevenue = sales.reduce((a, c) => a + (c.value ?? 0n), 0n);
    const refundsMinor = refunds.reduce((a, c) => a + (c.value ?? 0n), 0n);
    const n = sales.reduce((a, c) => a + c.n, 0);
    const matched = sales.reduce((a, c) => a + c.matched, 0);
    const cost = costs.find((c) => c.currency === cur);
    const missing: string[] = [];
    if (!offerId) missing.push("Choose an offer to apply its fees and costs");
    else if (!cost) missing.push("Payment fees and variable cost per sale are not entered for this offer");
    if (th?.status !== "healthy") missing.push(`Payment tracking is ${th?.status ?? "not connected"}: CRM revenue may be incomplete`);
    if (crm.some((c) => c.currency === null)) missing.push("Some CRM events have no currency and are left out");
    const fees = cost ? (crmRevenue * BigInt(cost.payment_fee_bp ?? 0)) / 10_000n + BigInt(n) * BigInt(cost.payment_fee_fixed_minor ?? 0n) : null;
    const variable = cost?.variable_cost_minor !== null && cost?.variable_cost_minor !== undefined ? BigInt(n) * BigInt(cost.variable_cost_minor) : null;
    const contribution = s && fees !== null && variable !== null && th?.status === "healthy" ? crmRevenue - refundsMinor - fees - variable - s.spend : null;
    return {
      currency: cur, spendMinor: s?.spend ?? 0n, metaRevenueMinor: s?.value ?? null, crmRevenueMinor: crmRevenue, refundsMinor, crmSales: n, refunds: refunds.reduce((a, c) => a + c.n, 0),
      matchedToAd: matched, coveragePct: n ? Math.round((matched / n) * 100) : null, otherCurrencies: currencies.filter((c) => c !== cur), feesMinor: fees, variableCostMinor: variable,
      contributionMinor: contribution, maturedCpaMinor: null, missing, tracking: th?.status ?? "not_connected",
    };
  });
}

export async function maturedCpa(db: Db, brandId: string, since: string, until: string, maturityDays = 7): Promise<{ cutoff: string; byCurrency: Array<{ currency: string; spend: bigint; paid: number; cpa: bigint | null }> }> {
  const cut = new Date(`${until}T00:00:00Z`);
  cut.setUTCDate(cut.getUTCDate() - maturityDays);
  const cutoff = cut.toISOString().slice(0, 10);
  const rows = await db<{ currency: string; spend: bigint }[]>`select currency, coalesce(sum(spend_minor), 0)::bigint as spend from insights_daily where brand_id = ${brandId} and level = 'account' and date between ${since} and ${cutoff} group by currency`;
  const out = [];
  for (const r of rows) {
    const [c] = await db<{ n: number }[]>`select count(*)::int as n from crm_events where brand_id = ${brandId} and event_type in ('paid_enrollment','purchase') and currency = ${r.currency}
      and occurred_at >= ${since}::date and occurred_at < (${cutoff}::date + ${maturityDays}::int + 1)`;
    out.push({ currency: r.currency, spend: r.spend, paid: c.n, cpa: c.n ? r.spend / BigInt(c.n) : null });
  }
  return { cutoff, byCurrency: out };
}
