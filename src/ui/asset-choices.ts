import { withSystem } from "@/lib/db";
import type { BusinessChoice, Choice } from "@/ui/account-filter";
export type { BusinessChoice, Choice } from "@/ui/account-filter";

/**
 * What an owner sees under "Set up each brand" on Connections: each brand's named accounts (one
 * Business Manager, ad account, Facebook Page and pixel each) and the choices for adding another,
 * taken from what the workspace's live Meta connections can see.
 */
export type AssetKind = "business" | "ad_account" | "page" | "dataset";

export interface AssetRow {
  id: string; kind: AssetKind; meta_id: string; name: string; currency: string | null; account_status: number | null;
  /** The owning Business Manager; for a pixel, the one that owns the ad account it was found on. */
  business_id: string | null; business_name: string | null;
  /** For a pixel: the ad account it was found on. */
  parent_meta_id: string | null; seen_on: string | null;
}

export interface Grant {
  grant_id: string; brand_id: string; asset_id: string | null; kind: string; meta_id: string;
  verification_status: string; verification_detail: string | null;
}

export interface AccountRow {
  id: string; brand_id: string; name: string; business_meta_id: string | null;
  ad_account_meta_id: string; page_meta_id: string; dataset_meta_id: string | null;
}

export const ACCOUNT_STATUS: Record<number, string> = { 1: "Active", 2: "Disabled", 3: "Unsettled", 7: "Pending review", 8: "Pending settlement", 9: "In grace period", 100: "Closing", 101: "Closed" };

export function businessLabel(id: string | null, name: string | null): string {
  if (name) return name;
  if (id) return `Business Manager ${id}`;
  return "No Business Manager shown by Meta";
}

export interface Workspace { assets: AssetRow[]; grants: Grant[]; accounts: AccountRow[] }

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
        case when ma.kind = 'dataset' then ma.parent_meta_id end as parent_meta_id,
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
    const accounts = await tx<AccountRow[]>`
      select ba.id, ba.brand_id, ba.name, ba.business_meta_id, ba.ad_account_meta_id, ba.page_meta_id, ba.dataset_meta_id
      from brand_accounts ba join brands b on b.id = ba.brand_id
      where b.tenant_id = ${tenantId}
      order by ba.created_at, ba.name`;
    return { assets, grants, accounts };
  });
}

export interface AccountView {
  id: string; name: string; businessId: string | null; businessLabel: string;
  adAccount: { metaId: string; name: string | null; currency: string | null; verification: string | null };
  page: { metaId: string; name: string | null };
  pixel: { metaId: string; name: string | null } | null;
}

export interface BrandSetup {
  accounts: AccountView[];
  /** Grants from before accounts existed that no account uses; they can be removed or left. */
  loose: (Grant & { name: string | null })[];
  businesses: BusinessChoice[];
  adAccounts: Choice[];
  pages: Choice[];
  pixels: Choice[];
}

const statusText = (s: number | null) => (s === null || s === 1 ? null : (ACCOUNT_STATUS[s] ?? `status ${s}`));

export function brandSetup(ws: Workspace, brandId: string, brandNames: Map<string, string> = new Map()): BrandSetup {
  const byMeta = new Map(ws.assets.map((a) => [`${a.kind}:${a.meta_id}`, a]));
  const bmName = new Map(ws.assets.filter((a) => a.kind === "business").map((a) => [a.meta_id, a.name]));
  const mine = ws.accounts.filter((a) => a.brand_id === brandId);
  const accounts: AccountView[] = mine.map((a) => {
    const ad = byMeta.get(`ad_account:${a.ad_account_meta_id}`);
    const grant = ws.grants.find((g) => g.brand_id === brandId && g.kind === "ad_account" && g.meta_id === a.ad_account_meta_id);
    const pixel = a.dataset_meta_id ? byMeta.get(`dataset:${a.dataset_meta_id}`) : null;
    return {
      id: a.id, name: a.name, businessId: a.business_meta_id, businessLabel: businessLabel(a.business_meta_id, a.business_meta_id ? (bmName.get(a.business_meta_id) ?? null) : null),
      adAccount: { metaId: a.ad_account_meta_id, name: ad?.name ?? null, currency: ad?.currency ?? null, verification: grant?.verification_status ?? null },
      page: { metaId: a.page_meta_id, name: byMeta.get(`page:${a.page_meta_id}`)?.name ?? null },
      pixel: a.dataset_meta_id ? { metaId: a.dataset_meta_id, name: pixel?.name ?? null } : null,
    };
  });
  const used = new Set(mine.flatMap((a) => [`ad_account:${a.ad_account_meta_id}`, `page:${a.page_meta_id}`, a.dataset_meta_id ? `dataset:${a.dataset_meta_id}` : ""]));
  const loose = ws.grants
    .filter((g) => g.brand_id === brandId && ["ad_account", "page", "dataset"].includes(g.kind) && !used.has(`${g.kind}:${g.meta_id}`))
    .map((g) => ({ ...g, name: byMeta.get(`${g.kind}:${g.meta_id}`)?.name ?? null }));

  // who already has each ad account: an account of this brand, or another brand
  const taken = new Map<string, string>();
  for (const g of ws.grants) if (g.kind === "ad_account" && g.brand_id !== brandId) taken.set(g.meta_id, `brand ${brandNames.get(g.brand_id) ?? "another brand"}`);
  for (const a of ws.accounts) taken.set(a.ad_account_meta_id, a.brand_id === brandId ? a.name : `brand ${brandNames.get(a.brand_id) ?? "another brand"}`);

  const rows = (k: AssetKind) => ws.assets.filter((a) => a.kind === k).sort((x, y) => x.name.localeCompare(y.name));
  const adAccounts: Choice[] = rows("ad_account").map((a) => ({
    id: a.id, metaId: a.meta_id, name: a.name, businessId: a.business_id, currency: a.currency, status: statusText(a.account_status), takenBy: taken.get(a.meta_id) ?? null,
  }));
  const pages: Choice[] = rows("page").map((a) => ({ id: a.id, metaId: a.meta_id, name: a.name, businessId: a.business_id }));
  const pixels: Choice[] = rows("dataset").map((a) => ({ id: a.id, metaId: a.meta_id, name: a.name, businessId: a.business_id, parent: a.parent_meta_id, seenOn: a.seen_on }));

  // every Business Manager that owns an ad account, plus the ones the person is a member of
  const counts = new Map<string | null, number>();
  for (const a of adAccounts) counts.set(a.businessId, (counts.get(a.businessId) ?? 0) + 1);
  const ids = new Set<string | null>([...counts.keys(), ...rows("business").map((b) => b.meta_id)]);
  const businesses: BusinessChoice[] = [...ids].map((id) => ({
    id: id ?? "_none", label: businessLabel(id, id ? (bmName.get(id) ?? null) : null), member: !!id && bmName.has(id), adAccounts: counts.get(id) ?? 0,
  })).sort((a, b) => (a.id === "_none" ? 1 : 0) - (b.id === "_none" ? 1 : 0) || Number(b.member) - Number(a.member) || a.label.localeCompare(b.label));

  return { accounts, loose, businesses, adAccounts, pages, pixels };
}
