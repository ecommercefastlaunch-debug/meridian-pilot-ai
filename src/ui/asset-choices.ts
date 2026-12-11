import { withSystem } from "@/lib/db";

/** What an owner can pick on Brand setup: every ad account, Page and pixel the workspace's live
 * Meta connections can see, grouped by the Business Manager that owns it. */
export type PickKind = "ad_account" | "page" | "dataset";

export interface PickItem {
  id: string;
  metaId: string;
  name: string;
  currency: string | null;
  /** Meta account_status: 1 active, 2 disabled, 3 unsettled, 7/9 pending, 100/101 closing/closed */
  accountStatus: number | null;
  /** For a pixel: the ad account it was found on. */
  seenOn: string | null;
  /** An ad account can belong to one brand only. */
  usedElsewhere: boolean;
}

export interface PickGroup {
  /** Business Manager id, or null when Meta did not say (no business permission, or a personal account). */
  businessId: string | null;
  label: string;
  items: PickItem[];
}

interface Row {
  id: string; kind: PickKind; meta_id: string; name: string; currency: string | null; account_status: number | null;
  business_id: string | null; business_name: string | null; seen_on: string | null; used_elsewhere: boolean;
}

export const ACCOUNT_STATUS: Record<number, string> = { 1: "Active", 2: "Disabled", 3: "Unsettled", 7: "Pending review", 8: "Pending settlement", 9: "In grace period", 100: "Closing", 101: "Closed" };

export function businessLabel(id: string | null, name: string | null): string {
  if (name) return name;
  if (id) return `Business Manager ${id}`;
  return "Business Manager not shown by Meta";
}

/** Groups keep Meta's own names; known businesses sort by name, then unnamed ones, then "not shown". */
export function groupChoices(rows: Row[]): Record<PickKind, PickGroup[]> {
  const out: Record<PickKind, Map<string, PickGroup>> = { ad_account: new Map(), page: new Map(), dataset: new Map() };
  for (const r of rows) {
    const key = r.business_id ?? "";
    const groups = out[r.kind];
    if (!groups.has(key)) groups.set(key, { businessId: r.business_id, label: businessLabel(r.business_id, r.business_name), items: [] });
    groups.get(key)!.items.push({ id: r.id, metaId: r.meta_id, name: r.name, currency: r.currency, accountStatus: r.account_status, seenOn: r.seen_on, usedElsewhere: r.used_elsewhere });
  }
  const rank = (g: PickGroup) => (g.businessId === null ? 2 : g.label.startsWith("Business Manager ") ? 1 : 0);
  const sorted = (m: Map<string, PickGroup>) => [...m.values()]
    .map((g) => ({ ...g, items: g.items.sort((a, b) => (a.accountStatus === 1 ? 0 : 1) - (b.accountStatus === 1 ? 0 : 1) || a.name.localeCompare(b.name)) }))
    .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  return { ad_account: sorted(out.ad_account), page: sorted(out.page), dataset: sorted(out.dataset) };
}

/**
 * Read with the system role: asset tables carry no brand, and "used by another brand" needs the
 * workspace's other grants, which brand-scoped reads cannot see. Only the tenant's own rows are read.
 */
export async function assetChoices(tenantId: string, brandId: string, query = ""): Promise<Record<PickKind, PickGroup[]>> {
  const q = query.trim().slice(0, 80);
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await withSystem((tx) => tx<Row[]>`
    select distinct on (ma.kind, ma.meta_id)
      ma.id, ma.kind, ma.meta_id, ma.name, ma.currency, ma.account_status,
      coalesce(ma.business_meta_id, pa.business_meta_id) as business_id, b.name as business_name, pa.name as seen_on,
      exists (select 1 from asset_grants ag where ag.kind = 'ad_account' and ag.meta_id = ma.meta_id and ag.brand_id <> ${brandId}) as used_elsewhere
    from meta_assets ma
    join meta_connections mc on mc.id = ma.connection_id and mc.status = 'active'
    left join meta_assets pa on ma.kind = 'dataset' and pa.connection_id = ma.connection_id and pa.kind = 'ad_account' and pa.meta_id = ma.parent_meta_id
    left join meta_assets b on b.connection_id = ma.connection_id and b.kind = 'business' and b.meta_id = coalesce(ma.business_meta_id, pa.business_meta_id)
    where ma.tenant_id = ${tenantId} and ma.kind in ('ad_account', 'page', 'dataset')
      and not exists (select 1 from asset_grants ag where ag.asset_id = ma.id and ag.brand_id = ${brandId})
      and (${q} = '' or ma.name ilike ${like} or ma.meta_id ilike ${like} or b.name ilike ${like} or pa.name ilike ${like})
    order by ma.kind, ma.meta_id, ma.last_seen_at desc`);
  return groupChoices(rows);
}

/** Names for what the brand already has, so the list shows "OGIMI Main" rather than a bare id. */
export async function assetNames(tenantId: string, metaIds: string[]): Promise<Map<string, string>> {
  if (metaIds.length === 0) return new Map();
  const rows = await withSystem((tx) => tx<{ meta_id: string; name: string }[]>`
    select distinct on (meta_id) meta_id, name from meta_assets where tenant_id = ${tenantId} and meta_id = any(${metaIds}) order by meta_id, last_seen_at desc`);
  return new Map(rows.map((r) => [r.meta_id, r.name]));
}
