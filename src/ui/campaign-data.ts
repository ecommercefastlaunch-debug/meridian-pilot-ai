import type { Tx } from "@/lib/db";
import type { Preset } from "@/domain/measurement";
import { toPhpMinor } from "./fx";

export interface CampaignRow {
  meta_id: string;
  ad_account_meta_id: string;
  name: string;
  status: string | null;
  effective_status: string | null;
  objective: string | null;
  daily_budget_minor: bigint | null;
  lifetime_budget_minor: bigint | null;
  is_budget_owner: boolean;
  management: string;
  pause_reason: string | null;
  currency: string | null;
  adset_daily_budget_minor: bigint | null;
  spend: bigint | null;
  impressions: bigint | null;
  clicks: bigint | null;
  purchases: bigint | null;
  leads: bigint | null;
  registrations: bigint | null;
  revenue: bigint | null;
  days: number;
  reviews: number;
}

/** Campaigns in the accounts in scope, with stored (never live) metrics for the window. */
/** Rank by spend; across currencies, by the PHP equivalent at the owner's reporting rate (display only). */
export const bySpend = (a: { spend: bigint | null; currency: string | null }, b: { spend: bigint | null; currency: string | null }) => {
  const v = (x: typeof a) => (x.spend === null ? -1n : x.currency ? (toPhpMinor(x.spend, x.currency) ?? x.spend) : x.spend);
  const d = v(b) - v(a);
  return d > 0n ? 1 : d < 0n ? -1 : 0;
};

export async function loadCampaigns(tx: Tx, brandId: string, accountIds: string[], since: string, until: string, onlyId?: string) {
  const rows = await tx<CampaignRow[]>`
    select o.meta_id, o.ad_account_meta_id, o.name, o.status, o.effective_status, o.objective, o.daily_budget_minor, o.lifetime_budget_minor, o.is_budget_owner,
      o.management, o.pause_reason, ma.currency,
      (select sum(c.daily_budget_minor)::bigint from meta_objects c where c.brand_id = o.brand_id and c.campaign_meta_id = o.meta_id and c.level = 'adset' and c.is_budget_owner and c.status = 'ACTIVE') as adset_daily_budget_minor,
      i.spend, i.impressions, i.clicks, i.purchases, i.leads, i.registrations, i.revenue, coalesce(i.days, 0)::int as days,
      (select count(*)::int from proposals p left join meta_objects t on t.meta_id = p.target_meta_id
        where p.brand_id = o.brand_id and p.status = 'pending' and (p.target_meta_id = o.meta_id or t.campaign_meta_id = o.meta_id)) as reviews
    from meta_objects o
    left join meta_assets ma on ma.kind = 'ad_account' and ma.meta_id = o.ad_account_meta_id
    left join lateral (
      select sum(d.spend_minor)::bigint as spend, sum(d.impressions)::bigint as impressions, sum(d.outbound_clicks)::bigint as clicks,
        sum(coalesce((d.actions->>'purchase')::bigint, 0))::bigint as purchases, sum(coalesce((d.actions->>'lead')::bigint, 0))::bigint as leads,
        sum(coalesce((d.actions->>'complete_registration')::bigint, 0))::bigint as registrations,
        sum((d.action_values->>'purchase')::bigint)::bigint as revenue, count(*) as days
      from insights_daily d where d.brand_id = o.brand_id and d.level = 'campaign' and d.object_meta_id = o.meta_id and d.date between ${since} and ${until}
    ) i on true
    where o.brand_id = ${brandId} and o.level = 'campaign' and o.ad_account_meta_id = any(${accountIds})
      and coalesce(o.effective_status, '') not in ('DELETED', 'ARCHIVED')
      ${onlyId ? tx`and o.meta_id = ${onlyId}` : tx``}
    order by i.spend desc nulls last, o.name`;
  return [...rows].sort(bySpend);
}

/** What "a result" is for this campaign: decided by its own objective, so sales and lead campaigns are never added together. */
export function resultOf(c: Pick<CampaignRow, "objective" | "purchases" | "leads" | "registrations" | "days">, preset: Preset): { count: bigint | null; unit: string } {
  const obj = c.objective ?? (preset === "ecommerce" ? "OUTCOME_SALES" : "OUTCOME_LEADS");
  if (c.days === 0) return { count: null, unit: obj === "OUTCOME_SALES" ? "purchases" : preset === "paid_training" ? "registrations" : "leads" };
  if (obj === "OUTCOME_SALES") return { count: c.purchases ?? 0n, unit: "purchases" };
  if (obj === "OUTCOME_LEADS") return preset === "paid_training" ? { count: c.registrations ?? 0n, unit: "registrations" } : { count: c.leads ?? 0n, unit: "leads" };
  return { count: null, unit: obj.replace(/^OUTCOME_/, "").toLowerCase() };
}

export type StatusKey = "active" | "paused" | "issues";

export function statusOf(c: Pick<CampaignRow, "status" | "effective_status" | "pause_reason">): { key: StatusKey; label: string } {
  const eff = (c.effective_status ?? c.status ?? "").toUpperCase();
  if (eff === "DISAPPROVED" || eff === "WITH_ISSUES" || c.pause_reason === "rejected" || c.pause_reason === "restricted") return { key: "issues", label: eff === "DISAPPROVED" || c.pause_reason === "rejected" ? "Rejected" : "Has issues" };
  if (c.status === "ACTIVE" && (eff === "ACTIVE" || eff === "")) return { key: "active", label: "Active" };
  return { key: "paused", label: c.pause_reason === "emergency" ? "Paused (emergency)" : "Paused" };
}

export type SortKey = "spend" | "results" | "cpr" | "status";
export type SortDir = "asc" | "desc";
export const SORT_KEYS: SortKey[] = ["spend", "results", "cpr", "status"];
/** The direction a column sorts in when first clicked: most spend, most results, cheapest result, active first. */
export const FIRST_DIR: Record<SortKey, SortDir> = { spend: "desc", results: "desc", cpr: "asc", status: "asc" };
const STATUS_ORDER: Record<StatusKey, number> = { active: 0, issues: 1, paused: 2 };

/** Comparable value for a sort, or null when the row has nothing to compare (those always go last). */
function sortValue(c: CampaignRow, key: SortKey, preset: Preset): bigint | number | null {
  const php = (v: bigint) => (c.currency ? (toPhpMinor(v, c.currency) ?? v) : v);
  if (key === "status") return STATUS_ORDER[statusOf(c).key];
  if (key === "spend") return c.days ? php(c.spend ?? 0n) : null;
  const r = resultOf(c, preset);
  if (key === "results") return r.count;
  // cost per result: only where there is at least one result
  return r.count !== null && r.count > 0n && c.spend ? php(c.spend) * 1000n / r.count : null;
}

/** Sorts a copy. Ties keep spend order (highest first), then name. Results are only compared as counts. */
export function sortCampaigns(rows: CampaignRow[], key: SortKey, dir: SortDir, preset: Preset): CampaignRow[] {
  const base = [...rows].sort((a, b) => bySpend(a, b) || a.name.localeCompare(b.name));
  const rank = new Map(base.map((r, i) => [r.meta_id, i]));
  return base.sort((a, b) => {
    const va = sortValue(a, key, preset);
    const vb = sortValue(b, key, preset);
    if (va === null || vb === null) return va === vb ? rank.get(a.meta_id)! - rank.get(b.meta_id)! : va === null ? 1 : -1;
    const d = va < vb ? -1 : va > vb ? 1 : 0;
    return (dir === "asc" ? d : -d) || rank.get(a.meta_id)! - rank.get(b.meta_id)!;
  });
}
