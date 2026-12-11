import { withSystem } from "@/lib/db";

/**
 * What an owner can set up for each brand on the Connections page: every Business Manager, ad
 * account, Facebook Page and pixel the workspace's live Meta connections can see. A brand can have
 * several of each; an ad account belongs to one brand only.
 */
export type PickKind = "business" | "ad_account" | "page" | "dataset";
export const PICK_KINDS: PickKind[] = ["business", "ad_account", "page", "dataset"];

export interface PickItem {
  id: string;
  metaId: string;
  name: string;
  currency: string | null;
  /** Meta account_status: 1 active, 2 disabled, 3 unsettled, 7/9 pending, 100/101 closing/closed */
  accountStatus: number | null;
  /** For a pixel: the ad account it was found on. */
  seenOn: string | null;
  /** The Business Manager that owns it, when Meta says. */
  businessId: string | null;
  businessName: string | null;
  /** An ad account can belong to one brand only. */
  usedElsewhere: boolean;
}

export interface PickGroup {
  /** Business Manager id, or null when Meta did not say (no business permission, or a personal account). */
  businessId: string | null;
  label: string;
  /** One of the Business Managers set up for this brand: listed first. */
  ofBrand: boolean;
  items: PickItem[];
}

export interface AssetRow {
  id: string; kind: PickKind; meta_id: string; name: string; currency: string | null; account_status: number | null;
  business_id: string | null; business_name: string | null; seen_on: string | null;
}

export interface Grant {
  grant_id: string; brand_id: string; asset_id: string | null; kind: string; meta_id: string;
  verification_status: string; verification_detail: string | null;
}

export const ACCOUNT_STATUS: Record<number, string> = { 1: "Active", 2: "Disabled", 3: "Unsettled", 7: "Pending review", 8: "Pending settlement", 9: "In grace period", 100: "Closing", 101: "Closed" };

export function businessLabel(id: string | null, name: string | null): string {
  if (name) return name;
  if (id) return `Business Manager ${id}`;
  return "Business Manager not shown by Meta";
}

const toItem = (r: AssetRow, usedElsewhere: boolean): PickItem => ({
  id: r.id, metaId: r.meta_id, name: r.name, currency: r.currency, accountStatus: r.account_status, seenOn: r.seen_on,
  businessId: r.business_id, businessName: r.business_name, usedElsewhere,
});

/**
 * Groups keep Meta's own names. The brand's own Business Managers come first, then other named
 * ones, then ones known only by id, then "not shown". Business Managers themselves form one group.
 */
export function groupChoices(rows: (AssetRow & { used_elsewhere?: boolean })[], brandBusinessIds: string[] = []): Record<PickKind, PickGroup[]> {
  const mine = new Set(brandBusinessIds);
  const out: Record<PickKind, Map<string, PickGroup>> = { business: new Map(), ad_account: new Map(), page: new Map(), dataset: new Map() };
  for (const r of rows) {
    const key = r.kind === "business" ? "_bm" : (r.business_id ?? "");
    const groups = out[r.kind];
    if (!groups.has(key)) {
      groups.set(key, r.kind === "business"
        ? { businessId: null, label: "Business Managers you are in", ofBrand: false, items: [] }
        : { businessId: r.business_id, label: businessLabel(r.business_id, r.business_name), ofBrand: !!r.business_id && mine.has(r.business_id), items: [] });
    }
    groups.get(key)!.items.push(toItem(r, !!r.used_elsewhere));
  }
  const rank = (g: PickGroup) => (g.ofBrand ? 0 : g.businessId === null ? 3 : g.label.startsWith("Business Manager ") ? 2 : 1);
  const sorted = (m: Map<string, PickGroup>) => [...m.values()]
    .map((g) => ({ ...g, items: g.items.sort((a, b) => (a.accountStatus === 1 ? 0 : 1) - (b.accountStatus === 1 ? 0 : 1) || a.name.localeCompare(b.name)) }))
    .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  return { business: sorted(out.business), ad_account: sorted(out.ad_account), page: sorted(out.page), dataset: sorted(out.dataset) };
}

/** Lower-case search over name, id, Business Manager and (for pixels) the ad account it is on. */
export function matches(r: AssetRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [r.name, r.meta_id, r.business_name, r.business_id, r.seen_on].some((v) => v?.toLowerCase().includes(q));
}

export interface Workspace {
  assets: AssetRow[];
  grants: Grant[];
}

/**
 * Read with the system role: asset tables carry no brand, and "used by another brand" needs the
 * workspace's other grants, which brand-scoped reads cannot see. Only the tenant's own rows are read.
 */
export async function loadWorkspace(tenantId: string): Promise<Workspace> {
  return withSystem(async (tx) => {
    const assets = await tx<AssetRow[]>`
      select distinct on (ma.kind, ma.meta_id)
        ma.id, ma.kind, ma.meta_id, ma.name, ma.currency, ma.account_status,
        case when ma.kind = 'business' then ma.meta_id else coalesce(ma.business_meta_id, pa.business_meta_id) end as business_id,
        case when ma.kind = 'business' then ma.name else b.name end as business_name,
        pa.name as seen_on
      from meta_assets ma
      join meta_connections mc on mc.id = ma.connection_id and mc.status = 'active'
      left join meta_assets pa on ma.kind = 'dataset' and pa.connection_id = ma.connection_id and pa.kind = 'ad_account' and pa.meta_id = ma.parent_meta_id
      left join meta_assets b on b.connection_id = ma.connection_id and b.kind = 'business' and b.meta_id = coalesce(ma.business_meta_id, pa.business_meta_id)
      where ma.tenant_id = ${tenantId} and ma.kind in ('business', 'ad_account', 'page', 'dataset')
      order by ma.kind, ma.meta_id, ma.last_seen_at desc`;
    const grants = await tx<Grant[]>`
      select ag.id as grant_id, ag.brand_id, ag.asset_id, ag.kind, ag.meta_id, ag.verification_status, ag.verification_detail
      from asset_grants ag join brands b on b.id = ag.brand_id
      where b.tenant_id = ${tenantId}
      order by ag.kind, ag.created_at`;
    return { assets, grants };
  });
}

export interface BrandAssets {
  /** What the brand has, per kind, with names when Meta still lists the asset. */
  assigned: Record<PickKind, (Grant & { name: string | null; businessId: string | null; businessName: string | null; seenOn: string | null })[]>;
  /** What can still be added, per kind. */
  choices: Record<PickKind, PickGroup[]>;
}

export function brandAssets(ws: Workspace, brandId: string, query = ""): BrandAssets {
  const byMeta = new Map(ws.assets.map((a) => [`${a.kind}:${a.meta_id}`, a]));
  const mineGrants = ws.grants.filter((g) => g.brand_id === brandId);
  const mineIds = new Set(mineGrants.map((g) => g.asset_id));
  const mineMeta = new Set(mineGrants.map((g) => `${g.kind}:${g.meta_id}`));
  const takenAccounts = new Set(ws.grants.filter((g) => g.kind === "ad_account" && g.brand_id !== brandId).map((g) => g.meta_id));
  const assigned = { business: [], ad_account: [], page: [], dataset: [] } as BrandAssets["assigned"];
  for (const g of mineGrants) {
    if (!(g.kind in assigned)) continue;
    const a = byMeta.get(`${g.kind}:${g.meta_id}`);
    assigned[g.kind as PickKind].push({ ...g, name: a?.name ?? null, businessId: a?.business_id ?? null, businessName: a?.business_name ?? null, seenOn: a?.seen_on ?? null });
  }
  const brandBms = assigned.business.map((g) => g.meta_id);
  const open = ws.assets
    .filter((a) => !mineIds.has(a.id) && !mineMeta.has(`${a.kind}:${a.meta_id}`) && matches(a, query))
    .map((a) => ({ ...a, used_elsewhere: a.kind === "ad_account" && takenAccounts.has(a.meta_id) }));
  return { assigned, choices: groupChoices(open, brandBms) };
}

/** Names for what a brand already has, so a list shows "OGIMI Main" rather than a bare id. */
export async function assetNames(tenantId: string, metaIds: string[]): Promise<Map<string, string>> {
  if (metaIds.length === 0) return new Map();
  const rows = await withSystem((tx) => tx<{ meta_id: string; name: string }[]>`
    select distinct on (meta_id) meta_id, name from meta_assets where tenant_id = ${tenantId} and meta_id = any(${metaIds}) order by meta_id, last_seen_at desc`);
  return new Map(rows.map((r) => [r.meta_id, r.name]));
}
