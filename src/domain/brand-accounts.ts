import type { Tx } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { audit } from "@/domain/audit";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";

/**
 * A brand's named Meta setups ("Account 1", "Account 2"): one Business Manager, one ad account, one
 * Facebook Page and at most one pixel each. asset_grants stays what sync, guards and launches read, so
 * saving or deleting an account adds and removes the brand's grants to match, never anything else.
 */
export class BrandAccountError extends UserError {}

export interface BrandAccountInput {
  tenantId: string;
  brandId: string;
  userId: string;
  /** Set when editing an existing account. */
  id?: string | null;
  name: string;
  /** The Business Manager picked first, or null for ad accounts Meta shows without one. */
  businessMetaId: string | null;
  adAccountAssetId: string;
  pageAssetId: string;
  datasetAssetId: string | null;
}

interface Row { id: string; name: string; business_meta_id: string | null; ad_account_meta_id: string; page_meta_id: string; dataset_meta_id: string | null }
type Kind = "ad_account" | "page" | "dataset";
const LABEL: Record<Kind, string> = { ad_account: "ad account", page: "Facebook Page", dataset: "pixel" };

async function asset(tx: Tx, tenantId: string, id: string, kind: Kind) {
  const [a] = await tx<{ id: string; meta_id: string; name: string; business_meta_id: string | null }[]>`
    select ma.id, ma.meta_id, ma.name, ma.business_meta_id from meta_assets ma
    join meta_connections mc on mc.id = ma.connection_id and mc.status = 'active'
    where ma.id = ${id} and ma.tenant_id = ${tenantId} and ma.kind = ${kind}`;
  if (!a) throw new BrandAccountError(`Choose the ${LABEL[kind]} again: it is no longer listed by Meta.`);
  return a;
}

/** Throws when taking this asset away from the brand would break something in progress. */
export async function assertRemovable(tx: Tx, brandId: string, kind: string, metaId: string): Promise<void> {
  if (kind === "ad_account") {
    const [busy] = await tx<{ why: string }[]>`
      select 'it has campaigns this app manages' as why from meta_objects where brand_id = ${brandId} and ad_account_meta_id = ${metaId} and management = 'managed'
      union all
      select 'a launch is in progress in it' from launches where brand_id = ${brandId} and ad_account_meta_id = ${metaId} and status in ('checking','ready','creating','activating','active')
      limit 1`;
    if (busy) throw new BrandAccountError(`This ad account can't be removed while ${busy.why}. Stop that first.`);
  }
  if (kind === "page" || kind === "dataset") {
    const [busy] = await tx`select 1 from launches where brand_id = ${brandId} and status in ('checking','ready','creating','activating','active')
      and ${kind === "page" ? tx`page_meta_id` : tx`dataset_meta_id`} = ${metaId} limit 1`;
    if (busy) throw new BrandAccountError(`This ${kind === "page" ? "Page" : "pixel"} can't be removed while a launch that uses it is in progress.`);
  }
}

const parts = (r: Pick<Row, "ad_account_meta_id" | "page_meta_id" | "dataset_meta_id">): [Kind, string][] =>
  ([["ad_account", r.ad_account_meta_id], ["page", r.page_meta_id], ["dataset", r.dataset_meta_id]] as [Kind, string | null][])
    .filter((p): p is [Kind, string] => !!p[1]);

/** Remove grants the old version of an account used that no account of the brand uses any more. */
async function releaseUnused(tx: Tx, brandId: string, userId: string, old: Row | null) {
  if (!old) return;
  const still = await tx<Row[]>`select * from brand_accounts where brand_id = ${brandId}`;
  const inUse = new Set(still.flatMap((r) => parts(r).map(([k, m]) => `${k}:${m}`)));
  for (const [kind, metaId] of parts(old)) {
    if (inUse.has(`${kind}:${metaId}`)) continue;
    await assertRemovable(tx, brandId, kind, metaId);
    const gone = await tx`delete from asset_grants where brand_id = ${brandId} and kind = ${kind} and meta_id = ${metaId} returning id`;
    if (gone.length) await audit(tx, { brandId, actor: `user:${userId}`, action: "asset.removed", target: metaId, detail: { kind, via: "account" } });
  }
}

async function ensureGrant(tx: Tx, i: BrandAccountInput, kind: Kind, a: { id: string; meta_id: string }) {
  const [have] = await tx`select 1 from asset_grants where brand_id = ${i.brandId} and kind = ${kind} and meta_id = ${a.meta_id}`;
  if (have) return;
  await tx`insert into asset_grants (brand_id, asset_id, kind, meta_id, created_by) values (${i.brandId}, ${a.id}, ${kind}, ${a.meta_id}, ${i.userId})`;
  await audit(tx, { brandId: i.brandId, actor: `user:${i.userId}`, action: "asset.mapped", target: a.meta_id, detail: { kind, via: "account" } });
  if (kind === "ad_account")
    await enqueue(tx, { kind: "verify_grant", lane: laneForAccount(a.meta_id), brandId: i.brandId, tenantId: i.tenantId, priority: 15, payload: { brandId: i.brandId, adAccountId: a.meta_id }, idempotencyKey: `verify:${i.brandId}:${a.meta_id}:${Date.now()}` });
}

/** Create or edit an account. Run inside a system transaction after the caller checked the owner role. */
export async function saveBrandAccount(tx: Tx, i: BrandAccountInput): Promise<{ id: string; created: boolean }> {
  const name = i.name.trim().replace(/\s+/g, " ");
  if (!name) throw new BrandAccountError("Give the account a name, for example Account 1.");
  if (name.length > 60) throw new BrandAccountError("Keep the account name under 60 characters.");
  await tx`select pg_advisory_xact_lock(hashtext(${`brand_accounts:${i.brandId}`}))`;

  const ad = await asset(tx, i.tenantId, i.adAccountAssetId, "ad_account");
  const page = await asset(tx, i.tenantId, i.pageAssetId, "page");
  const pixel = i.datasetAssetId ? await asset(tx, i.tenantId, i.datasetAssetId, "dataset") : null;
  // the ad account list is filtered by the Business Manager picked first; hold the server to the same rule
  if ((ad.business_meta_id ?? null) !== (i.businessMetaId ?? null))
    throw new BrandAccountError("That ad account is not in the chosen Business Manager. Pick the Business Manager first, then one of its ad accounts.");

  const [other] = await tx<{ name: string; brand: string; same: boolean }[]>`
    select ba.name, b.name as brand, ba.brand_id = ${i.brandId} as same from brand_accounts ba join brands b on b.id = ba.brand_id
    where ba.ad_account_meta_id = ${ad.meta_id} and ba.id is distinct from ${i.id ?? null}::uuid
    union all
    select '', b.name, false from asset_grants ag join brands b on b.id = ag.brand_id
    where ag.kind = 'ad_account' and ag.meta_id = ${ad.meta_id} and ag.brand_id <> ${i.brandId}
    limit 1`;
  if (other) throw new BrandAccountError(other.same ? `${ad.name} is already used by ${other.name}. An ad account goes in one account only.` : `${ad.name} belongs to the brand ${other.brand}. An ad account can belong to one brand only.`);
  const [dupe] = await tx`select 1 from brand_accounts where brand_id = ${i.brandId} and lower(btrim(name)) = lower(${name}) and id is distinct from ${i.id ?? null}::uuid`;
  if (dupe) throw new BrandAccountError(`This brand already has an account named ${name}.`);

  let old: Row | null = null;
  let id: string;
  if (i.id) {
    [old] = await tx<Row[]>`select * from brand_accounts where id = ${i.id} and brand_id = ${i.brandId} for update`;
    if (!old) throw new BrandAccountError("That account no longer exists. Reload the page.");
    await tx`update brand_accounts set name = ${name}, business_meta_id = ${i.businessMetaId}, ad_account_meta_id = ${ad.meta_id}, page_meta_id = ${page.meta_id},
      dataset_meta_id = ${pixel?.meta_id ?? null}, updated_at = now() where id = ${i.id}`;
    id = i.id;
  } else {
    [{ id }] = await tx<{ id: string }[]>`insert into brand_accounts (brand_id, name, business_meta_id, ad_account_meta_id, page_meta_id, dataset_meta_id, created_by)
      values (${i.brandId}, ${name}, ${i.businessMetaId}, ${ad.meta_id}, ${page.meta_id}, ${pixel?.meta_id ?? null}, ${i.userId}) returning id`;
  }
  await releaseUnused(tx, i.brandId, i.userId, old);
  await ensureGrant(tx, i, "ad_account", ad);
  await ensureGrant(tx, i, "page", page);
  if (pixel) await ensureGrant(tx, i, "dataset", pixel);
  await audit(tx, { brandId: i.brandId, actor: `user:${i.userId}`, action: i.id ? "brand_account.updated" : "brand_account.created", target: id,
    detail: { name, business: i.businessMetaId, adAccount: ad.meta_id, page: page.meta_id, pixel: pixel?.meta_id ?? null } });
  return { id, created: !i.id };
}

/** Delete an account; its ad account, Page and pixel leave the brand unless another account uses them. */
export async function deleteBrandAccount(tx: Tx, brandId: string, userId: string, id: string): Promise<string> {
  await tx`select pg_advisory_xact_lock(hashtext(${`brand_accounts:${brandId}`}))`;
  const [old] = await tx<Row[]>`delete from brand_accounts where id = ${id} and brand_id = ${brandId} returning *`;
  if (!old) throw new BrandAccountError("That account no longer exists. Reload the page.");
  await releaseUnused(tx, brandId, userId, old);
  await audit(tx, { brandId, actor: `user:${userId}`, action: "brand_account.deleted", target: id, detail: { name: old.name, adAccount: old.ad_account_meta_id } });
  return old.name;
}
