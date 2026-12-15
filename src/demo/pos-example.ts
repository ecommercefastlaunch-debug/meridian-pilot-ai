import { withSystem, type Tx } from "@/lib/db";
import { env } from "@/lib/env";
import { encryptSecret, randomToken, sha256Hex } from "@/lib/crypto";
import { addDaysLocal, localDate } from "@/domain/slots";
import { setAttributionEnabled } from "@/attribution/settings";
import { setRouteState } from "@/attribution/routes";
import { recordAudience } from "@/attribution/history";
import { rematchOrder } from "@/attribution/match";
import type { Scope } from "@/attribution/report";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import { parseLossless } from "@/pos/pancake/normalize";
import { SimShop } from "@/pos/sim";
import type { RawOrder } from "@/pos/types";

/**
 * The owner's worked example (design brief, acceptance A5.1) as demo data: two ads showing one video, each spending PHP 3,000
 * over one week. Ad A (broad ad set): 15 orders, 6 kept at PHP 1,200 → collected CPP PHP 500.00, ROAS 2.40×. Ad B (interest ad
 * set): 10 orders, 9 kept → PHP 333.33, 3.60×. The video: PHP 400.00, 3.00×. Around them, the cases the money rules exist
 * for: COD orders delivered on day 2 and collected on day 5, canceled and returned orders, delivered COD orders not yet
 * collected, a prepaid order refunded in full (shipping included), shipping charged and courier fees, and both PHP encodings.
 *
 * Production code with obviously synthetic ids and values only (the repository is public); it imports nothing from tests/.
 * It never runs in production. A simulated shop only: nothing here calls Pancake or Meta. Running it again changes nothing.
 */
export const EXAMPLE_IDS = {
  shop: "900101",
  campaign: "120210000000001001",
  adsetA: "120210000000001101",
  adsetB: "120210000000001102",
  adA: "120210000000001011",
  adB: "120210000000001022",
} as const;
const CREATIVE_A = "120210000000001901", CREATIVE_B = "120210000000001902";
const VIDEO_NAME = "Example video (DEMO)";
const LINK = "https://shop.example/example-video";
/** Not a key: the simulated shop reads nothing with it, but a connection without a saved key cannot be read at all. */
const SIM_KEY = "DEMO-SIMULATED-SHOP-NOT-A-KEY";
const SPEND_PER_AD = 300_000n;
const PURCHASES: Record<string, number[]> = { [EXAMPLE_IDS.adA]: [2, 2, 2, 2, 2, 2, 2], [EXAMPLE_IDS.adB]: [2, 2, 2, 2, 1, 1, 1] };
const BROAD = { geo_locations: { countries: ["PH"] }, age_min: 25, age_max: 54 };
const INTEREST = { ...BROAD, flexible_spec: [{ interests: [{ id: "6003000000001" }] }] };

type Kind = "collected" | "collected_php100" | "collected_shipping" | "collected_shipping_php100" | "canceled" | "returned" | "delivered" | "prepaid_refunded";

/** Provider time (zone-less UTC, as Pancake writes it) `days` after `day`, at `hour` UTC (02:00 UTC is 10:00 AM in Manila). */
const t = (day: string, days: number, hour: number) => `${addDaysLocal(day, days)}T${String(hour).padStart(2, "0")}:00:00`;

/** One synthetic Pancake order of `ad`, placed on `day`. */
function exampleOrder(n: number, ad: string, day: string, kind: Kind): Record<string, unknown> {
  const placed = t(day, 0, 2);
  const php100 = kind === "collected_php100" || kind === "collected_shipping_php100";
  const shipping = kind === "collected_shipping" || kind === "collected_shipping_php100";
  const unit = php100 ? 100 : 1;
  const money: Record<string, unknown> = { order_currency: php100 ? "PHP100" : "PHP", total_price: 1200 * unit, cod: (shipping ? 1300 : 1200) * unit };
  if (shipping) Object.assign(money, { shipping_fee: 100 * unit, partner_fee: 85 * unit });
  const h = (status: number, days: number, hour: number) => ({ status, updated_at: t(day, days, hour) });
  let history: Array<{ status: number; updated_at: string }>;
  let extra: Record<string, unknown> = {};
  switch (kind) {
    case "canceled":
      history = [h(0, 0, 2), h(6, 0, 6)];
      break;
    case "returned":
      history = [h(0, 0, 2), h(2, 1, 2), h(4, 3, 2), h(5, 6, 2)];
      break;
    case "delivered":
      history = [h(0, 0, 2), h(2, 1, 2), h(3, 2, 8)];
      break;
    case "prepaid_refunded":
      history = [h(0, 0, 2), h(2, 1, 2), h(3, 2, 8)];
      Object.assign(money, { cod: 0, prepaid: 1300, shipping_fee: 100 });
      extra = { refunds: [{ id: `EX-RF-${n}`, amount: 1300, inserted_at: t(day, 5, 4) }] };
      break;
    default:
      // delivered on day 2, collected on day 5
      history = [h(0, 0, 2), h(2, 1, 2), h(3, 1, 8), h(16, 4, 8)];
  }
  const last = history[history.length - 1];
  return {
    id: `900101${String(n).padStart(3, "0")}`,
    display_id: `EX-${1000 + n}`,
    shop_id: EXAMPLE_IDS.shop,
    status: last.status,
    inserted_at: placed,
    updated_at: last.updated_at,
    status_history: history,
    ad_id: ad,
    p_utm_content: ad,
    p_utm_source: "facebook",
    link: LINK,
    ...money,
    ...extra,
  };
}

/** The 25 orders: Ad A 6 kept of 15, Ad B 9 kept of 10, spread over the week. */
function exampleOrders(days: string[]): Array<Record<string, unknown>> {
  const a: Kind[] = [
    "collected", "collected_php100", "collected_shipping", "collected_shipping_php100", "collected", "collected",
    "canceled", "canceled", "canceled", "returned", "returned", "delivered", "delivered", "delivered", "prepaid_refunded",
  ];
  const b: Kind[] = ["collected", "collected_php100", "collected", "collected", "collected", "collected_php100", "collected", "collected", "collected", "canceled"];
  return [
    ...a.map((k, i) => exampleOrder(i + 1, EXAMPLE_IDS.adA, days[i % days.length], k)),
    ...b.map((k, i) => exampleOrder(a.length + i + 1, EXAMPLE_IDS.adB, days[(i * 3) % days.length], k)),
  ];
}

/** The brand's shop for the example, made once: simulated, active, amounts confirmed, fed until `now`. */
async function exampleConnection(tx: Tx, brandId: string, ownerId: string, account: string, now: Date): Promise<string> {
  const environment = env().APP_ENV;
  const [other] = await tx`select 1 from pos_connections where provider = 'pancake' and environment = ${environment} and shop_external_id = ${EXAMPLE_IDS.shop}
    and status <> 'disconnected' and brand_id <> ${brandId} limit 1`;
  if (other) throw new Error("The example shop is already connected to another brand");
  const [own] = await tx<{ id: string }[]>`select id from pos_connections where brand_id = ${brandId} and provider = 'pancake' and environment = ${environment}
    and shop_external_id = ${EXAMPLE_IDS.shop} and status <> 'disconnected' limit 1`;
  let id: string;
  if (own) {
    id = own.id;
    await tx`update pos_connections set status = 'active', status_code = null, money_confirmed_at = coalesce(money_confirmed_at, ${now}),
        money_confirmed_by = coalesce(money_confirmed_by, ${ownerId}), contract = contract || ${tx.json({ prepaidVerified: true } as never)},
        watermark_at = ${now}, last_reconciled_at = ${now}, last_applied_at = ${now}
      where id = ${id}`;
  } else {
    const key = encryptSecret(SIM_KEY);
    const [c] = await tx<{ id: string }[]>`
      insert into pos_connections (brand_id, provider, adapter, environment, shop_external_id, shop_label, key_ciphertext, key_version, key_saved_at, hook_id,
        hook_secret_sha256, status, backfill_cutoff_at, watermark_at, last_reconciled_at, last_applied_at, money_confirmed_at, money_confirmed_by, contract, created_by)
      values (${brandId}, 'pancake', 'sim', ${environment}, ${EXAMPLE_IDS.shop}, 'Example shop (DEMO)', ${key.ciphertext}, ${key.keyVersion}, ${now}, ${randomToken(24)},
        ${sha256Hex(randomToken(32))}, 'active', ${now}, ${now}, ${now}, ${now}, ${now}, ${ownerId}, ${tx.json({ prepaidVerified: true } as never)}, ${ownerId})
      returning id`;
    id = c.id;
  }
  await tx`insert into pos_shop_accounts (connection_id, brand_id, ad_account_meta_id) values (${id}, ${brandId}, ${account}) on conflict do nothing`;
  await setRouteState(tx, id, brandId, "form", "verified", ["ad_id", "p_utm_content"], `user:${ownerId}`, now);
  return id;
}

/** The campaign, two ad sets, two ads, their two creatives of one video, and a week of ad-level and account-level spend. */
async function exampleMirror(tx: Tx, brandId: string, account: string, days: string[], historyStart: Date): Promise<string> {
  const I = EXAMPLE_IDS;
  const obj = (level: string, metaId: string, parent: string | null, name: string, creative: string | null) => tx`
    insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, management,
      creative_meta_id, meta_updated_time, last_synced_at)
    values (${brandId}, ${account}, ${level}, ${metaId}, ${parent}, ${I.campaign}, ${name}, 'ACTIVE', 'ACTIVE', 'monitor_only', ${creative}, ${historyStart}, ${historyStart})
    on conflict (ad_account_meta_id, level, meta_id) do nothing`;
  await obj("campaign", I.campaign, null, "Example campaign (DEMO)", null);
  await obj("adset", I.adsetA, I.campaign, "Broad (DEMO)", null);
  await obj("adset", I.adsetB, I.campaign, "Interest set (DEMO)", null);
  await obj("ad", I.adA, I.adsetA, "Ad A · Example video (DEMO)", CREATIVE_A);
  await obj("ad", I.adB, I.adsetB, "Ad B · Example video (DEMO)", CREATIVE_B);
  let [asset] = await tx<{ id: string }[]>`select id from library_assets where brand_id = ${brandId} and kind = 'video' and name = ${VIDEO_NAME} order by created_at limit 1`;
  if (!asset)
    [asset] = await tx<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id) values (${brandId}, 'video', 'meta', ${VIDEO_NAME}, ${account}) returning id`;
  for (const [ad, creative] of [[I.adA, CREATIVE_A], [I.adB, CREATIVE_B]] as const) {
    await tx`insert into library_creatives (brand_id, ad_account_meta_id, creative_meta_id, asset_id, name, is_multi_asset)
      values (${brandId}, ${account}, ${creative}, ${asset.id}, ${VIDEO_NAME}, false) on conflict do nothing`;
    await tx`insert into library_ads (brand_id, ad_account_meta_id, ad_meta_id, asset_id, creative_meta_id) values (${brandId}, ${account}, ${ad}, ${asset.id}, ${creative})
      on conflict do nothing`;
  }
  const [cur] = await tx<{ currency: string | null }[]>`
    select ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${account} limit 1`;
  const currency = cur?.currency ?? "PHP";
  const perDay = SPEND_PER_AD / BigInt(days.length);
  for (const [i, day] of days.entries()) {
    // the last day takes the remainder, so each ad's week is exactly PHP 3,000
    const spend = i === days.length - 1 ? SPEND_PER_AD - perDay * BigInt(days.length - 1) : perDay;
    // fetched the day after, as a sync would (Meta's numbers for a finished day)
    const fetched = new Date(`${addDaysLocal(day, 1)}T12:00:00+08:00`);
    for (const ad of [I.adA, I.adB]) {
      await tx`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, actions, fetched_at)
        values (${brandId}, ${account}, 'ad', ${ad}, ${day}, ${currency}, ${spend}, 5000, ${tx.json({ purchase: PURCHASES[ad][i % 7] } as never)}, ${fetched})
        on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting) do update
        set spend_minor = excluded.spend_minor, impressions = excluded.impressions, actions = excluded.actions, currency = excluded.currency`;
    }
    // the account's own row is what Meta would report: every ad's spend that day (another ad of the brand's included)
    await tx`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, fetched_at)
      select ${brandId}, ${account}, 'account', ${account}, ${day}::date, ${currency}, sum(spend_minor)::bigint, sum(impressions)::bigint, ${fetched}
      from insights_daily where brand_id = ${brandId} and ad_account_meta_id = ${account} and level = 'ad' and date = ${day}::date
        and attribution_setting = 'account_default' and currency = ${currency}
      on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting) do update
      set spend_minor = excluded.spend_minor, impressions = excluded.impressions`;
  }
  return asset.id;
}

/**
 * Creative and audience history for the two ads from `historyStart`, so every order of the week resolves to the video and
 * its audience. Only the example's own ads and ad sets are touched: a row already covering that time is kept, and an ad
 * whose history starts later gets one closed row up to it (the same creative), never a change.
 */
async function exampleHistory(tx: Tx, brandId: string, account: string, assetId: string, historyStart: Date, now: Date): Promise<void> {
  const I = EXAMPLE_IDS;
  for (const [ad, creative] of [[I.adA, CREATIVE_A], [I.adB, CREATIVE_B]] as const) {
    const [covered] = await tx`select 1 from attr_ad_creative_history where brand_id = ${brandId} and ad_account_meta_id = ${account} and ad_meta_id = ${ad}
      and valid_from <= ${historyStart} and (valid_to is null or valid_to > ${historyStart}) limit 1`;
    if (covered) continue;
    const [first] = await tx<{ valid_from: Date }[]>`select min(valid_from) as valid_from from attr_ad_creative_history
      where brand_id = ${brandId} and ad_account_meta_id = ${account} and ad_meta_id = ${ad}`;
    const until = first?.valid_from ?? null;
    if (until)
      await tx`insert into attr_ad_creative_history (brand_id, ad_account_meta_id, ad_meta_id, creative_meta_id, asset_id, valid_from, valid_from_basis, valid_to, recorded_at)
        values (${brandId}, ${account}, ${ad}, ${creative}, ${assetId}, ${historyStart}, 'unchanged_since', ${until}, ${now})`;
    else
      await tx`insert into attr_ad_creative_history (brand_id, ad_account_meta_id, ad_meta_id, creative_meta_id, asset_id, valid_from, valid_from_basis, recorded_at)
        values (${brandId}, ${account}, ${ad}, ${creative}, ${assetId}, ${historyStart}, 'unchanged_since', ${now})
        on conflict (ad_account_meta_id, ad_meta_id) where valid_to is null do nothing`;
  }
  for (const [adset, targeting] of [[I.adsetA, BROAD], [I.adsetB, INTEREST]] as const) {
    const [seen] = await tx`select 1 from attr_adset_audience_history where brand_id = ${brandId} and ad_account_meta_id = ${account} and adset_meta_id = ${adset} limit 1`;
    if (!seen) await recordAudience(tx, brandId, account, adset, targeting, historyStart, now);
  }
}

/**
 * Seeds the worked example for one brand, everything placed relative to `o.now`: the window is the 7 Manila days ending 21
 * days before `now`'s Manila date (wholly in the past, mature at the 14-day default); the shop's watermark, last reconcile
 * and last apply are `now`; every order's status history lies inside or after the window and before `now`. The switch is
 * turned on through the owner's own path. Orders go through the simulated shop, the ledger (`applyOrderSnapshot`) and
 * matching (`rematchOrder`), exactly as synced orders do. With `mirror: false` no `meta_objects`, `library_*` or
 * `insights_daily` row is written: the two ads (EXAMPLE_IDS) must exist already. `account` defaults to the brand's default
 * ad account.
 */
export async function seedPosExample(
  brandId: string,
  ownerId: string,
  o: { now: Date; account?: string; mirror?: boolean },
): Promise<{ scope: Scope; adA: string; adB: string; assetId: string; connectionId: string }> {
  if (env().APP_ENV === "production") throw new Error("The worked example is demo data; it is never seeded in production");
  const now = o.now;
  const to = addDaysLocal(localDate("Asia/Manila", now), -21);
  const from = addDaysLocal(to, -6);
  const days = Array.from({ length: 7 }, (_, i) => addDaysLocal(from, i));
  // the ads and their history start well before the window
  const historyStart = new Date(`${addDaysLocal(from, -30)}T00:00:00+08:00`);

  return withSystem(async (tx) => {
    await setAttributionEnabled(tx, brandId, true, { id: ownerId, role: "owner" });
    const [granted] = await tx<{ meta_id: string }[]>`
      select meta_id from asset_grants where brand_id = ${brandId} and kind = 'ad_account' ${o.account ? tx`and meta_id = ${o.account}` : tx``}
      order by is_default desc, created_at, meta_id limit 1`;
    if (!granted) throw new Error("The brand has no such ad account");
    const account = granted.meta_id;
    let assetId: string;
    if (o.mirror === false) {
      const [a] = await tx<{ asset_id: string }[]>`select asset_id::text as asset_id from library_ads where brand_id = ${brandId} and ad_meta_id = ${EXAMPLE_IDS.adA}`;
      if (!a) throw new Error("With mirror: false, the example's two ads must already be in the library");
      assetId = a.asset_id;
    } else assetId = await exampleMirror(tx, brandId, account, days, historyStart);
    await exampleHistory(tx, brandId, account, assetId, historyStart, now);

    const connectionId = await exampleConnection(tx, brandId, ownerId, account, now);
    const ctx = await loadConnectionCtx(tx, connectionId);
    if (!ctx) throw new Error("The example shop could not be read back");
    for (const raw of exampleOrders(days)) {
      await SimShop.put(tx, connectionId, raw);
      const applied = await applyOrderSnapshot(tx, ctx, parseLossless(JSON.stringify(raw)) as RawOrder, "detail", now);
      if (!applied.orderId) throw new Error("An example order was refused by the ledger");
      await rematchOrder(tx, applied.orderId, now);
    }
    return { scope: { accountIds: [account], from, to }, adA: EXAMPLE_IDS.adA, adB: EXAMPLE_IDS.adB, assetId, connectionId };
  });
}
