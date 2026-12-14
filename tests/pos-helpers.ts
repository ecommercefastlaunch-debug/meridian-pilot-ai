import { readFile } from "node:fs/promises";
import path from "node:path";
import { sql, withSystem, type Tx } from "@/lib/db";
import { env } from "@/lib/env";
import { encryptSecret, randomToken, sha256Hex } from "@/lib/crypto";
import { setAttributionEnabled } from "@/attribution/settings";

/**
 * Shared helpers for the sales attribution tests (tests/70- upward). Written once (Task 1) and not edited again: a later
 * task keeps its own helpers in its own test file. Every id here is obviously fake; the repository is public.
 */
export const SHOP_A = "900001", SHOP_B = "900002";
export const CAMPAIGN_1 = "120210000000000001", ADSET_A = "120210000000000101", ADSET_B = "120210000000000102";
export const AD_A = "120210000000000011", AD_B = "120210000000000022", POST_1 = "100000000000001_200000000000001";
/** A planted API key: tests assert it never appears in a log line, an error, a job row or a page. */
export const PLANTED_KEY = "PK_TEST_PLANTED_0000000000";

const MIGRATIONS = path.resolve(import.meta.dirname, "..", "migrations");

/** The owner switches sales attribution on for the brand, through the real path (one audit row). */
export async function enableAttribution(brandId: string, ownerId: string): Promise<void> {
  await withSystem((tx) => setAttributionEnabled(tx, brandId, true, { id: ownerId, role: "owner" }));
}

/**
 * A connected shop: adapter 'sim', status 'active' unless given, the key `encryptSecret(PLANTED_KEY)`, a random hook id and
 * secret (returned; only its SHA-256 is stored). `accounts` (the ad accounts that may earn credit) defaults to every ad
 * account granted to the brand. `watermarkAt` also sets the backfill cutoff.
 */
export async function seedPosConnection(
  brandId: string,
  o: { shopId?: string; status?: string; accounts?: string[]; moneyConfirmed?: boolean; watermarkAt?: Date; contract?: Record<string, unknown> } = {},
): Promise<{ id: string; hookId: string; hookSecret: string }> {
  const hookId = randomToken(24);
  const hookSecret = randomToken(32);
  const key = encryptSecret(PLANTED_KEY);
  return withSystem(async (tx) => {
    const [c] = await tx<{ id: string }[]>`
      insert into pos_connections (brand_id, provider, adapter, environment, shop_external_id, key_ciphertext, key_version, key_saved_at, hook_id,
        hook_secret_sha256, status, backfill_cutoff_at, watermark_at, money_confirmed_at, contract)
      values (${brandId}, 'pancake', 'sim', ${env().APP_ENV}, ${o.shopId ?? SHOP_A}, ${key.ciphertext}, ${key.keyVersion}, now(), ${hookId},
        ${sha256Hex(hookSecret)}, ${o.status ?? "active"}, ${o.watermarkAt ?? null}, ${o.watermarkAt ?? null}, ${o.moneyConfirmed ? new Date() : null},
        ${tx.json((o.contract ?? {}) as never)})
      returning id`;
    const accounts = o.accounts ?? (await tx<{ meta_id: string }[]>`select distinct meta_id from asset_grants where brand_id = ${brandId} and kind = 'ad_account'`).map((r) => r.meta_id);
    for (const a of accounts) await tx`insert into pos_shop_accounts (connection_id, brand_id, ad_account_meta_id) values (${c.id}, ${brandId}, ${a})`;
    return { id: c.id, hookId, hookSecret };
  });
}

/**
 * An ad in the mirror: meta_objects rows for the campaign, the ad set (`on conflict do nothing`) and the ad, plus its
 * library_ads row. Without `assetId` a library_assets row (kind 'video') is made first; with `creative` a library_creatives
 * row (that asset, `is_multi_asset` from `isMultiAsset`; kept if it exists) is added and the ad's creative_meta_id set.
 */
export async function seedAd(
  brandId: string,
  account: string,
  o: { ad: string; adset: string; campaign: string; name: string; creative?: string; assetId?: string; isMultiAsset?: boolean; management?: "monitor_only" | "managed" },
): Promise<{ assetId: string }> {
  const management = o.management ?? "monitor_only";
  return withSystem(async (tx) => {
    await tx`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, management)
      values (${brandId}, ${account}, 'campaign', ${o.campaign}, null, ${o.campaign}, ${`${o.name} campaign`}, 'ACTIVE', 'ACTIVE', ${management})
      on conflict do nothing`;
    await tx`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, management)
      values (${brandId}, ${account}, 'adset', ${o.adset}, ${o.campaign}, ${o.campaign}, ${`${o.name} ad set`}, 'ACTIVE', 'ACTIVE', ${management})
      on conflict do nothing`;
    let assetId = o.assetId;
    if (!assetId) {
      const [a] = await tx<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id)
        values (${brandId}, 'video', 'meta', ${o.name}, ${account}) returning id`;
      assetId = a.id;
    }
    if (o.creative) {
      await tx`insert into library_creatives (brand_id, ad_account_meta_id, creative_meta_id, asset_id, name, is_multi_asset)
        values (${brandId}, ${account}, ${o.creative}, ${assetId}, ${o.name}, ${o.isMultiAsset ?? false})
        on conflict do nothing`;
    }
    await tx`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, management, creative_meta_id)
      values (${brandId}, ${account}, 'ad', ${o.ad}, ${o.adset}, ${o.campaign}, ${o.name}, 'ACTIVE', 'ACTIVE', ${management}, ${o.creative ?? null})`;
    await tx`insert into library_ads (brand_id, ad_account_meta_id, ad_meta_id, asset_id, creative_meta_id) values (${brandId}, ${account}, ${o.ad}, ${assetId}, ${o.creative ?? null})`;
    return { assetId };
  });
}

/**
 * One day of ad-level spend in insights_daily (`impressions` 1000 and currency 'PHP' unless given; `purchases` is Meta's
 * own purchase count). With `historySince`, sync_state (kind 'insights') says the account's history starts that day,
 * which is what `historyFrom` reads.
 */
export async function seedSpend(
  brandId: string,
  account: string,
  adId: string,
  date: string,
  spendMinor: bigint,
  o: { impressions?: number; purchases?: number; currency?: string; historySince?: string } = {},
): Promise<void> {
  const actions = o.purchases === undefined ? {} : { purchase: o.purchases };
  await withSystem(async (tx) => {
    await tx`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, actions)
      values (${brandId}, ${account}, 'ad', ${adId}, ${date}, ${o.currency ?? "PHP"}, ${spendMinor}, ${o.impressions ?? 1000}, ${tx.json(actions as never)})
      on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting)
      do update set spend_minor = excluded.spend_minor, impressions = excluded.impressions, currency = excluded.currency, actions = excluded.actions`;
    if (o.historySince) {
      const cursor = { historySince: o.historySince };
      await tx`insert into sync_state (brand_id, ad_account_meta_id, kind, last_success_at, cursor) values (${brandId}, ${account}, 'insights', now(), ${tx.json(cursor as never)})
        on conflict (brand_id, ad_account_meta_id, kind) do update set last_success_at = now(), cursor = excluded.cursor`;
    }
  });
}

class Undo extends Error {}

/**
 * Runs `fn` as if migration 0019 were not applied: one transaction deletes every pos_orders row (the rollback refuses
 * over imported orders), runs 0019_down.sql (begin/commit stripped), then `fn`, then always rolls back.
 *
 * WARNING: this transaction holds exclusive locks on the 21 tables of 0019 until it ends. Inside `fn` call ONLY functions
 * that take the passed `tx`. Anything that opens its own connection (`withSystem`, `withBrandScope`, `brandRead`,
 * `tick`, `drain`) waits for those locks forever.
 */
export async function without0019(fn: (tx: Tx) => Promise<void>): Promise<void> {
  const down = (await readFile(path.join(MIGRATIONS, "rollback", "0019_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
  try {
    await sql().begin(async (tx) => {
      await tx`select set_config('app.system', 'on', true)`;
      await tx`delete from pos_orders`;
      await tx.unsafe(down);
      await fn(tx);
      throw new Undo();
    });
  } catch (err) {
    if (!(err instanceof Undo)) throw err;
  }
}
