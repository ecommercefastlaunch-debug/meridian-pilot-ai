import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { AD_A, SHOP_A, SHOP_B, enableAttribution, seedPosConnection, without0019 } from "./pos-helpers";
import type { DemoIds } from "@/demo/seed";
import { stableStringify } from "@/lib/crypto";
import { SimShop } from "@/pos/sim";
import { dirtyBatch, markDirty } from "@/pos/ledger";
import type { Tx } from "@/lib/db";
import { enqueueDrain } from "@/pos/keys";
import { setAttributionEnabled } from "@/attribution/settings";
import { handleCrmImport, InboundError, signCrmPayload } from "@/server/inbound";
import { POS_HINT_BACKLOG_MAX, POS_HOOK_MAX_BYTES, handlePosWebhook, receivePosHint } from "@/server/pos-inbound";
import { POST } from "@/app/api/pos/pancake/[hookId]/route";

/**
 * Task 8 of the sales attribution plan: the Pancake POS webhook receiver. A delivery is a hint only: it is authenticated by the
 * connection's own secret header, reduced to "order X changed" and queued; the drain reads the order from the (simulated) shop.
 * Nothing reaches Pancake. Every id and marker here is obviously fake; payload shapes are UNVERIFIED guesses at Pancake's.
 */
const ACCT = "act_demo_ph";
const NOW = new Date("2026-12-10T04:00:00Z");
const PROVEN = { listDetailAgree: true, idField: "id", prepaidVerified: true };
const DETAIL = "GET /shops/{shop}/orders/{order}";
const MARKERS = ["MARKER_NAME", "MARKER_PHONE", "MARKER_ADDRESS", "MARKER_NOTE"];

let ids: DemoIds;
let brand: string;
type Conn = { id: string; hookId: string; hookSecret: string };
let c: Conn;

async function fresh(): Promise<void> {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  await enableAttribution(brand, ids.users.owner);
  c = await seedPosConnection(brand, { accounts: [ACCT], shopId: SHOP_A, watermarkAt: NOW, contract: PROVEN });
}

const jobs = (kind?: string) => db()<{ kind: string; idempotency_key: string; payload: Record<string, unknown> }[]>`
  select kind, idempotency_key, payload from jobs where (${kind ?? null}::text is null or kind = ${kind ?? null}) and (kind like 'pos_%' or kind like 'attr_%')
  order by kind, idempotency_key`;
const deliveries = () => db()<{ delivery_key: string; object_type: string | null }[]>`select delivery_key, object_type from webhook_deliveries order by delivery_key`;
const connRow = async (id = c.id) =>
  (await db()<{ hints_without_id: number; hints_wrong_shop: number; last_hint_at: Date | null }[]>`
    select hints_without_id, hints_wrong_shop, last_hint_at from pos_connections where id = ${id}`)[0];
const refreshRows = () => db()<{ order_external_id: string; requested_seq: bigint; applied_seq: bigint }[]>`
  select order_external_id, requested_seq, applied_seq from pos_order_refresh order by order_external_id`;
const detailCalls = async (cid = c.id) =>
  (await db()<{ n: number }[]>`select count(*)::int as n from pos_calls where connection_id = ${cid} and endpoint = ${DETAIL}`)[0].n;
/** Every way the receiver can refuse, as the caller sees it. */
async function refusal(p: Promise<unknown>): Promise<{ status: number; message: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof InboundError) return { status: e.status, message: e.message };
    throw e;
  }
  throw new Error("expected a refusal");
}
/** Everything a refusal could have written: deliveries, refresh rows, jobs and the connection's counters and hint time. */
async function footprint(cid = c.id): Promise<string> {
  return stableStringify({ d: await deliveries(), r: (await refreshRows()).length, j: await jobs(), c: await connRow(cid) });
}

/** Console output while `fn` runs, with logging switched on. */
async function captureLogs(fn: () => Promise<unknown>): Promise<string> {
  const silent = process.env.LOG_SILENT;
  delete process.env.LOG_SILENT;
  const out: string[] = [];
  const a = vi.spyOn(console, "log").mockImplementation((...x) => { out.push(x.map(String).join(" ")); });
  const b = vi.spyOn(console, "error").mockImplementation((...x) => { out.push(x.map(String).join(" ")); });
  const w = vi.spyOn(console, "warn").mockImplementation((...x) => { out.push(x.map(String).join(" ")); });
  try {
    await fn();
  } finally {
    a.mockRestore();
    b.mockRestore();
    w.mockRestore();
    if (silent !== undefined) process.env.LOG_SILENT = silent;
  }
  return out.join("\n");
}

/** A request to the route as Pancake would send it. */
function req(hookId: string, body: BodyInit | null, headers: Record<string, string> = {}, init: RequestInit = {}): [Request, { params: Promise<{ hookId: string }> }] {
  return [
    new Request(`http://localhost:3200/api/pos/pancake/${hookId}`, { method: "POST", body, headers: { "content-type": "application/json", ...headers }, ...init }),
    { params: Promise.resolve({ hookId }) },
  ];
}

/** A prepaid order refunded in full: retained 0. Pancake-shaped (UNVERIFIED), every value synthetic. */
const refunded = (id: string) => ({
  id, display_id: `D${id}`, shop_id: SHOP_A, status: 3, status_history: [{ status: 3, updated_at: "2026-12-03T03:00:00" }],
  inserted_at: "2026-12-01T02:00:00", updated_at: "2026-12-06T03:00:00", is_removed: false, order_currency: "PHP",
  total_price: 1299, total_discount: 0, shipping_fee: 0, prepaid: 1299, ad_id: AD_A, p_utm_content: AD_A,
  refunds: [{ id: "r1", amount: 1299, inserted_at: "2026-12-06T03:00:00" }],
});

beforeEach(fresh);

afterEach(async () => {
  vi.restoreAllMocks();
  // R1/R7: nothing the receiver queues is due later than now
  const [r] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where (kind like 'pos_%' or kind like 'attr_%')
    and error_class is null and attempts = 0 and run_after > created_at + interval '1 second'`;
  expect(r.n).toBe(0);
});

describe("sales attribution: the Pancake webhook receiver", () => {
  it("exports the body cap the plan names", () => {
    expect(POS_HOOK_MAX_BYTES).toBe(256 * 1024);
  });

  it("A3.1 a duplicate delivery queues one read", async () => {
    const body = JSON.stringify({ id: "9001", shop_id: SHOP_A, updated_at: "2026-12-03T01:00:00" });
    expect(await handlePosWebhook(c.hookId, body, c.hookSecret, NOW)).toEqual({ status: 200, outcome: "queued" });
    expect(await handlePosWebhook(c.hookId, body, c.hookSecret, NOW)).toEqual({ status: 200, outcome: "duplicate" });
    expect(await db()`select requested_seq, applied_seq from pos_order_refresh where order_external_id = '9001'`).toEqual([{ requested_seq: 1n, applied_seq: 0n }]);
    expect(Number((await db()`select count(*)::int n from jobs where kind = 'pos_drain'`)[0].n)).toBe(1);
    // the drain (minute bucket) and the current slot's reconcile, once each; one delivery row, typed as a POS order
    expect((await jobs()).map((j) => [j.kind, j.idempotency_key, j.payload])).toEqual([
      ["pos_drain", `pos_drain:${c.id}:2026-12-10T04:00:00.000Z`, { connectionId: c.id }],
      ["pos_reconcile", `pos_reconcile:${c.id}:2026-12-10T04:00:00.000Z`, { connectionId: c.id }],
    ]);
    expect((await deliveries()).map((d) => d.object_type)).toEqual(["pos_order"]);
    expect((await connRow()).last_hint_at).toEqual(NOW);
  });

  it("A3.2 an older hint after a refund changes nothing", async () => {
    await sys((tx) => SimShop.put(tx, c.id, refunded("9002")));
    // the ledger already holds the refunded order, read from the shop
    const EARLIER = new Date(NOW.getTime() - 3_600_000);
    await sys(async (tx) => {
      await markDirty(tx, { id: c.id, brandId: brand }, "9002", "hint", EARLIER);
      await enqueueDrain(tx, { id: c.id, brandId: brand, tenantId: ids.tenantId }, EARLIER);
    });
    await drain(undefined, 50, ["pos_drain"]);
    const order = () => db()<{ id: string; stage: string; retained_minor: bigint | null; refunded_minor: bigint | null }[]>`
      select id, stage, retained_minor, refunded_minor from pos_orders where connection_id = ${c.id} and order_external_id = '9002'`;
    const adjustments = () => db()`select a.event_key, a.kind, a.amount_minor, a.occurred_at from pos_order_adjustments a join pos_orders o on o.id = a.order_id
      where o.connection_id = ${c.id} and o.order_external_id = '9002' order by a.event_key`;
    const [before] = await order();
    expect(before.retained_minor).toBe(0n);
    const adjBefore = await adjustments();
    expect(adjBefore.length).toBeGreaterThan(0);
    const readsBefore = await detailCalls();

    // an older delivery claims the order is collected at full value
    const stale = JSON.stringify({ id: "9002", shop_id: SHOP_A, status: 16, updated_at: "2026-12-03T03:00:00", total_price: 1299, cod: 1299 });
    expect((await handlePosWebhook(c.hookId, stale, c.hookSecret, NOW)).outcome).toBe("queued");
    await drain(undefined, 50, ["pos_drain"]);

    // the drain read the shop (one more detail read), not the hint
    expect(await detailCalls()).toBe(readsBefore + 1);
    const [after] = await order();
    expect(after).toEqual(before);
    expect(after.retained_minor).toBe(0n);
    expect(await adjustments()).toEqual(adjBefore);
  });

  it("a repeat with a different body bumps the sequence and still reads once", async () => {
    await sys((tx) => SimShop.put(tx, c.id, refunded("9003")));
    const a = JSON.stringify({ id: "9003", shop_id: SHOP_A, updated_at: "2026-12-03T01:00:00" });
    const b = JSON.stringify({ id: "9003", shop_id: SHOP_A, updated_at: "2026-12-03T02:00:00" });
    expect((await handlePosWebhook(c.hookId, a, c.hookSecret, NOW)).outcome).toBe("queued");
    expect((await handlePosWebhook(c.hookId, b, c.hookSecret, NOW)).outcome).toBe("queued");
    expect(await db()`select requested_seq, applied_seq from pos_order_refresh where order_external_id = '9003'`).toEqual([{ requested_seq: 2n, applied_seq: 0n }]);
    expect((await jobs("pos_drain")).length).toBe(1);
    expect((await deliveries()).length).toBe(2);
    await drain(undefined, 50, ["pos_drain"]);
    expect(await detailCalls()).toBe(1);
    expect(await db()`select requested_seq, applied_seq from pos_order_refresh where order_external_id = '9003'`).toEqual([{ requested_seq: 2n, applied_seq: 2n }]);
  });

  it("a wrong or missing secret is refused like an unknown hook, records nothing and logs nothing of the body", async () => {
    const body = JSON.stringify({ id: "9004", shop_id: SHOP_A, bill_full_name: "MARKER_NAME", note: "MARKER_NOTE" });
    const before = await footprint();
    let seen: Array<{ status: number; message: string }> = [];
    const logs = await captureLogs(async () => {
      seen = [
        await refusal(handlePosWebhook(c.hookId, body, "not-the-secret", NOW)),
        await refusal(handlePosWebhook(c.hookId, body, null, NOW)),
        await refusal(handlePosWebhook(c.hookId, body, "", NOW)),
        // the right secret with a character changed, and the stored hash itself presented as the secret
        await refusal(handlePosWebhook(c.hookId, body, `${c.hookSecret.slice(0, -1)}${c.hookSecret.endsWith("A") ? "B" : "A"}`, NOW)),
        await refusal(handlePosWebhook(c.hookId, body, (await db()<{ h: string }[]>`select hook_secret_sha256 as h from pos_connections where id = ${c.id}`)[0].h, NOW)),
      ];
      // through the route too: the response carries the status and nothing else
      const res = await POST(...req(c.hookId, body, { "x-ads-pilot-secret": "not-the-secret" }));
      expect(res.status).toBe(404);
      const text = await res.text();
      expect(text).toBe(JSON.stringify({ error: "Not found" }));
    });
    expect(seen).toEqual(Array(5).fill({ status: 404, message: "Not found" }));
    for (const m of ["MARKER_NAME", "MARKER_NOTE", "9004", c.hookSecret, "not-the-secret"]) expect(logs).not.toContain(m);
    expect(await footprint()).toBe(before);
    expect(await deliveries()).toEqual([]);
  });

  it("an unknown hook, a disconnected shop or an archived brand are refused alike; a paused shop or a switched-off brand answers an authentic delivery 200 and keeps nothing (I9)", async () => {
    const body = JSON.stringify({ id: "9005", shop_id: SHOP_A });
    const unknown = await refusal(handlePosWebhook("hk_unknown_hook_id_000000000000", body, c.hookSecret, NOW));
    const tooLong = await refusal(handlePosWebhook("x".repeat(5000), body, c.hookSecret, NOW));
    const wrong = await refusal(handlePosWebhook(c.hookId, body, "not-the-secret", NOW));
    const before = await footprint();

    await sys((tx) => tx`update pos_connections set status = 'disconnected' where id = ${c.id}`);
    const disconnected = await refusal(handlePosWebhook(c.hookId, body, c.hookSecret, NOW));
    await sys((tx) => tx`update pos_connections set status = 'paused' where id = ${c.id}`);
    // I9: Pancake stops delivering after enough refusals, so an AUTHENTIC delivery to a paused shop or a brand switched off is
    // answered 200 and dropped: nothing stored, nothing queued. The wrong secret above still gets the plain 404.
    const paused = await handlePosWebhook(c.hookId, body, c.hookSecret, NOW);
    const pausedWrong = await refusal(handlePosWebhook(c.hookId, body, "not-the-secret", NOW));
    await sys((tx) => tx`update pos_connections set status = 'active' where id = ${c.id}`);

    await sys((tx) => setAttributionEnabled(tx, brand, false, { id: ids.users.owner, role: "owner" }));
    const off = await handlePosWebhook(c.hookId, body, c.hookSecret, NOW);
    const offWrong = await refusal(handlePosWebhook(c.hookId, body, "", NOW));
    // a brand with no settings row at all is off too
    await sys((tx) => tx`delete from attribution_settings where brand_id = ${brand}`);
    const noRow = await handlePosWebhook(c.hookId, body, c.hookSecret, NOW);
    await enableAttribution(brand, ids.users.owner);
    for (const r of [paused, off, noRow]) expect(r).toEqual({ status: 200, outcome: "dropped" });

    await sys((tx) => tx`update brands set status = 'archived' where id = ${brand}`);
    const archived = await refusal(handlePosWebhook(c.hookId, body, c.hookSecret, NOW));
    await sys((tx) => tx`update brands set status = 'active' where id = ${brand}`);

    for (const r of [unknown, tooLong, wrong, disconnected, pausedWrong, offWrong, archived]) expect(r).toEqual({ status: 404, message: "Not found" });
    expect(await footprint()).toBe(before);
    expect(await jobs()).toEqual([]);
    expect(await refreshRows()).toEqual([]);

    // the same connection, live again, accepts the same delivery
    expect((await handlePosWebhook(c.hookId, body, c.hookSecret, NOW)).outcome).toBe("queued");
  });

  it("M3 a hint without an update time is never dropped as a duplicate: each one asks for a read", async () => {
    const body = JSON.stringify({ id: "9031", shop_id: SHOP_A });
    expect(await handlePosWebhook(c.hookId, body, c.hookSecret, NOW)).toEqual({ status: 200, outcome: "queued" });
    expect(await handlePosWebhook(c.hookId, body, c.hookSecret, new Date(NOW.getTime() + 60_000))).toEqual({ status: 200, outcome: "queued" });
    expect(await db()`select requested_seq from pos_order_refresh where order_external_id = '9031'`).toEqual([{ requested_seq: 2n }]);
    // with an update time the same body is still one delivery
    const timed = JSON.stringify({ id: "9032", shop_id: SHOP_A, updated_at: "2026-12-03T01:00:00" });
    await handlePosWebhook(c.hookId, timed, c.hookSecret, NOW);
    expect((await handlePosWebhook(c.hookId, timed, c.hookSecret, NOW)).outcome).toBe("duplicate");
  });

  it("another shop's hint is counted and queues nothing", async () => {
    for (const shop of [SHOP_B, 900002, { id: SHOP_A }]) {
      const r = await handlePosWebhook(c.hookId, JSON.stringify({ id: "9006", shop_id: shop }), c.hookSecret, NOW);
      expect(r).toEqual({ status: 202, outcome: "wrong_shop" });
    }
    const nested = await handlePosWebhook(c.hookId, JSON.stringify({ data: { id: "9006", shop_id: SHOP_B } }), c.hookSecret, NOW);
    expect(nested).toEqual({ status: 202, outcome: "wrong_shop" });
    expect((await connRow()).hints_wrong_shop).toBe(4);
    expect(await jobs()).toEqual([]);
    expect(await refreshRows()).toEqual([]);
    expect(await deliveries()).toEqual([]);
    // the shop's own id, as a number or a string, is this shop
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "9006", shop_id: Number(SHOP_A) }), c.hookSecret, NOW)).outcome).toBe("queued");
  });

  it("a payload with no order id falls back to a reconcile", async () => {
    const r = await handlePosWebhook(c.hookId, JSON.stringify({ event: "orders", shop_id: SHOP_A }), c.hookSecret, NOW);
    expect(r).toEqual({ status: 200, outcome: "no_order_id" });
    expect((await connRow()).hints_without_id).toBe(1);
    const queued = await jobs();
    expect(queued.map((j) => j.kind)).toEqual(["pos_reconcile"]);
    expect(queued[0].idempotency_key).toBe(`pos_reconcile:${c.id}:hint:2026-12-10T04:00:00.000Z`);
    expect(await refreshRows()).toEqual([]);
    // unparseable JSON, a non-object, an id that is not an id, and a number that JSON cannot keep exactly: all the same fallback
    for (const raw of ["{not json", "[1,2,3]", "\"9007\"", "", JSON.stringify({ id: "../9007" }), JSON.stringify({ id: { nested: 1 } }),
      JSON.stringify({ id: -5 }), JSON.stringify({ id: 1.5 }), JSON.stringify({ id: "x".repeat(65) }), '{"id": 1.00000000000000000001}']) {
      expect((await handlePosWebhook(c.hookId, raw, c.hookSecret, NOW)).outcome).toBe("no_order_id");
    }
    expect((await connRow()).hints_without_id).toBe(11);
    // one reconcile per five minutes, however many id-less hints arrive
    expect((await jobs()).length).toBe(1);
    expect(await refreshRows()).toEqual([]);
  });

  it("finds the order id only in the allowed places, and keeps a 17-digit id exactly", async () => {
    const big = "12345678901234567";
    expect((await handlePosWebhook(c.hookId, `{"id": ${big}, "shop_id": ${SHOP_A}}`, c.hookSecret, NOW)).outcome).toBe("queued");
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ data: { id: 9008 } }), c.hookSecret, NOW)).outcome).toBe("queued");
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ order: { id: "9009", shop_id: SHOP_A } }), c.hookSecret, NOW)).outcome).toBe("queued");
    // an id anywhere else is not an order id
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ order_id: "9010", payload: { id: "9011" } }), c.hookSecret, NOW)).outcome).toBe("no_order_id");
    expect((await refreshRows()).map((r) => r.order_external_id)).toEqual([big, "9008", "9009"]);
  });

  it("a shop being checked keeps the hint for the next read and queues nothing", async () => {
    await sys((tx) => tx`update pos_connections set status = 'checking' where id = ${c.id}`);
    expect(await handlePosWebhook(c.hookId, JSON.stringify({ id: "9012", shop_id: SHOP_A }), c.hookSecret, NOW)).toEqual({ status: 200, outcome: "queued" });
    expect(await handlePosWebhook(c.hookId, JSON.stringify({ shop_id: SHOP_A }), c.hookSecret, NOW)).toEqual({ status: 200, outcome: "no_order_id" });
    expect(await refreshRows()).toEqual([{ order_external_id: "9012", requested_seq: 1n, applied_seq: 0n }]);
    expect(await jobs()).toEqual([]);
    expect(await connRow()).toMatchObject({ hints_without_id: 1, last_hint_at: NOW });
  });

  it("a flood of hints for new orders stops marking orders and falls back to one reconcile", async () => {
    // the shop already has the most orders waiting for a read that hints may add
    await sys((tx) => tx`insert into pos_order_refresh (connection_id, order_external_id, brand_id, requested_seq, applied_seq, reason)
      select ${c.id}, 'f' || g, ${brand}, 1, 0, 'hint' from generate_series(1, ${POS_HINT_BACKLOG_MAX}) g`);
    for (let i = 0; i < 5; i++) expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: `95${i}` }), c.hookSecret, NOW)).outcome).toBe("queued");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_order_refresh where connection_id = ${c.id}`)[0].n).toBe(POS_HINT_BACKLOG_MAX);
    // an order already waiting is still bumped (no new row)
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "f1" }), c.hookSecret, NOW)).outcome).toBe("queued");
    expect(await db()`select requested_seq from pos_order_refresh where order_external_id = 'f1'`).toEqual([{ requested_seq: 2n }]);
    // the queue holds one drain, the slot reconcile and the hint reconcile: no more however many hints arrive
    expect((await jobs()).map((j) => j.idempotency_key)).toEqual([
      `pos_drain:${c.id}:2026-12-10T04:00:00.000Z`, `pos_reconcile:${c.id}:2026-12-10T04:00:00.000Z`, `pos_reconcile:${c.id}:hint:2026-12-10T04:00:00.000Z`,
    ]);
  });

  it("a body over 256 KB is refused before it is read", async () => {
    let pulled = false;
    const stream = new ReadableStream({ pull(ctl) { pulled = true; ctl.enqueue(new TextEncoder().encode("{}")); ctl.close(); } }, { highWaterMark: 0 });
    const res = await POST(...req(c.hookId, stream, { "content-length": "300000", "x-ads-pilot-secret": c.hookSecret }, { duplex: "half" } as RequestInit));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Payload too large" });
    expect(pulled).toBe(false);
    // a body that says nothing of its length (or less than it is) is cut off at the cap
    const big = JSON.stringify({ id: "9013", shop_id: SHOP_A, pad: "x".repeat(POS_HOOK_MAX_BYTES) });
    const chunked = new ReadableStream({ start(ctl) { const b = new TextEncoder().encode(big); for (let i = 0; i < b.length; i += 65536) ctl.enqueue(b.slice(i, i + 65536)); ctl.close(); } });
    const res2 = await POST(...req(c.hookId, chunked, { "x-ads-pilot-secret": c.hookSecret }, { duplex: "half" } as RequestInit));
    expect(res2.status).toBe(413);
    const res3 = await POST(...req(c.hookId, big, { "content-length": "10", "x-ads-pilot-secret": c.hookSecret }));
    expect(res3.status).toBe(413);
    // the handler itself refuses an oversized body, in bytes, even before it looks up the hook
    await expect(refusal(handlePosWebhook("hk_unknown_hook_id_000000000000", "é".repeat(POS_HOOK_MAX_BYTES / 2 + 1), c.hookSecret, NOW))).resolves.toEqual({ status: 413, message: "Payload too large" });
    expect(await refreshRows()).toEqual([]);
    expect(await jobs()).toEqual([]);
    // exactly at the cap is accepted
    const exact = JSON.stringify({ id: "9014", shop_id: SHOP_A, pad: "" });
    const padded = exact.replace('"pad":""', `"pad":"${"x".repeat(POS_HOOK_MAX_BYTES - Buffer.byteLength(exact))}"`);
    expect(Buffer.byteLength(padded)).toBe(POS_HOOK_MAX_BYTES);
    const ok = await POST(...req(c.hookId, padded, { "x-ads-pilot-secret": c.hookSecret }));
    expect(ok.status).toBe(200);
  });

  it("the route answers 200 with no detail, reads only its own header, and answers 202 for another shop", async () => {
    const body = JSON.stringify({ id: "9015", shop_id: SHOP_A });
    const ok = await POST(...req(c.hookId, body, { "X-Ads-Pilot-Secret": c.hookSecret }));
    expect([ok.status, await ok.json()]).toEqual([200, { ok: true }]);
    const other = await POST(...req(c.hookId, JSON.stringify({ id: "9015", shop_id: SHOP_B }), { "x-ads-pilot-secret": c.hookSecret }));
    expect([other.status, await other.json()]).toEqual([202, { ok: true }]);
    // the secret anywhere but its own header is no secret
    const elsewhere = await POST(...req(c.hookId, body, { authorization: `Bearer ${c.hookSecret}`, "x-mab-signature": c.hookSecret }));
    expect(elsewhere.status).toBe(404);
    expect(await refreshRows()).toEqual([{ order_external_id: "9015", requested_seq: 1n, applied_seq: 0n }]);
  });

  it("nothing from the payload is stored", async () => {
    const body = JSON.stringify({
      id: "9016", shop_id: SHOP_A, updated_at: "2026-12-03T01:00:00", bill_full_name: "MARKER_NAME", bill_phone_number: "MARKER_PHONE",
      shipping_address: { address: "MARKER_ADDRESS" }, note: "MARKER_NOTE", link: "https://shop.example/p?fbclid=MARKER_NOTE",
    });
    expect((await handlePosWebhook(c.hookId, body, c.hookSecret, NOW)).outcome).toBe("queued");
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ bill_full_name: "MARKER_NAME", shop_id: SHOP_A }), c.hookSecret, NOW)).outcome).toBe("no_order_id");
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "9017", shop_id: SHOP_B, bill_phone_number: "MARKER_PHONE" }), c.hookSecret, NOW)).outcome).toBe("wrong_shop");
    const text = JSON.stringify(await db()`
      select (select coalesce(json_agg(w), '[]') from webhook_deliveries w)::text as w,
        (select coalesce(json_agg(r), '[]') from pos_order_refresh r)::text as r,
        (select coalesce(json_agg(j.payload), '[]') from jobs j)::text as j,
        (select coalesce(json_agg(j.idempotency_key), '[]') from jobs j)::text as k,
        (select coalesce(json_agg(p), '[]') from pos_connections p)::text as p,
        (select coalesce(json_agg(a), '[]') from audit_log a)::text as a`);
    for (const m of MARKERS) expect(text).not.toContain(m);
    expect(text).not.toContain("shop.example");
    expect(text).not.toContain(c.hookSecret);
    // the delivery row is a key and a type, nothing more
    expect(await deliveries()).toEqual([{ delivery_key: expect.stringMatching(/^[0-9a-f]{64}$/), object_type: "pos_order" }]);
  });

  it("the CRM endpoint is untouched", async () => {
    const raw = JSON.stringify({ source: "paymongo", events: [{ external_id: "p77", event_type: "paid_enrollment", occurred_at: new Date().toISOString(), value: "1997.00", currency: "PHP" }] });
    const sig = signCrmPayload(raw, "test-crm-secret");
    expect(await refusal(handlePosWebhook(c.hookId, raw, sig, NOW))).toEqual({ status: 404, message: "Not found" });
    expect(await jobs()).toEqual([]);
    const r = await handleCrmImport(brand, raw, sig);
    expect(r.inserted).toBe(1);
    // the CRM import's own refusals are as before
    await expect(handleCrmImport(brand, raw, signCrmPayload(raw, "wrong"))).rejects.toThrow(/Bad signature/);
  });

  it("before migration 0019 (or after its rollback) every hook is not found", async () => {
    const body = JSON.stringify({ id: "9018", shop_id: SHOP_A });
    await without0019(async (tx) => {
      expect(await refusal(receivePosHint(tx, c.hookId, body, c.hookSecret, NOW))).toEqual({ status: 404, message: "Not found" });
    });
  });

  it("a database failure answers 500 with no detail and logs nothing of the delivery", async () => {
    const body = JSON.stringify({ id: "9019", shop_id: SHOP_A, bill_full_name: "MARKER_NAME" });
    // the refresh table refuses writes for this one transaction: the hint cannot be persisted, so the caller must retry
    await sys((tx) => tx`create or replace function pos77_refuse() returns trigger language plpgsql as $$ begin
      raise exception 'refused for MARKER_NOTE %', new.order_external_id; end $$`);
    await sys((tx) => tx`create trigger pos77_refuse before insert on pos_order_refresh for each row execute function pos77_refuse()`);
    try {
      let res: Response | null = null;
      const logs = await captureLogs(async () => {
        res = await POST(...req(c.hookId, body, { "x-ads-pilot-secret": c.hookSecret }));
      });
      expect(res!.status).toBe(500);
      expect(await res!.json()).toEqual({ error: "Internal error" });
      for (const m of ["MARKER_NAME", "MARKER_NOTE", "9019", c.hookSecret]) expect(logs).not.toContain(m);
      expect(logs).toContain("pos.webhook failed");
      // nothing half-done: the whole delivery rolled back
      expect(await deliveries()).toEqual([]);
      expect(await jobs()).toEqual([]);
    } finally {
      await sys((tx) => tx`drop trigger if exists pos77_refuse on pos_order_refresh`);
      await sys((tx) => tx`drop function if exists pos77_refuse()`);
    }
  });

  it("the dirty-order index serves the hint backlog check and the drain's batch, not the applied history", async () => {
    const [ix] = await db()<{ indexdef: string }[]>`select indexdef from pg_indexes where tablename = 'pos_order_refresh' and indexname = 'pos_order_refresh_dirty'`;
    expect(ix?.indexdef).toMatch(/\(connection_id, requested_at\) WHERE \(applied_seq < requested_seq\)/);
    // a long applied history and three orders waiting
    await sys((tx) => tx`insert into pos_order_refresh (connection_id, order_external_id, brand_id, requested_seq, applied_seq, reason)
      select ${c.id}, 'a' || g, ${brand}, 1, 1, 'hint' from generate_series(1, 20000) g`);
    for (const o of ["w1", "w2", "w3"]) await sys((tx) => markDirty(tx, { id: c.id, brandId: brand }, o, "hint", NOW));
    await db()`analyze pos_order_refresh`;
    const plan = async (q: (tx: Tx) => Promise<Record<string, string>[]>) => sys(async (tx) => {
      await tx`set local enable_seqscan = off`;
      return (await q(tx)).map((r) => r["QUERY PLAN"]).join("\n");
    });
    // the same statements as receivePosHint's backlog check and the ledger's dirtyBatch
    const backlog = await plan((tx) => tx`explain select count(*)::int as n from (select 1 from pos_order_refresh
      where connection_id = ${c.id} and applied_seq < requested_seq limit ${POS_HINT_BACKLOG_MAX}) x`);
    const batch = await plan((tx) => tx`explain select order_external_id, requested_seq from pos_order_refresh
      where connection_id = ${c.id} and applied_seq < requested_seq order by requested_at, order_external_id limit ${50}`);
    expect(backlog).toContain("pos_order_refresh_dirty");
    expect(batch).toContain("pos_order_refresh_dirty");
    expect((await sys((tx) => dirtyBatch(tx, c.id, 10))).map((b) => b.orderExternalId)).toEqual(["w1", "w2", "w3"]);
  });

  it("T8-R5 a hint after a drain finished in the same minute queues a new drain that reads the order", async () => {
    const T0 = new Date("2026-12-10T02:00:10Z"), T1 = new Date("2026-12-10T02:00:40Z"), T2 = new Date("2026-12-10T02:00:50Z");
    await sys((tx) => SimShop.put(tx, c.id, refunded("9101")));
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "9101", shop_id: SHOP_A }), c.hookSecret, T0)).outcome).toBe("queued");
    await drain(undefined, 50, ["pos_drain"]);
    expect(await db()`select status from jobs where kind = 'pos_drain'`).toEqual([{ status: "succeeded" }]);
    // the order changes again in the same minute
    await sys((tx) => SimShop.put(tx, c.id, refunded("9102")));
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "9102", shop_id: SHOP_A }), c.hookSecret, T1)).outcome).toBe("queued");
    const queued = await db()<{ idempotency_key: string; run_after: Date }[]>`select idempotency_key, run_after from jobs where kind = 'pos_drain' and status = 'queued'`;
    expect(queued).toHaveLength(1);
    expect(queued[0].idempotency_key).not.toBe(`pos_drain:${c.id}:2026-12-10T02:00:00.000Z`);
    // while it waits, more hints add no drain: one queued drain per shop
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "9103", shop_id: SHOP_A }), c.hookSecret, T2)).outcome).toBe("queued");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'pos_drain' and status = 'queued'`)[0].n).toBe(1);
    await drain(undefined, 50, ["pos_drain"]);
    expect((await db()<{ id: string }[]>`select order_external_id as id from pos_orders where connection_id = ${c.id} order by 1`).map((r) => r.id)).toEqual(["9101", "9102"]);
    expect(await sys((tx) => dirtyBatch(tx, c.id, 10))).toEqual([]);
    // a drain that is running (its lease alive) reads what is hinted during its run: no second one is queued
    await sys((tx) => tx`update jobs set status = 'running', locked_until = now() + interval '5 minutes', started_at = now()
      where id = (select id from jobs where kind = 'pos_drain' order by created_at desc limit 1)`);
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "9104", shop_id: SHOP_A }), c.hookSecret, T2)).outcome).toBe("queued");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'pos_drain' and status = 'queued'`)[0].n).toBe(0);
    // one whose worker died (lease expired) holds nothing back
    await sys((tx) => tx`update jobs set locked_until = now() - interval '1 minute' where kind = 'pos_drain' and status = 'running'`);
    expect((await handlePosWebhook(c.hookId, JSON.stringify({ id: "9105", shop_id: SHOP_A }), c.hookSecret, T2)).outcome).toBe("queued");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'pos_drain' and status = 'queued'`)[0].n).toBe(1);
    await sys((tx) => tx`update jobs set status = 'succeeded' where kind = 'pos_drain' and status = 'running'`);
  });

  it("T8-R2 a draft brand's hint is accepted", async () => {
    await sys((tx) => tx`update brands set status = 'draft' where id = ${brand}`);
    expect(await handlePosWebhook(c.hookId, JSON.stringify({ id: "9201", shop_id: SHOP_A }), c.hookSecret, NOW)).toEqual({ status: 200, outcome: "queued" });
    expect((await refreshRows()).map((r) => r.order_external_id)).toEqual(["9201"]);
    expect((await jobs()).map((j) => j.kind)).toEqual(["pos_drain", "pos_reconcile"]);
  });

  it("T8-R3 a pending or needs-attention shop records the hint, marks the order and queues nothing", async () => {
    for (const [status, order] of [["pending", "9301"], ["needs_attention", "9302"]] as const) {
      await sys((tx) => tx`update pos_connections set status = ${status} where id = ${c.id}`);
      expect(await handlePosWebhook(c.hookId, JSON.stringify({ id: order, shop_id: SHOP_A }), c.hookSecret, NOW)).toEqual({ status: 200, outcome: "queued" });
      expect(await handlePosWebhook(c.hookId, JSON.stringify({ shop_id: SHOP_A }), c.hookSecret, NOW)).toEqual({ status: 200, outcome: "no_order_id" });
    }
    expect(await refreshRows()).toEqual([
      { order_external_id: "9301", requested_seq: 1n, applied_seq: 0n }, { order_external_id: "9302", requested_seq: 1n, applied_seq: 0n },
    ]);
    // M3: these hints carry no update time, so no delivery row is kept for them (they are never dropped as repeats)
    expect((await deliveries()).length).toBe(0);
    expect(await jobs()).toEqual([]);
    expect(await connRow()).toMatchObject({ hints_without_id: 2, last_hint_at: NOW });
  });
});
