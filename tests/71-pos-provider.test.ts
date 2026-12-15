import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { freshDemo, sys } from "./helpers";
import { AD_A, PLANTED_KEY, SHOP_A, SHOP_B, seedPosConnection } from "./pos-helpers";
import { BIG_ID, NCTX_A, fixtureOrders, order } from "./pos-fixtures";
import { redact } from "@/lib/log";
import { PosApiError, type NormalizedOrder, type RawOrder } from "@/pos/types";
import { normalizeMoney, normalizeOrder, parseLossless, parsePosTime } from "@/pos/pancake/normalize";
import { PANCAKE_BASE, POS_LIVE_ADAPTER_FORBIDDEN, PancakeClient } from "@/pos/pancake/client";
import { PancakeAdapter } from "@/pos/pancake/adapter";
import { SimPosAdapter, SimShop } from "@/pos/sim";

/**
 * Task 2 of the sales attribution plan: the provider contract. No test here reaches Pancake: every client is built with an
 * injected fetch, and the simulated shop reads only the test database.
 */
const norm = (raw: RawOrder) => normalizeOrder(raw, NCTX_A) as NormalizedOrder;
const noSleep = async () => {};

type Call = { url: string; init: RequestInit | undefined };
/** A fake fetch that answers every call with `respond` and records the call. It never touches the network. */
function fakeFetch(respond: (url: string) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return respond(url);
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

async function failure(respond: (url: string) => Response | Promise<Response>): Promise<PosApiError> {
  const { fetchImpl } = fakeFetch(respond);
  const client = new PancakeClient({ shopId: SHOP_A, apiKey: PLANTED_KEY, fetchImpl, sleep: noSleep });
  try {
    await client.get("/shops/{shop}/orders", { page_number: "1" });
  } catch (err) {
    expect(err).toBeInstanceOf(PosApiError);
    const e = err as PosApiError;
    for (const text of [e.message, e.stack ?? "", JSON.stringify(e), String(e)]) expect(text).not.toContain(PLANTED_KEY);
    expect((e as Error & { cause?: unknown }).cause).toBeUndefined();
    return e;
  }
  throw new Error("expected the call to fail");
}

describe("sales attribution: the provider contract", () => {
  it("A5.7 both PHP encodings give 129900 centavos", () => {
    expect(normalizeMoney(1299, "PHP")).toEqual({ minor: 129900n, currency: "PHP" });
    expect(normalizeMoney(129900, "PHP100")).toEqual({ minor: 129900n, currency: "PHP" });
    expect(normalizeMoney("1299", "PHP")).toEqual({ minor: 129900n, currency: "PHP" });
    expect(normalizeMoney(5000, "VND")).toEqual({ minor: 5000n, currency: "VND" });
    expect(normalizeMoney(500000, "VND100")).toEqual({ minor: 5000n, currency: "VND" });
    expect(normalizeMoney(500001, "VND100")).toEqual({ state: "bad_amount" });
    expect(normalizeMoney(1299.5, "PHP")).toEqual({ state: "bad_amount" });
    expect(normalizeMoney(1299, null)).toEqual({ state: "unknown_currency" });
    expect(normalizeMoney(1299, "USD")).toEqual({ state: "unknown_currency" });
  });

  it("A4.2 a 17-digit id round-trips exactly", () => {
    const raw = parseLossless('{"id":12345678901234567,"shop_id":900001,"ad_id":120210000000000011,"status":0}') as RawOrder;
    const n = normalizeOrder(raw, NCTX_A) as NormalizedOrder;
    expect(n.externalId).toBe("12345678901234567");
    expect(n.externalId).toBe(BIG_ID);
    expect(n.evidence.adId).toBe("120210000000000011");
    expect(() => parseLossless('{"id":1.2345678901234567e16}')).toThrow(PosApiError);
  });

  it("parseLossless keeps exact numbers, refuses lossy ones and bad text", () => {
    expect(parseLossless('{"a":12,"b":1.5,"c":"x","d":[9007199254740993]}')).toEqual({ a: 12, b: 1.5, c: "x", d: ["9007199254740993"] });
    expect(parseLossless('{"p":1.10}')).toEqual({ p: 1.1 });
    expect(() => parseLossless('{"p":0.12345678901234567891}')).toThrow(PosApiError);
    expect(() => parseLossless("<html>")).toThrow(PosApiError);
    try {
      parseLossless("<html>");
    } catch (e) {
      expect((e as PosApiError).kind).toBe("bad_json");
    }
  });

  it("times are UTC with or without a zone, never 'now'", () => {
    expect(parsePosTime("2026-12-01T16:30:00")).toEqual(new Date("2026-12-01T16:30:00Z"));
    expect(parsePosTime("2026-12-01T16:30:00Z")).toEqual(new Date("2026-12-01T16:30:00Z"));
    expect(parsePosTime("2026-12-01T16:30:00.123456")).toEqual(new Date("2026-12-01T16:30:00.123Z"));
    expect(parsePosTime("01/12/2026")).toBeNull();
    expect(parsePosTime("2026-02-31T00:00:00")).toBeNull();
    expect(parsePosTime(1700000000)).toBeNull();
    expect(parsePosTime(null)).toBeNull();
    expect((normalizeOrder(order({ id: "7", inserted_at: "soon" }), NCTX_A) as NormalizedOrder).timeState).toBe("unparsed");
    const late = norm(order({ id: "8", inserted_at: "2026-12-01T17:05:00", status_history: [{ status: 0, updated_at: "2026-12-01T17:05:00" }] }));
    // 01:05 on Dec 2 in Manila is still Dec 1 in UTC: the instant is kept, the day is decided later on the right calendar
    expect(late.placedAt).toEqual(new Date("2026-12-01T17:05:00Z"));
    expect(late.timeState).toBe("ok");
    expect(late.statusHistory).toEqual([{ code: 0, at: new Date("2026-12-01T17:05:00Z") }]);
  });

  it("no customer field survives normalisation", () => {
    const n = norm(
      order({
        id: "9000000000000099",
        bill_full_name: "MARKER_NAME",
        bill_phone_number: "MARKER_PHONE",
        shipping_address: { full_address: "MARKER_ADDRESS" },
        note: "MARKER_NOTE",
        items: [{ name: "MARKER_ITEM" }],
        conversation_id: "MARKER_CONVERSATION",
        link: "https://shop.example/p/MARKER_PATH?fbclid=MARKER_CLICK&utm_content=120210000000000011",
      }),
    );
    expect(JSON.stringify(n, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain("MARKER_");
    expect(n.evidence.hasFbclid).toBe(true);
    expect(n.evidence.linkHost).toBe("shop.example");
    expect(n.evidence.hasConversation).toBe(true);
    // a link parameter is used only where the order's own p_utm_* is empty
    expect(n.evidence.utmContent).toBe("120210000000000011");
    expect(norm(order({ id: "1", p_utm_content: "X1", link: "https://shop.example/?utm_content=Y2" })).evidence.utmContent).toBe("X1");
  });

  it("merchandise is never guessed", () => {
    expect(norm(order({ id: "1", total_price: 1200 })).amounts.merchandise).toBe(120000n);
    expect(norm(order({ id: "2", total_price: 1200, total_discount: 100 })).amounts.merchandise).toBe(110000n);
    expect(norm(order({ id: "3", total_price: 1200, total_discount: 100, total_price_after_sub_discount: 1000 })).amounts.merchandise).toBe(100000n);
    const pending = norm(order({ id: "4", shipping_fee: 50 }));
    expect(pending.amounts.merchandise).toBeNull();
    expect(pending.amounts.total).toBeNull();
    expect(pending.amounts.shippingCharged).toBe(5000n);
    expect(norm(order({ id: "5", total_price: 1200, money_to_collect: 1300 })).amounts.codDue).toBe(130000n);
    const full = norm(order({ id: "6", total_price: 1200, shipping_fee: 100, cod: 1300, partner_fee: 45 }));
    expect(full.amounts).toEqual({ merchandise: 120000n, discount: null, shippingCharged: 10000n, total: 130000n, codDue: 130000n, prepaid: null, courierFee: 4500n });
    expect(full.paymentKind).toBe("cod");
    expect(full.moneyState).toBe("ok");
    expect(full.rawAmounts.total_price).toBe("1200");
  });

  it("money that cannot be read exactly is counted, never valued", () => {
    const usd = norm(order({ id: "1", order_currency: "USD", total_price: 1200 }));
    expect(usd.moneyState).toBe("unknown_currency");
    expect(usd.currency).toBeNull();
    expect(usd.currencyRaw).toBe("USD");
    expect(usd.amounts.merchandise).toBeNull();
    const bad = norm(order({ id: "2", total_price: "12.5" }));
    expect(bad.moneyState).toBe("bad_amount");
    expect(bad.amounts.merchandise).toBeNull();
    const cents = norm(order({ id: "3", order_currency: "PHP100", total_price: 129900 }));
    expect([cents.currency, cents.amounts.merchandise]).toEqual(["PHP", 129900n]);
  });

  it("kind, payment kind, refunds, tags and related orders", () => {
    expect(norm(order({ id: "1", order_returned_ids: [9000000000000001] })).kind).toBe("return");
    expect(norm(order({ id: "1", order_returned_ids: ["9000000000000001"] })).relatedExternalIds).toEqual(["9000000000000001"]);
    const rules = { ...NCTX_A, kindRules: [{ field: "order_type", equals: "exchange", kind: "exchange" as const }] };
    expect((normalizeOrder(order({ id: "2", order_type: "exchange" }), rules) as NormalizedOrder).kind).toBe("exchange");
    expect(norm(order({ id: "2" })).kind).toBe("sale");
    // a prepaid amount is not trusted until the shop's prepaid fields are verified
    expect(norm(order({ id: "3", total_price: 1000, prepaid: 1000 })).paymentKind).toBe("unknown");
    const verified = { ...NCTX_A, prepaidVerified: true };
    expect((normalizeOrder(order({ id: "4", total_price: 1000, shipping_fee: 100, prepaid: 1100 }), verified) as NormalizedOrder).paymentKind).toBe("prepaid");
    expect((normalizeOrder(order({ id: "5", total_price: 1000, shipping_fee: 100, transfer_money: 300, cod: 800 }), verified) as NormalizedOrder).paymentKind).toBe("mixed");
    const refunded = norm(order({ id: "6", total_price: 1000, refunds: [{ id: 77, amount: 200, inserted_at: "2026-12-03T02:00:00" }] }));
    expect(refunded.refunds).toEqual([{ id: "77", amount: 20000n, at: new Date("2026-12-03T02:00:00Z") }]);
    const tags = Array.from({ length: 60 }, (_v, i) => ({ id: i, name: `tag-${i}-${"x".repeat(50)}` }));
    const tagged = norm(order({ id: "7", tags }));
    expect(tagged.evidence.tags).toHaveLength(50);
    expect(tagged.evidence.tags[0]).toBe(`tag-0-${"x".repeat(50)}`);
    expect(norm(order({ id: "8", is_removed: true })).removed).toBe(true);
    expect(norm(order({ id: "8" })).removed).toBe(false);
  });

  it("another shop's order is refused", () => {
    expect(normalizeOrder(order({ id: "1", shop_id: SHOP_B }), NCTX_A)).toEqual({ refused: "wrong_shop" });
    expect(normalizeOrder(order({ id: "" }), NCTX_A)).toEqual({ refused: "no_id" });
  });

  it("the fixture file is the 30 rows the plan lists", async () => {
    const rows = fixtureOrders();
    expect(rows).toHaveLength(30);
    expect(rows.filter((r) => r.shop_id === SHOP_A)).toHaveLength(29);
    expect(rows.filter((r) => r.order_currency === "XXX")).toHaveLength(1);
    expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 30 }, (_v, i) => `90000000000000${String(i + 1).padStart(2, "0")}`));
    expect(rows.map((r) => r.display_id)).toEqual(Array.from({ length: 30 }, (_v, i) => String(10401 + i)));
    const link = (r: RawOrder) => typeof r.link === "string" && r.link.startsWith("https://shop.example/");
    const form = rows.filter((r) => link(r) && !r.conversation_id);
    const both = (ad: string) => form.filter((r) => r.ad_id === ad && r.p_utm_content === ad);
    expect(both(AD_A)).toHaveLength(8);
    expect(both("120210000000000022")).toHaveLength(7);
    expect([...both(AD_A), ...both("120210000000000022")].filter((r) => r.order_currency === "XXX")).toHaveLength(1);
    expect(form.filter((r) => !r.ad_id && !r.p_utm_content)).toHaveLength(3);
    expect(form.filter((r) => r.p_utm_content === "{{ad.id}}" && !r.ad_id)).toHaveLength(2);
    expect(form.filter((r) => r.ad_id === "abc")).toHaveLength(1);
    expect(form.filter((r) => r.ad_id === "120210000000000901" || r.ad_id === "120210000000000902")).toHaveLength(2);
    expect(form.filter((r) => r.ad_id === AD_A && r.p_utm_content === "120210000000000022")).toHaveLength(2);
    expect(rows.filter((r) => r.order_sources_name === "Shopee")).toHaveLength(1);
    expect(rows.filter((r) => !r.link && !r.conversation_id && !r.p_utm_content && !r.p_utm_source && r.order_sources_name !== "Shopee" && r.shop_id === SHOP_A)).toHaveLength(3);
    for (const r of rows) {
      expect(r).toMatchObject({ bill_full_name: "MARKER_NAME", bill_phone_number: "MARKER_PHONE", shipping_address: { full_address: "MARKER_ADDRESS" }, note: "MARKER_NOTE" });
      expect(Array.isArray(r.status_history) && (r.status_history as unknown[]).length > 0).toBe(true);
      const n = normalizeOrder(r, NCTX_A);
      if (r.shop_id === SHOP_B) expect(n).toEqual({ refused: "wrong_shop" });
      else {
        expect((n as NormalizedOrder).timeState).toBe("ok");
        expect((n as NormalizedOrder).statusHistory.every((h) => h.at instanceof Date)).toBe(true);
      }
    }
    // the file is read through the same lossless parser as the provider's responses
    const text = await readFile(path.resolve(import.meta.dirname, "fixtures", "pos", "orders.json"), "utf8");
    expect(parseLossless(text)).toEqual(rows);
  });

  it("the client only sends GET to the fixed host", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json({ data: [], page_number: 1, total_pages: 0, total_entries: 0, success: true }));
    let now = 1_000_000;
    const slept: number[] = [];
    const client = new PancakeClient({ shopId: SHOP_A, apiKey: PLANTED_KEY, fetchImpl, sleep: async (ms) => void slept.push(ms) });
    const realNow = Date.now;
    Date.now = () => now;
    try {
      await client.get("/shops/{shop}/orders", { page_number: "1" });
      now += 50;
      await client.get("/shops/{shop}/orders", { page_number: "2" });
    } finally {
      Date.now = realNow;
    }
    // under five reads a second: the second call waited out the rest of 200 ms
    expect(slept).toEqual([150]);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.init?.method).toBe("GET");
      expect(c.init?.redirect).toBe("error");
      expect(c.init?.signal).toBeInstanceOf(AbortSignal);
      expect(c.url.startsWith(`${PANCAKE_BASE}/shops/${SHOP_A}/orders?`)).toBe(true);
      expect(new URL(c.url).searchParams.get("api_key")).toBe(PLANTED_KEY);
    }
    // the class has no way to send anything else
    const methods = Object.getOwnPropertyNames(PancakeClient.prototype).filter((m) => m !== "constructor");
    expect(methods.filter((m) => /post|put|patch|delete|send|request/i.test(m))).toEqual([]);
  });

  it("the adapter reads lists, details and the shop through the client", async () => {
    const seen: Array<[string, number]> = [];
    const { fetchImpl, calls } = fakeFetch((url) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/orders"))
        return new Response(`{"data":[{"id":${BIG_ID},"shop_id":${SHOP_A}}],"page_number":2,"total_pages":3,"total_entries":5,"success":true}`, { status: 200 });
      if (u.pathname.endsWith("/orders/404")) return json({ success: false, message: "not found" }, 404);
      if (u.pathname.includes("/orders/")) return json({ data: { id: 5, shop_id: 900001 }, success: true });
      return json({ shop: { id: 900001, name: "Test shop", currency: "PHP" }, success: true });
    });
    const adapter = new PancakeAdapter({ shopId: SHOP_A, apiKey: PLANTED_KEY, fetchImpl, sleep: noSleep, hooks: { afterCall: async (e, s) => void seen.push([e, s]) } });
    const from = new Date("2026-12-01T00:00:00Z"), to = new Date("2026-12-02T00:00:00Z");
    const page = await adapter.listOrders({ basis: "updated_at", from, to, page: 2, pageSize: 50 });
    expect(page).toEqual({ orders: [{ id: BIG_ID, shop_id: 900001 }], page: 2, totalPages: 3, totalEntries: 5 });
    const q = new URL(calls[0].url).searchParams;
    expect(Object.fromEntries([...q].filter(([k]) => k !== "api_key"))).toEqual({
      page_number: "2", page_size: "50", startDateTime: String(from.getTime() / 1000), endDateTime: String(to.getTime() / 1000), updateStatus: "updated_at", include_removed: "1",
    });
    expect(await adapter.getOrder("5")).toEqual({ id: 5, shop_id: 900001 });
    expect(await adapter.getOrder("404")).toBeNull();
    expect(await adapter.shopInfo()).toEqual({ shopId: SHOP_A, label: "Test shop", currencyRaw: "PHP" });
    expect(seen).toEqual([["GET /shops/{shop}/orders", 200], ["GET /shops/{shop}/orders/{order}", 200], ["GET /shops/{shop}/orders/{order}", 404], ["GET /shops/{shop}", 200]]);
    // a list that does not look like the documented page stops, it is never read as empty
    const odd = new PancakeAdapter({ shopId: SHOP_A, apiKey: PLANTED_KEY, sleep: noSleep, fetchImpl: fakeFetch(() => json({ orders: [] })).fetchImpl });
    await expect(odd.listOrders({ basis: "inserted_at", from, to, page: 1, pageSize: 50 })).rejects.toMatchObject({ kind: "bad_json" });
  });

  it("every failure is a PosApiError that never holds the key", async () => {
    const e105 = await failure(() => json({ success: false, error_code: 105, message: `bad api_key=${PLANTED_KEY}` }, 403));
    expect([e105.kind, e105.status, e105.errorCode, e105.endpoint]).toEqual(["auth", 403, 105, "GET /shops/{shop}/orders"]);
    expect(e105.message).toBe("Pancake GET /shops/{shop}/orders failed: auth");
    const e114 = await failure(() => json({ success: false, error_code: 114, message: "IP 203.0.113.9 is not allowed" }, 403));
    expect(e114.kind).toBe("ip");
    for (const text of [e114.message, e114.stack ?? "", JSON.stringify(e114)]) expect(text).not.toContain("203.0.113.9");
    expect((await failure(() => json({ success: false, error_code: 102 }, 403))).kind).toBe("permission");
    expect((await failure(() => json({ success: false, error_code: 109 }, 400))).kind).toBe("locked");
    const rate = await failure(() => json({ success: false }, 429, { "Retry-After": "1" }));
    expect([rate.kind, rate.retryAfterMs]).toEqual(["rate", 1000]);
    const slow = await failure(() => json({ success: false, error_code: 106 }, 400, { "Retry-After": "7" }));
    expect([slow.kind, slow.retryAfterMs]).toEqual(["rate", 7000]);
    expect((await failure(() => json({ success: false }, 429, { "Retry-After": "0" }))).retryAfterMs).toBe(1000);
    const server = await failure(() => json({ success: false }, 500));
    expect([server.kind, server.retryAfterMs]).toEqual(["server", null]);
    const timeout = await failure(() => {
      throw new DOMException(`The operation was aborted: ${PLANTED_KEY}`, "AbortError");
    });
    expect(timeout.kind).toBe("timeout");
    expect(timeout.status).toBe(0);
    expect((await failure(() => { throw new DOMException("timed out", "TimeoutError"); })).kind).toBe("timeout");
    expect((await failure(() => new Response("<html>", { status: 200 }))).kind).toBe("bad_json");
    expect((await failure(() => new Response(null, { status: 302, headers: { location: `https://elsewhere.example/?api_key=${PLANTED_KEY}` } }))).kind).toBe("redirect");
    expect((await failure(() => { throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") }); })).kind).toBe("redirect");
    expect((await failure(() => { throw new TypeError(`fetch failed ${PLANTED_KEY}`); })).kind).toBe("other");
    expect((await failure(() => json({ success: false, error_code: 105 }, 200))).kind).toBe("auth");
  });

  it("a live client cannot be built in tests", () => {
    expect(() => new PancakeClient({ shopId: SHOP_A, apiKey: "x" })).toThrow(POS_LIVE_ADAPTER_FORBIDDEN);
    expect(() => new PancakeAdapter({ shopId: SHOP_A, apiKey: "x" })).toThrow(POS_LIVE_ADAPTER_FORBIDDEN);
  });

  it("redaction strips api_key", () => {
    expect(redact("GET /shops/1/orders?api_key=" + PLANTED_KEY + "&page=2")).toBe("GET /shops/1/orders?api_key=[redacted]&page=2");
    expect(redact({ api_key: PLANTED_KEY })).toEqual({ api_key: "[redacted]" });
    expect(redact("?shop_key=abc")).toBe("?shop_key=[redacted]");
    expect(redact({ apikey: "a", key_ciphertext: "b", hook_secret: "c", nested: { url: `https://x.example/?a=1&apiKey=${PLANTED_KEY}` } })).toEqual({
      apikey: "[redacted]", key_ciphertext: "[redacted]", hook_secret: "[redacted]", nested: { url: "https://x.example/?a=1&apiKey=[redacted]" },
    });
    expect(redact("?client_secret=zzz&page=1")).toBe("?client_secret=[redacted]&page=1");
  });

  it("fix 1: a 404 is 'no such order' only when it is the provider's own not-found answer", async () => {
    const adapter = (respond: () => Response) => new PancakeAdapter({ shopId: SHOP_A, apiKey: PLANTED_KEY, sleep: noSleep, fetchImpl: fakeFetch(respond).fetchImpl });
    await expect(adapter(() => json({ success: false, error_code: 105 }, 404)).getOrder("5")).rejects.toMatchObject({ kind: "auth", status: 404 });
    await expect(adapter(() => new Response("<html>gateway</html>", { status: 404 })).getOrder("5")).rejects.toMatchObject({ kind: "bad_json", status: 404 });
    expect(await adapter(() => json({ success: false, message: "Order not found" }, 404)).getOrder("5")).toBeNull();
    // T2/I1: a 404 whose body parses but is not the provider's JSON object is not "no such order"
    for (const body of [null, "not found", [], 404])
      await expect(adapter(() => json(body, 404)).getOrder("5")).rejects.toMatchObject({ kind: "bad_json", status: 404 });
    // a 4xx the client cannot parse is bad_json, never a plain 'other'
    expect((await failure(() => new Response("<html>", { status: 400 }))).kind).toBe("bad_json");
    // a detail or shop body that is not the documented shape stops
    await expect(adapter(() => json({ data: "x", success: true })).getOrder("5")).rejects.toMatchObject({ kind: "bad_json" });
    await expect(adapter(() => json({ success: true })).shopInfo()).rejects.toMatchObject({ kind: "bad_json" });
    await expect(adapter(() => json({ shop: { name: "No id" }, success: true })).shopInfo()).rejects.toMatchObject({ kind: "bad_json" });
  });

  it("fix 3: a negative amount or a negative merchandise value is bad_amount until a sign convention is verified", () => {
    expect(normalizeMoney(-1299, "PHP")).toEqual({ state: "bad_amount" });
    expect(normalizeMoney("-1299", "PHP")).toEqual({ state: "bad_amount" });
    for (const raw of [order({ id: "1", total_price: -1200 }), order({ id: "2", total_price: "-1200" }), order({ id: "3", total_price: 100, total_discount: 200 }), order({ id: "4", total_price: 1000, refunds: [{ id: 1, amount: -5 }] })]) {
      const n = norm(raw);
      expect(n.moneyState).toBe("bad_amount");
      expect(Object.values(n.amounts).every((v) => v === null)).toBe(true);
      expect(n.refunds).toEqual([]);
    }
    expect(norm(order({ id: "5", total_price: 100, total_discount: 100 })).amounts.merchandise).toBe(0n);
  });

  it("fix 4: a failing afterCall hook never changes the classified error or the result", async () => {
    const hooks = { afterCall: async () => { throw new Error(`hook down ${PLANTED_KEY}`); } };
    const rate = new PancakeClient({ shopId: SHOP_A, apiKey: PLANTED_KEY, sleep: noSleep, hooks, fetchImpl: fakeFetch(() => json({ success: false }, 429, { "Retry-After": "3" })).fetchImpl });
    await expect(rate.get("/shops/{shop}/orders")).rejects.toMatchObject({ kind: "rate", retryAfterMs: 3000 });
    const ok = new PancakeClient({ shopId: SHOP_A, apiKey: PLANTED_KEY, sleep: noSleep, hooks, fetchImpl: fakeFetch(() => json({ data: [], success: true })).fetchImpl });
    expect(await ok.get("/shops/{shop}/orders")).toEqual({ data: [], success: true });
    const timeout = new PancakeClient({ shopId: SHOP_A, apiKey: PLANTED_KEY, sleep: noSleep, hooks, fetchImpl: fakeFetch(() => { throw new DOMException("x", "TimeoutError"); }).fetchImpl });
    await expect(timeout.get("/shops/{shop}/orders")).rejects.toMatchObject({ kind: "timeout" });
  });

  it("fix 5: rawAmounts keeps numbers only, never provider text", () => {
    const n = norm(order({ id: "1", total_price: "MARKER_TEXT 12", shipping_fee: { note: "MARKER_OBJ" }, cod: [1], partner_fee: "-12.5", prepaid: true, total_discount: 30 }));
    expect(n.rawAmounts).toMatchObject({ total_price: "[text]", shipping_fee: "[object]", cod: "[object]", partner_fee: "-12.5", prepaid: "[boolean]", total_discount: "30", money_to_collect: null });
    expect(JSON.stringify(n.rawAmounts)).not.toContain("MARKER_");
    expect(norm(order({ id: "2", total_price: "1.2.3" })).rawAmounts.total_price).toBe("[text]");
    expect(norm(order({ id: "3", total_price: "--1" })).rawAmounts.total_price).toBe("[text]");
  });

  it("fix 6: Retry-After is capped at 15 minutes", async () => {
    expect((await failure(() => json({ success: false }, 429, { "Retry-After": "86400" }))).retryAfterMs).toBe(15 * 60 * 1000);
    expect((await failure(() => json({ success: false }, 429, { "Retry-After": new Date(Date.now() + 86_400_000).toUTCString() }))).retryAfterMs).toBe(15 * 60 * 1000);
  });
});

describe("sales attribution: the simulated shop", () => {
  let connectionId: string;
  const calls: Array<[string, number]> = [];
  const hooks = { afterCall: async (e: string, s: number) => void calls.push([e, s]) };
  const at = (d: string) => `2026-12-0${d}T03:00:00`;

  beforeAll(async () => {
    const ids = await freshDemo();
    connectionId = (await seedPosConnection(ids.brands.masterclass)).id;
  });

  it("the simulated shop pages, filters and faults", async () => {
    await sys(async (tx) => {
      for (let i = 1; i <= 5; i++) await SimShop.put(tx, connectionId, order({ id: String(i), inserted_at: at("1"), updated_at: at(String(i)), ad_id: AD_A }), i === 5 ? { listOmits: ["ad_id"] } : undefined);
    });
    const all = { basis: "updated_at" as const, from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-09T00:00:00Z"), pageSize: 2 };
    const out = await sys(async (tx) => {
      const s = new SimPosAdapter(tx, connectionId, hooks);
      const p1 = await s.listOrders({ ...all, page: 1 });
      const p3 = await s.listOrders({ ...all, page: 3 });
      const win = await s.listOrders({ ...all, from: new Date("2026-12-02T00:00:00Z"), to: new Date("2026-12-03T23:59:59Z"), page: 1, pageSize: 50 });
      const newest = await s.listOrders({ ...all, page: 1, newestFirst: true });
      const detail = await s.getOrder("5");
      const missing = await s.getOrder("6");
      return { p1, p3, win, newest, detail, missing };
    });
    expect([out.p1.totalPages, out.p1.totalEntries, out.p1.page]).toEqual([3, 5, 1]);
    expect(out.p1.orders.map((o) => o.id)).toEqual(["1", "2"]);
    expect(out.p3.orders.map((o) => o.id)).toEqual(["5"]);
    expect(out.p3.orders[0]).not.toHaveProperty("ad_id");
    expect(out.detail).toMatchObject({ id: "5", ad_id: AD_A });
    expect(out.missing).toBeNull();
    expect(out.win.orders.map((o) => o.id)).toEqual(["2", "3"]);
    expect(out.newest.orders.map((o) => o.id)).toEqual(["5", "4"]);
    // an inserted_at window ignores the update times
    expect((await sys((tx) => new SimPosAdapter(tx, connectionId).listOrders({ ...all, basis: "inserted_at", from: new Date("2026-12-02T00:00:00Z"), page: 1 }))).totalEntries).toBe(0);

    // a put is an upsert: the list and the detail serve the latest revision
    await sys((tx) => SimShop.put(tx, connectionId, order({ id: "2", inserted_at: at("1"), updated_at: at("2"), status: 3 })));
    expect((await sys((tx) => new SimPosAdapter(tx, connectionId).getOrder("2")))?.status).toBe(3);

    // a rate limit once, then success
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "rate_limit", times: 1 }));
    const err = await sys((tx) => new SimPosAdapter(tx, connectionId, hooks).listOrders({ ...all, page: 1 })).catch((e) => e);
    expect(err).toBeInstanceOf(PosApiError);
    expect([err.kind, err.retryAfterMs, err.status]).toEqual(["rate", 1000, 429]);
    expect((await sys((tx) => new SimPosAdapter(tx, connectionId, hooks).listOrders({ ...all, page: 1 }))).totalEntries).toBe(5);

    expect(calls).toEqual([
      ["GET /shops/{shop}/orders", 200], ["GET /shops/{shop}/orders", 200], ["GET /shops/{shop}/orders", 200], ["GET /shops/{shop}/orders", 200],
      ["GET /shops/{shop}/orders/{order}", 200], ["GET /shops/{shop}/orders/{order}", 404],
      ["GET /shops/{shop}/orders", 429], ["GET /shops/{shop}/orders", 200],
    ]);
  });

  it("the simulated shop raises the live client's error kinds", async () => {
    const list = (page = 1) => sys((tx) => new SimPosAdapter(tx, connectionId).listOrders({ basis: "updated_at", from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-09T00:00:00Z"), page, pageSize: 2 }));
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "server_error", times: 1, atPage: 2 }));
    expect((await list(1)).orders).toHaveLength(2);
    await expect(list(2)).rejects.toMatchObject({ kind: "server", status: 500 });
    expect((await list(2)).orders).toHaveLength(2);
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "locked", times: 1 }));
    await expect(list()).rejects.toMatchObject({ kind: "locked", errorCode: 109 });
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "forbidden", code: 114 }));
    await expect(list()).rejects.toMatchObject({ kind: "ip", errorCode: 114, status: 403 });
    await expect(list()).rejects.toMatchObject({ kind: "ip" });
    await sys((tx) => SimShop.clearFaults(tx, connectionId));
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "detail_404", orderId: "3" }));
    expect(await sys((tx) => new SimPosAdapter(tx, connectionId).getOrder("3"))).toBeNull();
    await sys((tx) => SimShop.clearFaults(tx, connectionId));

    // a page that shifts while paging: the inserted order appears and pushes the next page along
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "page_shift", atPage: 2, insert: order({ id: "0", inserted_at: at("1"), updated_at: "2026-12-01T01:00:00" }) }));
    const p1 = await list(1);
    const p2 = await list(2);
    expect(p1.orders.map((o) => o.id)).toEqual(["1", "2"]);
    expect(p2.orders.map((o) => o.id)).toEqual(["2", "3"]);
    expect(p2.totalEntries).toBe(6);
    // a list that ignores its window
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "window_ignored" }));
    const ignored = await sys((tx) => new SimPosAdapter(tx, connectionId).listOrders({ basis: "updated_at", from: new Date("2030-01-01T00:00:00Z"), to: new Date("2030-01-02T00:00:00Z"), page: 1, pageSize: 50 }));
    expect(ignored.totalEntries).toBe(6);
    await sys((tx) => SimShop.clearFaults(tx, connectionId));

    await sys((tx) => SimShop.info(tx, connectionId, { shopId: SHOP_A, label: "Sim shop", currencyRaw: "PHP" }));
    expect(await sys((tx) => new SimPosAdapter(tx, connectionId).shopInfo())).toEqual({ shopId: SHOP_A, label: "Sim shop", currencyRaw: "PHP" });
    // ids survive the shop's storage exactly
    await sys((tx) => SimShop.put(tx, connectionId, order({ id: BIG_ID, ad_id: "120210000000000011" })));
    expect((await sys((tx) => new SimPosAdapter(tx, connectionId).getOrder(BIG_ID)))?.id).toBe(BIG_ID);
  });

  it("fix 2: a fault added after a rolled-back read is a new fault, never one already spent", async () => {
    await sys((tx) => SimShop.clearFaults(tx, connectionId));
    const all = { basis: "updated_at" as const, from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-09T00:00:00Z"), page: 1, pageSize: 2 };
    await expect(
      sys(async (tx) => {
        await SimShop.fault(tx, connectionId, { type: "rate_limit", times: 1 });
        await new SimPosAdapter(tx, connectionId).listOrders(all);
      }),
    ).rejects.toMatchObject({ kind: "rate" });
    await expect(
      sys(async (tx) => {
        await SimShop.fault(tx, connectionId, { type: "rate_limit", times: 1 });
        await new SimPosAdapter(tx, connectionId).listOrders(all);
      }),
    ).rejects.toMatchObject({ kind: "rate" });
    // spent once, then gone
    expect((await sys((tx) => new SimPosAdapter(tx, connectionId).listOrders(all))).orders).toHaveLength(2);
  });

  it("fix 4: a failing afterCall hook never changes the simulated shop's error or result", async () => {
    const hooks = { afterCall: async () => { throw new Error("hook down"); } };
    const all = { basis: "updated_at" as const, from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-09T00:00:00Z"), page: 1, pageSize: 2 };
    await sys((tx) => SimShop.fault(tx, connectionId, { type: "rate_limit", times: 1, retryAfterS: 86_400 }));
    await expect(sys((tx) => new SimPosAdapter(tx, connectionId, hooks).listOrders(all))).rejects.toMatchObject({ kind: "rate", retryAfterMs: 15 * 60 * 1000 });
    expect((await sys((tx) => new SimPosAdapter(tx, connectionId, hooks).listOrders(all))).orders).toHaveLength(2);
    expect(await sys((tx) => new SimPosAdapter(tx, connectionId, hooks).getOrder("1"))).toMatchObject({ id: "1" });
  });
});
