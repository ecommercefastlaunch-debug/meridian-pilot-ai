import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { PLANTED_KEY, SHOP_A, enableAttribution, seedPosConnection } from "./pos-helpers";
import { order } from "./pos-fixtures";
import type { DemoIds } from "@/demo/seed";
import { decryptSecret, sha256Hex } from "@/lib/crypto";
import { withBrandScope } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { AuthError, type Role } from "@/server/auth";
import { SimShop } from "@/pos/sim";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import {
  POS_STATUS_TEXT, connectPos, disconnectPos, loadConnection, newHookSecret, replaceKey, runPosCheck, setPosFetchForTests, takePendingSecret,
} from "@/pos/connect";
import { enqueueDrain, enqueuePosJob, enqueueReconcile, posLane, reconcileSlot } from "@/pos/keys";

/**
 * Task 5 of the sales attribution plan: the connection store, the key's safety and the connect check. Every shop here is the
 * simulated shop or a Pancake connection whose fetch is injected; nothing reaches Pancake. Shop ids are obviously fake.
 */
const SHOP_SECRET = "900011", SHOP_AUTH = "900012", SHOP_TWICE = "900013", SHOP_RECONNECT = "900014", SHOP_CHECK = "900015";
const SHOP_IDS = "900016", SHOP_REFUSED = "900017", SHOP_LEAK = "900018", SHOP_OFF = "900019", SHOP_OTHER = "900020", SHOP_KEYS = "900021";
const NOW = new Date("2026-12-10T02:00:00Z");
const ACCT = "act_demo_ph";
const LEAK_IP = "203.0.113.9";
const NO_SHOP_BRAND = "This shop is already connected to another brand. Disconnect it there first.";

let ids: DemoIds;
let brand: string;
let owner: { id: string; role: Role };
let operator: { id: string; role: Role };

const connect = (shopId: string, o: { brandId?: string; accounts?: string[]; actor?: { id: string; role: Role }; key?: string; now?: Date } = {}) =>
  sys((tx) => connectPos(tx, { brandId: o.brandId ?? brand, shopId, apiKey: o.key ?? PLANTED_KEY, adAccountIds: o.accounts ?? [ACCT], actor: o.actor ?? owner, now: o.now ?? NOW }));
type ConnRow = { id: string; hook_id: string; hook_secret_sha256: string | null; pending_secret_ciphertext: string | null; pending_secret_key_version: number | null;
  key_ciphertext: string | null; key_version: number | null; key_saved_at: Date | null; status: string; status_code: string | null };
const row = async (id: string) => (await db()<ConnRow[]>`select * from pos_connections where id = ${id}`)[0];
const jobsOf = (id: string, kind: string) => db()<{ idempotency_key: string; status: string; error_class: string | null; last_error: string | null; result: unknown; priority: number; lane: string; run_after: Date }[]>`
  select idempotency_key, status, error_class, last_error, result, priority, lane, run_after from jobs where kind = ${kind} and payload->>'connectionId' = ${id} order by created_at`;
/** Every row of a table as text, for "the secret appears nowhere" scans. */
const tableText = async (table: string) => (await db().unsafe(`select t::text as t from ${table} t`)).map((r) => String(r.t));
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  operator = { id: ids.users.operator, role: "operator" };
  await enableAttribution(brand, ids.users.owner);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.LOG_SILENT = "1";
  setPosFetchForTests(null);
});

describe("sales attribution: the connection store and its key", () => {
  it("the key is stored encrypted and never returned", async () => {
    const r = await connect(SHOP_A);
    expect(r.created).toBe(true);
    for (const t of await tableText("pos_connections")) expect(t).not.toContain(PLANTED_KEY);
    for (const t of await tableText("audit_log")) expect(t).not.toContain(PLANTED_KEY);
    for (const t of await tableText("jobs")) expect(t).not.toContain(PLANTED_KEY);
    const c = await row(r.connectionId);
    expect(decryptSecret(c.key_ciphertext!, c.key_version!)).toBe(PLANTED_KEY);
    const loaded = await sys((tx) => loadConnection(tx, r.connectionId));
    expect(JSON.stringify(loaded)).not.toContain(PLANTED_KEY);
    expect(JSON.stringify(loaded)).not.toContain(c.key_ciphertext!);
    expect(loaded).toMatchObject({ id: r.connectionId, brandId: brand, tenantId: ids.tenantId, adapter: "sim", environment: "demo", shopExternalId: SHOP_A, status: "checking", statusCode: null, hookId: r.hookId });
    expect(loaded!.backfillCutoffAt?.toISOString()).toBe(NOW.toISOString());
    expect(loaded!.watermarkAt?.toISOString()).toBe(NOW.toISOString());
    expect(loaded!.keySavedAt?.toISOString()).toBe(NOW.toISOString());
    // the audit row names the shop and the accounts, nothing else
    const [a] = await db()<{ detail: Record<string, unknown>; target: string }[]>`select detail, target from audit_log where action = 'pos.connected' and target = ${r.connectionId}`;
    expect(a.detail).toEqual({ shopId: SHOP_A, adAccountIds: [ACCT] });
    expect(await db()`select ad_account_meta_id from pos_shop_accounts where connection_id = ${r.connectionId}`).toEqual([{ ad_account_meta_id: ACCT }]);
    // one pos_check job, keyed by the saved key's time, in the connection's own lane
    expect(await jobsOf(r.connectionId, "pos_check")).toMatchObject([{ idempotency_key: `pos_check:${r.connectionId}:${NOW.toISOString()}`, status: "queued", lane: posLane(r.connectionId) }]);
    // an id that is not a connection reads as none
    expect(await sys((tx) => loadConnection(tx, "not-a-uuid"))).toBeNull();
    expect(await sys((tx) => loadConnection(tx, "00000000-0000-0000-0000-000000000000"))).toBeNull();
  });

  it("the webhook secret can be taken once, by an owner, and is never returned or stored in the clear", async () => {
    const r = await connect(SHOP_SECRET);
    expect(Object.keys(r)).toEqual(["connectionId", "hookId", "created"]);
    await expect(sys((tx) => takePendingSecret(tx, r.connectionId, operator))).rejects.toBeInstanceOf(AuthError);
    const before = await row(r.connectionId);
    expect(before.pending_secret_ciphertext).not.toBeNull();
    expect(before.pending_secret_key_version).not.toBeNull();

    const secret = await sys((tx) => takePendingSecret(tx, r.connectionId, owner));
    expect(typeof secret).toBe("string");
    expect(sha256Hex(secret!)).toBe(before.hook_secret_sha256);
    expect(await sys((tx) => takePendingSecret(tx, r.connectionId, owner))).toBeNull();
    const after = await row(r.connectionId);
    expect(after.pending_secret_ciphertext).toBeNull();
    expect(after.pending_secret_key_version).toBeNull();
    for (const table of ["pos_connections", "audit_log", "jobs"]) for (const t of await tableText(table)) expect(t).not.toContain(secret!);

    // a new secret: new hash, same hook id, and it can be taken once
    await expect(sys((tx) => newHookSecret(tx, r.connectionId, operator, NOW))).rejects.toBeInstanceOf(AuthError);
    await sys((tx) => newHookSecret(tx, r.connectionId, owner, NOW));
    const renewed = await row(r.connectionId);
    expect(renewed.hook_id).toBe(r.hookId);
    expect(renewed.hook_secret_sha256).not.toBe(before.hook_secret_sha256);
    const second = await sys((tx) => takePendingSecret(tx, r.connectionId, owner));
    expect(second).not.toBe(secret);
    expect(sha256Hex(second!)).toBe(renewed.hook_secret_sha256);
    expect(await sys((tx) => takePendingSecret(tx, r.connectionId, owner))).toBeNull();
    const [a] = await db()<{ detail: Record<string, unknown> }[]>`select detail from audit_log where action = 'pos.hook_secret_replaced' and target = ${r.connectionId}`;
    expect(a.detail).toEqual({});
    for (const table of ["pos_connections", "audit_log", "jobs"]) for (const t of await tableText(table)) {
      expect(t).not.toContain(secret!);
      expect(t).not.toContain(second!);
    }
  });

  it("only an owner connects", async () => {
    await expect(connect(SHOP_AUTH, { actor: operator })).rejects.toBeInstanceOf(AuthError);
    expect(await db()`select id from pos_connections where shop_external_id = ${SHOP_AUTH}`).toEqual([]);
    // and only an owner replaces or removes a key
    const r = await connect(SHOP_AUTH);
    await expect(sys((tx) => replaceKey(tx, r.connectionId, "PK_TEST_OTHER_0000", operator, NOW))).rejects.toBeInstanceOf(AuthError);
    await expect(sys((tx) => disconnectPos(tx, r.connectionId, operator))).rejects.toBeInstanceOf(AuthError);
    expect((await row(r.connectionId)).status).toBe("checking");
  });

  it("an ad account of another brand is refused", async () => {
    const err = await connect(SHOP_OTHER, { accounts: [ACCT, "act_demo_us"] }).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe("That ad account is not connected to this brand.");
    expect(await db()`select id from pos_connections where shop_external_id = ${SHOP_OTHER}`).toEqual([]);
    // an empty or malformed form is refused in plain words, and the key is never echoed
    const bad = await connect("../x").catch((e) => e);
    expect(bad).toBeInstanceOf(UserError);
    const noKey = await connect(SHOP_OTHER, { key: "   " }).catch((e) => e);
    expect(noKey).toBeInstanceOf(UserError);
    const spaced = await connect(SHOP_OTHER, { key: `${PLANTED_KEY} x` }).catch((e) => e);
    expect(spaced).toBeInstanceOf(UserError);
    expect(spaced.message).not.toContain(PLANTED_KEY);
  });

  it("saving the form twice keeps one connection", async () => {
    const first = await connect(SHOP_TWICE);
    const hash = (await row(first.connectionId)).hook_secret_sha256;
    const second = await connect(SHOP_TWICE, { now: new Date(NOW.getTime() + 60_000) });
    expect(second).toEqual({ connectionId: first.connectionId, hookId: first.hookId, created: false });
    expect((await row(first.connectionId)).hook_secret_sha256).toBe(hash);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_connections where shop_external_id = ${SHOP_TWICE}`)[0].n).toBe(1);
    // the same key saved twice is one saved key: one pos_check job
    expect(await jobsOf(first.connectionId, "pos_check")).toHaveLength(1);
    // a different key saved through the form is a new saved key: one more job, still one connection and one webhook
    await connect(SHOP_TWICE, { key: "PK_TEST_SECOND_000000", now: new Date(NOW.getTime() + 120_000) });
    expect(await jobsOf(first.connectionId, "pos_check")).toHaveLength(2);
    expect((await row(first.connectionId)).hook_secret_sha256).toBe(hash);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_connections where shop_external_id = ${SHOP_TWICE}`)[0].n).toBe(1);
  });

  it("replacing the key keeps the webhook", async () => {
    const r = await connect(SHOP_KEYS);
    const before = await row(r.connectionId);
    await sys((tx) => tx`update pos_connections set status = 'needs_attention', status_code = 'key_refused' where id = ${r.connectionId}`);
    const later = new Date(NOW.getTime() + 3_600_000);
    await sys((tx) => replaceKey(tx, r.connectionId, "PK_TEST_REPLACED_00000", owner, later));
    const after = await row(r.connectionId);
    expect({ hook_id: after.hook_id, hook_secret_sha256: after.hook_secret_sha256, pending_secret_ciphertext: after.pending_secret_ciphertext, pending_secret_key_version: after.pending_secret_key_version })
      .toEqual({ hook_id: before.hook_id, hook_secret_sha256: before.hook_secret_sha256, pending_secret_ciphertext: before.pending_secret_ciphertext, pending_secret_key_version: before.pending_secret_key_version });
    expect(decryptSecret(after.key_ciphertext!, after.key_version!)).toBe("PK_TEST_REPLACED_00000");
    expect(after).toMatchObject({ status: "checking", status_code: null });
    expect(after.key_saved_at?.toISOString()).toBe(later.toISOString());
    expect((await jobsOf(r.connectionId, "pos_check")).map((j) => j.idempotency_key)).toEqual([
      `pos_check:${r.connectionId}:${NOW.toISOString()}`, `pos_check:${r.connectionId}:${later.toISOString()}`,
    ]);
    const [a] = await db()<{ detail: Record<string, unknown> }[]>`select detail from audit_log where action = 'pos.key_replaced' and target = ${r.connectionId}`;
    expect(JSON.stringify(a.detail)).not.toContain("PK_TEST_REPLACED");
  });

  it("a shop another brand holds is refused in plain words", async () => {
    // SHOP_A is held by the masterclass brand (first test)
    const err = await connect(SHOP_A, { brandId: ids.brands.shop, accounts: ["act_demo_us"] }).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe(NO_SHOP_BRAND);
    // the same refusal when the caller can only see its own brand's rows
    const scoped = await withBrandScope([ids.brands.shop], (tx) =>
      connectPos(tx, { brandId: ids.brands.shop, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: ["act_demo_us"], actor: owner, now: NOW })).catch((e) => e);
    expect(scoped).toBeInstanceOf(UserError);
    expect(scoped.message).toBe(NO_SHOP_BRAND);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_connections where shop_external_id = ${SHOP_A}`)[0].n).toBe(1);
  });

  it("reconnecting after a disconnect reuses the row", async () => {
    const r = await connect(SHOP_RECONNECT);
    const ctx = (await sys((tx) => loadConnectionCtx(tx, r.connectionId)))!;
    await sys((tx) => applyOrderSnapshot(tx, ctx, order({ id: "51", shop_id: SHOP_RECONNECT, status: 3 }), "detail", NOW));
    await sys((tx) => disconnectPos(tx, r.connectionId, owner));
    const gone = await row(r.connectionId);
    expect(gone).toMatchObject({ status: "disconnected", key_ciphertext: null, key_version: null });
    expect(await db()`select order_external_id from pos_orders where connection_id = ${r.connectionId}`).toEqual([{ order_external_id: "51" }]);
    // a disconnected connection is not checked and cannot have its key replaced
    expect(await runPosCheck(r.connectionId, NOW)).toEqual({ skipped: "not active" });
    await expect(sys((tx) => replaceKey(tx, r.connectionId, PLANTED_KEY, owner, NOW))).rejects.toBeInstanceOf(UserError);

    const again = await connect(SHOP_RECONNECT, { now: new Date(NOW.getTime() + 86_400_000) });
    expect(again).toEqual({ connectionId: r.connectionId, hookId: r.hookId, created: false });
    expect((await row(r.connectionId)).status).toBe("checking");
    expect(await db()`select order_external_id from pos_orders where connection_id = ${r.connectionId}`).toEqual([{ order_external_id: "51" }]);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_connections where shop_external_id = ${SHOP_RECONNECT}`)[0].n).toBe(1);
    expect(await jobsOf(r.connectionId, "pos_check")).toHaveLength(2);
  });
});

describe("sales attribution: job keys", () => {
  it("slots are Manila six-hour slots", () => {
    expect(reconcileSlot(new Date("2026-12-01T16:30:00Z"))).toEqual(new Date("2026-12-01T16:00:00Z"));
    expect(reconcileSlot(new Date("2026-12-01T21:59:59Z"))).toEqual(new Date("2026-12-01T16:00:00Z"));
    expect(reconcileSlot(new Date("2026-12-01T22:00:00Z"))).toEqual(new Date("2026-12-01T22:00:00Z"));
    expect(reconcileSlot(new Date("2026-12-02T03:59:59.999Z"))).toEqual(new Date("2026-12-01T22:00:00Z"));
    expect(reconcileSlot(new Date("2026-12-02T04:00:00Z"))).toEqual(new Date("2026-12-02T04:00:00Z"));
    expect(reconcileSlot(new Date("2026-12-02T10:00:00Z"))).toEqual(new Date("2026-12-02T10:00:00Z"));
  });

  it("reconcile and drain keys are bucketed, run now, in the connection's lane", async () => {
    const { id } = await seedPosConnection(brand, { shopId: "900030" });
    const c = { id, brandId: brand, tenantId: ids.tenantId };
    const at = new Date("2026-12-01T16:31:45Z");
    expect(await sys((tx) => enqueueReconcile(tx, c, at, "slot"))).toBe(true);
    expect(await sys((tx) => enqueueReconcile(tx, c, new Date("2026-12-01T21:00:00Z"), "slot"))).toBe(false);
    expect(await sys((tx) => enqueueReconcile(tx, c, at, "manual"))).toBe(true);
    expect(await sys((tx) => enqueueReconcile(tx, c, new Date("2026-12-01T16:31:59Z"), "manual"))).toBe(false);
    expect(await sys((tx) => enqueueReconcile(tx, c, at, "hint"))).toBe(true);
    expect(await sys((tx) => enqueueReconcile(tx, c, new Date("2026-12-01T16:34:59Z"), "hint"))).toBe(false);
    expect(await sys((tx) => enqueueReconcile(tx, c, at, "check", "ref1"))).toBe(true);
    await expect(sys((tx) => enqueueReconcile(tx, c, at, "check"))).rejects.toThrow();
    expect(await sys((tx) => enqueueDrain(tx, c, at))).toBe(true);
    expect(await sys((tx) => enqueueDrain(tx, c, new Date("2026-12-01T16:31:01Z")))).toBe(false);
    expect(await sys((tx) => enqueuePosJob(tx, c, "pos_backfill", `pos_backfill:${id}:x`))).toBe(true);
    const rec = await jobsOf(id, "pos_reconcile");
    expect(rec.map((j) => j.idempotency_key)).toEqual([
      `pos_reconcile:${id}:2026-12-01T16:00:00.000Z`,
      `pos_reconcile:${id}:manual:2026-12-01T16:31:00.000Z`,
      `pos_reconcile:${id}:hint:2026-12-01T16:30:00.000Z`,
      `pos_reconcile:${id}:check:ref1`,
    ]);
    expect(rec.every((j) => j.priority === 60 && j.lane === posLane(id))).toBe(true);
    const drains = await jobsOf(id, "pos_drain");
    expect(drains).toMatchObject([{ idempotency_key: `pos_drain:${id}:2026-12-01T16:31:00.000Z`, priority: 40, lane: `pos:${id}` }]);
    // nothing is armed for later: every job may run now
    const [late] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where payload->>'connectionId' = ${id} and run_after > now()`;
    expect(late.n).toBe(0);
  });
});

describe("sales attribution: the connect check", () => {
  const put = (connectionId: string, shopId: string, days: number[]) =>
    sys(async (tx) => {
      await SimShop.info(tx, connectionId, { shopId, label: "Sim shop <b>one</b> https://shop.example/x", currencyRaw: "PHP" });
      for (const d of days) {
        const t = `2026-12-0${d}T04:00:00`;
        await SimShop.put(tx, connectionId, order({ id: `${7000 + d}`, shop_id: shopId, inserted_at: t, updated_at: t }));
      }
    });
  const calls = async (id: string) => (await db()<{ endpoint: string; http_status: number }[]>`select endpoint, http_status from pos_calls where connection_id = ${id} order by id`);

  it("the connect check records the contract and starts the sample", async () => {
    const r = await connect(SHOP_CHECK);
    await put(r.connectionId, SHOP_CHECK, [1, 2, 3]);
    await drain(undefined, 3, ["pos_check"]);
    expect(await jobsOf(r.connectionId, "pos_check")).toMatchObject([{ status: "succeeded", result: { status: "active", code: null } }]);
    const c = await sys((tx) => loadConnection(tx, r.connectionId));
    // the provider's shop name is untrusted text: markup and links are gone
    expect(c).toMatchObject({ status: "active", statusCode: null, shopLabel: "Sim shop 'b'one'/b'" });
    expect(c!.contract).toMatchObject({ idField: "id", listDetailAgree: true, timeForm: "utc_no_zone" });
    expect(c!.contract.listFields).toEqual(expect.arrayContaining(["id", "shop_id", "status", "inserted_at", "updated_at", "order_currency"]));
    expect(c!.contract.detailFields).toEqual(expect.arrayContaining(["id", "shop_id", "status"]));
    expect((await db()<{ shop_currency_raw: string }[]>`select shop_currency_raw from pos_connections where id = ${r.connectionId}`)[0].shop_currency_raw).toBe("PHP");
    expect(await calls(r.connectionId)).toEqual([
      { endpoint: "GET /shops/{shop}", http_status: 200 },
      { endpoint: "GET /shops/{shop}/orders", http_status: 200 },
      { endpoint: "GET /shops/{shop}/orders/{order}", http_status: 200 },
    ]);
    expect(await jobsOf(r.connectionId, "pos_diagnose")).toMatchObject([{ idempotency_key: `pos_diagnose:${r.connectionId}:auto`, status: "queued" }]);
    // the check imports nothing
    expect(await db()`select id from pos_orders where connection_id = ${r.connectionId}`).toEqual([]);

    // a check after a diagnostic already ran (a replaced key) asks for a reconcile keyed by the saved key instead
    await sys((tx) => tx`insert into pos_diagnostic_runs (connection_id, brand_id, kind, state) values (${r.connectionId}, ${brand}, 'auto', 'done')`);
    expect(await runPosCheck(r.connectionId, NOW)).toEqual({ status: "active", code: null });
    expect(await jobsOf(r.connectionId, "pos_diagnose")).toHaveLength(1);
    expect((await jobsOf(r.connectionId, "pos_reconcile")).map((j) => j.idempotency_key)).toEqual([`pos_reconcile:${r.connectionId}:check:${NOW.toISOString()}`]);
  });

  it("an empty shop passes the check", async () => {
    const r = await connect("900022");
    expect(await runPosCheck(r.connectionId, NOW)).toEqual({ status: "active", code: null });
    expect((await calls(r.connectionId)).map((x) => x.endpoint)).toEqual(["GET /shops/{shop}", "GET /shops/{shop}/orders"]);
  });

  it("ids that do not behave as documented stop the connection", async () => {
    const r = await connect(SHOP_IDS);
    await put(r.connectionId, SHOP_IDS, [1, 2, 3]);
    // the newest order is listed first; its detail answers 404
    await sys((tx) => SimShop.fault(tx, r.connectionId, { type: "detail_404", orderId: "7003" }));
    await drain(undefined, 3, ["pos_check"]);
    const c = await sys((tx) => loadConnection(tx, r.connectionId));
    expect(c).toMatchObject({ status: "needs_attention", statusCode: "ids_not_as_documented" });
    expect(c!.contract.listDetailAgree).toBe(false);
    expect(await jobsOf(r.connectionId, "pos_diagnose")).toEqual([]);
    expect(await jobsOf(r.connectionId, "pos_reconcile")).toEqual([]);
    expect(await db()`select id from pos_orders where connection_id = ${r.connectionId}`).toEqual([]);
  });

  it("ids repeated in one page stop the connection", async () => {
    const r = await connect("900023");
    await put(r.connectionId, "900023", [1]);
    // a second stored row that serves the same order id
    await sys((tx) => tx`insert into pos_sim_state (brand_id, connection_id, kind, key, data)
      select brand_id, connection_id, kind, 'dup', jsonb_set(data, '{seq}', '99') from pos_sim_state where connection_id = ${r.connectionId} and kind = 'order'`);
    expect(await runPosCheck(r.connectionId, NOW)).toEqual({ status: "needs_attention", code: "ids_not_as_documented" });
    expect(await jobsOf(r.connectionId, "pos_diagnose")).toEqual([]);
  });

  it("a key that answers for another shop stops the connection", async () => {
    const r = await connect("900024");
    await sys((tx) => SimShop.info(tx, r.connectionId, { shopId: "900099", label: "Another shop", currencyRaw: "PHP" }));
    expect(await runPosCheck(r.connectionId, NOW)).toEqual({ status: "needs_attention", code: "contract_violation" });
    expect(await jobsOf(r.connectionId, "pos_diagnose")).toEqual([]);
  });

  it("a refused key needs attention and is not retried", async () => {
    const r = await connect(SHOP_REFUSED);
    await sys((tx) => SimShop.fault(tx, r.connectionId, { type: "forbidden", code: 105 }));
    await drain(undefined, 3, ["pos_check"]);
    expect(await jobsOf(r.connectionId, "pos_check")).toMatchObject([{ status: "failed", error_class: "non_retryable", last_error: POS_STATUS_TEXT.key_refused }]);
    expect(await sys((tx) => loadConnection(tx, r.connectionId))).toMatchObject({ status: "needs_attention", statusCode: "key_refused" });
    expect(POS_STATUS_TEXT.key_refused).toBe("Pancake refused the API key. Replace the key.");
  });

  it("a rate limit defers the lane in our own words and uses no attempt", async () => {
    const r = await connect("900025");
    await sys((tx) => SimShop.fault(tx, r.connectionId, { type: "rate_limit", times: 1, retryAfterS: 30 }));
    await drain(undefined, 1, ["pos_check"]);
    expect(await jobsOf(r.connectionId, "pos_check")).toMatchObject([{ status: "queued", error_class: "deferred" }]);
    const [j] = await db()<{ attempts: number }[]>`select attempts from jobs where kind = 'pos_check' and payload->>'connectionId' = ${r.connectionId}`;
    expect(j.attempts).toBe(0);
    const [lane] = await db()<{ suspended_until: Date; suspend_reason: string }[]>`select suspended_until, suspend_reason from lane_state where lane = ${posLane(r.connectionId)}`;
    expect(lane.suspend_reason).toBe("Pancake rate limit");
    expect(lane.suspended_until.getTime()).toBeGreaterThan(Date.now() + 25_000);
    expect(lane.suspended_until.getTime()).toBeLessThan(Date.now() + 31_000);
    expect((await row(r.connectionId)).status).toBe("checking");
  });

  it("nothing leaks the key", async () => {
    const { id } = await seedPosConnection(brand, { shopId: SHOP_LEAK, status: "checking" });
    await sys((tx) => tx`update pos_connections set adapter = 'pancake' where id = ${id}`);
    delete process.env.LOG_SILENT;
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a) => { out.push(a.map(String).join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a) => { out.push(a.map(String).join(" ")); });
    const urls: string[] = [];
    const answers: Array<() => Response> = [
      () => json({ success: false, error_code: 105, message: `invalid api_key ${PLANTED_KEY}` }, 403),
      () => json({ success: false, error_code: 114, message: `IP ${LEAK_IP} is not allowed` }, 403),
      () => json({ success: false, error_code: 106, message: "too many requests" }, 429, { "retry-after": "1" }),
      () => json({ success: false, message: "internal" }, 500),
      () => { throw new DOMException("The operation was aborted", "AbortError"); },
      () => new Response(`<html>${PLANTED_KEY} ${LEAK_IP}</html>`, { status: 200 }),
      () => new Response(null, { status: 302, headers: { location: `https://elsewhere.example/next?api_key=${PLANTED_KEY}` } }),
    ];
    let i = 0;
    for (const answer of answers) {
      setPosFetchForTests((async (input: RequestInfo | URL) => {
        urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return answer();
      }) as typeof fetch);
      await sys(async (tx) => {
        await tx`delete from lane_state where lane = ${posLane(id)}`;
        await tx`update jobs set status = 'cancelled' where kind = 'pos_check' and status = 'queued' and payload->>'connectionId' = ${id}`;
        await replaceKey(tx, id, PLANTED_KEY, owner, new Date(NOW.getTime() + ++i * 1000));
      });
      await drain(undefined, 2, ["pos_check"]);
    }
    setPosFetchForTests(null);
    // every answer was reached with the decrypted key (so the scan below is meaningful)
    expect(urls.length).toBe(answers.length);
    expect(urls.every((u) => u.includes(`api_key=${PLANTED_KEY}`))).toBe(true);
    const states = await jobsOf(id, "pos_check");
    expect(states.slice(-7).map((j) => j.error_class)).toEqual(["non_retryable", "non_retryable", "deferred", "error", "error", "error", "error"]);
    expect(states.at(-6)!.last_error).toBe(POS_STATUS_TEXT.ip_not_allowed);
    expect(out.length).toBeGreaterThan(0);

    const texts = [
      ...out,
      ...(await db()<{ t: string | null }[]>`select last_error as t from jobs`).map((r) => r.t ?? ""),
      ...(await db()<{ t: string | null }[]>`select result::text as t from jobs`).map((r) => r.t ?? ""),
      ...(await tableText("jobs")),
      ...(await tableText("alerts")),
      ...(await db()<{ t: string }[]>`select detail::text as t from audit_log`).map((r) => r.t),
      ...(await db()<{ t: string }[]>`select endpoint as t from pos_calls`).map((r) => r.t),
      ...(await db()<{ t: string | null }[]>`select suspend_reason as t from lane_state`).map((r) => r.t ?? ""),
      ...(await tableText("pos_connections")),
    ];
    for (const t of texts) {
      expect(t).not.toContain(PLANTED_KEY);
      expect(t).not.toContain(LEAK_IP);
    }
    // every call was recorded by its template only
    expect((await calls(id)).length).toBe(answers.length);
  });

  it("with the switch off the check calls nothing", async () => {
    const client = ids.brands.client;
    const r = await connect(SHOP_OFF, { brandId: client, accounts: ["act_demo_client"] });
    expect(await runPosCheck(r.connectionId, NOW)).toEqual({ skipped: "off" });
    expect(await calls(r.connectionId)).toEqual([]);
    await drain(undefined, 3, ["pos_check"]);
    expect(await jobsOf(r.connectionId, "pos_check")).toMatchObject([{ status: "succeeded", result: { skipped: "off" } }]);
    expect(await calls(r.connectionId)).toEqual([]);
    expect((await row(r.connectionId)).status).toBe("checking");
  });
});
