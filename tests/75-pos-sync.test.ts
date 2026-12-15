import { afterEach, describe, expect, it, vi } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { AD_A, SHOP_A, SHOP_B, enableAttribution, seedPosConnection, seedSpend } from "./pos-helpers";
import type { DemoIds } from "@/demo/seed";
import { stableStringify } from "@/lib/crypto";
import { SimPosAdapter, SimShop, type SimFault } from "@/pos/sim";
import { NonRetryableError, enqueue } from "@/jobs/queue";
import { setAttributionEnabled } from "@/attribution/settings";
import { POS_HANDLERS, POS_KINDS, cleanPosJobErrors } from "@/pos/jobs";
import { HANDLERS } from "@/jobs/handlers";
import { LaneDeferred } from "@/meta/lanes";
import { dirtyBatch, markDirty } from "@/pos/ledger";
import { enqueueDrain, enqueueReconcile, posLane } from "@/pos/keys";
import { POS_STATUS_TEXT, loadConnection } from "@/pos/connect";
import { PosApiError, type PosListQuery, type RawOrder } from "@/pos/types";
import {
  JOB_BUDGET_MS, MAX_DRIFT_RESTARTS, OVERLAP_MS, PAGE_SIZE, WINDOW_MS, backfillBound, runBackfill, runDrain, runReconcile, setSyncLimitsForTests,
} from "@/pos/sync";

/**
 * Task 6 of the sales attribution plan: the history backfill, the incremental reconciliation from a watermark and the drain
 * of orders marked dirty. Every shop is the simulated shop (a fresh database and shop per test); nothing reaches Pancake.
 * Every fixture order has a timed status history, so its stage times have basis `provider`. Ids are obviously fake.
 */
const ACCT = "act_demo_ph";
const H = 3_600_000;
const DAY = 24 * H;
const NOW = new Date("2026-12-10T04:00:00Z");
const PROVEN = { listDetailAgree: true, idField: "id" };
const SHOP_C = "900103";

let ids: DemoIds;
let brand: string;

async function fresh(): Promise<void> {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  await enableAttribution(brand, ids.users.owner);
  // no Meta spend history unless a test seeds it: the backfill bound is then the 30-day fallback
  await sys((tx) => tx`delete from sync_state where kind = 'insights'`);
}

const at = (ms: number) => new Date(ms);
/** A Pancake time: zone-less UTC, as the shop writes it. */
const pt = (d: Date) => d.toISOString().slice(0, 19);
const ref = (id: string) => ({ id, brandId: brand, tenantId: ids.tenantId });
const shop = (o: { shopId?: string; watermarkAt?: Date; contract?: Record<string, unknown>; status?: string; brandId?: string } = {}) =>
  seedPosConnection(o.brandId ?? brand, { accounts: [ACCT], shopId: o.shopId, watermarkAt: o.watermarkAt, contract: o.contract, status: o.status });
const put = (cid: string, raw: Record<string, unknown>) => sys((tx) => SimShop.put(tx, cid, raw));
const fault = (cid: string, f: SimFault) => sys((tx) => SimShop.fault(tx, cid, f));
const calls = async (cid: string, endpoint?: string) =>
  (await db()<{ n: number }[]>`select count(*)::int as n from pos_calls where connection_id = ${cid} and (${endpoint ?? null}::text is null or endpoint = ${endpoint ?? null})`)[0].n;
const LIST = "GET /shops/{shop}/orders";
const DETAIL = "GET /shops/{shop}/orders/{order}";
const orderIds = async (cid: string) => (await db()<{ order_external_id: string }[]>`select order_external_id from pos_orders where connection_id = ${cid} order by order_external_id`).map((r) => r.order_external_id);
const conn = async (cid: string) => (await sys((tx) => loadConnection(tx, cid)))!;
const intervals = (cid: string, kind: string) => db()<{ range_start: Date; range_end: Date; state: string; next_page: number; total_entries: number | null; error_code: string | null }[]>`
  select range_start, range_end, state, next_page, total_entries, error_code from pos_sync_intervals where connection_id = ${cid} and kind = ${kind} order by range_start`;
const jobsLike = (pattern: string) => db()<{ idempotency_key: string; status: string; error_class: string | null; last_error: string | null; attempts: number; run_after: Date; result: Record<string, unknown> | null }[]>`
  select idempotency_key, status, error_class, last_error, attempts, run_after, result from jobs where idempotency_key like ${pattern} order by created_at, idempotency_key`;

type Timeline = { id: string; placed: Date; events: Array<[number, Date]>; refunds?: Array<{ id: string; amount: number; at: Date }>; shopId?: string; updatedAt?: Date };
/** An order as the shop shows it at time `t` (default: its whole timeline): every field the ledger needs, a timed status history. */
function rev(o: Timeline, t?: Date): Record<string, unknown> {
  const upTo = (d: Date) => !t || d.getTime() <= t.getTime();
  const events = o.events.filter(([, d]) => upTo(d));
  const refunds = (o.refunds ?? []).filter((r) => upTo(r.at));
  const last = Math.max(...events.map(([, d]) => d.getTime()), ...refunds.map((r) => r.at.getTime()));
  return {
    id: o.id, display_id: `D${o.id}`, shop_id: o.shopId ?? SHOP_A, status: events[events.length - 1][0],
    status_history: events.map(([code, d]) => ({ status: code, updated_at: pt(d) })),
    inserted_at: pt(o.placed), updated_at: pt(o.updatedAt ?? at(last)), is_removed: false, order_currency: "PHP",
    total_price: 1000, total_discount: 0, shipping_fee: 100, cod: 1100, partner_fee: 35, ad_id: AD_A, p_utm_content: AD_A,
    ...(refunds.length ? { refunds: refunds.map((r) => ({ id: r.id, amount: r.amount, inserted_at: pt(r.at) })) } : {}),
  };
}
/** An order placed at `placed` whose last change is at `updated` (status 0, then 1 at `updated` when later). */
const simple = (id: string, placed: Date, updated = placed, shopId?: string): Timeline =>
  ({ id, placed, shopId, events: updated.getTime() > placed.getTime() ? [[0, placed], [1, updated]] : [[0, placed]] });

/**
 * The comparable ledger: every pos_orders, pos_order_status_events and pos_order_adjustments row of the connection, ordered by
 * order id then event key, without uuids, bookkeeping (applied_at, first_seen_at, applied_from, fields_seen, payload_sha256)
 * and every time whose basis is `observed`.
 */
async function state(cid: string): Promise<string> {
  const DROP = ["id", "brand_id", "connection_id", "order_id", "related_order_id", "applied_at", "first_seen_at", "applied_from", "fields_seen", "payload_sha256"];
  const plain = (v: unknown) => (typeof v === "bigint" ? `${v}n` : v instanceof Date ? v.toISOString() : v);
  const clean = (r: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (DROP.includes(k)) continue;
      if (k === "occurred_at" && r.basis === "observed") continue;
      if (r[`${k}_basis`] === "observed") continue;
      out[k] = plain(v);
    }
    return out;
  };
  const orders = await db()<Record<string, unknown>[]>`select * from pos_orders where connection_id = ${cid} order by order_external_id`;
  const events = await db()<Record<string, unknown>[]>`select o.order_external_id, e.* from pos_order_status_events e join pos_orders o on o.id = e.order_id
    where o.connection_id = ${cid} order by o.order_external_id, e.event_key`;
  const adjustments = await db()<Record<string, unknown>[]>`select o.order_external_id, a.* from pos_order_adjustments a join pos_orders o on o.id = a.order_id
    where o.connection_id = ${cid} order by o.order_external_id, a.event_key`;
  return stableStringify({ orders: orders.map(clean), events: events.map(clean), adjustments: adjustments.map(clean) });
}

/** The pages each list read asked for, in order (the shop's own reads, recorded before they run). */
function recordLists(): PosListQuery[] {
  const seen: PosListQuery[] = [];
  const real = SimPosAdapter.prototype.listOrders;
  vi.spyOn(SimPosAdapter.prototype, "listOrders").mockImplementation(function (this: SimPosAdapter, q: PosListQuery) {
    seen.push(q);
    return real.call(this, q);
  });
  return seen;
}

afterEach(async () => {
  vi.restoreAllMocks();
  setSyncLimitsForTests(null);
  // R1/R7: no POS or attribution job is ever created with a future run time. The queue's own backoff and deferral of a job
  // that already ran set error_class, and are not what R7 bans.
  const [r] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where (kind like 'pos_%' or kind like 'attr_%')
    and error_class is null and attempts = 0 and run_after > created_at + interval '1 second'`;
  expect(r.n).toBe(0);
});

describe("sales attribution: backfill, reconcile and drain", () => {
  it("exports the limits the plan names", () => {
    expect({ PAGE_SIZE, OVERLAP_MS, WINDOW_MS, JOB_BUDGET_MS, MAX_DRIFT_RESTARTS }).toEqual({
      PAGE_SIZE: 100, OVERLAP_MS: 15 * 60_000, WINDOW_MS: 24 * H, JOB_BUDGET_MS: 10 * 60_000, MAX_DRIFT_RESTARTS: 3,
    });
  });

  it("the backfill imports history once, newest interval first", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: NOW });
    // 12 orders over 80 days before the cutoff
    const ages = [3, 10, 17, 24, 31, 38, 45, 52, 59, 66, 73, 80];
    for (const [i, a] of ages.entries()) await put(id, rev(simple(`70${i + 10}`, at(NOW.getTime() - a * DAY))));
    // Meta spend history for 60 days: the account's history starts on the Manila day 60 days before the cutoff
    await seedSpend(brand, ACCT, AD_A, "2026-11-01", 10000n, { historySince: "2026-10-11" });
    const bound = await sys((tx) => backfillBound(tx, brand, id, NOW));
    expect(bound.toISOString()).toBe("2026-10-10T16:00:00.000Z");
    const lists = recordLists();
    const r = await runBackfill(id, NOW);
    expect(r).toMatchObject({ orders: 9, more: false });
    expect(r.skipped).toBeUndefined();
    // only the 9 orders inside the 60-day bound
    expect(await orderIds(id)).toEqual(ages.slice(0, 9).map((_, i) => `70${i + 10}`).sort());
    const rows = await intervals(id, "backfill");
    expect(rows.map((x) => x.state)).toEqual(["done", "done", "done"]);
    expect(rows[0].range_start.toISOString()).toBe(bound.toISOString());
    expect(rows[2].range_end.toISOString()).toBe(NOW.toISOString());
    // newest interval first
    const froms = [...new Set(lists.filter((q) => q.basis === "inserted_at").map((q) => q.from.getTime()))];
    expect(froms).toEqual([...froms].sort((a, b) => b - a));
    expect(lists.every((q) => q.basis === "inserted_at")).toBe(true);
    // the contract was not proven yet (an empty shop passed the check): one detail read proved it on the first page
    expect(await calls(id, DETAIL)).toBe(1);
    expect((await conn(id)).contract).toMatchObject(PROVEN);
    // a second run fetches nothing again
    const before = await calls(id);
    expect(await runBackfill(id, NOW)).toMatchObject({ intervals: 0, orders: 0, more: false });
    expect(await calls(id)).toBe(before);
  });

  it("without Meta spend history the backfill goes back 30 days, and never more than 180", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: NOW });
    for (const [i, a] of [3, 10, 17, 24, 31, 38].entries()) await put(id, rev(simple(`71${i + 10}`, at(NOW.getTime() - a * DAY))));
    expect((await sys((tx) => backfillBound(tx, brand, id, NOW))).toISOString()).toBe(at(NOW.getTime() - 30 * DAY).toISOString());
    expect(await runBackfill(id, NOW)).toMatchObject({ intervals: 1, orders: 4, more: false });
    expect(await orderIds(id)).toEqual(["7110", "7111", "7112", "7113"]);
    // history older than 180 days is not read
    await seedSpend(brand, ACCT, AD_A, "2026-01-05", 10000n, { historySince: "2026-01-01" });
    expect((await sys((tx) => backfillBound(tx, brand, id, NOW))).toISOString()).toBe(at(NOW.getTime() - 180 * DAY).toISOString());
  });

  it("A3.4 a failure on page 2 resumes at page 2", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: NOW });
    for (let i = 1; i <= 5; i++) await put(id, rev(simple(`720${i}`, at(NOW.getTime() - i * DAY))));
    await fault(id, { type: "server_error", times: 1, atPage: 2 });
    const lists = recordLists();
    await expect(runBackfill(id, NOW, { pageSize: 2 })).rejects.toBeInstanceOf(PosApiError);
    const [row] = await intervals(id, "backfill");
    expect(row).toMatchObject({ next_page: 2, state: "pending" });
    expect((await orderIds(id)).length).toBe(2);
    const listsBefore = await calls(id, LIST);
    lists.length = 0;
    expect(await runBackfill(id, NOW, { pageSize: 2 })).toMatchObject({ intervals: 1, orders: 3, more: false });
    // pages 2 and 3 only: page 1 is not read again
    expect(lists.map((q) => q.page)).toEqual([2, 3]);
    expect((await calls(id, LIST)) - listsBefore).toBe(2);
    expect((await orderIds(id)).length).toBe(5);
    expect((await intervals(id, "backfill"))[0]).toMatchObject({ state: "done" });
  });

  it("A3.3 a change with no hint is found by the reconcile", async () => {
    await fresh();
    const d = (h: number) => new Date(Date.UTC(2026, 11, 10, h));
    const { id } = await shop({ watermarkAt: d(0), contract: PROVEN });
    const o: Timeline = { id: "7301", placed: d(1), events: [[0, d(1)], [1, d(10)]] };
    await put(id, rev(o, d(1)));
    // the ledger holds the order as it was before 10:00
    await runReconcile(id, d(2));
    await sys((tx) => tx`update pos_connections set watermark_at = ${d(6)} where id = ${id}`);
    await put(id, rev(o));
    const r = await runReconcile(id, d(12));
    expect(r).toMatchObject({ windows: 1, pending: 0, more: false, watermark: d(12).toISOString() });
    const [row] = await db()<{ stage: string; confirmed_at: Date }[]>`select stage, confirmed_at from pos_orders where connection_id = ${id} and order_external_id = '7301'`;
    expect(row.stage).toBe("confirmed");
    expect(row.confirmed_at.toISOString()).toBe(d(10).toISOString());
    expect((await conn(id)).watermarkAt?.toISOString()).toBe(d(12).toISOString());
    expect((await conn(id)).lastReconciledAt?.toISOString()).toBe(d(12).toISOString());
  });

  it("A3.5 an old order updated today is caught", async () => {
    await fresh();
    const placed = at(NOW.getTime() - 40 * DAY);
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 6 * H), contract: PROVEN });
    const o: Timeline = { id: "7401", placed, events: [[0, placed], [1, at(placed.getTime() + 2 * H)], [2, at(placed.getTime() + DAY)], [3, at(placed.getTime() + 3 * DAY)], [16, at(NOW.getTime() - H)]] };
    await put(id, rev(o, at(placed.getTime() + 4 * DAY)));
    // Meta spend history reaches 60 days back, so the backfill imports the order
    await seedSpend(brand, ACCT, AD_A, "2026-11-01", 10000n, { historySince: "2026-10-11" });
    expect(await runBackfill(id, NOW)).toMatchObject({ orders: 1, more: false });
    expect((await db()<{ stage: string }[]>`select stage from pos_orders where connection_id = ${id}`)[0].stage).toBe("delivered");
    await put(id, rev(o));
    await runReconcile(id, NOW);
    const [row] = await db()<{ stage: string; placed_at: Date; collected_minor: bigint }[]>`select stage, placed_at, collected_minor from pos_orders where connection_id = ${id}`;
    expect(row.stage).toBe("collected");
    expect(row.placed_at.toISOString()).toBe(placed.toISOString());
    expect(row.collected_minor).toBe(100000n);
  });

  it("A3.6 a 429 defers the lane and uses no attempt", async () => {
    await fresh();
    const now = new Date();
    const { id } = await shop({ watermarkAt: at(now.getTime() - 2 * H), contract: PROVEN });
    await put(id, rev(simple("7501", at(now.getTime() - H))));
    await fault(id, { type: "rate_limit", times: 1, retryAfterS: 1 });
    await sys((tx) => enqueueReconcile(tx, ref(id), now, "manual"));
    const before = Date.now();
    await drain(undefined, 1, ["pos_reconcile"]);
    const [j] = await jobsLike(`pos_reconcile:${id}:%`);
    expect(j).toMatchObject({ status: "queued", error_class: "deferred", attempts: 0 });
    expect(j.run_after.getTime()).toBeGreaterThanOrEqual(before + 1000);
    const [lane] = await db()<{ suspended_until: Date }[]>`select suspended_until from lane_state where lane = ${posLane(id)}`;
    expect(lane.suspended_until.getTime()).toBeGreaterThanOrEqual(before + 1000);
    expect(await orderIds(id)).toEqual([]);
    // after the wait the next run succeeds
    while (Date.now() <= Math.max(j.run_after.getTime(), lane.suspended_until.getTime()) + 50) await new Promise((r) => setTimeout(r, 100));
    await drain(undefined, 1, ["pos_reconcile"]);
    expect((await jobsLike(`pos_reconcile:${id}:%`))[0]).toMatchObject({ status: "succeeded" });
    expect(await orderIds(id)).toEqual(["7501"]);

    // code 109 (locked) defers the lane for at least six minutes
    const locked = await shop({ shopId: SHOP_C, watermarkAt: at(now.getTime() - 2 * H), contract: PROVEN });
    await fault(locked.id, { type: "locked", times: 1 });
    await sys((tx) => enqueueReconcile(tx, ref(locked.id), now, "manual"));
    const t0 = Date.now();
    await drain(undefined, 1, ["pos_reconcile"]);
    const [lj] = await jobsLike(`pos_reconcile:${locked.id}:%`);
    expect(lj).toMatchObject({ status: "queued", error_class: "deferred", attempts: 0 });
    expect(lj.run_after.getTime()).toBeGreaterThanOrEqual(t0 + 6 * 60_000);
    const [ll] = await db()<{ suspended_until: Date }[]>`select suspended_until from lane_state where lane = ${posLane(locked.id)}`;
    expect(ll.suspended_until.getTime()).toBeGreaterThanOrEqual(t0 + 6 * 60_000);
  });

  it("page drift restarts the window", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 6 * H), contract: PROVEN });
    await put(id, rev(simple("7601", at(NOW.getTime() - 5 * H))));
    await put(id, rev(simple("7602", at(NOW.getTime() - 4 * H))));
    await fault(id, { type: "page_shift", atPage: 2, insert: rev(simple("7603", at(NOW.getTime() - 3 * H))) });
    const lists = recordLists();
    const r = await runReconcile(id, NOW, { pageSize: 1 });
    expect(r).toMatchObject({ windows: 1, pending: 0, more: false, watermark: NOW.toISOString() });
    // page 2 saw a third order: the window was read again from page 1
    expect(lists.filter((q) => q.basis === "updated_at").map((q) => q.page)).toEqual([1, 2, 1, 2, 3]);
    expect(await orderIds(id)).toEqual(["7601", "7602", "7603"]);
    // each order once, with each of its events once
    const [e] = await db()<{ n: number; k: number }[]>`select count(*)::int as n, count(distinct (e.order_id, e.event_key))::int as k
      from pos_order_status_events e join pos_orders o on o.id = e.order_id where o.connection_id = ${id}`;
    expect(e).toEqual({ n: 3, k: 3 });
  });

  it("after three drifts the window waits", async () => {
    await fresh();
    const now = new Date();
    const wm = at(now.getTime() - 2 * H);
    const { id } = await shop({ watermarkAt: wm, contract: PROVEN });
    await put(id, rev(simple("7701", at(now.getTime() - 90 * 60_000))));
    await put(id, rev(simple("7702", at(now.getTime() - 80 * 60_000))));
    for (const p of [2, 3, 4, 5]) await fault(id, { type: "page_shift", atPage: p, insert: rev(simple(`771${p}`, at(now.getTime() - (60 - p) * 60_000))) });
    setSyncLimitsForTests({ pageSize: 1 });
    await sys((tx) => enqueueReconcile(tx, ref(id), now, "manual"));
    await drain(undefined, 1, ["pos_reconcile"]);
    const [j] = await jobsLike(`pos_reconcile:${id}:%`);
    expect(j.status).toBe("succeeded");
    expect(j.result).toMatchObject({ pending: 1, more: false, windows: 0 });
    const [row] = await intervals(id, "incremental");
    expect(row).toMatchObject({ state: "pending", next_page: 1 });
    expect((await conn(id)).watermarkAt?.toISOString()).toBe(wm.toISOString());
    // the window waits for the next trigger: the job did not continue itself
    expect(await jobsLike(`pos_reconcile:${id}:%:+%`)).toEqual([]);
    // the next trigger reads the same window again, now stable
    setSyncLimitsForTests(null);
    const r = await runReconcile(id, new Date());
    expect(r).toMatchObject({ pending: 0, more: false });
    expect((await intervals(id, "incremental")).filter((x) => x.state !== "done")).toEqual([]);
    expect((await orderIds(id)).length).toBe(6);
  });

  it("only a run that ran out of budget continues itself", async () => {
    await fresh();
    const now = new Date();
    const plant = async (cid: string, shopId: string, p: string) => {
      for (const h of [50, 30, 5]) await put(cid, rev(simple(`${p}${h}`, at(now.getTime() - h * H), at(now.getTime() - h * H), shopId)));
    };
    // called directly: three windows, the budget is spent after the first page
    const direct = await shop({ watermarkAt: at(now.getTime() - 60 * H), contract: PROVEN });
    await plant(direct.id, SHOP_A, "78");
    const first = await runReconcile(direct.id, now, { budgetMs: 0 });
    expect(first).toMatchObject({ windows: 1, more: true, pending: 0 });
    const rest = await runReconcile(direct.id, now);
    expect(rest).toMatchObject({ windows: 2, more: false, pending: 0, watermark: now.toISOString() });
    expect((await orderIds(direct.id)).length).toBe(3);

    // through the queue: exactly one immediate continuation, which finishes and continues nothing
    const queued = await shop({ shopId: SHOP_B, watermarkAt: at(now.getTime() - 60 * H), contract: PROVEN });
    await plant(queued.id, SHOP_B, "79");
    await sys((tx) => enqueueReconcile(tx, ref(queued.id), now, "manual"));
    const [orig] = await jobsLike(`pos_reconcile:${queued.id}:%`);
    setSyncLimitsForTests({ budgetMs: 0 });
    await drain(undefined, 1, ["pos_reconcile"]);
    const cont = await jobsLike(`pos_reconcile:${queued.id}:%:+%`);
    expect(cont.map((c) => c.idempotency_key)).toEqual([`${orig.idempotency_key}:+`]);
    expect(cont[0].status).toBe("queued");
    const [due] = await db()<{ due: boolean; lane: string }[]>`select run_after <= now() as due, lane from jobs where idempotency_key = ${`${orig.idempotency_key}:+`}`;
    expect(due).toEqual({ due: true, lane: posLane(queued.id) });
    setSyncLimitsForTests(null);
    await drain(undefined, 5, ["pos_reconcile"]);
    expect((await jobsLike(`pos_reconcile:${queued.id}:%`)).map((j) => [j.idempotency_key, j.status])).toEqual([
      [orig.idempotency_key, "succeeded"], [`${orig.idempotency_key}:+`, "succeeded"],
    ]);
    expect((await orderIds(queued.id)).length).toBe(3);
    expect((await conn(queued.id)).watermarkAt!.getTime()).toBeGreaterThanOrEqual(now.getTime());
  });

  it("a failure on page 2 of window 2 resumes at page 2 of window 2", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 30 * H), contract: PROVEN });
    // window 1 holds one order (one page); window 2 holds three (three pages of one)
    await put(id, rev(simple("8901", at(NOW.getTime() - 28 * H))));
    for (const h of [5, 4, 3]) await put(id, rev(simple(`890${h}`, at(NOW.getTime() - h * H))));
    await fault(id, { type: "server_error", times: 1, atPage: 2 });
    const lists = recordLists();
    await expect(runReconcile(id, NOW, { pageSize: 1 })).rejects.toMatchObject({ kind: "server" });
    const wm = (await conn(id)).watermarkAt!;
    expect(wm.getTime()).toBeLessThan(NOW.getTime());
    const open = (await intervals(id, "incremental")).filter((x) => x.state !== "done");
    expect(open).toMatchObject([{ state: "pending", next_page: 2, range_start: wm }]);
    const before = await calls(id, LIST);
    lists.length = 0;
    expect(await runReconcile(id, NOW, { pageSize: 1 })).toMatchObject({ windows: 1, orders: 2, pending: 0, more: false, watermark: NOW.toISOString() });
    // pages 2 and 3 of window 2 only: no page is read twice
    expect(lists.filter((q) => q.basis === "updated_at").map((q) => [q.from.toISOString(), q.page])).toEqual([[wm.toISOString(), 2], [wm.toISOString(), 3]]);
    expect((await calls(id, LIST)) - before).toBe(2);
    expect((await orderIds(id)).length).toBe(4);
  });

  it("an empty page before the last one is drift, never the end of the window", async () => {
    await fresh();
    const wm = at(NOW.getTime() - 6 * H);
    const { id } = await shop({ watermarkAt: wm, contract: PROVEN });
    for (const h of [5, 4, 3]) await put(id, rev(simple(`891${h}`, at(NOW.getTime() - h * H))));
    const real = SimPosAdapter.prototype.listOrders;
    vi.spyOn(SimPosAdapter.prototype, "listOrders").mockImplementation(async function (this: SimPosAdapter, q: PosListQuery) {
      const page = await real.call(this, q);
      return q.page === 2 ? { ...page, orders: [] } : page;
    });
    const r = await runReconcile(id, NOW, { pageSize: 1 });
    expect(r).toMatchObject({ windows: 0, pending: 1, more: false, watermark: wm.toISOString() });
    expect(await intervals(id, "incremental")).toMatchObject([{ state: "pending", next_page: 1 }]);
  });

  it("a contract violation stays on record; once the shop is active again the window is read under a new row", async () => {
    await fresh();
    const wm = at(NOW.getTime() - 30 * H);
    const { id } = await shop({ watermarkAt: wm, contract: PROVEN });
    await put(id, rev(simple("8921", at(NOW.getTime() - 29 * H))));
    await put(id, rev(simple("8922", at(NOW.getTime() - 60 * DAY))));
    await fault(id, { type: "window_ignored" });
    await runReconcile(id, NOW);
    const [violation] = await intervals(id, "incremental");
    expect(violation.state).toBe("contract_violation");
    // the owner fixes it (a new key passes the check): the same 24-hour window is planned again
    await sys((tx) => SimShop.clearFaults(tx, id));
    await sys((tx) => tx`delete from pos_sim_state where connection_id = ${id} and kind = 'order' and key = '8922'`);
    await sys((tx) => tx`update pos_connections set status = 'active', status_code = null where id = ${id}`);
    expect(await runReconcile(id, NOW)).toMatchObject({ pending: 0, more: false, watermark: NOW.toISOString() });
    const rows = await intervals(id, "incremental");
    expect(rows.filter((x) => x.state === "contract_violation")).toEqual([violation]);
    expect(rows.filter((x) => x.state !== "contract_violation").every((x) => x.state === "done")).toBe(true);
    expect(await orderIds(id)).toEqual(["8921"]);
  });

  it("T6-R3 a return the shop no longer has gives its value back to its original", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: NOW, contract: PROVEN });
    const placed = at(NOW.getTime() - 5 * DAY);
    await put(id, rev({ id: "8931", placed, events: [[0, placed], [16, at(placed.getTime() + DAY)]] }));
    await put(id, { ...rev(simple("8932", at(NOW.getTime() - 2 * DAY))), total_price: 300, order_returned_ids: ["8931"] });
    await runBackfill(id, NOW);
    const retained = async () => (await db()<{ r: bigint | null }[]>`select retained_minor as r from pos_orders where connection_id = ${id} and order_external_id = '8931'`)[0].r;
    expect(await retained()).toBe(70000n);
    await fault(id, { type: "detail_404", orderId: "8932" });
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8932", "hint", NOW));
    expect(await runDrain(id, NOW)).toEqual({ read: 1, more: false });
    expect(await retained()).toBe(100000n);
    expect((await db()<{ stage: string }[]>`select stage from pos_orders where connection_id = ${id} and order_external_id = '8932'`)[0].stage).toBe("removed");
  });

  it("a window that returns orders outside it stops the feed", async () => {
    await fresh();
    const wm = at(NOW.getTime() - 2 * H);
    const { id } = await shop({ watermarkAt: wm, contract: PROVEN });
    await put(id, rev(simple("7901", at(NOW.getTime() - H))));
    await put(id, rev(simple("7902", at(NOW.getTime() - 10 * DAY))));
    await fault(id, { type: "window_ignored" });
    const r = await runReconcile(id, NOW);
    expect(r).toMatchObject({ windows: 0, pending: 1, more: false, watermark: wm.toISOString() });
    expect(await intervals(id, "incremental")).toMatchObject([{ state: "contract_violation" }]);
    expect(await conn(id)).toMatchObject({ status: "needs_attention", statusCode: "contract_violation" });
    expect((await conn(id)).watermarkAt?.toISOString()).toBe(wm.toISOString());
    expect(await orderIds(id)).toEqual([]);
    // a stopped feed reads nothing more
    const before = await calls(id);
    expect(await runReconcile(id, NOW)).toMatchObject({ skipped: "not active" });
    expect(await calls(id)).toBe(before);
  });

  it("three days away are read in 24-hour windows", async () => {
    await fresh();
    const wm = at(NOW.getTime() - 72 * H);
    const { id } = await shop({ watermarkAt: wm, contract: PROVEN });
    for (const h of [70, 50, 26, 2]) await put(id, rev(simple(`80${h}`, at(NOW.getTime() - h * H))));
    const lists = recordLists();
    const r = await runReconcile(id, NOW);
    expect(r).toMatchObject({ windows: 4, orders: 4, pending: 0, more: false, watermark: NOW.toISOString() });
    const rows = await intervals(id, "incremental");
    expect(rows.length).toBe(4);
    expect(rows.every((x) => x.state === "done")).toBe(true);
    expect(rows[0].range_start.toISOString()).toBe(at(wm.getTime() - OVERLAP_MS).toISOString());
    expect(rows[3].range_end.toISOString()).toBe(NOW.toISOString());
    for (const [i, x] of rows.entries()) {
      expect(x.range_end.getTime() - x.range_start.getTime()).toBeLessThanOrEqual(WINDOW_MS);
      if (i > 0) expect(x.range_start.getTime()).toBe(rows[i - 1].range_end.getTime());
    }
    // oldest first
    const froms = lists.filter((q) => q.basis === "updated_at").map((q) => q.from.getTime());
    expect(froms).toEqual([...froms].sort((a, b) => a - b));
    expect(froms.length).toBe(4);
  });

  it("a refused key stops the feed on purpose", async () => {
    await fresh();
    const now = new Date();
    const { id } = await shop({ watermarkAt: at(now.getTime() - 2 * H), contract: PROVEN });
    await fault(id, { type: "forbidden", code: 105 });
    await sys((tx) => enqueueReconcile(tx, ref(id), now, "manual"));
    await drain(undefined, 2, ["pos_reconcile"]);
    expect(await jobsLike(`pos_reconcile:${id}:%`)).toMatchObject([{ status: "failed", error_class: "non_retryable", last_error: POS_STATUS_TEXT.key_refused }]);
    expect(await conn(id)).toMatchObject({ status: "needs_attention", statusCode: "key_refused" });
    expect(await jobsLike(`pos_reconcile:${id}:%:+%`)).toEqual([]);
    expect(await jobsLike(`pos_drain:${id}:%`)).toEqual([]);
  });

  it("a refusal read with a key that was replaced meanwhile says nothing about the new key", async () => {
    await fresh();
    const now = new Date();
    const { id } = await shop({ watermarkAt: at(now.getTime() - 2 * H), contract: PROVEN });
    await fault(id, { type: "forbidden", code: 105 });
    const real = SimPosAdapter.prototype.listOrders;
    vi.spyOn(SimPosAdapter.prototype, "listOrders").mockImplementation(async function (this: SimPosAdapter, q: PosListQuery) {
      // the owner replaces the key while the old one is being refused
      await sys((tx) => tx`update pos_connections set key_saved_at = now() + interval '1 second', status = 'checking', status_code = null where id = ${id}`);
      return real.call(this, q);
    });
    await sys((tx) => enqueueReconcile(tx, ref(id), now, "manual"));
    await drain(undefined, 1, ["pos_reconcile"]);
    expect(await jobsLike(`pos_reconcile:${id}:%`)).toMatchObject([{ status: "failed", error_class: "non_retryable" }]);
    expect(await conn(id)).toMatchObject({ status: "checking", statusCode: null });
  });

  it("a reconcile that keeps failing ends in needs attention, never a silent stall", async () => {
    await fresh();
    const now = new Date();
    const { id } = await shop({ watermarkAt: at(now.getTime() - 2 * H), contract: PROVEN });
    await fault(id, { type: "server_error", times: 99 });
    await sys((tx) => enqueueReconcile(tx, ref(id), now, "manual"));
    await drain(undefined, 1, ["pos_reconcile"]);
    expect(await jobsLike(`pos_reconcile:${id}:%`)).toMatchObject([{ status: "queued", error_class: "error" }]);
    expect((await conn(id)).status).toBe("active");
    await sys((tx) => tx`update jobs set attempts = max_attempts - 1, run_after = now() where idempotency_key like ${`pos_reconcile:${id}:%`}`);
    await drain(undefined, 1, ["pos_reconcile"]);
    expect(await jobsLike(`pos_reconcile:${id}:%`)).toMatchObject([{ status: "failed", error_class: "non_retryable", last_error: POS_STATUS_TEXT.unreachable }]);
    expect(await conn(id)).toMatchObject({ status: "needs_attention", statusCode: "unreachable" });
    expect(await jobsLike(`pos_reconcile:${id}:%:+%`)).toEqual([]);
  });

  it("an unproven contract is proven on the first page with orders, and a failed proof applies nothing", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 2 * H) });
    expect((await conn(id)).contract).toEqual({});
    // the drain applies nothing on an unproven contract and reads nothing
    await put(id, rev(simple("8101", at(NOW.getTime() - H))));
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8101", "hint", NOW));
    expect(await runDrain(id, NOW)).toMatchObject({ read: 0, more: false, skipped: "contract not proven" });
    expect(await calls(id)).toBe(0);
    // the reconcile's first page with orders runs the connect check's proof
    expect(await runReconcile(id, NOW)).toMatchObject({ windows: 1, orders: 1 });
    expect(await calls(id, DETAIL)).toBe(1);
    expect((await conn(id)).contract).toMatchObject(PROVEN);
    expect(await runDrain(id, NOW)).toMatchObject({ read: 1, more: false });

    // the detail path does not return the listed order: nothing is applied and the feed stops
    const other = await shop({ shopId: SHOP_B, watermarkAt: at(NOW.getTime() - 2 * H) });
    await put(other.id, rev(simple("8201", at(NOW.getTime() - H), at(NOW.getTime() - H), SHOP_B)));
    await fault(other.id, { type: "detail_404", orderId: "8201" });
    const r = await runReconcile(other.id, NOW);
    expect(r).toMatchObject({ windows: 0, orders: 0, pending: 1 });
    expect(await orderIds(other.id)).toEqual([]);
    expect(await conn(other.id)).toMatchObject({ status: "needs_attention", statusCode: "contract_violation" });
    expect((await conn(other.id)).contract.listDetailAgree).toBeUndefined();
    expect((await conn(other.id)).watermarkAt?.toISOString()).toBe(at(NOW.getTime() - 2 * H).toISOString());
  });

  it("the drain reads each dirty order once and keeps a newer hint", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: NOW, contract: PROVEN });
    const o = simple("8301", at(NOW.getTime() - 3 * H), at(NOW.getTime() - H));
    await put(id, rev(o));
    // two hints for one order: one detail read
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8301", "hint", NOW));
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8301", "hint", NOW));
    expect(await runDrain(id, NOW)).toEqual({ read: 1, more: false });
    expect(await calls(id, DETAIL)).toBe(1);
    expect(await orderIds(id)).toEqual(["8301"]);
    expect(await sys((tx) => dirtyBatch(tx, id, 10))).toEqual([]);
    expect((await conn(id)).lastAppliedAt?.toISOString()).toBe(NOW.toISOString());
    // a hint that arrives during the read keeps the order dirty, and the running drain reads it again (within its limit)
    const real = SimPosAdapter.prototype.getOrder;
    let rehint = 0;
    vi.spyOn(SimPosAdapter.prototype, "getOrder").mockImplementation(async function (this: SimPosAdapter, orderId: string) {
      const raw = await real.call(this, orderId);
      if (rehint-- > 0) await sys((tx) => markDirty(tx, { id, brandId: brand }, orderId, "hint", NOW));
      return raw;
    });
    rehint = 1;
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8301", "hint", NOW));
    const reads = await calls(id, DETAIL);
    expect(await runDrain(id, NOW)).toEqual({ read: 2, more: false });
    expect((await calls(id, DETAIL)) - reads).toBe(2);
    expect(await sys((tx) => dirtyBatch(tx, id, 10))).toEqual([]);
    // with no room left for the second read, the order stays dirty and the drain continues itself
    rehint = 1;
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8301", "hint", NOW));
    expect(await runDrain(id, NOW, { limit: 1 })).toEqual({ read: 1, more: true });
    expect((await sys((tx) => dirtyBatch(tx, id, 10))).map((b) => b.orderExternalId)).toEqual(["8301"]);
    expect(await runDrain(id, NOW)).toEqual({ read: 1, more: false });
    vi.restoreAllMocks();
    // an order the shop no longer has reads as removed, and is no longer dirty
    await fault(id, { type: "detail_404", orderId: "8301" });
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8301", "hint", NOW));
    expect(await runDrain(id, NOW)).toEqual({ read: 1, more: false });
    expect((await db()<{ stage: string; removed: boolean }[]>`select stage, removed from pos_orders where connection_id = ${id}`)[0]).toEqual({ stage: "removed", removed: true });
    expect(await sys((tx) => dirtyBatch(tx, id, 10))).toEqual([]);
    // a drain that leaves orders it had no room for continues itself; one that read them all does not
    for (const x of ["8302", "8303", "8304"]) {
      await put(id, rev(simple(x, at(NOW.getTime() - 2 * H))));
      await sys((tx) => markDirty(tx, { id, brandId: brand }, x, "hint", NOW));
    }
    expect(await runDrain(id, NOW, { limit: 2 })).toEqual({ read: 2, more: true });
    expect(await runDrain(id, NOW, { limit: 2 })).toEqual({ read: 1, more: false });
    expect(await runDrain(id, NOW)).toEqual({ read: 0, more: false });
  });

  it("with the switch off nothing is read", async () => {
    await fresh();
    const off = ids.brands.shop;
    const { id } = await shop({ brandId: off, shopId: SHOP_B, watermarkAt: at(NOW.getTime() - 2 * H), contract: PROVEN });
    await put(id, rev(simple("8401", at(NOW.getTime() - H), at(NOW.getTime() - H), SHOP_B)));
    await sys((tx) => markDirty(tx, { id, brandId: off }, "8401", "hint", NOW));
    expect(await runBackfill(id, NOW)).toMatchObject({ skipped: "off" });
    expect(await runReconcile(id, NOW)).toMatchObject({ skipped: "off" });
    expect(await runDrain(id, NOW)).toMatchObject({ skipped: "off" });
    expect(await calls(id)).toBe(0);
    // a paused shop is not read either
    const paused = await shop({ shopId: SHOP_C, watermarkAt: at(NOW.getTime() - 2 * H), contract: PROVEN, status: "paused" });
    await put(paused.id, rev(simple("8402", at(NOW.getTime() - H), at(NOW.getTime() - H), SHOP_C)));
    expect(await runBackfill(paused.id, NOW)).toMatchObject({ skipped: "not active" });
    expect(await runReconcile(paused.id, NOW)).toMatchObject({ skipped: "not active" });
    expect(await runDrain(paused.id, NOW)).toMatchObject({ skipped: "not active" });
    expect(await calls(paused.id)).toBe(0);
  });

  it("two reconciles at once: the second skips", async () => {
    const run = async (both: boolean) => {
      await fresh();
      const { id } = await shop({ watermarkAt: at(NOW.getTime() - 30 * H), contract: PROVEN });
      for (const h of [29, 20, 10, 1]) await put(id, rev(simple(`85${h}`, at(NOW.getTime() - 40 * H), at(NOW.getTime() - h * H))));
      const results = both ? await Promise.all([runReconcile(id, NOW), runReconcile(id, NOW)]) : [await runReconcile(id, NOW)];
      return { id, results, state: await state(id) };
    };
    const twice = await run(true);
    expect(twice.results.filter((r) => r.skipped === "already running").length).toBe(1);
    expect(twice.results.filter((r) => r.skipped === undefined)).toMatchObject([{ windows: 2, orders: 4, more: false }]);
    // the claim is released: the next reconcile runs
    expect((await runReconcile(twice.id, NOW)).skipped).toBeUndefined();
    const once = await run(false);
    expect(once.state).toBe(twice.state);
  });

  it("two drains or two backfills at once read each order and each page once", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: NOW, contract: PROVEN });
    for (let i = 1; i <= 6; i++) await put(id, rev(simple(`880${i}`, at(NOW.getTime() - i * DAY))));
    const [a, b] = await Promise.all([runBackfill(id, NOW, { pageSize: 2 }), runBackfill(id, NOW, { pageSize: 2 })]);
    expect(a.orders + b.orders).toBe(6);
    expect(await calls(id, LIST)).toBe(3);
    expect((await orderIds(id)).length).toBe(6);
    for (const o of await orderIds(id)) await sys((tx) => markDirty(tx, { id, brandId: brand }, o, "hint", NOW));
    // two drain jobs claimed together (two webhook minutes): the later one finds the first running and skips; an order
    // re-hinted while the first reads it is read again by the first, so the skip strands nothing
    const real = SimPosAdapter.prototype.getOrder;
    let rehint = true;
    vi.spyOn(SimPosAdapter.prototype, "getOrder").mockImplementation(async function (this: SimPosAdapter, orderId: string) {
      const raw = await real.call(this, orderId);
      if (rehint) {
        rehint = false;
        await sys((tx) => markDirty(tx, { id, brandId: brand }, orderId, "hint", NOW));
      }
      return raw;
    });
    const t = new Date();
    await sys((tx) => enqueueDrain(tx, ref(id), t));
    // enqueueDrain keeps one queued drain per shop (T8-R5), so the second job is put in directly (as a continuation would be)
    expect(await sys((tx) => enqueueDrain(tx, ref(id), at(t.getTime() - 60_000)))).toBe(false);
    await sys((tx) => enqueue(tx, { kind: "pos_drain", lane: posLane(id), brandId: brand, tenantId: ids.tenantId, payload: { connectionId: id },
      idempotencyKey: `pos_drain:${id}:${new Date(Math.floor((t.getTime() - 60_000) / 60_000) * 60_000).toISOString()}`, priority: 40 }));
    await drain(undefined, 1, ["pos_drain"]);
    const jobs = await jobsLike(`pos_drain:${id}:%`);
    expect(jobs.map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
    expect(jobs.map((j) => j.result).filter((r) => r?.skipped === "already running").length).toBe(1);
    expect(jobs.map((j) => j.result).filter((r) => r?.read === 7).length).toBe(1);
    expect(await calls(id, DETAIL)).toBe(7);
    expect(await sys((tx) => dirtyBatch(tx, id, 10))).toEqual([]);
    // a drain whose lease ran out (its worker died) does not hold the next one back
    await sys((tx) => tx`update jobs set status = 'running', locked_until = now() - interval '1 minute', started_at = now() - interval '20 minutes'
      where idempotency_key like ${`pos_drain:${id}:%`}`);
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8801", "hint", NOW));
    expect(await runDrain(id, NOW)).toEqual({ read: 1, more: false });
  });

  it("after the windows: stuck orders are marked for a re-read, unknown ads re-matched, the drain and a resumed backfill queued", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 2 * H), contract: PROVEN });
    const old = at(NOW.getTime() - 20 * DAY);
    const stuck: Timeline = { id: "8601", placed: old, events: [[0, old], [2, at(old.getTime() + DAY)]] };
    const returning: Timeline = { id: "8602", placed: at(NOW.getTime() - 3 * DAY), events: [[0, at(NOW.getTime() - 3 * DAY)], [4, at(NOW.getTime() - 2 * DAY)]] };
    const recent: Timeline = { id: "8603", placed: at(NOW.getTime() - 3 * DAY), events: [[0, at(NOW.getTime() - 3 * DAY)]] };
    const older = simple("8604", at(NOW.getTime() - 25 * DAY));
    for (const o of [stuck, returning, recent, older]) await put(id, rev(o));
    // imported two days ago by a backfill that has not finished (one page per run, newest first)
    await runBackfill(id, at(NOW.getTime() - 2 * DAY), { pageSize: 1, budgetMs: 0 });
    await runBackfill(id, at(NOW.getTime() - 2 * DAY), { pageSize: 1, budgetMs: 0 });
    await runBackfill(id, at(NOW.getTime() - 2 * DAY), { pageSize: 1, budgetMs: 0 });
    expect(await orderIds(id)).toEqual(["8601", "8602", "8603"]);
    expect((await intervals(id, "backfill")).some((x) => x.state !== "done")).toBe(true);
    // the matcher (Task 9) found one order's ad unknown, saw no delivery for another placed three days ago (still inside
    // Meta's 7-day re-fetch window), and cannot ever confirm delivery for a third (T9-R6: that one is never retried)
    const orderOf = async (ext: string) => (await db()<{ id: string }[]>`select id from pos_orders where connection_id = ${id} and order_external_id = ${ext}`)[0];
    const [o1, o2, o3] = [await orderOf("8601"), await orderOf("8602"), await orderOf("8603")];
    await sys((tx) => tx`insert into pos_order_matches (order_id, brand_id, level, state, reason, rule_version) values
      (${o3.id}, ${brand}, 'none', 'unknown_ad', 'not_in_mirror', 1),
      (${o2.id}, ${brand}, 'none', 'conflict', 'ad_not_delivering', 1),
      (${o1.id}, ${brand}, 'none', 'unknown_ad', 'delivery_unknown', 1)`);
    const r = await runReconcile(id, NOW);
    expect(r).toMatchObject({ pending: 0, more: false });
    expect((await sys((tx) => dirtyBatch(tx, id, 10))).map((b) => b.orderExternalId).sort()).toEqual(["8601", "8602"]);
    const slot = "2026-12-10T04:00:00.000Z";
    expect(await jobsLike(`attr_rematch:${o3.id}:retry:%`)).toMatchObject([{ idempotency_key: `attr_rematch:${o3.id}:retry:${slot}` }]);
    expect(await jobsLike(`attr_rematch:${o2.id}:retry:%`)).toMatchObject([{ idempotency_key: `attr_rematch:${o2.id}:retry:${slot}` }]);
    expect(await jobsLike(`attr_rematch:${o1.id}:retry:%`)).toEqual([]);
    expect(await jobsLike(`attr_snapshot:${brand}:%`)).toMatchObject([{ idempotency_key: `attr_snapshot:${brand}:${slot}` }]);
    expect(await jobsLike(`pos_drain:${id}:%`)).toMatchObject([{ status: "queued" }]);
    expect(await jobsLike(`pos_backfill:${id}:%`)).toMatchObject([{ idempotency_key: `pos_backfill:${id}:resume:${slot}` }]);
    // a second reconcile the same day does not ask for the same re-read again
    await sys((tx) => tx`update pos_order_refresh set applied_seq = requested_seq where connection_id = ${id}`);
    await runReconcile(id, at(NOW.getTime() + H));
    expect(await sys((tx) => dirtyBatch(tx, id, 10))).toEqual([]);
  });

  it("M16 a POS job's error reaches jobs.last_error and the worker log without any value from the failure", async () => {
    await fresh();
    // every POS kind runs through the cleaner, in the worker's own registry
    for (const kind of POS_KINDS) {
      expect(HANDLERS[kind]).toBe(POS_HANDLERS[kind]);
      expect((POS_HANDLERS[kind] as { cleansErrors?: boolean }).cleansErrors).toBe(true);
    }
    // a driver error that quotes a value from the failure, thrown inside a POS job run by the worker loop
    const marker = "MARKER_NAME 0917";
    const driver = () => Object.assign(new Error(`invalid input syntax for type uuid: "${marker}"`), { code: "22P02" });
    const real = HANDLERS.pos_reconcile;
    HANDLERS.pos_reconcile = cleanPosJobErrors("pos_reconcile", async () => { throw driver(); });
    await sys((tx) => enqueue(tx, { kind: "pos_reconcile", lane: posLane("00000000-0000-0000-0000-000000000000"), brandId: brand, tenantId: ids.tenantId,
      payload: { connectionId: "00000000-0000-0000-0000-000000000000" }, idempotencyKey: "t75:m16" }));
    const logged: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...x) => { logged.push(x.map(String).join(" ")); }));
    const silent = process.env.LOG_SILENT;
    delete process.env.LOG_SILENT;
    try {
      await drain(undefined, 5, ["pos_reconcile"]);
    } finally {
      HANDLERS.pos_reconcile = real;
      for (const sp of spies) sp.mockRestore();
      if (silent !== undefined) process.env.LOG_SILENT = silent;
    }
    const [j] = await jobsLike("t75:m16");
    expect(j.last_error).toBe("pos_reconcile could not finish (22P02)");
    expect(logged.join("\n")).toContain("pos_reconcile could not finish (22P02)");
    expect(`${j.last_error}\n${logged.join("\n")}`).not.toMatch(/MARKER|0917/);
    // an error without a database code: the plain word "error"
    await expect(cleanPosJobErrors("pos_drain", async () => { throw new TypeError(`cannot read ${marker}`); })({} as never)).rejects.toThrow(/^pos_drain could not finish \(error\)$/);
    // our own errors keep their words and their class
    const keep = [new NonRetryableError(POS_STATUS_TEXT.key_refused), new PosApiError({ status: 429, endpoint: "GET /shops/{shop}/orders", kind: "rate" }), new LaneDeferred("pos:x", 1, "wait")];
    for (const err of keep) await expect(cleanPosJobErrors("pos_reconcile", async () => { throw err; })({} as never)).rejects.toBe(err);
  });

  it("I6 orders left without a match while the switch was off are queued again at the next slot", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 2 * H), contract: PROVEN });
    for (const o of [simple("8611", at(NOW.getTime() - H)), simple("8612", at(NOW.getTime() - H))]) await put(id, rev(o));
    await runReconcile(id, NOW);
    // the switch goes off while their re-matches wait: the jobs succeed as "off" and leave no decision
    const owner = { id: ids.users.owner, role: "owner" as const };
    await sys((tx) => setAttributionEnabled(tx, brand, false, owner));
    await drain(undefined, 50, ["attr_rematch"]);
    const matched = async () => (await db()<{ n: number }[]>`select count(*)::int as n from pos_order_matches m join pos_orders o on o.id = m.order_id
      where o.connection_id = ${id} and m.is_current`)[0].n;
    expect(await matched()).toBe(0);
    // on again: the next slot's reconcile queues every sale order with no current decision, keyed by the slot
    await sys((tx) => setAttributionEnabled(tx, brand, true, owner));
    const next = at(NOW.getTime() + 6 * H);
    const slot = "2026-12-10T10:00:00.000Z";
    await runReconcile(id, next);
    const orders = await db()<{ id: string }[]>`select id from pos_orders where connection_id = ${id} order by id`;
    for (const o of orders) expect(await jobsLike(`attr_rematch:${o.id}:retry:${slot}`)).toMatchObject([{ status: "queued" }]);
    await drain(undefined, 50, ["attr_rematch"]);
    expect(await matched()).toBe(2);
    // decided: the slot after queues nothing more for them
    await runReconcile(id, at(next.getTime() + 6 * H));
    for (const o of orders) expect(await jobsLike(`attr_rematch:${o.id}:retry:2026-12-10T16:00:00.000Z`)).toEqual([]);
  });

  it("M2 an ad not in Ads Pilot yet is re-matched for 30 days after the order was placed, then left as it is", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 2 * H), contract: PROVEN });
    const young = simple("8621", at(NOW.getTime() - 29 * DAY), at(NOW.getTime() - H));
    const old = simple("8622", at(NOW.getTime() - 31 * DAY), at(NOW.getTime() - H));
    for (const o of [young, old]) await put(id, rev(o));
    await runReconcile(id, NOW);
    const orderOf = async (ext: string) => (await db()<{ id: string }[]>`select id from pos_orders where connection_id = ${id} and order_external_id = ${ext}`)[0].id;
    const [y, o] = [await orderOf("8621"), await orderOf("8622")];
    await sys((tx) => tx`update pos_order_matches set is_current = false where order_id = any(${[y, o]}::uuid[])`);
    await sys((tx) => tx`insert into pos_order_matches (order_id, brand_id, level, state, reason, rule_version) values
      (${y}, ${brand}, 'none', 'unknown_ad', 'not_in_mirror', 1), (${o}, ${brand}, 'none', 'unknown_ad', 'not_in_mirror', 1)`);
    const next = at(NOW.getTime() + 6 * H);
    await runReconcile(id, next);
    const slot = "2026-12-10T10:00:00.000Z";
    expect(await jobsLike(`attr_rematch:${y}:retry:${slot}`)).toHaveLength(1);
    expect(await jobsLike(`attr_rematch:${o}:retry:${slot}`)).toEqual([]);
    // it keeps its words: "Not in Ads Pilot yet"
    expect((await db()<{ reason: string }[]>`select reason from pos_order_matches where order_id = ${o} and is_current`)[0].reason).toBe("not_in_mirror");
  });

  it("one count check per reconcile, of the last closed Manila day, once", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: at(NOW.getTime() - 36 * H), contract: PROVEN });
    // NOW is noon in Manila on Dec 10: the last closed Manila day is Dec 9 (16:00 UTC Dec 8 to 16:00 UTC Dec 9)
    const dayStart = new Date("2026-12-08T16:00:00Z");
    for (const h of [2, 10, 20]) await put(id, rev(simple(`87${h}`, at(dayStart.getTime() + h * H))));
    const lists = recordLists();
    await runReconcile(id, NOW);
    const checks = lists.filter((q) => q.pageSize === 1);
    expect(checks).toMatchObject([{ basis: "inserted_at", from: dayStart, page: 1 }]);
    expect(await intervals(id, "count_check")).toMatchObject([{ state: "done", total_entries: 3, range_start: dayStart, range_end: new Date("2026-12-09T16:00:00Z") }]);
    lists.length = 0;
    await runReconcile(id, at(NOW.getTime() + H));
    expect(lists.filter((q) => q.pageSize === 1)).toEqual([]);
    // a day the ledger does not match is left failed, and not read again: the shop dropped an order the ledger holds
    await put(id, rev(simple("8799", at(dayStart.getTime() + 41 * H))));
    await runReconcile(id, at(NOW.getTime() + 11 * H));
    expect(await orderIds(id)).toContain("8799");
    await db()`delete from pos_sim_state where connection_id = ${id} and kind = 'order' and key = '8799'`;
    await runReconcile(id, at(NOW.getTime() + 24 * H));
    const rows = await intervals(id, "count_check");
    expect(rows.map((x) => [x.state, x.total_entries])).toEqual([["done", 3], ["failed", 0]]);
    lists.length = 0;
    await runReconcile(id, at(NOW.getTime() + 25 * H));
    expect(lists.filter((q) => q.pageSize === 1)).toEqual([]);
  });
});

describe("sales attribution: recovery equals one clean sync", () => {
  const C = at(NOW.getTime() - 72 * H);
  const T1 = at(C.getTime() + H), T2 = at(C.getTime() + 26 * H), T3 = at(C.getTime() + 50 * H);
  const h = (n: number) => at(C.getTime() + n * H);
  /** Shop S: 16 orders placed before the cutoff C, 4 after; 15 changes after C. */
  function shopS(): Timeline[] {
    const out: Timeline[] = [];
    for (let i = 1; i <= 16; i++) {
      const placed = at(C.getTime() - i * DAY - i * H);
      const base: Array<[number, Date]> = [[0, placed], [1, at(placed.getTime() + 2 * H)], [2, at(placed.getTime() + 10 * H)]];
      const id = `90${String(i).padStart(2, "0")}`;
      if (i <= 5) out.push({ id, placed, events: [...base, [3, h(5 * i)], [16, h(5 * i + 20)]] });
      else if (i === 6) out.push({ id, placed, events: [[0, placed], [6, h(30)]] });
      else if (i === 7) out.push({ id, placed, events: [...base, [3, at(placed.getTime() + 20 * H)], [16, at(placed.getTime() + 30 * H)]], refunds: [{ id: "rf7", amount: 300, at: h(40) }] });
      else if (i === 8) out.push({ id, placed, events: [...base, [4, h(50)]] });
      else if (i === 9) out.push({ id, placed, events: [...base, [3, h(60)]] });
      else out.push({ id, placed, events: [...base, [3, at(placed.getTime() + 20 * H)], [16, at(placed.getTime() + 30 * H)]] });
    }
    for (let i = 17; i <= 20; i++) {
      const placed = h(14 * (i - 16));
      out.push({ id: `90${i}`, placed, events: i === 17 ? [[0, placed], [1, at(placed.getTime() + 5 * H)]] : [[0, placed]] });
    }
    return out;
  }
  const changesAfter = (s: Timeline[]) =>
    s.reduce((n, o) => n + o.events.filter(([, d], i) => i > 0 && d.getTime() > C.getTime()).length + (o.refunds ?? []).filter((r) => r.at.getTime() > C.getTime()).length, 0);
  const showAt = async (cid: string, s: Timeline[], t: Date) => {
    for (const o of s) if (o.placed.getTime() <= t.getTime()) await put(cid, rev(o, t));
  };
  const hint = (cid: string, orderId: string, t: Date) => sys((tx) => markDirty(tx, { id: cid, brandId: brand }, orderId, "hint", t));

  /** Path 1: the final shop, one backfill and one reconcile, no faults. */
  async function cleanSync(): Promise<string> {
    await fresh();
    const { id } = await shop({ watermarkAt: C });
    await showAt(id, shopS(), NOW);
    expect(await runBackfill(id, NOW)).toMatchObject({ more: false });
    expect(await runReconcile(id, NOW)).toMatchObject({ windows: 4, pending: 0, more: false });
    expect((await orderIds(id)).length).toBe(20);
    return id;
  }

  it("A3.7 recovery equals one clean sync", async () => {
    const s = shopS();
    expect(s.length).toBe(20);
    expect(changesAfter(s)).toBe(15);
    const clean = await state(await cleanSync());

    // path 2, a fresh database and the same shop
    await fresh();
    const { id } = await shop({ watermarkAt: C });
    await showAt(id, s, T1);
    // the backfill crashes mid-way (a server error on page 2), then meets a rate limit, then finishes from where it stopped
    await fault(id, { type: "server_error", times: 1, atPage: 2 });
    await expect(runBackfill(id, T1, { pageSize: 4 })).rejects.toMatchObject({ kind: "server" });
    await fault(id, { type: "rate_limit", times: 1, retryAfterS: 1 });
    await expect(runBackfill(id, T1, { pageSize: 4 })).rejects.toMatchObject({ kind: "rate" });
    expect(await runBackfill(id, T1, { pageSize: 4 })).toMatchObject({ intervals: 1, more: false });
    // a day later: duplicate hints for some changes, none for others (missed notifications), no reconcile for three days
    await showAt(id, s, T2);
    for (const o of ["9001", "9002", "9003"]) {
      await hint(id, o, T2);
      await hint(id, o, T2);
    }
    expect(await runDrain(id, T2)).toMatchObject({ read: 3, more: false });
    // two days later: hints out of order, and one read that returns an older revision than the ledger holds
    await showAt(id, s, T3);
    for (const o of ["9007", "9006", "9005", "9004"]) await hint(id, o, T3);
    expect(await runDrain(id, T3)).toMatchObject({ read: 4 });
    const stale = rev(s[0], T1);
    const real = SimPosAdapter.prototype.getOrder;
    vi.spyOn(SimPosAdapter.prototype, "getOrder").mockImplementation(async function (this: SimPosAdapter, orderId: string) {
      return orderId === "9001" ? (JSON.parse(JSON.stringify(stale)) as RawOrder) : real.call(this, orderId);
    });
    await hint(id, "9001", T3);
    await hint(id, "9009", T3);
    expect(await runDrain(id, T3)).toMatchObject({ read: 2 });
    vi.restoreAllMocks();
    // the older revision changed nothing: 9001 still holds what it had at T3
    expect((await db()<{ stage: string; source_updated_at: Date }[]>`select stage, source_updated_at from pos_orders where connection_id = ${id} and order_external_id = '9001'`)[0])
      .toEqual({ stage: "collected", source_updated_at: h(25) });
    // the Mac comes back: a rate limit, then one reconcile reads the three days in 24-hour windows
    await showAt(id, s, NOW);
    await fault(id, { type: "rate_limit", times: 1, retryAfterS: 1 });
    await expect(runReconcile(id, NOW)).rejects.toMatchObject({ kind: "rate" });
    expect(await runReconcile(id, NOW)).toMatchObject({ windows: 4, pending: 0, more: false, watermark: NOW.toISOString() });
    await hint(id, "9017", NOW);
    await hint(id, "9017", NOW);
    await runDrain(id, NOW);
    expect(await sys((tx) => dirtyBatch(tx, id, 10))).toEqual([]);
    expect(await state(id)).toBe(clean);
  });

  it("A6.4 a second import changes nothing", async () => {
    const id = await cleanSync();
    const before = await state(id);
    const ledgerRematches = async () =>
      (await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'attr_rematch' and idempotency_key not like 'attr_rematch:%:retry:%'`)[0].n;
    const rematches = await ledgerRematches();
    expect(rematches).toBeGreaterThan(0);
    await sys((tx) => tx`update pos_sync_intervals set state = 'pending', next_page = 1, total_entries = null where connection_id = ${id} and kind = 'backfill'`);
    expect(await runBackfill(id, NOW)).toMatchObject({ intervals: 1, orders: 16, more: false });
    await runReconcile(id, at(NOW.getTime() + H));
    for (const o of await orderIds(id)) await sys((tx) => markDirty(tx, { id, brandId: brand }, o, "hint", NOW));
    expect(await runDrain(id, NOW)).toMatchObject({ read: 20, more: false });
    expect(await state(id)).toBe(before);
    expect(await ledgerRematches()).toBe(rematches);
  });

  it("a detail 404 for an order the ledger never held forgets its refresh request, and keeps one hinted again during the read", async () => {
    await fresh();
    const { id } = await shop({ watermarkAt: NOW, contract: PROVEN });
    const refresh = () => db()<{ order_external_id: string; requested_seq: bigint; applied_seq: bigint }[]>`
      select order_external_id, requested_seq, applied_seq from pos_order_refresh where connection_id = ${id} order by order_external_id`;
    await put(id, rev(simple("8401", at(NOW.getTime() - 3 * H))));
    // a made-up id (a leaked webhook secret) and a real order, both hinted
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8499", "hint", NOW));
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8401", "hint", NOW));
    expect(await runDrain(id, NOW)).toEqual({ read: 2, more: false });
    expect(await orderIds(id)).toEqual(["8401"]);
    // the unknown id leaves nothing behind; the held order keeps its (applied) row
    expect(await refresh()).toEqual([{ order_external_id: "8401", requested_seq: 1n, applied_seq: 1n }]);
    // a held order that the shop now answers 404 for is removed, and keeps its row
    await fault(id, { type: "detail_404", orderId: "8401" });
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8401", "hint", NOW));
    expect(await runDrain(id, NOW)).toEqual({ read: 1, more: false });
    expect(await refresh()).toEqual([{ order_external_id: "8401", requested_seq: 2n, applied_seq: 2n }]);
    // an unknown id hinted again while its read is in flight stays dirty and is read again
    const real = SimPosAdapter.prototype.getOrder;
    let rehint = 1;
    vi.spyOn(SimPosAdapter.prototype, "getOrder").mockImplementation(async function (this: SimPosAdapter, orderId: string) {
      const raw = await real.call(this, orderId);
      if (orderId === "8498" && rehint-- > 0) await sys((tx) => markDirty(tx, { id, brandId: brand }, orderId, "hint", NOW));
      return raw;
    });
    await sys((tx) => markDirty(tx, { id, brandId: brand }, "8498", "hint", NOW));
    expect(await runDrain(id, NOW, { limit: 1 })).toEqual({ read: 1, more: true });
    expect((await refresh()).find((r) => r.order_external_id === "8498")).toEqual({ order_external_id: "8498", requested_seq: 2n, applied_seq: 0n });
    expect(await runDrain(id, NOW)).toEqual({ read: 1, more: false });
    expect((await refresh()).map((r) => r.order_external_id)).toEqual(["8401"]);
  });
});
