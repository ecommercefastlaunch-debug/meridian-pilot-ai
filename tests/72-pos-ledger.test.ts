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
  LEDGER_FIELDS, applyOrderSnapshot, dirtyBatch, enqueueRematch, loadConnectionCtx, markApplied, markDirty, markRemoved, xrefBrandClashes, type ConnectionCtx,
} from "@/pos/ledger";

/**
 * Task 3 of the sales attribution plan: the order ledger. One current row per (connection, order id), its status history and
 * its signed money movements, applied exactly once whatever the order and the number of times a snapshot arrives. Every
 * id and value here is synthetic.
 */
const SHOP_PREPAID = "900003", SHOP_RULES = "900004", SHOP_MOVE = "900005", SHOP_TENANT = "900006", SHOP_KINDS = "900007";
const D = (day: number, hour = 10) => new Date(Date.UTC(2026, 11, day, hour));
const NOW = D(10);
let ids: DemoIds;
let brand: string;
let ctxA: ConnectionCtx, ctxB: ConnectionCtx, ctxPre: ConnectionCtx, ctxRules: ConnectionCtx, ctxMove: ConnectionCtx, ctxTenant: ConnectionCtx, ctxKinds: ConnectionCtx;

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
  ctxMove = await ctx((await seedPosConnection(brand, { shopId: SHOP_MOVE })).id);
  ctxTenant = await ctx((await seedPosConnection(brand, { shopId: SHOP_TENANT })).id);
  ctxKinds = await ctx((await seedPosConnection(brand, { shopId: SHOP_KINDS, contract: {
    kindRules: [{ field: "order_type", equals: "exchange", kind: "exchange" }, { field: "order_type", equals: "replacement", kind: "replacement" }, { field: "x", equals: "y", kind: "sale" }],
  } })).id);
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

  it("A5.3 a full prepaid refund that includes shipping takes retained value to zero, not below", async () => {
    const base = { id: "516", shop_id: SHOP_PREPAID, total_price: 1299, shipping_fee: 100, prepaid: 1399, status: 3, status_history: [{ status: 3, updated_at: "2026-12-03T03:00:00" }] };
    await apply(ctxPre, order({ ...base, updated_at: "2026-12-03T03:00:00" }), D(3));
    let [o] = await orderRow("516", ctxPre);
    expect([o.payment_kind, o.collected_minor, o.retained_minor, isKept(keptInput(o))]).toEqual(["prepaid", 129900n, 129900n, true]);
    await apply(ctxPre, order({ ...base, updated_at: "2026-12-06T03:00:00", refunds: [{ id: "r1", amount: 1399, inserted_at: "2026-12-06T03:00:00" }] }), D(6));
    [o] = await orderRow("516", ctxPre);
    expect([o.retained_minor, isKept(keptInput(o)), o.refunded_minor]).toEqual([0n, false, 139900n]);
    // the shipping part of the refund is its own amount, never in retained value
    expect((await adjustmentKeys("516", ctxPre)).map((a) => [a.event_key, a.kind, a.amount_minor])).toEqual([
      ["col:3:2026-12-03T03:00:00.000Z", "collection", 129900n], ["rf:r1", "refund", -129900n], ["rf:r1:excess", "shipping_deduction", -10000n],
    ]);
    expect(retainedMinor(129900n, [{ kind: "refund", amountMinor: -139900n }])).toBe(0n);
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
    const t = "2026-12-03T03:00:00";
    // two list rows of one time that differ
    await apply(ctxA, order({ id: "508", cod: 1200, total_price: 1200, status: 2, updated_at: t }), D(3), "list");
    const [before] = await orderRow("508");
    const r = await apply(ctxA, order({ id: "508", cod: 1200, total_price: 1200, status: 3, updated_at: t }), D(4), "list");
    expect(r).toEqual({ orderId: before.id, outcome: "ambiguous", dirty: true, rematch: false });
    expect(await db()`select reason, requested_seq, applied_seq from pos_order_refresh where connection_id = ${ctxA.id} and order_external_id = '508'`)
      .toEqual([{ reason: "ambiguous", requested_seq: 2n, applied_seq: 0n }]);
    expect((await orderRow("508"))[0]).toEqual(before);
  });

  it("two detail reads of one time that differ are settled by the detail re-read", async () => {
    const t = "2026-12-03T03:00:00";
    const first = order({ id: "514", cod: 1200, total_price: 1200, status: 2, updated_at: t });
    const second = order({ id: "514", cod: 1200, total_price: 1200, status: 3, updated_at: t });
    await apply(ctxA, first, D(3));
    const [before] = await orderRow("514");
    expect(await apply(ctxA, second, D(4))).toEqual({ orderId: before.id, outcome: "ambiguous", dirty: true, rematch: false });
    expect((await orderRow("514"))[0]).toEqual(before);
    // the drain reads the order: the detail it gets decides, and the order is no longer dirty
    const [req] = (await sys((tx) => dirtyBatch(tx, ctxA.id, 100))).filter((x) => x.orderExternalId === "514");
    expect(await apply(ctxA, second, D(5))).toMatchObject({ outcome: "updated", dirty: false, rematch: true });
    await sys((tx) => markApplied(tx, ctxA.id, "514", req.requestedSeq));
    expect((await sys((tx) => dirtyBatch(tx, ctxA.id, 100))).find((x) => x.orderExternalId === "514")).toBeUndefined();
    expect((await orderRow("514"))[0].stage).toBe("delivered");
    expect(await apply(ctxA, second, D(6))).toMatchObject({ outcome: "unchanged" });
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

  it("what stays of a collection is the evidence that it happened; its money always equals one clean read of the latest snapshot", async () => {
    const h16 = [{ status: 16, updated_at: "2026-12-03T03:00:00" }];
    const cols = (r: Row) => [r.payment_kind, r.money_state, r.collected_minor, r.retained_minor, r.collection_basis, r.stage, r.collected_at, r.collected_at_basis, r.refunded_minor];
    /** The order's row and its adjustments (kinds, keys, amounts) against the same snapshot applied once to a fresh order. */
    const asClean = async (id: string, cleanId: string, snap: Record<string, unknown>, t: Date) => {
      await apply(ctxA, order({ ...snap, id: cleanId }), t);
      const [o] = await orderRow(id);
      const [c] = await orderRow(cleanId);
      expect(cols(o)).toEqual(cols(c));
      expect(await adjustmentKeys(id)).toEqual(await adjustmentKeys(cleanId));
      expect(await eventKeys(id)).toEqual(await eventKeys(cleanId));
      return o;
    };
    const base = { id: "513", cod: 1200, total_price: 1200, status: 16 };
    await apply(ctxA, order({ ...base, updated_at: "2026-12-03T03:00:00" }), D(3));
    expect((await adjustmentKeys("513")).map((x) => x.event_key)).toEqual(["col:16:obs"]);
    // a later read shows a prepaid amount the shop's contract has not verified: the payment kind becomes unknown
    const unknownKind = { ...base, prepaid: 100, updated_at: "2026-12-04T03:00:00", status_history: h16 };
    await apply(ctxA, order(unknownKind), D(4));
    let o = await asClean("513", "515", unknownKind, D(4));
    // "collected, amount pending": the 16 event and its time stay, no collection money does
    expect([o.payment_kind, o.collected_minor, o.retained_minor, o.collection_basis, o.collected_at, o.collected_at_basis])
      .toEqual(["unknown", null, null, "status", new Date("2026-12-03T03:00:00Z"), "provider"]);
    expect(await adjustmentKeys("513")).toEqual([]);
    expect(await eventKeys("513")).toEqual(["st:16:2026-12-03T03:00:00.000Z"]);
    // the money is known again (the prepaid amount reads 0: an omitted field would keep the stored 100): the collection is
    // written again, one row, the same key a clean read gives
    const knownAgain = { ...base, prepaid: 0, updated_at: "2026-12-05T03:00:00", status_history: h16 };
    await apply(ctxA, order(knownAgain), D(5));
    o = await asClean("513", "518", knownAgain, D(5));
    expect(await adjustmentKeys("513")).toEqual([{ event_key: "col:16:2026-12-03T03:00:00.000Z", kind: "collection", amount_minor: 120000n }]);
    // money that becomes unreadable at 16 removes the collection money the same way
    await apply(ctxA, order({ id: "519", cod: 1200, total_price: 1200, status: 16, updated_at: "2026-12-03T03:00:00", status_history: h16 }), D(3));
    const unreadable = { id: "519", cod: 1200, total_price: "12.5", status: 16, updated_at: "2026-12-04T03:00:00", status_history: h16 };
    await apply(ctxA, order(unreadable), D(4));
    o = await asClean("519", "523", unreadable, D(4));
    expect([o.money_state, o.collected_minor, o.collection_basis, await adjustmentKeys("519")]).toEqual(["bad_amount", null, "status", []]);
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

  it("an explicit null is read like an omitted field: known money and evidence are never erased", async () => {
    await apply(ctxA, order({ id: "517", cod: 1200, total_price: 1200, partner_fee: 85, ad_id: AD_A, status: 2, updated_at: "2026-12-02T03:00:00" }), D(2));
    await apply(ctxA, order({ id: "517", cod: 1200, total_price: null, partner_fee: null, ad_id: null, status: 3, updated_at: "2026-12-03T03:00:00" }), D(3));
    const [o] = await orderRow("517");
    expect([o.stage, o.merchandise_minor, o.courier_fee_minor, o.money_state, o.ev_ad_id]).toEqual(["delivered", 120000n, 8500n, "ok", AD_A]);
    expect((await adjustmentKeys("517")).map((a) => [a.event_key, a.amount_minor])).toEqual([["fee:partner", -8500n]]);
    expect(o.raw_amounts).toMatchObject({ total_price: "1200", partner_fee: "85" });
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
    // a return pointing to two orders is linked to both; its value is never split by guess: both are pending reconciliation
    await apply(ctxA, original("603"), D(4));
    await apply(ctxA, original("604"), D(4));
    await apply(ctxA, order({ id: "703", total_price: 400, order_returned_ids: ["603", "604"], status: 0 }), D(9));
    for (const id of ["603", "604"]) {
      const [x] = await orderRow(id);
      expect([x.collected_minor, x.retained_minor, isKept(keptInput(x))]).toEqual([120000n, null, false]);
    }
    expect(await db()`select count(*)::int as n from pos_order_links where related_external_id in ('603', '604') and related_order_id is not null`).toEqual([{ n: 2 }]);
    expect(await db()`select count(*)::int as n from pos_order_adjustments a join pos_orders o on o.id = a.order_id where o.order_external_id in ('603', '604') and a.kind = 'return_value'`).toEqual([{ n: 0 }]);
  });

  it("a return whose value cannot be read leaves its original pending reconciliation, never at full value", async () => {
    const original = (id: string) => order({ id, cod: 1200, total_price: 1200, status: 16, updated_at: "2026-12-04T03:00:00", status_history: [{ status: 16, updated_at: "2026-12-04T03:00:00" }] });
    await apply(ctxA, original("605"), D(4));
    await apply(ctxA, order({ id: "705", total_price: "12.5", order_returned_ids: ["605"], status: 0 }), D(6));
    await apply(ctxA, original("606"), D(4));
    await apply(ctxA, order({ id: "706", order_currency: "VND", total_price: 400, order_returned_ids: ["606"], status: 0 }), D(6));
    for (const id of ["605", "606"]) {
      const [x] = await orderRow(id);
      expect([x.collected_minor, x.retained_minor, isKept(keptInput(x))]).toEqual([120000n, null, false]);
    }
    // once the return is canceled the original is whole again
    await apply(ctxA, order({ id: "705", total_price: "12.5", order_returned_ids: ["605"], status: 6, updated_at: "2026-12-07T03:00:00" }), D(7));
    expect((await orderRow("605"))[0].retained_minor).toBe(120000n);
  });

  it("a return's links follow its latest read: moving from one original to another counts once", async () => {
    const original = (id: string) => order({ id, cod: 1200, total_price: 1200, status: 16, updated_at: "2026-12-04T03:00:00", status_history: [{ status: 16, updated_at: "2026-12-04T03:00:00" }] });
    await apply(ctxA, original("607"), D(4));
    await apply(ctxA, original("608"), D(4));
    await apply(ctxA, order({ id: "707", total_price: 400, order_returned_ids: ["607"], status: 0, updated_at: "2026-12-05T03:00:00" }), D(5));
    expect((await orderRow("607"))[0].retained_minor).toBe(80000n);
    await apply(ctxA, order({ id: "707", total_price: 400, order_returned_ids: ["608"], status: 0, updated_at: "2026-12-06T03:00:00" }), D(6));
    const state = async () => ({
      o1: (await orderRow("607"))[0].retained_minor, o2: (await orderRow("608"))[0].retained_minor,
      links: (await db()`select related_external_id from pos_order_links l join pos_orders o on o.id = l.order_id where o.connection_id = ${ctxA.id} and o.order_external_id = '707'`).map((l) => l.related_external_id),
      ret: (await db()`select o.order_external_id, a.amount_minor from pos_order_adjustments a join pos_orders o on o.id = a.order_id where o.connection_id = ${ctxA.id} and a.event_key = 'ret:707'`),
    });
    const expected = { o1: 120000n, o2: 80000n, links: ["608"], ret: [{ order_external_id: "608", amount_minor: -40000n }] };
    expect(await state()).toEqual(expected);
    // a read that does not carry the related field keeps the stored link
    await apply(ctxA, { id: "707", shop_id: SHOP_A, status: 1, updated_at: "2026-12-07T03:00:00" } as unknown as RawOrder, D(7), "list");
    expect(await state()).toEqual(expected);
  });

  it("a partial return with no return order linked is pending reconciliation until the return arrives", async () => {
    const h = [{ status: 16, updated_at: "2026-12-04T03:00:00" }, { status: 15, updated_at: "2026-12-05T03:00:00" }];
    await apply(ctxA, order({ id: "609", cod: 1200, total_price: 1200, status: 15, updated_at: "2026-12-05T03:00:00", status_history: h }), D(5));
    let [o] = await orderRow("609");
    expect([o.stage, o.collected_minor, o.retained_minor, isKept(keptInput(o))]).toEqual(["partial_return", 120000n, null, false]);
    await apply(ctxA, order({ id: "709", total_price: 400, order_returned_ids: ["609"], status: 0 }), D(6));
    [o] = await orderRow("609");
    expect([o.retained_minor, isKept(keptInput(o))]).toEqual([80000n, true]);
  });

  it("a related id named twice is one link, and the return still lowers its original once", async () => {
    await apply(ctxA, order({ id: "611", cod: 1200, total_price: 1200, status: 16, status_history: [{ status: 16, updated_at: "2026-12-04T03:00:00" }] }), D(4));
    await apply(ctxA, order({ id: "711", total_price: 400, order_returned_ids: ["611", "611"], status: 0 }), D(6));
    const [o] = await orderRow("611");
    expect([o.retained_minor, isKept(keptInput(o))]).toEqual([80000n, true]);
    expect(await db()`select count(*)::int as n from pos_order_links l join pos_orders r on r.id = l.order_id where r.connection_id = ${ctxA.id} and r.order_external_id = '711'`).toEqual([{ n: 1 }]);
  });

  it("no adjustment row ever has a zero amount", async () => {
    const base = { id: "533", shop_id: SHOP_PREPAID, total_price: 1299, prepaid: 1299, status: 3, status_history: [{ status: 3, updated_at: "2026-12-03T03:00:00" }] };
    await apply(ctxPre, order({ ...base, updated_at: "2026-12-04T03:00:00", refunds: [{ id: "r1", amount: 1299 }] }), D(4));
    // a second refund once nothing is kept: all of it is refund cash beyond what was kept, and no zero refund row
    await apply(ctxPre, order({ ...base, updated_at: "2026-12-05T03:00:00", refunds: [{ id: "r1", amount: 1299 }, { id: "r2", amount: 100 }] }), D(5));
    await apply(ctxPre, order({ ...base, updated_at: "2026-12-06T03:00:00", refunds: [{ id: "r1", amount: 1299 }, { id: "r2", amount: 100 }] }), D(6));
    expect((await adjustmentKeys("533", ctxPre)).map((a) => [a.event_key, a.kind, a.amount_minor])).toEqual([
      ["col:3:2026-12-03T03:00:00.000Z", "collection", 129900n], ["rf:r1", "refund", -129900n], ["rf:r2:excess", "shipping_deduction", -10000n],
    ]);
    const [o] = await orderRow("533", ctxPre);
    expect([o.retained_minor, o.refunded_minor]).toEqual([0n, 139900n]);
    // a courier fee that drops to zero leaves no row
    await apply(ctxA, order({ id: "534", cod: 1200, total_price: 1200, partner_fee: 85, status: 2, updated_at: "2026-12-03T03:00:00" }), D(3));
    await apply(ctxA, order({ id: "534", cod: 1200, total_price: 1200, partner_fee: 0, status: 2, updated_at: "2026-12-04T03:00:00" }), D(4));
    expect([(await orderRow("534"))[0].courier_fee_minor, await adjustmentKeys("534")]).toEqual([0n, []]);
    expect(await db()`select count(*)::int as n from pos_order_adjustments where amount_minor = 0`).toEqual([{ n: 0 }]);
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

  it("M14 free-text tags are stored only when a brand rule names them", async () => {
    // no rule on this shop: no tag is kept
    await apply(ctxA, order({ id: "566", tags: [{ id: 1, name: "MARKER_NOTE call after 6" }, { id: 2, name: "vip" }], status: 1 }), NOW);
    expect((await orderRow("566"))[0].ev_tags).toBeNull();
    // a shop with a tag rule keeps that tag only
    await sys((tx) => tx`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id)
      values (${brand}, ${ctxRules.id}, 'tag', 'side-shop-2', ${ids.brands.client})`);
    await apply(ctxRules, order({ id: "567", shop_id: SHOP_RULES, tags: [{ id: 1, name: "MARKER_NOTE call after 6" }, { id: 2, name: "side-shop-2" }], status: 1 }), NOW);
    expect((await orderRow("567", ctxRules))[0]).toMatchObject({ ev_tags: ["side-shop-2"], brand_id: ids.brands.client });
  });

  it("an order moved to another brand by a rule takes every row of its own along", async () => {
    const P = "300000000000005";
    await apply(ctxMove, order({ id: "620", shop_id: SHOP_MOVE, cod: 1200, total_price: 1200, status: 16 }), D(4));
    await apply(ctxMove, order({ id: "720", shop_id: SHOP_MOVE, total_price: 400, partner_fee: 30, ad_id: AD_A, page_id: P, order_returned_ids: ["620"], status: 1, updated_at: "2026-12-05T03:00:00" }), D(5));
    const [o] = await orderRow("720", ctxMove);
    expect(o.brand_id).toBe(brand);
    await sys(async (tx) => {
      await tx`insert into pos_order_matches (order_id, brand_id, level, state, rule_version) values (${o.id}, ${brand}, 'none', 'not_a_purchase', 1)`;
      await tx`insert into pos_order_xref (order_id, brand_id, source, external_id) values (${o.id}, ${brand}, 'crm', 'X-720')`;
      await markDirty(tx, { id: ctxMove.id, brandId: brand }, "720", "hint", D(5));
      await tx`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id) values (${brand}, ${ctxMove.id}, 'page_id', ${P}, ${ids.brands.shop})`;
    });
    await apply(ctxMove, order({ id: "720", shop_id: SHOP_MOVE, total_price: 400, partner_fee: 30, ad_id: AD_A, page_id: P, order_returned_ids: ["620"], status: 2, updated_at: "2026-12-06T03:00:00" }), D(6));
    expect((await orderRow("720", ctxMove))[0]).toMatchObject({ brand_id: ids.brands.shop, brand_state: "ok" });
    for (const t of ["pos_order_status_events", "pos_order_adjustments", "pos_order_links", "pos_order_evidence", "pos_order_matches", "pos_order_xref"]) {
      const rows = await db().unsafe(`select distinct brand_id from ${t} where order_id = $1`, [o.id]);
      expect([t, rows]).toEqual([t, [{ brand_id: ids.brands.shop }]]);
    }
    expect(await db()`select brand_id from pos_order_refresh where connection_id = ${ctxMove.id} and order_external_id = '720'`).toEqual([{ brand_id: ids.brands.shop }]);
  });

  it("a crosswalk row that would clash in the new brand stays where it is, counted, and the apply goes on", async () => {
    const P = "300000000000006";
    await apply(ctxMove, order({ id: "621", shop_id: SHOP_MOVE, status: 1, updated_at: "2026-12-05T03:00:00" }), D(5));
    const [o] = await orderRow("621", ctxMove);
    const [other] = await orderRow("42", ctxB);
    await sys(async (tx) => {
      await tx`insert into pos_order_xref (order_id, brand_id, source, external_id) values (${o.id}, ${brand}, 'crm', 'X-CLASH'), (${o.id}, ${brand}, 'webcake', 'X-621')`;
      await tx`insert into pos_order_xref (order_id, brand_id, source, external_id) values (${other.id}, ${ids.brands.shop}, 'crm', 'X-CLASH')`;
      await tx`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id) values (${brand}, ${ctxMove.id}, 'page_id', ${P}, ${ids.brands.shop})`;
    });
    expect(await sys((tx) => xrefBrandClashes(tx, ctxMove.id))).toBe(0);
    // the page id only arrives on a later read (evidence fills where the row has none), and moves the order
    expect(await apply(ctxMove, order({ id: "621", shop_id: SHOP_MOVE, page_id: P, status: 3, updated_at: "2026-12-07T03:00:00" }), D(7))).toMatchObject({ outcome: "updated" });
    expect((await orderRow("621", ctxMove))[0].brand_id).toBe(ids.brands.shop);
    expect(await db()`select source, external_id, brand_id from pos_order_xref where order_id = ${o.id} order by source`).toEqual([
      { source: "crm", external_id: "X-CLASH", brand_id: brand }, { source: "webcake", external_id: "X-621", brand_id: ids.brands.shop },
    ]);
    expect(await sys((tx) => xrefBrandClashes(tx, ctxMove.id))).toBe(1);
  });

  it("a brand rule pointing into another tenant is never followed", async () => {
    const P = "300000000000008";
    const foreign = await sys(async (tx) => {
      const [t] = await tx<{ id: string }[]>`insert into tenants (name) values ('Other tenant (test)') returning id`;
      const [b] = await tx<{ id: string }[]>`insert into brands (tenant_id, name, slug) values (${t.id}, 'Other brand (test)', 'other-brand-test') returning id`;
      await tx`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id) values (${brand}, ${ctxTenant.id}, 'page_id', ${P}, ${b.id})`;
      return b.id;
    });
    await apply(ctxTenant, order({ id: "640", shop_id: SHOP_TENANT, page_id: P, ad_id: AD_A, status: 1 }), NOW);
    expect((await orderRow("640", ctxTenant))[0]).toMatchObject({ brand_id: brand, brand_state: "needs_brand" });
    for (const t of ["pos_orders", "pos_order_status_events", "pos_order_evidence", "pos_order_refresh"])
      expect([t, (await db().unsafe(`select count(*)::int as n from ${t} where brand_id = $1`, [foreign]))[0].n]).toEqual([t, 0]);
  });

  it("an exchange or a replacement at status 16 is never collected or kept, and a sale that turns into one loses its collection", async () => {
    expect(ctxKinds.kindRules).toEqual([{ field: "order_type", equals: "exchange", kind: "exchange" }, { field: "order_type", equals: "replacement", kind: "replacement" }]);
    for (const [id, kind] of [["630", "exchange"], ["631", "replacement"]]) {
      await apply(ctxKinds, order({ id, shop_id: SHOP_KINDS, order_type: kind, cod: 1200, total_price: 1200, status: 16 }), NOW);
      const [o] = await orderRow(id, ctxKinds);
      expect([o.order_kind, o.stage, o.collected_minor, o.retained_minor, isKept(keptInput(o))]).toEqual([kind, "collected", null, null, false]);
      expect(await adjustments(id, ctxKinds)).toEqual([]);
    }
    await apply(ctxKinds, order({ id: "632", shop_id: SHOP_KINDS, cod: 1200, total_price: 1200, status: 16, updated_at: "2026-12-03T03:00:00" }), D(3));
    expect((await orderRow("632", ctxKinds))[0].collected_minor).toBe(120000n);
    await apply(ctxKinds, order({ id: "632", shop_id: SHOP_KINDS, order_type: "exchange", cod: 1200, total_price: 1200, status: 16, updated_at: "2026-12-04T03:00:00" }), D(4));
    const [o] = await orderRow("632", ctxKinds);
    expect([o.order_kind, o.collected_minor, o.retained_minor, o.collection_basis]).toEqual(["exchange", null, null, "none"]);
    expect(await adjustments("632", ctxKinds)).toEqual([]);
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

  it("T6-R3 an order the shop no longer has is removed as a clean read would remove it: a removed return gives its value back", async () => {
    const t = (d: number) => `2026-12-0${d}T04:00:00`;
    const original = order({ id: "690", status: 16, status_history: [{ status: 0, updated_at: t(1) }, { status: 16, updated_at: t(2) }], updated_at: t(2), total_price: 1000, cod: 1000 });
    const ret = order({ id: "691", status: 0, status_history: [{ status: 0, updated_at: t(3) }], inserted_at: t(3), updated_at: t(3), total_price: 300, order_returned_ids: ["690"] });
    await sys((tx) => applyOrderSnapshot(tx, ctxA, original, "list", NOW));
    await sys((tx) => applyOrderSnapshot(tx, ctxA, ret, "list", NOW));
    const retained = async (id: string) => (await db()<{ retained_minor: bigint | null }[]>`select retained_minor from pos_orders where connection_id = ${ctxA.id} and order_external_id = ${id}`)[0].retained_minor;
    expect(await retained("690")).toBe(70000n);
    const r = await sys((tx) => markRemoved(tx, ctxA, "691", NOW));
    expect(r.orderId).not.toBeNull();
    expect((await orderRow("691"))[0]).toMatchObject({ stage: "removed", removed: true });
    expect(await retained("690")).toBe(100000n);
    expect((await adjustmentKeys("690")).map((a) => a.event_key)).not.toContain("ret:691");
    // the original is re-matched, and removing twice changes nothing more
    const [orig] = await orderRow("690");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'attr_rematch' and payload->>'orderId' = ${orig.id as string}`)[0].n).toBeGreaterThan(0);
    expect(await sys((tx) => markRemoved(tx, ctxA, "691", NOW))).toEqual({ orderId: r.orderId, changed: false });
    // an order the ledger never held: nothing to remove
    expect(await sys((tx) => markRemoved(tx, ctxA, "699", NOW))).toEqual({ orderId: null, changed: false });
  });

  it("I1 a later successful read of an order a 404 removed brings it back; status 7 still removes it", async () => {
    const t = (d: number) => `2026-12-0${d}T04:00:00`;
    await apply(ctxA, order({ id: "692", status: 1, updated_at: t(1), total_price: 500 }), NOW);
    await sys((tx) => markRemoved(tx, ctxA, "692", NOW));
    expect((await orderRow("692"))[0]).toMatchObject({ stage: "removed", removed: true });
    // the shop answers for the order again, in a payload that does not carry is_removed: it exists
    const back = order({ id: "692", status: 2, updated_at: t(2), total_price: 500 });
    expect(Object.hasOwn(back, "is_removed")).toBe(false);
    await apply(ctxA, back, NOW);
    expect((await orderRow("692"))[0]).toMatchObject({ stage: "shipped", removed: false });
    // status 7 (deleted in POS) still maps to removed without the flag
    await apply(ctxA, order({ id: "692", status: 7, updated_at: t(3), total_price: 500 }), NOW);
    expect((await orderRow("692"))[0]).toMatchObject({ stage: "removed" });
    // and an explicit flag is still read
    await apply(ctxA, order({ id: "693", status: 1, updated_at: t(1), is_removed: true }), NOW);
    expect((await orderRow("693"))[0]).toMatchObject({ stage: "removed", removed: true });
  });

  describe("I1 follow-up: an unchanged order a 404 removed is restored by its next successful read", () => {
    const t = (d: number) => `2026-12-0${d}T04:00:00`;
    const rematches = async (ext: string) => (await db()<{ idempotency_key: string }[]>`
      select j.idempotency_key from jobs j join pos_orders o on o.id = (j.payload->>'orderId')::uuid
      where j.kind = 'attr_rematch' and o.connection_id = ${ctxA.id} and o.order_external_id = ${ext} order by j.created_at`).map((r) => r.idempotency_key);
    const removedThenBack = async (ext: string, from: "list" | "detail") => {
      const snap = order({ id: ext, status: 2, updated_at: t(2), cod: 900, total_price: 900 });
      await apply(ctxA, snap, D(2));
      expect((await orderRow(ext))[0]).toMatchObject({ stage: "shipped", removed: false });
      await sys((tx) => markRemoved(tx, ctxA, ext, D(3)));
      expect((await orderRow(ext))[0]).toMatchObject({ stage: "removed", removed: true });
      const before = (await rematches(ext)).length;
      // the very same snapshot (same updated_at, same body), read again
      await apply(ctxA, snap, D(4), from);
      expect((await orderRow(ext))[0]).toMatchObject({ stage: "shipped", removed: false });
      expect((await rematches(ext)).length).toBe(before + 1);
    };

    it("(1) read again by detail", async () => {
      await removedThenBack("694", "detail");
    });

    it("(2) read again by a list at the same time", async () => {
      await removedThenBack("695", "list");
    });

    it("(3) a snapshot that really says removed keeps it removed", async () => {
      for (const [ext, extra] of [["696", { status: 7 }], ["697", { status: 3, is_removed: true }]] as const) {
        const snap = order({ id: ext, updated_at: t(2), cod: 900, total_price: 900, ...extra });
        await apply(ctxA, snap, D(2));
        await sys((tx) => markRemoved(tx, ctxA, ext, D(3)));
        await apply(ctxA, snap, D(4));
        await apply(ctxA, snap, D(4), "list");
        expect((await orderRow(ext))[0]).toMatchObject({ stage: "removed" });
      }
    });

    it("(5) a list row of the same time with another body never restores a detail read that said removed: the drain's detail read decides", async () => {
      const removedDetail = order({ id: "689", status: 3, is_removed: true, updated_at: t(2), cod: 900, total_price: 900 });
      await apply(ctxA, removedDetail, D(2));
      expect((await orderRow("689"))[0]).toMatchObject({ stage: "removed", removed: true });
      // the list omits the flag (a different body): no restore, the order is marked for a detail read
      const listed = order({ id: "689", status: 3, updated_at: t(2), cod: 900, total_price: 900 });
      expect(Object.hasOwn(listed, "is_removed")).toBe(false);
      expect(await apply(ctxA, listed, D(3), "list")).toMatchObject({ outcome: "ambiguous", dirty: true });
      expect((await orderRow("689"))[0]).toMatchObject({ stage: "removed", removed: true });
      expect((await sys((tx) => dirtyBatch(tx, ctxA.id, 100))).some((r) => r.orderExternalId === "689")).toBe(true);
      // the drain's detail read of a body without the flag (the shop answers for the order): restored
      await apply(ctxA, listed, D(4), "detail");
      expect((await orderRow("689"))[0]).toMatchObject({ stage: "delivered", removed: false });
    });

    it("(6) restoring a return gives its value back to the original, refreshes it and re-matches it", async () => {
      await apply(ctxA, order({ id: "618", cod: 1200, total_price: 1200, status: 16, updated_at: "2026-12-04T03:00:00", status_history: [{ status: 16, updated_at: "2026-12-04T03:00:00" }] }), D(4));
      const ret = order({ id: "718", total_price: 400, order_returned_ids: ["618"], status: 0, inserted_at: "2026-12-06T03:00:00", updated_at: "2026-12-06T03:00:00" });
      await apply(ctxA, ret, D(6));
      const original = async () => (await orderRow("618"))[0];
      const retAdj = async () => (await adjustmentKeys("618")).filter((a) => a.event_key === "ret:718").map((a) => a.amount_minor);
      expect([(await original()).retained_minor, await retAdj()]).toEqual([80000n, [-40000n]]);
      await sys((tx) => markRemoved(tx, ctxA, "718", D(7)));
      expect([(await original()).retained_minor, await retAdj()]).toEqual([120000n, []]);
      const before = (await rematches("618")).length;
      await apply(ctxA, ret, D(8));
      expect((await orderRow("718"))[0]).toMatchObject({ removed: false, order_kind: "return" });
      expect([(await original()).retained_minor, await retAdj()]).toEqual([80000n, [-40000n]]);
      expect((await rematches("618")).length).toBe(before + 1);
    });

    it("(4) a genuinely older snapshot still cannot overwrite newer data", async () => {
      await apply(ctxA, order({ id: "698", status: 3, updated_at: t(3), cod: 900, total_price: 900 }), D(3));
      await sys((tx) => markRemoved(tx, ctxA, "698", D(4)));
      const stored = (await orderRow("698"))[0];
      expect(await apply(ctxA, order({ id: "698", status: 1, updated_at: t(2), cod: 500, total_price: 500 }), D(5))).toMatchObject({ outcome: "stale" });
      expect((await orderRow("698"))[0]).toMatchObject({ stage: "removed", removed: true, status_code: stored.status_code, merchandise_minor: stored.merchandise_minor,
        source_updated_at: stored.source_updated_at, payload_sha256: stored.payload_sha256 });
    });
  });
});
