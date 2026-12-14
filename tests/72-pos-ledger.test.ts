import { beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import { AD_A, AD_B, ADSET_A, CAMPAIGN_1, POST_1, SHOP_A, SHOP_B, seedPosConnection } from "./pos-helpers";
import { order } from "./pos-fixtures";
import type { DemoIds } from "@/demo/seed";
import { stableStringify } from "@/lib/crypto";
import type { RawOrder } from "@/pos/types";
import { classifyRoute, MARKETPLACE_SOURCES, ROUTE_RULE_VERSION } from "@/pos/route";
import { GROUP_OF, STATUS_MAP_V1, stageOf, type Stage } from "@/pos/status";
import { isKept, retainedMinor } from "@/pos/money";
import {
  LEDGER_FIELDS, applyOrderSnapshot, dirtyBatch, enqueueRematch, loadConnectionCtx, markApplied, markDirty, type ConnectionCtx,
} from "@/pos/ledger";

/**
 * Task 3 of the sales attribution plan: the order ledger. One current row per (connection, order id), its status history and
 * its signed money movements, applied exactly once whatever the order and the number of times a snapshot arrives. Every
 * id and value here is synthetic.
 */
const SHOP_PREPAID = "900003", SHOP_RULES = "900004";
const D = (day: number, hour = 10) => new Date(Date.UTC(2026, 11, day, hour));
const NOW = D(10);
let ids: DemoIds;
let brand: string;
let ctxA: ConnectionCtx, ctxB: ConnectionCtx, ctxPre: ConnectionCtx, ctxRules: ConnectionCtx;

const apply = (c: ConnectionCtx, o: RawOrder, t: Date, from: "list" | "detail" = "detail") => sys((tx) => applyOrderSnapshot(tx, c, o, from, t));
type Row = Record<string, unknown> & {
  id: string; stage: Stage; order_kind: string; payment_kind: string; collected_minor: bigint | null; retained_minor: bigint | null;
};
const orderRow = (id: string, c: ConnectionCtx = ctxA) => db()<Row[]>`select * from pos_orders where connection_id = ${c.id} and order_external_id = ${id}`;
const adjustments = (id: string, c: ConnectionCtx = ctxA) => db()<{ kind: string; amount_minor: bigint; occurred_at: Date }[]>`
  select a.kind, a.amount_minor, a.occurred_at from pos_order_adjustments a join pos_orders o on o.id = a.order_id
  where o.connection_id = ${c.id} and o.order_external_id = ${id} order by a.occurred_at, a.kind`;
const adjustmentKeys = (id: string, c: ConnectionCtx = ctxA) => db()<{ event_key: string; kind: string; amount_minor: bigint }[]>`
  select a.event_key, a.kind, a.amount_minor from pos_order_adjustments a join pos_orders o on o.id = a.order_id
  where o.connection_id = ${c.id} and o.order_external_id = ${id} order by a.event_key`;
const eventKeys = async (id: string, c: ConnectionCtx = ctxA) => (await db()<{ event_key: string }[]>`
  select e.event_key from pos_order_status_events e join pos_orders o on o.id = e.order_id
  where o.connection_id = ${c.id} and o.order_external_id = ${id} order by e.event_key`).map((r) => r.event_key);
const evidence = (id: string, c: ConnectionCtx = ctxA) => db()<{ field: string; value: string }[]>`
  select v.field, v.value from pos_order_evidence v join pos_orders o on o.id = v.order_id
  where o.connection_id = ${c.id} and o.order_external_id = ${id} order by v.field, v.value`;
const keptInput = (o: Row) => ({ orderKind: o.order_kind, stage: o.stage, paymentKind: o.payment_kind, retainedMinor: o.retained_minor, collectedMinor: o.collected_minor });
const ctx = async (id: string) => (await sys((tx) => loadConnectionCtx(tx, id)))!;
/** A row as comparable text: bigints and times made plain, the bookkeeping that differs by design left out. */
const comparable = (r: Record<string, unknown>, omit: string[]) =>
  stableStringify(Object.fromEntries(Object.entries(r).filter(([k]) => !omit.includes(k)).map(([k, v]) => [k, typeof v === "bigint" ? `${v}n` : v instanceof Date ? v.toISOString() : v])));

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  ctxA = await ctx((await seedPosConnection(brand, { shopId: SHOP_A })).id);
  ctxB = await ctx((await seedPosConnection(ids.brands.shop, { shopId: SHOP_B })).id);
  ctxPre = await ctx((await seedPosConnection(brand, { shopId: SHOP_PREPAID, contract: { prepaidVerified: true } })).id);
  ctxRules = await ctx((await seedPosConnection(brand, { shopId: SHOP_RULES })).id);
});

describe("sales attribution: the order ledger", () => {
  it("loads a connection's context, its contract read defensively", async () => {
    expect(ctxA).toMatchObject({ brandId: brand, tenantId: ids.tenantId, shopId: SHOP_A, kindRules: [], refundField: "refunds", prepaidVerified: false });
    expect(ctxPre.prepaidVerified).toBe(true);
    expect(await sys((tx) => loadConnectionCtx(tx, "00000000-0000-0000-0000-000000000000"))).toBeNull();
  });

  it("A4.1 two shops with order number 42 stay separate", async () => {
    await apply(ctxA, order({ id: "42", shop_id: SHOP_A, status: 16 }), NOW);
    await apply(ctxB, order({ id: "42", shop_id: SHOP_B, status: 6 }), NOW);
    expect(await db()`select connection_id, stage from pos_orders where order_external_id = '42' order by stage`)
      .toEqual([{ connection_id: ctxB.id, stage: "canceled" }, { connection_id: ctxA.id, stage: "collected" }]);
    // the shop B connection belongs to another brand: its row carries that brand
    expect((await orderRow("42", ctxB))[0].brand_id).toBe(ids.brands.shop);
  });

  it("an order of another shop, or without an id, is refused and writes nothing", async () => {
    expect(await apply(ctxA, order({ id: "43", shop_id: SHOP_B }), NOW)).toEqual({ orderId: null, outcome: "refused", dirty: false, rematch: false });
    expect(await apply(ctxA, { shop_id: SHOP_A, status: 0 } as unknown as RawOrder, NOW)).toMatchObject({ outcome: "refused" });
    expect(await orderRow("43")).toEqual([]);
  });

  it("A5.2 delivered on day 2, collected on day 5", async () => {
    const base = { id: "501", cod: 1200, total_price: 1200, inserted_at: "2026-12-01T02:00:00" };
    await apply(ctxA, order({ ...base, status: 3, updated_at: "2026-12-02T03:00:00", status_history: [{ status: 3, updated_at: "2026-12-02T03:00:00" }] }), D(2));
    let [o] = await orderRow("501");
    expect([o.stage, o.collected_minor, isKept(keptInput(o))]).toEqual(["delivered", null, false]);
    await apply(ctxA, order({ ...base, status: 16, updated_at: "2026-12-05T04:00:00", status_history: [{ status: 3, updated_at: "2026-12-02T03:00:00" }, { status: 16, updated_at: "2026-12-05T04:00:00" }] }), D(5));
    [o] = await orderRow("501");
    expect([o.stage, o.collected_minor, o.retained_minor, o.delivered_at, o.collected_at]).toEqual(["collected", 120000n, 120000n, new Date("2026-12-02T03:00:00Z"), new Date("2026-12-05T04:00:00Z")]);
    expect(await adjustments("501")).toEqual([{ kind: "collection", amount_minor: 120000n, occurred_at: new Date("2026-12-05T04:00:00Z") }]);
    expect(isKept(keptInput(o))).toBe(true);
    expect([o.payment_kind, o.collection_basis, o.delivered_at_basis, o.collected_at_basis, o.placed_at]).toEqual(["cod", "status", "provider", "provider", new Date("2026-12-01T02:00:00Z")]);
    expect(await eventKeys("501")).toEqual(["st:16:2026-12-05T04:00:00.000Z", "st:3:2026-12-02T03:00:00.000Z"]);
  });

  it("A5.3 a prepaid refund", async () => {
    const base = { id: "502", shop_id: SHOP_PREPAID, total_price: 1299, prepaid: 1299, inserted_at: "2026-12-01T02:00:00" };
    await apply(ctxPre, order({ ...base, status: 3, updated_at: "2026-12-03T03:00:00", status_history: [{ status: 3, updated_at: "2026-12-03T03:00:00" }] }), D(3));
    let [o] = await orderRow("502", ctxPre);
    expect([o.payment_kind, isKept(keptInput(o)), o.retained_minor]).toEqual(["prepaid", true, 129900n]);
    await apply(ctxPre, order({ ...base, status: 3, updated_at: "2026-12-06T03:00:00", status_history: [{ status: 3, updated_at: "2026-12-03T03:00:00" }],
      refunds: [{ id: "r1", amount: 1299, inserted_at: "2026-12-06T03:00:00" }] }), D(6));
    const rows = await orderRow("502", ctxPre);
    expect(rows).toHaveLength(1);
    [o] = rows;
    expect([o.retained_minor, isKept(keptInput(o)), o.refunded_minor]).toEqual([0n, false, 129900n]);
    expect((await adjustments("502", ctxPre)).map((a) => [a.kind, a.amount_minor])).toEqual([["collection", 129900n], ["refund", -129900n]]);
    // the same order in a shop whose prepaid fields are not verified is never collected: amount pending, not zero, not kept
    await apply(ctxA, order({ ...base, id: "502", shop_id: SHOP_A, status: 3 }), D(3));
    const [u] = await orderRow("502");
    expect([u.payment_kind, u.collected_minor, u.retained_minor, isKept(keptInput(u))]).toEqual(["unknown", null, null, false]);
  });

  it("A5.4 two partial refunds", async () => {
    const base = { id: "503", cod: 1200, total_price: 1200, status: 16, status_history: [{ status: 16, updated_at: "2026-12-04T03:00:00" }] };
    await apply(ctxA, order({ ...base, updated_at: "2026-12-04T03:00:00" }), D(4));
    await apply(ctxA, order({ ...base, updated_at: "2026-12-05T03:00:00", refunds: [{ id: "r1", amount: 200 }] }), D(5));
    const second = order({ ...base, updated_at: "2026-12-06T03:00:00", refunds: [{ id: "r1", amount: 200 }, { id: "r2", amount: 300 }] });
    await apply(ctxA, second, D(6));
    expect(await apply(ctxA, second, D(7))).toMatchObject({ outcome: "unchanged", rematch: false });
    const [o] = await orderRow("503");
    expect([o.retained_minor, isKept(keptInput(o))]).toEqual([70000n, true]);
    expect((await adjustmentKeys("503")).map((a) => [a.event_key, a.kind, a.amount_minor])).toEqual([
      ["col:16:2026-12-04T03:00:00.000Z", "collection", 120000n], ["rf:r1", "partial_refund", -20000n], ["rf:r2", "partial_refund", -30000n],
    ]);
  });

  it("A5.5 a canceled order", async () => {
    await apply(ctxA, order({ id: "504", cod: 1200, total_price: 1200, status: 6, updated_at: "2026-12-03T03:00:00" }), D(3));
    const [o] = await orderRow("504");
    expect([o.stage, o.canceled_at, o.canceled_at_basis, isKept(keptInput(o)), o.retained_minor, o.collected_minor]).toEqual(["canceled", D(3), "observed", false, null, null]);
    expect(await adjustments("504")).toEqual([]);
  });

  it("A5.6 shipping is never subtracted twice", async () => {
    await apply(ctxA, order({ id: "505", total_price: 1200, shipping_fee: 100, cod: 1300, partner_fee: 85, status: 16 }), NOW);
    const [o] = await orderRow("505");
    expect([o.merchandise_minor, o.shipping_charged_minor, o.collected_minor, o.retained_minor, o.courier_fee_minor]).toEqual([120000n, 10000n, 120000n, 120000n, 8500n]);
    expect((await adjustments("505")).filter((a) => a.kind === "courier_fee").map((a) => a.amount_minor)).toEqual([-8500n]);
    expect((await adjustments("505")).map((a) => a.kind).sort()).toEqual(["collection", "courier_fee"]);
    // no provider time for status 16: the collection is dated when Ads Pilot first saw it
    expect(await adjustmentKeys("505")).toContainEqual({ event_key: "col:16:obs", kind: "collection", amount_minor: 120000n });
    expect([o.collected_at, o.collected_at_basis]).toEqual([NOW, "observed"]);
  });

  it("the same snapshot twice changes nothing", async () => {
    const snap = order({ id: "506", cod: 900, total_price: 900, partner_fee: 40, ad_id: AD_A, status: 16, updated_at: "2026-12-03T03:00:00",
      status_history: [{ status: 0, updated_at: "2026-12-01T04:00:00" }, { status: 16, updated_at: "2026-12-03T03:00:00" }] });
    expect(await apply(ctxA, snap, D(3))).toMatchObject({ outcome: "created", rematch: true });
    const before = { row: (await orderRow("506"))[0], events: await eventKeys("506"), adj: await adjustmentKeys("506"), ev: await evidence("506") };
    const again = await apply(ctxA, snap, D(4));
    expect(again).toEqual({ orderId: before.row.id, outcome: "unchanged", dirty: false, rematch: false });
    expect({ row: (await orderRow("506"))[0], events: await eventKeys("506"), adj: await adjustmentKeys("506"), ev: await evidence("506") }).toEqual(before);
  });

  it("snapshots in any order end in the same row", async () => {
    const h = [
      { status: 0, updated_at: "2026-12-01T04:00:00" }, { status: 1, updated_at: "2026-12-01T09:00:00" }, { status: 2, updated_at: "2026-12-02T01:00:00" },
      { status: 3, updated_at: "2026-12-03T05:00:00" }, { status: 16, updated_at: "2026-12-04T06:00:00" },
    ];
    const rev = (n: number, extra: Record<string, unknown>) =>
      (id: string) => order({ id, cod: 1300, total_price: 1200, shipping_fee: 100, ad_id: AD_A, p_utm_content: AD_A, status: h[n].status, updated_at: h[n].updated_at, status_history: h.slice(0, n + 1), ...extra });
    const revisions = [rev(1, {}), rev(3, { partner_fee: 80 }), rev(4, { partner_fee: 85, refunds: [{ id: "r9", amount: 100, inserted_at: "2026-12-04T07:00:00" }] })];
    const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    const results: string[] = [];
    for (const p of perms) {
      // one order id for every permutation: the row (and everything hanging off it) is removed before the next one
      await db()`delete from pos_orders where connection_id = ${ctxA.id} and order_external_id = '610'`;
      for (const k of p) await apply(ctxA, revisions[k]("610"), NOW);
      const [row] = await orderRow("610");
      const side = { events: await eventKeys("610"), adj: (await adjustmentKeys("610")).map((a) => `${a.event_key}=${a.kind}=${a.amount_minor}`), ev: await evidence("610") };
      // the row's own uuid differs by construction; applied_at, first_seen_at and applied_from are bookkeeping
      results.push(comparable(row, ["id", "applied_at", "first_seen_at", "applied_from"]) + stableStringify(side));
    }
    expect(new Set(results).size).toBe(1);
    const [last] = await orderRow("610");
    expect([last.stage, last.collected_minor, last.retained_minor, last.courier_fee_minor, last.refunded_minor]).toEqual(["collected", 120000n, 110000n, 8500n, 10000n]);
  });

  it("an older snapshot after a refund changes no state", async () => {
    const base = { id: "507", cod: 1200, total_price: 1200, status: 16, status_history: [{ status: 16, updated_at: "2026-12-03T03:00:00" }] };
    await apply(ctxA, order({ ...base, updated_at: "2026-12-05T03:00:00", refunds: [{ id: "r1", amount: 1200 }] }), D(5));
    const before = { row: (await orderRow("507"))[0], adj: await adjustmentKeys("507"), events: await eventKeys("507") };
    expect(await apply(ctxA, order({ ...base, updated_at: "2026-12-03T03:00:00" }), D(6))).toMatchObject({ outcome: "stale", rematch: false, dirty: false });
    expect({ row: (await orderRow("507"))[0], adj: await adjustmentKeys("507"), events: await eventKeys("507") }).toEqual(before);
    expect(before.row.retained_minor).toBe(0n);
  });

  it("equal times with different content are ambiguous", async () => {
    await apply(ctxA, order({ id: "508", cod: 1200, total_price: 1200, status: 2, updated_at: "2026-12-03T03:00:00" }), D(3));
    const [before] = await orderRow("508");
    const r = await apply(ctxA, order({ id: "508", cod: 1200, total_price: 1200, status: 3, updated_at: "2026-12-03T03:00:00" }), D(4));
    expect(r).toEqual({ orderId: before.id, outcome: "ambiguous", dirty: true, rematch: false });
    expect(await db()`select reason, requested_seq, applied_seq from pos_order_refresh where connection_id = ${ctxA.id} and order_external_id = '508'`)
      .toEqual([{ reason: "ambiguous", requested_seq: 1n, applied_seq: 0n }]);
    expect((await orderRow("508"))[0]).toEqual(before);
  });

  it("a list row never overrides a detail read of the same time, and a detail read of that time completes a list row", async () => {
    const full = { id: "509", cod: 1200, total_price: 1200, total_discount: 0, shipping_fee: 0, partner_fee: 30, ad_id: AD_A, status: 2, updated_at: "2026-12-03T03:00:00" };
    const thin = { ...full } as Record<string, unknown>;
    delete thin.ad_id;
    delete thin.partner_fee;
    // list first (thin: dirty), then the detail of the same revision fills it in
    expect(await apply(ctxA, order(thin as { id: string }), D(3), "list")).toMatchObject({ outcome: "created", dirty: true });
    expect(await apply(ctxA, order(full), D(3), "detail")).toMatchObject({ outcome: "updated", rematch: true });
    const [o] = await orderRow("509");
    expect([o.ev_ad_id, o.courier_fee_minor, o.applied_from]).toEqual([AD_A, 3000n, "detail"]);
    // a second import of the same list row changes nothing and marks nothing dirty
    const seq = await db()`select requested_seq from pos_order_refresh where connection_id = ${ctxA.id} and order_external_id = '509'`;
    expect(await apply(ctxA, order(thin as { id: string }), D(4), "list")).toMatchObject({ outcome: "unchanged", dirty: false, rematch: false });
    expect(await db()`select requested_seq from pos_order_refresh where connection_id = ${ctxA.id} and order_external_id = '509'`).toEqual(seq);
    expect((await orderRow("509"))[0]).toEqual(o);
  });

  it("a newer list row leaves the fields it does not carry as they were", async () => {
    await apply(ctxA, order({ id: "510", cod: 1300, total_price: 1200, total_discount: 0, shipping_fee: 100, partner_fee: 30, ad_id: AD_A, status: 2, updated_at: "2026-12-03T03:00:00",
      status_history: [{ status: 2, updated_at: "2026-12-03T03:00:00" }] }), D(3));
    // the list omits the money, the currency and the history: only the status moved
    const thin = { id: "510", shop_id: SHOP_A, status: 16, inserted_at: "2026-12-01T04:00:00", updated_at: "2026-12-05T03:00:00" };
    expect(await apply(ctxA, thin as unknown as RawOrder, D(5), "list")).toMatchObject({ outcome: "updated", dirty: true, rematch: true });
    const [o] = await orderRow("510");
    expect([o.stage, o.currency, o.merchandise_minor, o.shipping_charged_minor, o.courier_fee_minor, o.payment_kind, o.collected_minor, o.ev_ad_id, o.money_state])
      .toEqual(["collected", "PHP", 120000n, 10000n, 3000n, "cod", 120000n, AD_A, "ok"]);
    expect(o.raw_amounts).toMatchObject({ total_price: "1200", cod: "1300", order_currency: "PHP" });
    expect(await eventKeys("510")).toEqual(["obs:16:2026-12-05T03:00:00.000Z", "st:2:2026-12-03T03:00:00.000Z"]);
  });

  it("a recorded collection is never taken back by a later read, and stays one row", async () => {
    const base = { id: "513", cod: 1200, total_price: 1200, status: 16 };
    await apply(ctxA, order({ ...base, updated_at: "2026-12-03T03:00:00" }), D(3));
    // a later read shows a prepaid amount the shop's contract has not verified: the payment kind becomes unknown
    await apply(ctxA, order({ ...base, prepaid: 100, updated_at: "2026-12-04T03:00:00", status_history: [{ status: 16, updated_at: "2026-12-03T03:00:00" }] }), D(4));
    const [o] = await orderRow("513");
    expect([o.payment_kind, o.collected_minor, o.retained_minor, o.collection_basis]).toEqual(["unknown", 120000n, 120000n, "status"]);
    // the provider's own time replaces the observed one: still one collection, one status event for 16
    expect(await adjustmentKeys("513")).toEqual([{ event_key: "col:16:2026-12-03T03:00:00.000Z", kind: "collection", amount_minor: 120000n }]);
    expect(await eventKeys("513")).toEqual(["st:16:2026-12-03T03:00:00.000Z"]);
    expect([o.collected_at, o.collected_at_basis]).toEqual([new Date("2026-12-03T03:00:00Z"), "provider"]);
  });

  it("an amount that cannot be read is pending, never zero", async () => {
    await apply(ctxA, order({ id: "511", cod: 1200, total_price: "12.5", status: 16 }), NOW);
    const [o] = await orderRow("511");
    expect([o.money_state, o.merchandise_minor, o.collected_minor, o.retained_minor, o.collection_basis, o.stage]).toEqual(["bad_amount", null, null, null, "status", "collected"]);
    expect(await adjustments("511")).toEqual([]);
    expect(o.raw_amounts).toMatchObject({ total_price: "12.5" });
    await apply(ctxA, order({ id: "512", order_currency: "XXX", cod: 1200, total_price: 1200, status: 16 }), NOW);
    const [u] = await orderRow("512");
    expect([u.money_state, u.currency, u.currency_raw, u.collected_minor]).toEqual(["unknown_currency", null, "XXX", null]);
  });

  it("evidence is never erased or replaced", async () => {
    const base = { id: "520", total_price: 1200, cod: 1200, status: 1 };
    await apply(ctxA, order({ ...base, ad_id: AD_A, updated_at: "2026-12-02T03:00:00" }), D(2));
    expect(await evidence("520")).toEqual([{ field: "ad_id", value: AD_A }]);
    await apply(ctxA, order({ ...base, updated_at: "2026-12-03T03:00:00" }), D(3));
    expect([(await orderRow("520"))[0].ev_ad_id, await evidence("520")]).toEqual([AD_A, [{ field: "ad_id", value: AD_A }]]);
    const r = await apply(ctxA, order({ ...base, ad_id: AD_B, updated_at: "2026-12-04T03:00:00" }), D(4));
    expect(r.rematch).toBe(true);
    expect((await orderRow("520"))[0].ev_ad_id).toBe(AD_A);
    expect(await evidence("520")).toEqual([{ field: "ad_id", value: AD_A }, { field: "ad_id", value: AD_B }]);
    await apply(ctxA, order({ ...base, p_utm_content: AD_A, p_utm_campaign: CAMPAIGN_1, p_utm_term: ADSET_A, post_id: POST_1, updated_at: "2026-12-05T03:00:00" }), D(5));
    expect(await evidence("520")).toEqual([
      { field: "ad_id", value: AD_A }, { field: "ad_id", value: AD_B }, { field: "p_utm_campaign", value: CAMPAIGN_1 },
      { field: "p_utm_content", value: AD_A }, { field: "p_utm_term", value: ADSET_A }, { field: "post_id", value: POST_1 },
    ]);
    // an older snapshot still adds the evidence it carries where the row has none
    await apply(ctxA, order({ ...base, page_id: "300000000000001", updated_at: "2026-12-01T03:00:00" }), D(6));
    const [o] = await orderRow("520");
    expect([o.ev_page_id, o.ev_post_id, o.ev_utm_content, o.stage]).toEqual(["300000000000001", POST_1, AD_A, "confirmed"]);
  });

  it("a thin list row is marked dirty", async () => {
    expect(LEDGER_FIELDS).toEqual(expect.arrayContaining(["id", "status", "inserted_at", "updated_at", "order_currency", "total_price", "cod", "ad_id"]));
    const full = { id: "530", total_price: 1200, total_discount: 0, shipping_fee: 0, cod: 1200, partner_fee: 30 };
    const r = await apply(ctxA, order(full), NOW, "list");
    expect([r.outcome, r.dirty]).toEqual(["created", true]);
    expect(await db()`select reason, requested_seq from pos_order_refresh where connection_id = ${ctxA.id} and order_external_id = '530'`).toEqual([{ reason: "partial", requested_seq: 1n }]);
    // the same fields from the detail read are not "thin": a detail is never marked partial
    expect((await apply(ctxA, order({ ...full, id: "531" }), NOW, "detail")).dirty).toBe(false);
    expect((await apply(ctxA, order({ ...full, id: "532", ad_id: AD_A }), NOW, "list")).dirty).toBe(false);
  });

  it("a return order lowers its original once and is not a purchase", async () => {
    const original = (id: string) => order({ id, cod: 1200, total_price: 1200, status: 16, updated_at: "2026-12-04T03:00:00", status_history: [{ status: 16, updated_at: "2026-12-04T03:00:00" }] });
    const ret = (id: string, of: string) => order({ id, total_price: 400, order_returned_ids: [of], status: 0, inserted_at: "2026-12-06T03:00:00", updated_at: "2026-12-06T03:00:00" });
    const endState = async (orig: string, r: string) => {
      const [o] = await orderRow(orig);
      const [x] = await orderRow(r);
      const links = await db()`select related_order_id, related_external_id, kind from pos_order_links where order_id = ${x.id}`;
      return { retained: o.retained_minor, kept: isKept(keptInput(o)), adj: (await adjustmentKeys(orig)).map((a) => `${a.event_key.replace(r, "R")}=${a.amount_minor}`),
        ret: [x.order_kind, x.collected_minor, x.retained_minor, isKept(keptInput(x))], links: links.map((l) => [l.related_order_id === o.id, l.related_external_id === orig, l.kind]),
        retAdj: await adjustmentKeys(r) };
    };
    await apply(ctxA, original("601"), D(4));
    await apply(ctxA, ret("701", "601"), D(6));
    const first = await endState("601", "701");
    expect(first).toEqual({ retained: 80000n, kept: true, adj: ["col:16:2026-12-04T03:00:00.000Z=120000", "ret:R=-40000"], ret: ["return", null, null, false],
      links: [[true, true, "return_of"]], retAdj: [] });
    expect(await apply(ctxA, ret("701", "601"), D(7))).toMatchObject({ outcome: "unchanged" });
    expect(await endState("601", "701")).toEqual(first);
    // the return arrives before its original: the link waits, and the same end state follows
    await apply(ctxA, ret("702", "602"), D(6));
    expect(await db()`select related_order_id from pos_order_links where related_external_id = '602'`).toEqual([{ related_order_id: null }]);
    await apply(ctxA, original("602"), D(7));
    expect(await endState("602", "702")).toEqual(first);
    // a canceled return gives the value back
    await apply(ctxA, order({ id: "702", total_price: 400, order_returned_ids: ["602"], status: 6, inserted_at: "2026-12-06T03:00:00", updated_at: "2026-12-08T03:00:00" }), D(8));
    expect((await orderRow("602"))[0].retained_minor).toBe(120000n);
    // reading the canceled return again changes nothing on the original and queues no re-match for it
    const [o602] = await orderRow("602");
    const rematches = async () => (await db()`select count(*)::int as n from jobs where kind = 'attr_rematch' and payload->>'orderId' = ${o602.id}`)[0].n;
    const queued = await rematches();
    await apply(ctxA, order({ id: "702", total_price: 400, order_returned_ids: ["602"], status: 6, display_id: "10702", inserted_at: "2026-12-06T03:00:00", updated_at: "2026-12-09T03:00:00" }), D(9));
    expect([await rematches(), (await orderRow("602"))[0].retained_minor]).toEqual([queued, 120000n]);
    // a return pointing to two orders is linked to both, and its value is never split by guess
    await apply(ctxA, original("603"), D(4));
    await apply(ctxA, original("604"), D(4));
    await apply(ctxA, order({ id: "703", total_price: 400, order_returned_ids: ["603", "604"], status: 0 }), D(9));
    expect([(await orderRow("603"))[0].retained_minor, (await orderRow("604"))[0].retained_minor]).toEqual([120000n, 120000n]);
    expect(await db()`select count(*)::int as n from pos_order_links where related_external_id in ('603', '604') and related_order_id is not null`).toEqual([{ n: 2 }]);
  });

  it("a newer hint during a read keeps the order dirty", async () => {
    const c = { id: ctxA.id, brandId: ctxA.brandId };
    await sys((tx) => markDirty(tx, c, "540", "hint", NOW));
    const [read] = (await sys((tx) => dirtyBatch(tx, ctxA.id, 100))).filter((r) => r.orderExternalId === "540");
    expect(read.requestedSeq).toBe(1n);
    await sys((tx) => markDirty(tx, c, "540", "hint", NOW));
    await sys((tx) => markApplied(tx, ctxA.id, "540", read.requestedSeq));
    expect((await sys((tx) => dirtyBatch(tx, ctxA.id, 100))).find((r) => r.orderExternalId === "540")).toEqual({ orderExternalId: "540", requestedSeq: 2n });
    await sys((tx) => markApplied(tx, ctxA.id, "540", 2n));
    await sys((tx) => markApplied(tx, ctxA.id, "540", 1n));
    expect((await sys((tx) => dirtyBatch(tx, ctxA.id, 100))).find((r) => r.orderExternalId === "540")).toBeUndefined();
    expect(await db()`select applied_seq, requested_at from pos_order_refresh where connection_id = ${ctxA.id} and order_external_id = '540'`).toEqual([{ applied_seq: 2n, requested_at: NOW }]);
  });

  it("an order no brand rule matches waits for a brand", async () => {
    await sys((tx) => tx`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id)
      values (${brand}, ${ctxRules.id}, 'page_id', '300000000000009', ${ids.brands.shop}), (${brand}, ${ctxRules.id}, 'tag', 'side-shop', ${ids.brands.client})`);
    await apply(ctxRules, order({ id: "550", shop_id: SHOP_RULES, page_id: "300000000000001", ad_id: AD_A, status: 1 }), NOW);
    await apply(ctxRules, order({ id: "551", shop_id: SHOP_RULES, page_id: "300000000000009", ad_id: AD_A, status: 1 }), NOW);
    await apply(ctxRules, order({ id: "552", shop_id: SHOP_RULES, tags: [{ id: 1, name: "side-shop" }], status: 1 }), NOW);
    const states = await db()`select order_external_id, brand_id, brand_state from pos_orders where connection_id = ${ctxRules.id} order by order_external_id`;
    expect(states).toEqual([
      { order_external_id: "550", brand_id: brand, brand_state: "needs_brand" },
      { order_external_id: "551", brand_id: ids.brands.shop, brand_state: "ok" },
      { order_external_id: "552", brand_id: ids.brands.client, brand_state: "ok" },
    ]);
    // the order's own rows follow its brand
    const [o] = await orderRow("551", ctxRules);
    expect(await db()`select distinct brand_id from pos_order_evidence where order_id = ${o.id}`).toEqual([{ brand_id: ids.brands.shop }]);
    expect(await db()`select distinct brand_id from pos_order_status_events where order_id = ${o.id}`).toEqual([{ brand_id: ids.brands.shop }]);
    // without rules the connection's brand is the order's, and it is ok
    expect((await orderRow("42"))[0]).toMatchObject({ brand_id: brand, brand_state: "ok" });
  });

  it("routes", () => {
    expect(ROUTE_RULE_VERSION).toBe(1);
    expect(MARKETPLACE_SOURCES.test("Lazada")).toBe(true);
    const ev = { adId: null, utmSource: null, utmMedium: null, utmCampaign: null, utmTerm: null, utmContent: null, postId: null, pageId: null,
      hasConversation: false, hasFbclid: false, linkHost: null, sourceLabel: null, tags: [] };
    expect(classifyRoute({ ...ev, hasConversation: true, linkHost: "shop.example" })).toBe("chat");
    expect(classifyRoute({ ...ev, linkHost: "shop.example" })).toBe("form");
    expect(classifyRoute({ ...ev, utmContent: AD_A })).toBe("form");
    expect(classifyRoute({ ...ev, utmSource: "facebook" })).toBe("form");
    expect(classifyRoute({ ...ev, sourceLabel: "Shopee", hasConversation: true })).toBe("marketplace");
    expect(classifyRoute(ev)).toBe("manual");
    // an ad id alone is not a route signal
    expect(classifyRoute({ ...ev, adId: AD_A, hasFbclid: true })).toBe("manual");
  });

  it("stages and groups follow the status table", () => {
    const expected: Record<number, Stage> = { 0: "placed", 17: "placed", 11: "placed", 20: "placed", 1: "confirmed", 12: "confirmed", 13: "confirmed", 8: "confirmed", 9: "confirmed",
      2: "shipped", 3: "delivered", 16: "collected", 4: "returning", 15: "partial_return", 5: "returned", 6: "canceled", 7: "removed" };
    expect(STATUS_MAP_V1).toEqual(expected);
    expect([stageOf(null), stageOf(99), stageOf(16)]).toEqual(["unknown", "unknown", "collected"]);
    expect([GROUP_OF.returning, GROUP_OF.partial_return, GROUP_OF.removed, GROUP_OF.unknown, GROUP_OF.collected]).toEqual(["Returned", "Returned", "Canceled", "Status not recognised", "Collected"]);
  });

  it("money: retained value and kept purchases", () => {
    const adj = [{ kind: "collection", amountMinor: 120000n }, { kind: "courier_fee", amountMinor: -8500n }, { kind: "partial_refund", amountMinor: -20000n }, { kind: "return_value", amountMinor: -40000n }];
    expect(retainedMinor(120000n, adj)).toBe(60000n);
    expect(retainedMinor(null, adj)).toBeNull();
    const k = { orderKind: "sale", stage: "collected" as Stage, paymentKind: "cod", retainedMinor: 1n, collectedMinor: 1n };
    expect(isKept(k)).toBe(true);
    expect(isKept({ ...k, retainedMinor: 0n })).toBe(false);
    expect(isKept({ ...k, orderKind: "return" })).toBe(false);
    expect(isKept({ ...k, stage: "delivered" })).toBe(false);
    expect(isKept({ ...k, stage: "delivered", paymentKind: "prepaid" })).toBe(true);
    expect(isKept({ ...k, stage: "returned" })).toBe(false);
    expect(isKept({ ...k, paymentKind: "unknown" })).toBe(false);
  });

  it("a stage, money or evidence change queues one re-match for the order", async () => {
    const base = { id: "560", cod: 1200, total_price: 1200, ad_id: AD_A };
    const created = await apply(ctxA, order({ ...base, status: 1, updated_at: "2026-12-02T03:00:00" }), D(2));
    const jobs = () => db()<{ idempotency_key: string; lane: string; brand_id: string; tenant_id: string; payload: { orderId: string } }[]>`
      select idempotency_key, lane, brand_id, tenant_id, payload from jobs where kind = 'attr_rematch' and payload->>'orderId' = ${created.orderId} order by created_at`;
    expect(await jobs()).toHaveLength(1);
    expect((await jobs())[0]).toMatchObject({ lane: "internal", brand_id: brand, tenant_id: ids.tenantId, payload: { orderId: created.orderId } });
    expect((await jobs())[0].idempotency_key).toMatch(new RegExp(`^attr_rematch:${created.orderId}:[0-9a-f]{16}$`));
    // a newer read with nothing that matters changed (only the display number) queues nothing
    expect(await apply(ctxA, order({ ...base, status: 1, display_id: "10560", updated_at: "2026-12-03T03:00:00" }), D(3))).toMatchObject({ outcome: "updated", rematch: false });
    expect(await jobs()).toHaveLength(1);
    expect(await apply(ctxA, order({ ...base, status: 2, display_id: "10560", updated_at: "2026-12-04T03:00:00" }), D(4))).toMatchObject({ outcome: "updated", rematch: true });
    expect(await jobs()).toHaveLength(2);
    await sys((tx) => enqueueRematch(tx, { orderId: created.orderId!, brandId: brand, tenantId: ids.tenantId }, "route:1"));
    await sys((tx) => enqueueRematch(tx, { orderId: created.orderId!, brandId: brand, tenantId: ids.tenantId }, "route:1"));
    expect((await jobs()).map((j) => j.idempotency_key)).toContain(`attr_rematch:${created.orderId}:route:1`);
    expect(await jobs()).toHaveLength(3);
  });

  it("two jobs applying one order at once end with the newer snapshot", async () => {
    for (let i = 0; i < 10; i++) {
      const id = `80${i}`;
      const older = order({ id, cod: 1200, total_price: 1200, partner_fee: 50, status: 3, updated_at: "2026-12-03T03:00:00",
        status_history: [{ status: 2, updated_at: "2026-12-02T03:00:00" }, { status: 3, updated_at: "2026-12-03T03:00:00" }] });
      const newer = order({ id, cod: 1200, total_price: 1200, partner_fee: 50, status: 16, updated_at: "2026-12-05T03:00:00", refunds: [{ id: "r1", amount: 100 }],
        status_history: [{ status: 2, updated_at: "2026-12-02T03:00:00" }, { status: 3, updated_at: "2026-12-03T03:00:00" }, { status: 16, updated_at: "2026-12-05T03:00:00" }] });
      const pair = i % 2 ? [apply(ctxA, newer, NOW), apply(ctxA, older, NOW)] : [apply(ctxA, older, NOW), apply(ctxA, newer, NOW)];
      const outcomes = (await Promise.all(pair)).map((r) => r.outcome).sort();
      expect([["created", "stale"], ["created", "updated"]]).toContainEqual(outcomes);
      const rows = await orderRow(id);
      expect(rows).toHaveLength(1);
      expect([rows[0].source_updated_at, rows[0].stage, rows[0].retained_minor]).toEqual([new Date("2026-12-05T03:00:00Z"), "collected", 110000n]);
      expect(await eventKeys(id)).toEqual(["st:16:2026-12-05T03:00:00.000Z", "st:2:2026-12-02T03:00:00.000Z", "st:3:2026-12-03T03:00:00.000Z"]);
      expect((await adjustmentKeys(id)).map((a) => a.event_key)).toEqual(["col:16:2026-12-05T03:00:00.000Z", "fee:partner", "rf:r1"]);
    }
  });

  it("applying outside a transaction is refused", async () => {
    await expect(applyOrderSnapshot(db(), ctxA, order({ id: "590" }), "detail", NOW)).rejects.toThrow(/transaction/);
  });
});
