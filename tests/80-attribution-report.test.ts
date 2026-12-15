import { beforeEach, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import { withBrandScope, type Tx } from "@/lib/db";
import { ADSET_A, ADSET_B, AD_A, AD_B, CAMPAIGN_1, POST_1, SHOP_A, SHOP_B, enableAttribution, seedAd, seedPosConnection, seedSpend } from "./pos-helpers";
import { order } from "./pos-fixtures";
import type { DemoIds } from "@/demo/seed";
import { formatMoney } from "@/lib/money";
import { stableStringify } from "@/lib/crypto";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import { recordAudience, snapshotHistory } from "@/attribution/history";
import { setRouteState } from "@/attribution/routes";
import { rematchOrder } from "@/attribution/match";
import { linkCrm } from "@/attribution/crosswalk";
import { verifiedProfit } from "@/cycle/numbers";
import {
  adReport, campaignPosColumns, cashView, creativePosReport, feedState, orderCount, roasText, shopSummary, unmatchedOrders, type Scope,
} from "@/attribution/report";
import { settleDays } from "@/attribution/maturity";
import { reconciliation } from "@/attribution/reconcile";
import { EXAMPLE_IDS, seedPosExample } from "@/demo/pos-example";

/**
 * Task 11 of the sales attribution plan: the readers. Meta spend (ad level, one attribution setting per account) and the
 * POS orders matched to each ad are summed apart and joined by ad id; kept purchases and net collected sales follow design
 * §10.3; ratios are ratios of totals, and an input that is missing, unconfirmed, stale or in another currency makes a ratio
 * unavailable with its reason, never zero. Every reader runs under the pages' role (`withBrandScope`). Every id is synthetic.
 */
const ACCT = "act_demo_ph";
const NOW = new Date("2026-06-30T04:00:00Z"); // 30 June, 12:00 PM in Manila
const D = "2026-06-01";
const LINK = "https://shop.example/p";
const CR_A = "120210000000000901", CR_B = "120210000000000902";
const AD_X = "120210000000000033", AD_UNKNOWN = "120210000000000999";

let ids: DemoIds;
let brand: string;
let owner: { id: string; role: "owner" };

const read = <T>(fn: (tx: Tx) => Promise<T>) => withBrandScope([brand], fn);
const scope = (from: string, to = from, o: Partial<Scope> = {}): Scope => ({ accountIds: [ACCT], from, to, ...o });
const comparable = (v: unknown) => stableStringify(JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x))));

beforeEach(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  // the demo's own Meta numbers are dated by the real clock; every figure below comes from rows these tests write
  await db()`delete from insights_daily where brand_id = ${brand}`;
});

/** A connected shop for one test: amounts confirmed and fed until `watermarkAt` (default NOW) unless told otherwise. */
async function shop(o: { shopId?: string; moneyConfirmed?: boolean; watermarkAt?: Date; status?: string; formRoute?: "verified" | "provisional"; at?: Date } = {}): Promise<string> {
  await enableAttribution(brand, owner.id);
  const c = await seedPosConnection(brand, { shopId: o.shopId ?? SHOP_A, accounts: [ACCT], moneyConfirmed: o.moneyConfirmed ?? true, watermarkAt: o.watermarkAt ?? NOW, status: o.status });
  await sys((tx) => setRouteState(tx, c.id, brand, "form", o.formRoute ?? "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, o.at ?? NOW));
  return c.id;
}

/** Another ad account of the brand (synthetic), in Manila time unless told, granted through the demo connection. */
async function extraAccount(acct: string, tz = "Asia/Manila"): Promise<void> {
  const [a] = await db()<{ id: string }[]>`insert into meta_assets (tenant_id, connection_id, kind, meta_id, name, currency, timezone_name)
    values (${ids.tenantId}, ${ids.connectionId}, 'ad_account', ${acct}, ${`Synthetic ${acct}`}, 'PHP', ${tz}) returning id`;
  await db()`insert into asset_grants (brand_id, asset_id, kind, meta_id) values (${brand}, ${a.id}, 'ad_account', ${acct})`;
}

/** Ads A and B: one video, two ad sets (broad and interest), with creative and audience history from 1 January. */
async function twoAds(): Promise<string> {
  const { assetId } = await seedAd(brand, ACCT, { ad: AD_A, adset: ADSET_A, campaign: CAMPAIGN_1, name: "Ad A (test)", creative: CR_A });
  await seedAd(brand, ACCT, { ad: AD_B, adset: ADSET_B, campaign: CAMPAIGN_1, name: "Ad B (test)", creative: CR_B, assetId });
  const since = new Date("2026-01-01T00:00:00Z");
  await sys(async (tx) => {
    await snapshotHistory(tx, brand, since);
    await recordAudience(tx, brand, ACCT, ADSET_A, { geo_locations: { countries: ["PH"] } }, since, since);
    await recordAudience(tx, brand, ACCT, ADSET_B, { geo_locations: { countries: ["PH"] }, flexible_spec: [{ interests: [{ id: "6003000000001" }] }] }, since, since);
  });
  return assetId;
}

/** Applies one snapshot through the ledger and decides its match, as the worker would. */
async function ingest(cid: string, o: Record<string, unknown> & { id: string }, now = NOW): Promise<string> {
  const id = await sys(async (tx) => {
    const c = await loadConnectionCtx(tx, cid);
    return (await applyOrderSnapshot(tx, c!, order(o), "detail", now)).orderId!;
  });
  await sys((tx) => rematchOrder(tx, id, now));
  return id;
}

/** A COD order of `ad` placed on `day` (10:00 in Manila) and collected the same day at PHP 1,200. */
const collected = (id: string, ad: string | null, day: string, o: Record<string, unknown> = {}) => ({
  id, ...(ad ? { ad_id: ad, p_utm_content: ad } : {}), link: LINK, cod: 1200, total_price: 1200, status: 16,
  inserted_at: `${day}T02:00:00`, updated_at: `${day}T08:00:00`,
  status_history: [{ status: 0, updated_at: `${day}T02:00:00` }, { status: 16, updated_at: `${day}T08:00:00` }], ...o,
});

describe("sales attribution: reports", () => {
  it("A5.1 the worked example", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const { rows } = await read((tx) => adReport(tx, brand, ex.scope, NOW));
    const a = rows.find((r) => r.adMetaId === ex.adA)!, b = rows.find((r) => r.adMetaId === ex.adB)!;
    expect([a.spendMinor, a.placed, a.kept, a.netCollectedMinor]).toEqual([300000n, 15, 6, { value: 720000n }]);
    expect([b.spendMinor, b.placed, b.kept, b.netCollectedMinor]).toEqual([300000n, 10, 9, { value: 1080000n }]);
    expect([a.costPerPlaced, a.collectedCpp, a.collectedRoasX100]).toEqual([{ value: 20000n }, { value: 50000n }, { value: 240 }]);
    expect([b.costPerPlaced, b.collectedCpp, b.collectedRoasX100]).toEqual([{ value: 30000n }, { value: 33333n }, { value: 360 }]);
    const [video] = await read((tx) => creativePosReport(tx, brand, ex.scope, NOW));
    expect([video.spendMinor, video.placed, video.kept, video.netCollectedMinor, video.costPerPlaced, video.collectedCpp, video.collectedRoasX100])
      .toEqual([600000n, 25, 15, { value: 1800000n }, { value: 24000n }, { value: 40000n }, { value: 300 }]);
    expect([formatMoney(50000n, "PHP"), formatMoney(33333n, "PHP"), formatMoney(40000n, "PHP"), roasText(300)]).toEqual(["PHP 500.00", "PHP 333.33", "PHP 400.00", "3.00×"]);
    // Meta's own purchase count is its own column, never added to the POS figures
    expect([a.metaPurchases, b.metaPurchases]).toEqual([14n, 11n]);
    expect([a.audienceKind, b.audienceKind, a.campaignMetaId, a.adAccountMetaId, a.mature, a.pendingMoney]).toEqual(["broad", "interest", EXAMPLE_IDS.campaign, ex.scope.accountIds[0], true, 0]);
    // the whole shop: 3 delivered COD orders are pending, not kept and not failures; the prepaid refund kept nothing
    const [s] = await read((tx) => shopSummary(tx, brand, ex.scope, NOW));
    expect([s.currency, s.spendMinor, s.placed, s.kept, s.netCollectedMinor, s.collectedCpp, s.collectedRoasX100]).toEqual(["PHP", 600000n, 25, 15, { value: 1800000n }, { value: 40000n }, { value: 300 }]);
    expect([s.pendingCod, s.settledPct, s.mature, s.coverage, s.unmatched]).toEqual([
      { orders: 3, minor: 360000n, basis: "cod_due", unavailable: null }, 88, true, { matched: 25, eligible: 25, netMatchedMinor: 1800000n, netEligibleMinor: 1800000n }, { orders: 0, minor: 0n },
    ]);
    expect(s.groups).toEqual({ Placed: 0, Confirmed: 0, Shipped: 0, Delivered: 4, Collected: 15, Canceled: 4, Returned: 2, "Status not recognised": 0 });
    expect(s.underReturned).toEqual({ returning: 0, partial_return: 0, refunded: 1 });
    // shipping the customer paid is shown on its own, never in sales
    expect(s.shippingChargedMinor).toBe(20000n);
    expect(s.feed).toMatchObject({ connected: true, status: "active", stale: false, moneyConfirmed: true, watermarkAt: NOW });
    const cols = await read((tx) => campaignPosColumns(tx, brand, ex.scope, NOW));
    expect([cols.get(EXAMPLE_IDS.campaign)?.placed, cols.get(EXAMPLE_IDS.campaign)?.kept, cols.get(EXAMPLE_IDS.campaign)?.collectedCpp]).toEqual([25, 15, { value: 40000n }]);
    // seeding again changes nothing
    const again = await seedPosExample(brand, owner.id, { now: NOW });
    expect(again).toEqual(ex);
    expect(comparable(await read((tx) => adReport(tx, brand, ex.scope, NOW)))).toBe(comparable({ rows, levelOnly: 0, levelOnlyWithheld: null, spendNotByAdMinor: 0n, boundaryNote: null }));
  });

  it("A4.3 two ad rows, one creative total", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    expect((await read((tx) => adReport(tx, brand, ex.scope, NOW))).rows.map((r) => r.adMetaId).sort()).toEqual([ex.adA, ex.adB].sort());
    const videos = await read((tx) => creativePosReport(tx, brand, ex.scope, NOW));
    expect(videos).toHaveLength(1);
    expect(videos[0].ads.map((x) => [x.audienceKind, x.kept]).sort()).toEqual([["broad", 6], ["interest", 9]]);
    expect(videos[0].placed).toBe(25); // the union: no order twice
    expect([videos[0].assetId, videos[0].postOnly, videos[0].notRecorded]).toEqual([ex.assetId, 0, 0]);
    // the asset filter narrows to the same creative
    expect((await read((tx) => adReport(tx, brand, { ...ex.scope, assetId: ex.assetId }, NOW))).rows).toHaveLength(2);
  });

  it("A4.5 four reports of one sale are one order", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n, { purchases: 1 });
    const orderId = await ingest(cid, collected("4501", AD_A, D, { display_id: "EX-4501" }));
    await db()`insert into crm_events (brand_id, source, external_id, event_type, occurred_at, value_minor, currency)
      values (${brand}, 'csv', '4501', 'purchase', ${new Date(`${D}T02:00:00Z`)}, 120000, 'PHP')`;
    await db()`insert into pos_order_xref (order_id, brand_id, source, external_id) values (${orderId}, ${brand}, 'webcake', 'WC-4501')`;
    const crmBefore = comparable(await db()`select * from crm_events where brand_id = ${brand} order by id`);
    const profitBefore = comparable(await sys((tx) => verifiedProfit(tx, brand, { from: D, to: D }, NOW)));
    expect(await sys((tx) => linkCrm(tx, brand))).toBe(1);
    expect(comparable(await db()`select * from crm_events where brand_id = ${brand} order by id`)).toBe(crmBefore);
    expect(comparable(await sys((tx) => verifiedProfit(tx, brand, { from: D, to: D }, NOW)))).toBe(profitBefore);
    expect(await read((tx) => orderCount(tx, brand, scope(D), NOW))).toBe(1);
    expect((await read((tx) => shopSummary(tx, brand, scope(D), NOW)))[0].placed).toBe(1);
    const [row] = (await read((tx) => adReport(tx, brand, scope(D), NOW))).rows;
    expect([row.adMetaId, row.placed, row.kept, row.metaPurchases]).toEqual([AD_A, 1, 1, 1n]);
  });

  it("A5.8 a late refund revises its cohort once", async () => {
    const now = new Date("2026-12-29T04:00:00Z");
    const cid = await shop({ watermarkAt: now });
    const base = { id: "5801", link: LINK, cod: 1200, total_price: 1200, inserted_at: "2026-12-01T04:00:00" };
    const history = [{ status: 0, updated_at: "2026-12-01T04:00:00" }, { status: 16, updated_at: "2026-12-03T04:00:00" }];
    await ingest(cid, { ...base, status: 16, updated_at: "2026-12-03T04:00:00", status_history: history }, new Date("2026-12-03T05:00:00Z"));
    let [week] = await read((tx) => shopSummary(tx, brand, scope("2026-12-01", "2026-12-07"), now));
    expect([week.kept, week.netCollectedMinor]).toEqual([1, { value: 120000n }]);
    await ingest(cid, { ...base, status: 16, updated_at: "2026-12-20T04:00:00", status_history: history, refunds: [{ id: "r1", amount: 1200, inserted_at: "2026-12-20T04:00:00" }] }, new Date("2026-12-20T05:00:00Z"));
    [week] = await read((tx) => shopSummary(tx, brand, scope("2026-12-01", "2026-12-07"), now));
    expect([week.placed, week.kept, week.netCollectedMinor, week.underReturned?.refunded]).toEqual([1, 0, { value: 0n }, 1]);
    expect(await read((tx) => cashView(tx, brand, "2026-12-01", "2026-12-28", now))).toEqual([
      { date: "2026-12-03", currency: "PHP", collectedMinor: 120000n, refundedMinor: 0n, unavailable: null },
      { date: "2026-12-20", currency: "PHP", collectedMinor: 0n, refundedMinor: -120000n, unavailable: null },
    ]);
    // the refund day's cohort has no sale at all, never a negative one
    const [day20] = await read((tx) => shopSummary(tx, brand, scope("2026-12-20"), now));
    expect([day20.placed, day20.kept, day20.netCollectedMinor]).toEqual([0, 0, { value: 0n }]);
    // reading again (a later visit) moves nothing
    expect(await read((tx) => cashView(tx, brand, "2026-12-20", "2026-12-20", now))).toEqual([{ date: "2026-12-20", currency: "PHP", collectedMinor: 0n, refundedMinor: -120000n, unavailable: null }]);
  });

  it("A6.5 buckets equal the shop's totals", async () => {
    const cid = await shop();
    await twoAds();
    await db()`update library_creatives set object_story_id = ${POST_1} where creative_meta_id = ${CR_A}`;
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    await seedSpend(brand, ACCT, AD_B, D, 100000n);
    const other = await seedPosConnection(brand, { shopId: SHOP_B, accounts: [ACCT], moneyConfirmed: true, watermarkAt: NOW });
    await db()`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id) values (${brand}, ${other.id}, 'tag', 'MARKER_BRAND', ${brand})`;
    await ingest(cid, collected("6501", AD_A, D)); // matched to an ad
    await ingest(cid, collected("6502", null, D, { link: `${LINK}?utm_source=facebook&utm_term=${ADSET_A}` })); // ad set only
    await ingest(cid, collected("6503", null, D, { post_id: POST_1 })); // post only
    await ingest(cid, collected("6504", AD_A, D, { p_utm_content: AD_B })); // conflict
    await ingest(cid, collected("6505", AD_UNKNOWN, D)); // unknown ad
    await ingest(cid, collected("6506", null, D)); // unattributed
    await ingest(cid, collected("6507", null, D, { link: `${LINK}?utm_source=google` })); // known non-Meta
    await ingest(cid, collected("6508", null, D, { link: null, conversation_id: "MARKER_CONVERSATION" })); // chat: route not confirmed
    await ingest(other.id, collected("6509", null, D, { shop_id: SHOP_B })); // a shop of several brands, no rule names it
    await ingest(cid, collected("6510", null, D, { order_currency: "XXX" })); // unknown currency
    await ingest(cid, collected("6511", null, D, { inserted_at: "not a time" })); // unreadable time
    const states = await db()<{ ext: string; state: string }[]>`select o.order_external_id as ext, m.state from pos_orders o join pos_order_matches m on m.order_id = o.id and m.is_current order by 1`;
    expect(states.map((s) => s.state)).toEqual(["matched", "partial_level", "post_only", "conflict", "unknown_ad", "unattributed", "non_meta", "route_disabled", "needs_brand", "unattributed", "unattributed"]);
    const [r] = await read((tx) => reconciliation(tx, brand, scope(D), NOW));
    expect(r.currency).toBe("PHP");
    expect(r.balanced).toBe(true);
    for (const b of ["matched_ad", "adset_or_campaign", "post_only", "conflict", "unknown_ad", "non_meta", "route_not_confirmed", "needs_brand"] as const) expect(r.buckets[b]).toEqual({ count: 1, netMinor: 120000n });
    // the unknown-currency order is counted, never valued
    expect(r.buckets.unattributed).toEqual({ count: 2, netMinor: 120000n });
    expect(Object.values(r.buckets).reduce((n, b) => n + (b.count ?? 0), 0)).toBe(r.shop.count);
    expect(r.shop).toEqual({ count: 10, netMinor: 1080000n });
    // the order that needs a brand is in the shop's count but in no shop figure: its own line (fix round 1, item 6)
    expect(r.differences).toEqual([
      { label: "orders with unknown currency", count: 1 }, { label: "orders with an unreadable time", count: 1 }, { label: "orders that need a brand (in no shop figure)", count: 1 },
    ]);
    // the shop's totals are counted from the orders alone: an order whose decision went missing unbalances the buckets
    await db()`update pos_order_matches set is_current = false where is_current and order_id = (select id from pos_orders where order_external_id = '6501')`;
    const [gap] = await read((tx) => reconciliation(tx, brand, scope(D), NOW));
    expect([gap.balanced, gap.shop.count, Object.values(gap.buckets).reduce((n, b) => n + (b.count ?? 0), 0)]).toEqual([false, 10, 9]);
    expect(gap.differences).toContainEqual({ label: "orders not matched yet", count: 1 });
    await db()`update pos_order_matches set is_current = true where id = (select id from pos_order_matches where order_id = (select id from pos_orders where order_external_id = '6501') order by decided_at desc limit 1)`;
    // the drawer: every unmatched order with its reason in plain words; needs-a-brand orders are in no figure but their bucket
    const all = (await read((tx) => unmatchedOrders(tx, brand, scope(D), "all", NOW))).rows;
    expect(all.map((u) => [u.displayRef, u.reasonText])).toEqual([
      ["6504", "Conflict: two different ad ids"],
      ["6505", "Unknown ad: Not in Ads Pilot yet"],
      ["6506", "No ad id: the order carried no ad id"],
      ["6508", "Route not confirmed: Chat orders count once you confirm this route"],
      ["6509", "Needs a brand: no brand rule names this order"],
      ["6510", "No ad id: the order carried no ad id"],
    ]);
    expect((await read((tx) => unmatchedOrders(tx, brand, scope(D), "conflict", NOW))).rows[0].candidates.sort()).toEqual([AD_A, AD_B].sort());
    expect((await read((tx) => unmatchedOrders(tx, brand, scope(D), "no_ad_id", NOW))).rows.map((u) => u.displayRef)).toEqual(["6506", "6510"]);
    const [s] = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    // unmatched across the shop: the conflict, the unknown ad, the two without an ad id and the unconfirmed route (the unknown
    // currency is counted, never valued); coverage counts the orders on routes that can carry an ad id
    expect([s.placed, s.unmatched, s.coverage?.matched, s.coverage?.eligible]).toEqual([9, { orders: 5, minor: 480000n }, 1, 8]);
    const lone = (await read((tx) => adReport(tx, brand, scope(D), NOW)));
    expect(lone.levelOnly).toBe(1);
    // the post-only order is counted under the one video its post shows, never as a sale of an ad
    const [video] = await read((tx) => creativePosReport(tx, brand, scope(D), NOW));
    expect([video.placed, video.postOnly]).toEqual([1, 1]);
  });

  it("the seven stages are shown apart and add up", async () => {
    const cid = await shop();
    const codes = [0, 17, 11, 20, 1, 12, 13, 8, 9, 2, 3, 16, 4, 15, 5, 6, 7, 99];
    for (const code of codes)
      await ingest(cid, { id: `70${code}`, cod: 1200, total_price: 1200, status: code, inserted_at: `${D}T02:00:00`, updated_at: `${D}T09:00:00`,
        status_history: [{ status: 0, updated_at: `${D}T02:00:00` }, { status: code, updated_at: `${D}T09:00:00` }] });
    await ingest(cid, { ...collected("7999", null, D), refunds: [{ id: "r1", amount: 1200, inserted_at: `${D}T10:00:00` }] });
    const [s] = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    expect(s.groups).toEqual({ Placed: 4, Confirmed: 5, Shipped: 1, Delivered: 1, Collected: 2, Canceled: 2, Returned: 3, "Status not recognised": 1 });
    expect(Object.values(s.groups!).reduce((a, b) => a + b, 0)).toBe(s.placed);
    expect(s.placed).toBe(await read((tx) => orderCount(tx, brand, scope(D), NOW)));
    expect([s.placed, s.kept, s.pendingCod, s.underReturned]).toEqual([19, 1, { orders: 1, minor: 120000n, basis: "cod_due", unavailable: null }, { returning: 1, partial_return: 1, refunded: 1 }]);
  });

  it("M4 Pending COD uses COD due, else the merchandise value, says which, and is withheld when any amount cannot be read", async () => {
    const cid = await shop();
    for (const id of ["7101", "7102"])
      await ingest(cid, { id, cod: 1200, total_price: 1500, status: 3, inserted_at: `${D}T02:00:00`, updated_at: `${D}T09:00:00`,
        status_history: [{ status: 0, updated_at: `${D}T02:00:00` }, { status: 3, updated_at: `${D}T09:00:00` }] });
    const pending = async () => (await read((tx) => shopSummary(tx, brand, scope(D), NOW)))[0].pendingCod;
    expect(await pending()).toEqual({ orders: 2, minor: 240000n, basis: "cod_due", unavailable: null });
    // one order without COD due: its merchandise value stands in, and the label says so
    await db()`update pos_orders set cod_due_minor = null where connection_id = ${cid} and order_external_id = '7102'`;
    const mixed = await pending();
    expect(mixed).toEqual({ orders: 2, minor: expect.any(BigInt), basis: "mixed", unavailable: null });
    // one amount that cannot be read at all: never added as 0, the figure is withheld with the reason
    await db()`update pos_orders set merchandise_minor = null where connection_id = ${cid} and order_external_id = '7102'`;
    expect(await pending()).toEqual({ orders: 2, minor: null, basis: null, unavailable: "an amount could not be read" });
  });

  it("spend is never multiplied", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n, { purchases: 3 });
    await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, attribution_setting, currency, spend_minor, impressions, actions)
      values (${brand}, ${ACCT}, 'ad', ${AD_A}, ${D}, '7d_click_1d_view', 'PHP', 250000, 1000, ${db().json({ purchase: 9 } as never)})`;
    for (let i = 0; i < 15; i++) await ingest(cid, collected(`80${String(i).padStart(2, "0")}`, AD_A, D));
    const { rows } = await read((tx) => adReport(tx, brand, scope(D), NOW));
    expect(rows.map((r) => [r.adMetaId, r.spendMinor, r.metaPurchases, r.placed, r.kept])).toEqual([[AD_A, 100000n, 3n, 15, 15]]);
    expect((await read((tx) => creativePosReport(tx, brand, scope(D), NOW)))[0].spendMinor).toBe(100000n);
    expect((await read((tx) => shopSummary(tx, brand, scope(D), NOW)))[0].spendMinor).toBe(100000n);
    expect((await read((tx) => campaignPosColumns(tx, brand, scope(D), NOW))).get(CAMPAIGN_1)?.spendMinor).toBe(100000n);
    // the account's own rows hold PHP 1,500 the ad rows do not explain: shown apart, never added in
    await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions)
      values (${brand}, ${ACCT}, 'account', ${ACCT}, ${D}, 'PHP', 250000, 5000)`;
    const after = await read((tx) => adReport(tx, brand, scope(D), NOW));
    expect([after.rows[0].spendMinor, after.spendNotByAdMinor]).toEqual([100000n, 150000n]);
  });

  it("an ad with spend and no orders stays, an ad with orders and no spend stays", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    // Ad B delivered the day before (so the orders match it) but has no spend in the scope
    await seedSpend(brand, ACCT, AD_B, "2026-05-31", 50000n);
    await ingest(cid, collected("8101", AD_B, D));
    await ingest(cid, collected("8102", AD_B, D));
    const { rows } = await read((tx) => adReport(tx, brand, scope(D), NOW));
    const a = rows.find((r) => r.adMetaId === AD_A)!, b = rows.find((r) => r.adMetaId === AD_B)!;
    expect([a.spendMinor, a.placed, a.kept, a.netCollectedMinor, a.collectedCpp, a.costPerPlaced, a.collectedRoasX100]).toEqual([
      100000n, 0, 0, { value: 0n }, { unavailable: "no kept purchases" }, { unavailable: "no orders" }, { value: 0 },
    ]);
    expect([b.spendMinor, b.metaPurchases, b.placed, b.kept, b.netCollectedMinor, b.collectedCpp, b.costPerPlaced, b.collectedRoasX100]).toEqual([
      null, null, 2, 2, { value: 240000n }, { unavailable: "no spend" }, { unavailable: "no spend" }, { unavailable: "no spend" },
    ]);
    expect([a.adName, b.adName, b.adsetMetaId, b.managed]).toEqual(["Ad A (test)", "Ad B (test)", ADSET_B, false]);
  });

  it("amounts stay hidden until confirmed", async () => {
    const cid = await shop({ moneyConfirmed: false });
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    await ingest(cid, collected("8201", AD_A, D));
    await ingest(cid, collected("8202", AD_A, D));
    const [row] = (await read((tx) => adReport(tx, brand, scope(D), NOW))).rows;
    const hidden = { unavailable: "Amounts not confirmed yet" };
    expect([row.netCollectedMinor, row.collectedCpp, row.collectedRoasX100]).toEqual([hidden, hidden, hidden]);
    expect([row.placed, row.kept, row.costPerPlaced]).toEqual([2, 2, { value: 50000n }]);
    const [s] = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    expect([s.netCollectedMinor, s.collectedCpp, s.collectedRoasX100, s.placed, s.kept, s.feed.moneyConfirmed]).toEqual([hidden, hidden, hidden, 2, 2, false]);
    expect(s.contribution).toEqual(hidden);
  });

  it("different currencies give no ratio", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    // version 1 values PHP and VND only (any other code is an unknown currency): a VND sale credited to a PHP ad account
    await ingest(cid, collected("8301", AD_A, D, { order_currency: "VND", cod: 500000, total_price: 500000 }));
    const [row] = (await read((tx) => adReport(tx, brand, scope(D), NOW))).rows;
    const other = { unavailable: "different currencies" };
    expect([row.currency, row.spendMinor, row.placed, row.kept]).toEqual(["PHP", 100000n, 1, 1]);
    expect([row.netCollectedMinor, row.costPerPlaced, row.collectedCpp, row.collectedRoasX100]).toEqual([other, other, other, other]);
    // the shop is split by currency: the VND sales have no VND spend beside them
    const summaries = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    expect(summaries.map((s) => [s.currency, s.spendMinor, s.kept, s.netCollectedMinor])).toEqual([["VND", null, 1, { value: 500000n }], ["PHP", 100000n, 0, { value: 0n }]]);
    expect(summaries[0].collectedCpp).toEqual(other);
  });

  it("amount pending is never zero", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    await ingest(cid, collected("8401", AD_A, D));
    // collected, amount pending: the merchandise cannot be read
    await ingest(cid, collected("8402", AD_A, D, { total_price: "abc" }));
    // collected, then partly returned with no return order: what came back is not known
    await ingest(cid, collected("8403", AD_A, D, { status: 15, updated_at: `${D}T12:00:00`,
      status_history: [{ status: 0, updated_at: `${D}T02:00:00` }, { status: 16, updated_at: `${D}T08:00:00` }, { status: 15, updated_at: `${D}T12:00:00` }] }));
    const [row] = (await read((tx) => adReport(tx, brand, scope(D), NOW))).rows;
    expect([row.placed, row.kept, row.pendingMoney, row.netCollectedMinor, row.collectedRoasX100]).toEqual([3, 1, 2, { value: 120000n }, { value: 120 }]);
    const [s] = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    expect([s.pendingMoney, s.netCollectedMinor]).toEqual([2, { value: 120000n }]);
    const [r] = await read((tx) => reconciliation(tx, brand, scope(D), NOW));
    expect(r.differences).toEqual([{ label: "orders with an unreadable amount", count: 1 }, { label: "orders with amount pending", count: 1 }]);
  });

  it("provisional routes are counted apart", async () => {
    const cid = await shop({ formRoute: "provisional" });
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    for (const id of ["8501", "8502", "8503"]) await ingest(cid, collected(id, AD_A, D));
    const [row] = (await read((tx) => adReport(tx, brand, scope(D), NOW))).rows;
    expect([row.adMetaId, row.placed, row.kept, row.collectedCpp]).toEqual([AD_A, 0, 0, { unavailable: "no kept purchases" }]);
    const [s] = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    expect([s.provisional, s.coverage?.matched]).toEqual([3, 0]);
    const [r] = await read((tx) => reconciliation(tx, brand, scope(D), NOW));
    expect(r.buckets.route_not_confirmed.count).toBe(3);
    expect((await read((tx) => unmatchedOrders(tx, brand, scope(D), "route_not_confirmed", NOW))).rows.map((u) => u.reasonText)).toEqual(
      Array(3).fill("Route not confirmed: Form orders are matched provisionally until you confirm this route"),
    );
  });

  it("maturity", async () => {
    const cid = await shop();
    expect(await read((tx) => settleDays(tx, brand))).toEqual({ days: 14, basis: "default", sample: 0 });
    // 50 settled orders, placed 1 March and collected 1 to 50 days later
    for (let k = 1; k <= 50; k++) {
      const at = new Date(Date.parse("2026-03-01T02:00:00Z") + k * 86_400_000).toISOString().slice(0, 19);
      await sys(async (tx) => {
        const c = await loadConnectionCtx(tx, cid);
        await applyOrderSnapshot(tx, c!, order({ id: `86${String(k).padStart(2, "0")}`, cod: 1200, total_price: 1200, status: 16, inserted_at: "2026-03-01T02:00:00", updated_at: at,
          status_history: [{ status: 16, updated_at: at }] }), "detail", NOW);
      });
    }
    expect(await read((tx) => settleDays(tx, brand))).toEqual({ days: 45, basis: "derived", sample: 50 });
    await db()`update attribution_settings set maturity_days = 10 where brand_id = ${brand}`;
    expect(await read((tx) => settleDays(tx, brand))).toEqual({ days: 10, basis: "setting", sample: 50 });
    // a cohort ending 3 days ago is still collecting: one of three orders settled
    const day = "2026-06-27";
    await ingest(cid, collected("8701", null, day));
    await ingest(cid, { id: "8702", cod: 1200, total_price: 1200, status: 3, inserted_at: `${day}T02:00:00`, updated_at: `${day}T09:00:00`, status_history: [{ status: 3, updated_at: `${day}T09:00:00` }] });
    await ingest(cid, { id: "8703", cod: 1200, total_price: 1200, status: 1, inserted_at: `${day}T02:00:00`, updated_at: `${day}T09:00:00` });
    const [s] = await read((tx) => shopSummary(tx, brand, scope(day), NOW));
    expect([s.mature, s.settledPct, s.placed]).toEqual([false, 33, 3]);
    const [old] = await read((tx) => shopSummary(tx, brand, scope("2026-03-01"), NOW));
    expect([old.mature, old.settledPct, old.placed]).toEqual([true, 100, 50]);
  });

  it("contribution needs verified costs", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    await ingest(cid, collected("8801", AD_A, D));
    await ingest(cid, collected("8802", AD_A, D));
    await ingest(cid, { id: "8803", ad_id: AD_A, link: LINK, cod: 1200, total_price: 1200, status: 6, inserted_at: `${D}T02:00:00`, updated_at: `${D}T05:00:00` });
    await ingest(cid, { id: "8804", ad_id: AD_A, link: LINK, cod: 1200, total_price: 1200, status: 5, inserted_at: `${D}T02:00:00`, updated_at: `${D}T09:00:00`,
      status_history: [{ status: 2, updated_at: `${D}T05:00:00` }, { status: 4, updated_at: `${D}T07:00:00` }, { status: 5, updated_at: `${D}T09:00:00` }] });
    const contribution = async () => (await read((tx) => shopSummary(tx, brand, scope(D), NOW)))[0].contribution;
    expect(await contribution()).toEqual({ unavailable: "needs your costs: cost of goods, outbound shipping, failed delivery, return costs, payment and COD fees, other variable costs" });
    const cost = (o: { verified: boolean; outbound: bigint | null }) => db()`
      insert into pos_cost_inputs (brand_id, connection_id, effective_date, currency, cogs_basis, cogs_value, outbound_shipping_minor, failed_delivery_minor,
        return_cost_minor, payment_fee_bp, other_variable_minor, verified_by, verified_at)
      values (${brand}, ${cid}, '2026-05-01', 'PHP', 'per_order', 30000, ${o.outbound}, 5000, 4000, 250, 1000, ${o.verified ? owner.id : null}, ${o.verified ? NOW : null}) returning id`;
    // a row nobody verified is not a cost
    await cost({ verified: false, outbound: 8000n });
    expect(await contribution()).toEqual({ unavailable: "needs your costs: cost of goods, outbound shipping, failed delivery, return costs, payment and COD fees, other variable costs" });
    const [partial] = await cost({ verified: true, outbound: null });
    expect(await contribution()).toEqual({ unavailable: "needs your costs: outbound shipping" });
    await db()`update pos_cost_inputs set superseded_at = ${NOW} where id = ${partial.id}`;
    await cost({ verified: true, outbound: 8000n });
    // 240,000 net - 60,000 goods (2 kept) - 24,000 shipping (3 shipped) - 5,000 failed delivery (1) - 0 returns
    //   - 6,000 fees (2.5% of 240,000 collected) - 2,000 other (2 kept) - 100,000 ad spend
    expect(await contribution()).toEqual({ value: 43000n });
  });

  it("readers call no provider (the real guard is the import-graph test in Task 16)", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const count = async () => (await db()<{ calls: number; jobs: number }[]>`select (select count(*)::int from pos_calls) as calls, (select count(*)::int from jobs) as jobs`)[0];
    const before = await count();
    await read(async (tx) => {
      await adReport(tx, brand, ex.scope, NOW);
      await creativePosReport(tx, brand, ex.scope, NOW);
      await campaignPosColumns(tx, brand, ex.scope, NOW);
      await feedState(tx, brand, NOW);
      await shopSummary(tx, brand, ex.scope, NOW);
      await cashView(tx, brand, ex.scope.from, ex.scope.to, NOW);
      for (const f of ["all", "no_ad_id", "conflict", "unknown_ad", "route_not_confirmed", "needs_brand"] as const) await unmatchedOrders(tx, brand, ex.scope, f, NOW);
      await orderCount(tx, brand, ex.scope, NOW);
      await settleDays(tx, brand);
      await reconciliation(tx, brand, ex.scope, NOW);
    });
    expect(await count()).toEqual(before);
  });

  it("an order placed at 00:30 Manila belongs to that Manila day", async () => {
    const now = new Date("2026-12-10T04:00:00Z");
    const cid = await shop({ watermarkAt: now, at: now });
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, "2026-12-01", 50000n);
    await seedSpend(brand, ACCT, AD_A, "2026-12-02", 50000n);
    await ingest(cid, { id: "9001", ad_id: AD_A, p_utm_content: AD_A, link: LINK, cod: 1200, total_price: 1200, status: 0, inserted_at: "2026-12-01T16:30:00", updated_at: "2026-12-01T16:30:00" }, now);
    const placed = async (day: string) => (await read((tx) => adReport(tx, brand, scope(day), now))).rows.find((r) => r.adMetaId === AD_A)!.placed;
    expect([await placed("2026-12-02"), await placed("2026-12-01")]).toEqual([1, 0]);
    expect((await read((tx) => adReport(tx, brand, scope("2026-12-02"), now))).boundaryNote).toBeNull();
    // the same order, credited to an ad account that keeps Los Angeles time: 1 December 08:30 there
    await db()`update meta_assets set timezone_name = 'America/Los_Angeles' where kind = 'ad_account' and meta_id = ${ACCT}`;
    expect([await placed("2026-12-02"), await placed("2026-12-01")]).toEqual([0, 1]);
    expect((await read((tx) => adReport(tx, brand, scope("2026-12-01"), now))).boundaryNote).toBe("Orders are grouped by the ad account's day (UTC-8); the shop's day is Manila.");
    // the reconciliation counts every order on the shop's own day, as Pancake does (fix round 1, item 6)
    const shopCount = async (day: string) => (await read((tx) => reconciliation(tx, brand, scope(day), now)))[0]?.shop.count ?? 0;
    expect([await shopCount("2026-12-02"), await shopCount("2026-12-01")]).toEqual([1, 0]);
  });

  it("a stopped feed is never a day with no sales", async () => {
    const now = new Date("2026-12-06T04:00:00Z");
    const watermark = new Date("2026-12-03T04:00:00Z"); // 3 December, 12:00 PM in Manila
    const cid = await shop({ watermarkAt: watermark, status: "needs_attention", at: watermark });
    await twoAds();
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-04", "2026-12-05"]) await seedSpend(brand, ACCT, AD_A, day, 50000n);
    await ingest(cid, collected("9101", AD_A, "2026-12-01"), watermark);
    await ingest(cid, collected("9102", AD_A, "2026-12-02"), watermark);
    const stale = { unavailable: "Orders not synced since Dec 3, 12:00 PM" };
    const [s] = await read((tx) => shopSummary(tx, brand, scope("2026-12-04", "2026-12-05"), now));
    expect([s.feed.stale, s.feed.notSyncedSince, s.collectedCpp, s.netCollectedMinor, s.collectedRoasX100]).toEqual([true, watermark, stale, stale, stale]);
    const { rows } = await read((tx) => adReport(tx, brand, scope("2026-12-04", "2026-12-05"), now));
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect([r.collectedCpp, r.netCollectedMinor, r.collectedRoasX100, r.costPerPlaced]).toEqual([stale, stale, stale, stale]);
    expect((await read((tx) => creativePosReport(tx, brand, scope("2026-12-04", "2026-12-05"), now)))[0].collectedCpp).toEqual(stale);
    expect((await read((tx) => campaignPosColumns(tx, brand, scope("2026-12-04", "2026-12-05"), now))).get(CAMPAIGN_1)?.collectedCpp).toEqual(stale);
    // the watermark's own day is only partly synced: not covered (fix round 1, item 4)
    const [day3] = await read((tx) => shopSummary(tx, brand, scope("2026-12-03"), now));
    expect([day3.netCollectedMinor, day3.placed]).toEqual([stale, null]);
    expect((await read((tx) => shopSummary(tx, brand, scope("2026-12-01", "2026-12-03"), now)))[0].collectedCpp).toEqual(stale);
    // days wholly before the watermark keep their values
    const [before] = await read((tx) => shopSummary(tx, brand, scope("2026-12-01", "2026-12-02"), now));
    expect([before.feed.stale, before.collectedCpp, before.netCollectedMinor]).toEqual([true, { value: 50000n }, { value: 240000n }]);
    expect((await read((tx) => feedState(tx, brand, now))).statusText).toBe("Needs attention");
  });

  it("a creative not recorded at the order's time is unknown, never guessed", async () => {
    const cid = await shop();
    const assetId = await twoAds(); // history from 1 January, 00:00 UTC
    for (const day of ["2025-12-31", "2026-01-01"]) await seedSpend(brand, ACCT, AD_A, day, 50000n);
    await ingest(cid, collected("9301", AD_A, "2025-12-31"));
    await ingest(cid, collected("9302", AD_A, "2026-01-01"));
    const s = scope("2025-12-31", "2026-01-01");
    const [row] = (await read((tx) => adReport(tx, brand, s, NOW))).rows;
    expect([row.spendMinor, row.placed, row.kept]).toEqual([100000n, 2, 2]);
    // the video gets the day and the order it showed; the earlier day and order stay on the ad alone
    const videos = await read((tx) => creativePosReport(tx, brand, s, NOW));
    expect(videos.map((v) => [v.assetId, v.spendMinor, v.placed, v.kept, v.notRecorded])).toEqual([[assetId, 50000n, 1, 1, 1]]);
    expect((await read((tx) => adReport(tx, brand, { ...s, assetId }, NOW))).rows.map((r) => [r.spendMinor, r.placed])).toEqual([[50000n, 1]]);
  });

  it("fix 1: a disconnected shop is a stopped feed, never a day with no sales", async () => {
    const now = new Date("2026-12-06T04:00:00Z");
    const watermark = new Date("2026-12-03T04:00:00Z");
    const cid = await shop({ watermarkAt: watermark, at: watermark });
    await twoAds();
    for (const day of ["2026-12-01", "2026-12-04", "2026-12-05"]) await seedSpend(brand, ACCT, AD_A, day, 50000n);
    await ingest(cid, collected("9401", AD_A, "2026-12-01"), watermark);
    // the owner disconnects the shop on 3 December; Meta keeps spending PHP 1,000 on 4 and 5 December
    await db()`update pos_connections set status = 'disconnected', key_ciphertext = null, key_version = null where id = ${cid}`;
    const feed = await read((tx) => feedState(tx, brand, now));
    expect([feed.connected, feed.status, feed.stale, feed.notSyncedSince]).toEqual([false, "disconnected", true, watermark]);
    const stale = { unavailable: "Orders not synced since Dec 3, 12:00 PM" };
    const [s] = await read((tx) => shopSummary(tx, brand, scope("2026-12-04", "2026-12-05"), now));
    expect([s.spendMinor, s.placed, s.kept, s.netCollectedMinor, s.collectedCpp, s.collectedRoasX100, s.withheld]).toEqual([100000n, null, null, stale, stale, stale, stale.unavailable]);
    const [row] = (await read((tx) => adReport(tx, brand, scope("2026-12-04", "2026-12-05"), now))).rows;
    expect([row.spendMinor, row.placed, row.kept, row.netCollectedMinor, row.collectedRoasX100]).toEqual([100000n, null, null, stale, stale]);
    // before it stopped, the shop's figures stand
    const [before] = await read((tx) => shopSummary(tx, brand, scope("2026-12-01"), now));
    expect([before.placed, before.kept, before.netCollectedMinor, before.collectedCpp]).toEqual([1, 1, { value: 120000n }, { value: 50000n }]);
  });

  it("fix 2: shop spend comes from the shop's own ad accounts only, and a partly selected shop gives no ratio", async () => {
    // two more ad accounts of the brand: Y sells through the shop, Z through no shop
    const Y = "act_900000000000081", Z = "act_900000000000082";
    for (const acct of [Y, Z]) {
      const [a] = await db()<{ id: string }[]>`insert into meta_assets (tenant_id, connection_id, kind, meta_id, name, currency, timezone_name)
        values (${ids.tenantId}, ${ids.connectionId}, 'ad_account', ${acct}, ${`Synthetic ${acct}`}, 'PHP', 'Asia/Manila') returning id`;
      await db()`insert into asset_grants (brand_id, asset_id, kind, meta_id) values (${brand}, ${a.id}, 'ad_account', ${acct})`;
    }
    await enableAttribution(brand, owner.id);
    const c = await seedPosConnection(brand, { shopId: SHOP_A, accounts: [ACCT, Y], moneyConfirmed: true, watermarkAt: NOW });
    await sys((tx) => setRouteState(tx, c.id, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, NOW));
    await twoAds();
    await seedAd(brand, Y, { ad: AD_X, adset: "120210000000000103", campaign: "120210000000000002", name: "Ad Y (test)" });
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    await seedSpend(brand, Y, AD_X, D, 70000n);
    await seedSpend(brand, Z, "120210000000000044", D, 50000n);
    await ingest(c.id, collected("9501", AD_A, D));
    await ingest(c.id, collected("9502", AD_X, D));
    await ingest(c.id, collected("9503", null, D)); // unattributed: the shop's, not one account's
    // every account: Z's spend is no shop's and is left out; the shop's orders against X's and Y's spend
    const [all] = await read((tx) => shopSummary(tx, brand, { accountIds: [], from: D, to: D }, NOW));
    expect([all.spendMinor, all.placed, all.kept, all.collectedCpp]).toEqual([170000n, 3, 3, { value: 56667n }]);
    // only X: Y's order is left out, X's spend only, and no ratio, as the shop's unattributed order may be Y's
    const [onlyX] = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    const partly = { unavailable: "the shop also sells through ad accounts outside this selection" };
    expect([onlyX.spendMinor, onlyX.placed, onlyX.kept, onlyX.netCollectedMinor, onlyX.collectedCpp, onlyX.collectedRoasX100, onlyX.contribution])
      .toEqual([100000n, 2, 2, { value: 240000n }, partly, partly, partly]);
  });

  it("fix 3: a stopped feed and unconfirmed amounts are withheld by the readers, never a 0", async () => {
    const now = new Date("2026-12-06T04:00:00Z");
    const watermark = new Date("2026-12-03T04:00:00Z");
    const cid = await shop({ watermarkAt: watermark, status: "needs_attention", at: watermark });
    await twoAds();
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-04", "2026-12-05"]) await seedSpend(brand, ACCT, AD_A, day, 50000n);
    await ingest(cid, collected("9601", AD_A, "2026-12-01"), watermark);
    await ingest(cid, collected("9602", AD_A, "2026-12-02"), watermark);
    const text = "Orders not synced since Dec 3, 12:00 PM";
    const late = scope("2026-12-04", "2026-12-05");
    const [s] = await read((tx) => shopSummary(tx, brand, late, now));
    expect([s.placed, s.kept, s.pendingMoney, s.settledPct, s.groups, s.underReturned, s.pendingCod, s.coverage, s.unmatched, s.provisional, s.shippingChargedMinor, s.withheld])
      .toEqual([null, null, null, null, null, null, null, null, null, null, null, text]);
    const ads = await read((tx) => adReport(tx, brand, late, now));
    expect([ads.levelOnly, ads.rows[0].placed, ads.rows[0].kept, ads.rows[0].pendingMoney, ads.rows[0].settledPct]).toEqual([null, null, null, null, null]);
    const [video] = await read((tx) => creativePosReport(tx, brand, late, now));
    expect([video.placed, video.postOnly, video.notRecorded]).toEqual([null, null, null]);
    expect(await read((tx) => orderCount(tx, brand, late, now))).toBeNull();
    const [r] = await read((tx) => reconciliation(tx, brand, late, now));
    expect([r.shop, r.buckets.matched_ad, r.balanced, r.differences, r.withheld]).toEqual([{ count: null, netMinor: null }, { count: null, netMinor: null }, null, [], text]);
    const gone = (date: string) => ({ date, currency: null, collectedMinor: null, refundedMinor: null, unavailable: text });
    expect(await read((tx) => cashView(tx, brand, "2026-12-01", "2026-12-05", now))).toEqual([
      { date: "2026-12-01", currency: "PHP", collectedMinor: 120000n, refundedMinor: 0n, unavailable: null },
      { date: "2026-12-02", currency: "PHP", collectedMinor: 120000n, refundedMinor: 0n, unavailable: null },
      gone("2026-12-03"), gone("2026-12-04"), gone("2026-12-05"),
    ]);
    // amounts not confirmed: counts stand, every amount is withheld
    await db()`update pos_connections set money_confirmed_at = null where id = ${cid}`;
    const early = scope("2026-12-01", "2026-12-02");
    const hidden = "Amounts not confirmed yet";
    const [u] = await read((tx) => shopSummary(tx, brand, early, now));
    expect([u.placed, u.kept, u.pendingCod, u.coverage, u.unmatched, u.shippingChargedMinor, u.withheld]).toEqual([
      2, 2, { orders: 0, minor: null, basis: null, unavailable: hidden }, { matched: 2, eligible: 2, netMatchedMinor: null, netEligibleMinor: null }, { orders: 0, minor: null }, null, hidden,
    ]);
    expect(await read((tx) => cashView(tx, brand, "2026-12-01", "2026-12-02", now))).toEqual([
      { date: "2026-12-01", currency: "PHP", collectedMinor: null, refundedMinor: null, unavailable: hidden },
      { date: "2026-12-02", currency: "PHP", collectedMinor: null, refundedMinor: null, unavailable: hidden },
    ]);
    const [ur] = await read((tx) => reconciliation(tx, brand, early, now));
    expect([ur.shop, ur.buckets.matched_ad, ur.balanced, ur.withheld]).toEqual([{ count: 2, netMinor: null }, { count: 2, netMinor: null }, true, hidden]);
  });

  it("fix 5: a day without the account's usual attribution setting is never dropped", async () => {
    const cid = await shop();
    await twoAds();
    const row = (ad: string, day: string, setting: string, spend: bigint) => db()`
      insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, attribution_setting, currency, spend_minor, impressions)
      values (${brand}, ${ACCT}, 'ad', ${ad}, ${day}, ${setting}, 'PHP', ${spend}, 1000)`;
    await row(AD_A, "2026-06-01", "account_default", 100000n);
    // 2 June: the account reported only another setting that day; its spend is still spend
    await row(AD_A, "2026-06-02", "7d_click_1d_view", 80000n);
    await ingest(cid, collected("9701", AD_A, "2026-06-01"));
    const [a] = (await read((tx) => adReport(tx, brand, scope("2026-06-01", "2026-06-02"), NOW))).rows;
    expect([a.spendMinor, a.collectedCpp]).toEqual([180000n, { value: 180000n }]);
    // 3 June: the account's day uses its usual setting, but Ad A has a row only under another one: incomplete, never dropped
    await row(AD_B, "2026-06-03", "account_default", 50000n);
    await row(AD_A, "2026-06-03", "7d_click_1d_view", 60000n);
    const three = scope("2026-06-01", "2026-06-03");
    const incomplete = { unavailable: "Meta's spend is incomplete for these dates" };
    const rows = (await read((tx) => adReport(tx, brand, three, NOW))).rows;
    const a3 = rows.find((r) => r.adMetaId === AD_A)!, b3 = rows.find((r) => r.adMetaId === AD_B)!;
    expect([a3.spendMinor, a3.collectedCpp, a3.costPerPlaced, a3.collectedRoasX100]).toEqual([null, incomplete, incomplete, incomplete]);
    expect(b3.spendMinor).toBe(50000n);
    const [shopWide] = await read((tx) => shopSummary(tx, brand, three, NOW));
    expect([shopWide.spendMinor, shopWide.collectedCpp]).toEqual([null, incomplete]);
  });

  it("fix 7: an order whose creative was not recorded is counted once across creatives", async () => {
    const cid = await shop();
    const first = await twoAds();
    const [second] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id) values (${brand}, 'video', 'meta', 'Second video (test)', ${ACCT}) returning id`;
    // Ad A showed the first video from 1 May and the second from 2 June; before 1 May nothing was recorded
    await db()`delete from attr_ad_creative_history where ad_meta_id = ${AD_A}`;
    await db()`insert into attr_ad_creative_history (brand_id, ad_account_meta_id, ad_meta_id, creative_meta_id, asset_id, valid_from, valid_from_basis, valid_to)
      values (${brand}, ${ACCT}, ${AD_A}, ${CR_A}, ${first}, '2026-05-01T00:00:00+08:00', 'unchanged_since', '2026-06-02T00:00:00+08:00'),
             (${brand}, ${ACCT}, ${AD_A}, '120210000000000907', ${second.id}, '2026-06-02T00:00:00+08:00', 'unchanged_since', null)`;
    for (const day of ["2026-04-30", "2026-06-01", "2026-06-02"]) await seedSpend(brand, ACCT, AD_A, day, 50000n);
    await ingest(cid, collected("9801", AD_A, "2026-04-30"));
    const videos = await read((tx) => creativePosReport(tx, brand, scope("2026-04-30", "2026-06-02"), NOW));
    expect(videos.map((v) => v.assetId).sort()).toEqual([first, second.id].sort());
    expect(videos.reduce((n, v) => n + (v.notRecorded ?? 0), 0)).toBe(1);
  });

  it("fix 8: collected with an unknown payment kind is pending, never valued, never kept", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    // a prepaid amount the shop's diagnostic has not verified: payment kind unknown, POS says collected, amount pending
    const id = await ingest(cid, collected("9901", AD_A, D, { cod: 0, prepaid: 1200 }));
    const [o] = await db()<{ money_state: string; payment_kind: string; collection_basis: string; collected_minor: bigint | null }[]>`
      select money_state, payment_kind, collection_basis, collected_minor from pos_orders where id = ${id}`;
    expect(o).toEqual({ money_state: "ok", payment_kind: "unknown", collection_basis: "status", collected_minor: null });
    const [row] = (await read((tx) => adReport(tx, brand, scope(D), NOW))).rows;
    expect([row.placed, row.kept, row.pendingMoney, row.netCollectedMinor, row.collectedCpp]).toEqual([1, 0, 1, { value: 0n }, { unavailable: "no kept purchases" }]);
    const [s] = await read((tx) => shopSummary(tx, brand, scope(D), NOW));
    expect([s.kept, s.pendingMoney]).toEqual([0, 1]);
    expect((await read((tx) => reconciliation(tx, brand, scope(D), NOW)))[0].differences).toEqual([{ label: "orders with amount pending", count: 1 }]);
    expect(await read((tx) => cashView(tx, brand, D, D, NOW))).toEqual([]);
  });

  it("fix 2.1: a retired shop never blanks an active shop selling through the same ad account", async () => {
    const now = new Date("2026-12-06T04:00:00Z");
    const watermark = new Date("2026-12-03T04:00:00Z");
    await enableAttribution(brand, owner.id);
    // shop A sold through X until it was disconnected on 3 December (its amounts were never confirmed); shop B sells through X now
    const a = await seedPosConnection(brand, { shopId: SHOP_A, accounts: [ACCT], moneyConfirmed: false, watermarkAt: watermark, status: "disconnected" });
    const b = await seedPosConnection(brand, { shopId: SHOP_B, accounts: [ACCT], moneyConfirmed: true, watermarkAt: now });
    await sys((tx) => setRouteState(tx, b.id, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, watermark));
    await twoAds();
    for (const day of ["2026-12-04", "2026-12-05"]) await seedSpend(brand, ACCT, AD_A, day, 50000n);
    await ingest(b.id, collected("9901", AD_A, "2026-12-04", { shop_id: SHOP_B }), now);
    await sys((tx) => setRouteState(tx, a.id, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, watermark));
    await seedSpend(brand, ACCT, AD_A, "2026-12-02", 50000n);
    await ingest(a.id, collected("9900", AD_A, "2026-12-02"), watermark);
    const late = scope("2026-12-04", "2026-12-05");
    const [s] = await read((tx) => shopSummary(tx, brand, late, now));
    expect([s.placed, s.kept, s.netCollectedMinor, s.collectedCpp, s.withheld]).toEqual([1, 1, { value: 120000n }, { value: 100000n }, null]);
    const [row] = (await read((tx) => adReport(tx, brand, late, now))).rows;
    expect([row.placed, row.collectedCpp]).toEqual([1, { value: 100000n }]);
    const feed = await read((tx) => feedState(tx, brand, now));
    // the retired shop's orders were never confirmed: the brand's amounts are not all confirmed (T11-R3)
    expect([feed.status, feed.stale, feed.moneyConfirmed, feed.retired]).toEqual(["active", false, false, [{ id: a.id, shop: SHOP_A, status: "disconnected" }]]);
    // a scope holding the retired shop's unconfirmed order shows no amount (fix round 3, item 4); its counts stand
    const hidden = { unavailable: "Amounts not confirmed yet" };
    const [wide] = await read((tx) => shopSummary(tx, brand, scope("2026-12-01", "2026-12-05"), now));
    expect([wide.placed, wide.kept, wide.netCollectedMinor, wide.collectedCpp, wide.withheld]).toEqual([2, 2, hidden, hidden, "Amounts not confirmed yet"]);
    const [wideRow] = (await read((tx) => adReport(tx, brand, scope("2026-12-01", "2026-12-05"), now))).rows;
    expect([wideRow.placed, wideRow.netCollectedMinor]).toEqual([2, hidden]);
    expect((await read((tx) => cashView(tx, brand, "2026-12-02", "2026-12-02", now)))[0]).toMatchObject({ collectedMinor: null, unavailable: "Amounts not confirmed yet" });
    expect((await read((tx) => reconciliation(tx, brand, scope("2026-12-01", "2026-12-05"), now)))[0].shop.netMinor).toBeNull();
    // without shop B, X's days after 3 December are not synced
    await db()`delete from pos_connections where id = ${b.id}`;
    const stale = { unavailable: "Orders not synced since Dec 3, 12:00 PM" };
    const [gone] = await read((tx) => shopSummary(tx, brand, late, now));
    expect([gone.placed, gone.collectedCpp]).toEqual([null, stale]);
    expect((await read((tx) => feedState(tx, brand, now))).status).toBe("disconnected");
  });

  it("fix 2.2: each ad's row is judged by its own ad account's feed", async () => {
    const now = new Date("2026-12-06T04:00:00Z");
    const Y = "act_900000000000083";
    await extraAccount(Y);
    await enableAttribution(brand, owner.id);
    const s1 = await seedPosConnection(brand, { shopId: SHOP_A, accounts: [ACCT], moneyConfirmed: true, watermarkAt: now });
    await seedPosConnection(brand, { shopId: SHOP_B, accounts: [Y], moneyConfirmed: true, watermarkAt: new Date("2026-12-03T04:00:00Z"), status: "needs_attention" });
    await sys((tx) => setRouteState(tx, s1.id, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, now));
    await twoAds();
    await seedAd(brand, Y, { ad: AD_X, adset: "120210000000000103", campaign: "120210000000000002", name: "Ad Y (test)" });
    for (const day of ["2026-12-04", "2026-12-05"]) {
      await seedSpend(brand, ACCT, AD_A, day, 50000n);
      await seedSpend(brand, Y, AD_X, day, 30000n);
    }
    await ingest(s1.id, collected("9902", AD_A, "2026-12-04"), now);
    const both = { accountIds: [ACCT, Y], from: "2026-12-04", to: "2026-12-05" };
    const rows = (await read((tx) => adReport(tx, brand, both, now))).rows;
    const x = rows.find((r) => r.adMetaId === AD_A)!, y = rows.find((r) => r.adMetaId === AD_X)!;
    expect([x.placed, x.kept, x.collectedCpp]).toEqual([1, 1, { value: 100000n }]);
    expect([y.placed, y.collectedCpp]).toEqual([null, { unavailable: "Orders not synced since Dec 3, 12:00 PM" }]);
    const cols = await read((tx) => campaignPosColumns(tx, brand, both, now));
    expect([cols.get(CAMPAIGN_1)?.collectedCpp, cols.get("120210000000000002")?.placed]).toEqual([{ value: 100000n }, null]);
    expect((await read((tx) => creativePosReport(tx, brand, both, now))).find((v) => v.ads.some((ad) => ad.adMetaId === AD_A))?.collectedCpp).toEqual({ value: 100000n });
    // the shop-wide figures combine both feeds: not synced
    expect((await read((tx) => shopSummary(tx, brand, both, now)))[0].placed).toBeNull();
  });

  it("fix 2.3: the drawer says when a stopped feed leaves days out, never an empty list", async () => {
    const now = new Date("2026-12-06T04:00:00Z");
    const watermark = new Date("2026-12-03T04:00:00Z");
    const cid = await shop({ watermarkAt: watermark, status: "needs_attention", at: watermark });
    await ingest(cid, collected("9903", null, "2026-12-01"), watermark);
    const late = await read((tx) => unmatchedOrders(tx, brand, scope("2026-12-04", "2026-12-05"), "all", now));
    expect(late).toEqual({ rows: [], unavailable: "Orders not synced since Dec 3, 12:00 PM" });
    const span = await read((tx) => unmatchedOrders(tx, brand, scope("2026-12-01", "2026-12-05"), "all", now));
    expect([span.rows.map((r) => r.displayRef), span.unavailable]).toEqual([["9903"], "Orders not synced since Dec 3, 12:00 PM"]);
    expect((await read((tx) => unmatchedOrders(tx, brand, scope("2026-12-01", "2026-12-02"), "all", now))).unavailable).toBeNull();
  });

  it("fix 2.4: an ad account's day is covered only once its own day has ended before the watermark", async () => {
    const now = new Date("2026-12-06T04:00:00Z");
    await db()`update meta_assets set timezone_name = 'America/Los_Angeles' where kind = 'ad_account' and meta_id = ${ACCT}`;
    // 3 December, 12:00 PM in Manila: 2 December in Los Angeles is still running (it ends at 4:00 PM Manila)
    const cid = await shop({ watermarkAt: new Date("2026-12-03T04:00:00Z"), status: "needs_attention", at: new Date("2026-12-03T04:00:00Z") });
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, "2026-12-02", 50000n);
    const row = async () => (await read((tx) => adReport(tx, brand, scope("2026-12-02"), now))).rows[0];
    expect([(await row()).placed, (await row()).netCollectedMinor]).toEqual([null, { unavailable: "Orders not synced since Dec 3, 12:00 PM" }]);
    // a watermark at 4:00 PM Manila covers Los Angeles' 2 December
    await db()`update pos_connections set watermark_at = '2026-12-03T08:00:00Z' where id = ${cid}`;
    expect([(await row()).placed, (await row()).netCollectedMinor]).toEqual([0, { value: 0n }]);
  });

  it("fix 2.5: ad accounts no connected shop sells through give no POS figure", async () => {
    const Z = "act_900000000000084";
    await extraAccount(Z);
    await shop();
    await seedSpend(brand, Z, "120210000000000044", D, 50000n);
    const noShop = "No connected shop sells through these ad accounts";
    const [s] = await read((tx) => shopSummary(tx, brand, { accountIds: [Z], from: D, to: D }, NOW));
    expect([s.spendMinor, s.placed, s.kept, s.netCollectedMinor, s.collectedCpp, s.withheld]).toEqual([50000n, null, null, { unavailable: noShop }, { unavailable: noShop }, noShop]);
    expect(await read((tx) => orderCount(tx, brand, { accountIds: [Z], from: D, to: D }, NOW))).toBeNull();
  });

  it("fix 3.1: two open shops on one ad account cover it only as far as the one furthest behind", async () => {
    await enableAttribution(brand, owner.id);
    const shops = async (p: Date, c: Date, statusC = "active") => {
      await db()`delete from pos_connections where brand_id = ${brand}`;
      await seedPosConnection(brand, { shopId: SHOP_A, accounts: [ACCT], moneyConfirmed: true, watermarkAt: p });
      await seedPosConnection(brand, { shopId: SHOP_B, accounts: [ACCT], moneyConfirmed: true, watermarkAt: c, status: statusC });
    };
    await twoAds();
    for (const day of ["2026-12-04", "2026-12-05"]) await seedSpend(brand, ACCT, AD_A, day, 50000n);
    const behind = { unavailable: "Orders not synced since Dec 3, 12:00 PM" };
    const late = scope("2026-12-04", "2026-12-05");
    // (a) P fresh, C's watermark 3 December 12:00 PM: 4 and 5 December are not covered
    const now = new Date("2026-12-06T04:00:00Z");
    await shops(now, new Date("2026-12-03T04:00:00Z"));
    let [s] = await read((tx) => shopSummary(tx, brand, late, now));
    expect([s.placed, s.collectedCpp]).toEqual([null, behind]);
    expect((await read((tx) => adReport(tx, brand, late, now))).rows[0].placed).toBeNull();
    // (b) neither fresh: P at 5 December, C at 3 December: 4 December is not covered
    await shops(new Date("2026-12-05T04:00:00Z"), new Date("2026-12-03T04:00:00Z"));
    [s] = await read((tx) => shopSummary(tx, brand, scope("2026-12-04"), now));
    expect([s.placed, s.collectedCpp]).toEqual([null, behind]);
    // a refused key beside a healthy shop still blocks its days and shows on Home; it is never "retired"
    await shops(now, new Date("2026-12-03T04:00:00Z"), "needs_attention");
    [s] = await read((tx) => shopSummary(tx, brand, late, now));
    expect([s.placed, s.collectedCpp]).toEqual([null, behind]);
    const feed = await read((tx) => feedState(tx, brand, now));
    expect([feed.status, feed.statusText, feed.stale, feed.retired]).toEqual(["needs_attention", "Needs attention", true, []]);
  });

  it("fix 3.2: with no shop linked, the cash view says so for every day", async () => {
    await enableAttribution(brand, owner.id);
    const noShop = "No connected shop sells through these ad accounts";
    expect(await read((tx) => cashView(tx, brand, "2026-06-01", "2026-06-02", NOW))).toEqual([
      { date: "2026-06-01", currency: null, collectedMinor: null, refundedMinor: null, unavailable: noShop },
      { date: "2026-06-02", currency: null, collectedMinor: null, refundedMinor: null, unavailable: noShop },
    ]);
  });

  it("ads outside the scope's accounts and other brands' orders are not read", async () => {
    const cid = await shop();
    await twoAds();
    await seedSpend(brand, ACCT, AD_A, D, 100000n);
    await ingest(cid, collected("9201", AD_A, D));
    expect((await read((tx) => adReport(tx, brand, { accountIds: ["act_demo_client"], from: D, to: D }, NOW))).rows).toEqual([]);
    // another brand reads none of it, even with this brand's account in its scope
    const otherBrand = ids.brands.client;
    const theirs = await withBrandScope([otherBrand], (tx) => adReport(tx, otherBrand, scope(D), NOW));
    expect(theirs.rows).toEqual([]);
    expect(await withBrandScope([otherBrand], (tx) => orderCount(tx, otherBrand, scope(D), NOW))).toBeNull(); // no shop of its own sells through it
    // the campaign filter keeps the campaign's own ads
    await seedAd(brand, ACCT, { ad: AD_X, adset: "120210000000000103", campaign: "120210000000000002", name: "Ad X (test)" });
    await seedSpend(brand, ACCT, AD_X, D, 40000n);
    expect((await read((tx) => adReport(tx, brand, scope(D, D, { campaignId: CAMPAIGN_1 }), NOW))).rows.map((r) => r.adMetaId)).toEqual([AD_A]);
  });
});
