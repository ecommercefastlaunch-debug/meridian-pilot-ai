import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { PLANTED_KEY, SHOP_A, SHOP_B, enableAttribution, seedPosConnection, without0019 } from "./pos-helpers";
import { order } from "./pos-fixtures";
import type { DemoIds } from "@/demo/seed";
import { stableStringify, sha256Hex } from "@/lib/crypto";
import { NextRequest } from "next/server";
import { withBrandScope, type Tx } from "@/lib/db";
import { env } from "@/lib/env";
import { UserError } from "@/lib/errors";
import { AuthError, type Role } from "@/server/auth";
import { InboundError } from "@/server/inbound";
import { handlePosWebhook } from "@/server/pos-inbound";
import { attributionSettings, setAttributionEnabled } from "@/attribution/settings";
import { setRouteState } from "@/attribution/routes";
import { rematchOrder } from "@/attribution/match";
import { feedState } from "@/attribution/report";
import { verifiedProfit } from "@/cycle/numbers";
import { POS_STATUS_TEXT, connectPos, confirmDisconnect, disconnectPos, newHookSecret, replaceKey } from "@/pos/connect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PancakePanel } from "@/ui/pos-panels";
import * as connectModule from "@/pos/connect";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import { posLane } from "@/pos/keys";
import {
  checkAgain, confirmAmounts, confirmRoute, deleteImportedOrders, pausePos, resumePos, runDiagnosticAgain, saveCostInputs, setPurchaseAuthority,
  switchAttribution, syncNow,
} from "@/pos/owner";
import { posPanelData, posPanelSecret } from "@/ui/pos-panel-data";
import { DEMO_PASSWORD, DEMO_USERS } from "@/demo/seed";
import { SESSION_COOKIE, login } from "@/server/auth";
import { GET as secretFrame } from "@/app/connections/webhook-secret/route";

/**
 * Task 14 of the sales attribution plan: the owner's controls behind the Connections page's Pancake POS panel, and the data
 * the panel shows. Every control is the owner's, acts on its own brand's shop only and writes one audit row; none returns,
 * logs or redirects with a key or a secret. Every id is synthetic; nothing reaches Pancake.
 */
const ACCT = "act_demo_ph";
const NOW = new Date("2026-12-10T04:00:00Z"); // 10 December, 12:00 PM in Manila
const HOUR = 3_600_000;
const OFF_TEXT = "Turn on sales from Pancake POS for this brand first.";

let ids: DemoIds;
let brand: string;
let owner: { id: string; role: Role };
let operator: { id: string; role: Role };
let viewer: { id: string; role: Role };

const scoped = <T>(fn: (tx: Tx) => Promise<T>) => withBrandScope([brand], fn);
const jobsOf = (id: string, kind: string) => db()<{ idempotency_key: string; status: string; payload: Record<string, unknown>; run_after: Date; lane: string }[]>`
  select idempotency_key, status, payload, run_after, lane from jobs where kind = ${kind} and payload->>'connectionId' = ${id} order by created_at, idempotency_key`;
const auditOf = (action: string) => db()<{ actor: string; target: string | null; detail: Record<string, unknown> }[]>`
  select actor, target, detail from audit_log where brand_id = ${brand} and action = ${action} order by created_at, id`;
const comparable = (v: unknown) => stableStringify(JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x))));

beforeEach(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  operator = { id: ids.users.operator, role: "operator" };
  viewer = { id: ids.users.viewer, role: "viewer" };
});

beforeAll(() => {
  process.env.LOG_SILENT = "1";
});

/** An active shop of the brand on the demo ad account, switch on. */
async function activeShop(o: { shopId?: string; moneyConfirmed?: boolean; watermarkAt?: Date; status?: string } = {}): Promise<string> {
  await enableAttribution(brand, owner.id);
  return (await seedPosConnection(brand, { shopId: o.shopId ?? SHOP_A, accounts: [ACCT], moneyConfirmed: o.moneyConfirmed, watermarkAt: o.watermarkAt ?? NOW, status: o.status })).id;
}

/** One order of the shop through the ledger, decided as the worker would. */
async function ingest(cid: string, o: Record<string, unknown> & { id: string }, now = NOW): Promise<string> {
  const id = await sys(async (tx) => (await applyOrderSnapshot(tx, (await loadConnectionCtx(tx, cid))!, order(o), "detail", now)).orderId!);
  await sys((tx) => rematchOrder(tx, id, now));
  return id;
}
const formOrder = (id: string, shop = SHOP_A) => ({
  id, shop_id: shop, link: "https://shop.example/p", cod: 1200, total_price: 1200, status: 16,
  inserted_at: "2026-12-08T02:00:00", updated_at: "2026-12-08T08:00:00",
  status_history: [{ status: 0, updated_at: "2026-12-08T02:00:00" }, { status: 16, updated_at: "2026-12-08T08:00:00" }],
});

describe("sales attribution: the owner's purchase authority (R8)", () => {
  it("R8 confirming the amounts does not change the authority", async () => {
    const cid = await activeShop();
    const window = { from: "2026-12-01", to: "2026-12-07" };
    const before = comparable(await sys((tx) => verifiedProfit(tx, brand, window, NOW)));
    await scoped((tx) => confirmAmounts(tx, brand, cid, owner, NOW));
    expect((await scoped((tx) => attributionSettings(tx, brand))).purchaseAuthority).toBe("crm");
    expect(comparable(await sys((tx) => verifiedProfit(tx, brand, window, NOW)))).toBe(before);
    const [c] = await db()<{ money_confirmed_at: Date; money_confirmed_by: string }[]>`select money_confirmed_at, money_confirmed_by from pos_connections where id = ${cid}`;
    expect([c.money_confirmed_at.toISOString(), c.money_confirmed_by]).toEqual([NOW.toISOString(), owner.id]);
    expect(await auditOf("pos.amounts_confirmed")).toEqual([{ actor: `user:${owner.id}`, target: cid, detail: { shopId: SHOP_A } }]);
    // confirming again changes nothing and writes nothing
    await scoped((tx) => confirmAmounts(tx, brand, cid, owner, new Date(NOW.getTime() + HOUR)));
    expect(await auditOf("pos.amounts_confirmed")).toHaveLength(1);
    // only an owner confirms
    await expect(scoped((tx) => confirmAmounts(tx, brand, cid, operator, NOW))).rejects.toBeInstanceOf(AuthError);
  });

  it("R8 only an owner switches the authority, with the confirmation, and can switch back", async () => {
    const cid = await activeShop();
    await expect(scoped((tx) => setPurchaseAuthority(tx, brand, "pos", operator, { confirmed: true }))).rejects.toBeInstanceOf(AuthError);
    const unticked = await scoped((tx) => setPurchaseAuthority(tx, brand, "pos", owner, { confirmed: false })).catch((e) => e);
    expect(unticked).toBeInstanceOf(UserError);
    expect(unticked.message).toBe("Confirm that Pancake should be the source for sales and profit.");
    const early = await scoped((tx) => setPurchaseAuthority(tx, brand, "pos", owner, { confirmed: true })).catch((e) => e);
    expect(early).toBeInstanceOf(UserError);
    expect(early.message).toBe("Confirm the sample amounts first.");
    expect((await scoped((tx) => attributionSettings(tx, brand))).purchaseAuthority).toBe("crm");
    await scoped((tx) => confirmAmounts(tx, brand, cid, owner, NOW));
    await scoped((tx) => setPurchaseAuthority(tx, brand, "pos", owner, { confirmed: true }));
    expect((await scoped((tx) => attributionSettings(tx, brand))).purchaseAuthority).toBe("pos");
    expect(await auditOf("attribution.authority")).toEqual([{ actor: `user:${owner.id}`, target: brand, detail: { from: "crm", to: "pos" } }]);
    // the same value again writes nothing; back to crm needs only the owner
    await scoped((tx) => setPurchaseAuthority(tx, brand, "pos", owner, { confirmed: true }));
    await expect(scoped((tx) => setPurchaseAuthority(tx, brand, "crm", operator, { confirmed: false }))).rejects.toBeInstanceOf(AuthError);
    await scoped((tx) => setPurchaseAuthority(tx, brand, "crm", owner, { confirmed: false }));
    expect((await scoped((tx) => attributionSettings(tx, brand))).purchaseAuthority).toBe("crm");
    expect((await auditOf("attribution.authority")).map((a) => a.detail)).toEqual([{ from: "crm", to: "pos" }, { from: "pos", to: "crm" }]);
  });

  it("R8 a paused or switched-off brand cannot make Pancake the source", async () => {
    const cid = await activeShop({ moneyConfirmed: true, status: "paused" });
    const paused = await scoped((tx) => setPurchaseAuthority(tx, brand, "pos", owner, { confirmed: true })).catch((e) => e);
    expect(paused.message).toBe("Confirm the sample amounts first.");
    await db()`update pos_connections set status = 'active' where id = ${cid}`;
    await sys((tx) => setAttributionEnabled(tx, brand, false, owner));
    const off = await scoped((tx) => setPurchaseAuthority(tx, brand, "pos", owner, { confirmed: true })).catch((e) => e);
    expect(off.message).toBe(OFF_TEXT);
  });

  it("R8 nothing but the owner's control writes purchase_authority", () => {
    const root = path.resolve(import.meta.dirname, "..", "src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(f)) files.push(p);
      }
    };
    walk(root);
    // an assignment (update ... set purchase_authority =), or the column named in an insert's column list or an upsert
    const writes = (text: string) => /purchase_authority\s*=/.test(text)
      || /insert\s+into\s+attribution_settings\s*\([^)]*purchase_authority/i.test(text)
      || /excluded\.purchase_authority/i.test(text);
    expect(writes("insert into attribution_settings (brand_id, enabled, purchase_authority) values ($1, true, 'pos')")).toBe(true);
    expect(writes("insert into attribution_settings (brand_id) values ($1) on conflict (brand_id) do update set purchase_authority = excluded.purchase_authority")).toBe(true);
    expect(writes("select purchase_authority from attribution_settings")).toBe(false);
    const writers = files.filter((f) => writes(readFileSync(f, "utf8"))).map((f) => path.relative(root, f));
    expect(writers).toEqual([path.join("pos", "owner.ts")]);
  });
});

describe("sales attribution: the owner's controls", () => {
  it("confirming a route re-matches its orders", async () => {
    const cid = await activeShop();
    await sys((tx) => setRouteState(tx, cid, brand, "form", "provisional", ["ad_id", "p_utm_content"], "system:diagnostic", NOW));
    const a = await ingest(cid, formOrder("830001"));
    const b = await ingest(cid, formOrder("830002"));
    const current = () => db()<{ order_id: string; provisional: boolean; route_config_version: number }[]>`
      select order_id, provisional, route_config_version from pos_order_matches where is_current and order_id = any(${[a, b]}::uuid[]) order by order_id`;
    expect((await current()).map((m) => m.provisional)).toEqual([true, true]);
    await expect(scoped((tx) => confirmRoute(tx, brand, cid, "form", operator, NOW))).rejects.toBeInstanceOf(AuthError);
    expect(await scoped((tx) => confirmRoute(tx, brand, cid, "form", owner, NOW))).toBe(2);
    const queued = await db()<{ idempotency_key: string; run_after: Date }[]>`select idempotency_key, run_after from jobs where kind = 'attr_rematch' and payload->>'orderId' = any(${[a, b]}) and idempotency_key like '%:route:%'`;
    expect(queued.map((j) => j.idempotency_key).sort()).toEqual([`attr_rematch:${a}:route:2`, `attr_rematch:${b}:route:2`].sort());
    for (const j of queued) expect(j.run_after.getTime()).toBeLessThanOrEqual(Date.now());
    await drain(undefined, 50, ["attr_rematch"]);
    expect(await current()).toEqual([a, b].sort().map((order_id) => ({ order_id, provisional: false, route_config_version: 2 })));
    expect((await auditOf("pos.route_confirmed")).map((r) => r.detail)).toEqual([{ route: "form", version: 2, orders: 2 }]);
    // a route that cannot carry an ad id has nothing to confirm
    const manual = await scoped((tx) => confirmRoute(tx, brand, cid, "manual", owner, NOW)).catch((e) => e);
    expect(manual).toBeInstanceOf(UserError);
  });

  it("I8 confirming a route over many orders queues them all in one statement, due now, behind default reads", async () => {
    const cid = await activeShop();
    await sys((tx) => setRouteState(tx, cid, brand, "form", "provisional", ["ad_id", "p_utm_content"], "system:diagnostic", NOW));
    // 120 orders on the route, stored directly (the ledger path is proven elsewhere)
    await sys((tx) => tx`insert into pos_orders (brand_id, connection_id, order_external_id, first_seen_at, order_kind, route_key)
      select ${brand}, ${cid}, (830100 + g)::text, ${NOW}, 'sale', 'form' from generate_series(1, 120) g`);
    let inserts = 0;
    const counting = (tx: Tx) => new Proxy(tx, {
      apply(target, self, args) {
        if (Array.isArray(args[0]) && args[0].join("").includes("insert into jobs")) inserts += 1;
        return Reflect.apply(target as never, self, args);
      },
    });
    expect(await scoped((tx) => confirmRoute(counting(tx), brand, cid, "form", owner, NOW))).toBe(120);
    expect(inserts).toBe(1);
    const jobs = await db()<{ n: number; p: number; late: number }[]>`
      select count(*)::int as n, min(priority)::int as p, count(*) filter (where run_after > created_at + interval '1 minute')::int as late
      from jobs where kind = 'attr_rematch' and idempotency_key like '%:route:2' and payload->>'orderId' in (select id::text from pos_orders where connection_id = ${cid})`;
    expect(jobs[0]).toEqual({ n: 120, p: 120, late: 0 });
  });

  it("costs are versioned", async () => {
    const cid = await activeShop();
    const input = { effectiveDate: "2026-12-01", currency: "PHP", cogsBasis: "per_order" as const, cogsValue: 40000n, outboundShippingMinor: 8500n, failedDeliveryMinor: 12000n, returnCostMinor: 5000n, paymentFeeBp: 250, otherVariableMinor: 1000n };
    await expect(scoped((tx) => saveCostInputs(tx, brand, cid, input, operator, NOW))).rejects.toBeInstanceOf(AuthError);
    await scoped((tx) => saveCostInputs(tx, brand, cid, input, owner, NOW));
    const later = new Date(NOW.getTime() + HOUR);
    await scoped((tx) => saveCostInputs(tx, brand, cid, { ...input, cogsValue: 45000n }, owner, later));
    const rows = await db()<{ cogs_value: bigint; verified_by: string; verified_at: Date; superseded_at: Date | null }[]>`
      select cogs_value, verified_by, verified_at, superseded_at from pos_cost_inputs where connection_id = ${cid} order by created_at, cogs_value`;
    expect(rows.map((r) => [r.cogs_value, r.verified_by, r.verified_at.toISOString(), r.superseded_at?.toISOString() ?? null])).toEqual([
      [40000n, owner.id, NOW.toISOString(), later.toISOString()],
      [45000n, owner.id, later.toISOString(), null],
    ]);
    expect(await auditOf("pos.costs_saved")).toHaveLength(2);
    // a percentage above 100% and a negative amount are refused in plain words
    for (const bad of [{ ...input, cogsBasis: "percent" as const, cogsValue: 10001n }, { ...input, outboundShippingMinor: -1n }, { ...input, effectiveDate: "2026-02-30" }, { ...input, paymentFeeBp: 10001 }])
      await expect(scoped((tx) => saveCostInputs(tx, brand, cid, bad, owner, NOW))).rejects.toBeInstanceOf(UserError);
  });

  it("deleting imported orders needs the typed word", async () => {
    const cid = await activeShop();
    await ingest(cid, formOrder("830101"));
    await db()`insert into crm_events (brand_id, source, external_id, event_type, occurred_at, value_minor, currency)
      values (${brand}, 'csv', '830101', 'purchase', ${NOW}, 120000, 'PHP')`;
    const crmBefore = comparable(await db()`select * from crm_events where brand_id = ${brand} order by id`);
    // a connected shop would import its orders again: disconnect it first
    const live = await scoped((tx) => deleteImportedOrders(tx, brand, cid, owner, "DELETE")).catch((e) => e);
    expect(live.message).toBe("Disconnect the shop first. A connected shop would import its orders again.");
    await scoped((tx) => disconnectPos(tx, brand, cid, owner));
    for (const typed of ["", "delete", "DELETE IT", "yes"]) {
      const err = await scoped((tx) => deleteImportedOrders(tx, brand, cid, owner, typed)).catch((e) => e);
      expect(err).toBeInstanceOf(UserError);
      expect(err.message).toBe("Type DELETE to remove this shop and its imported orders.");
    }
    await expect(scoped((tx) => deleteImportedOrders(tx, brand, cid, operator, "DELETE"))).rejects.toBeInstanceOf(AuthError);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${cid}`)[0].n).toBe(1);
    const held = (await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${cid}`)[0].n;
    expect(await scoped((tx) => deleteImportedOrders(tx, brand, cid, owner, " DELETE "))).toBe(held);
    for (const table of ["pos_orders", "pos_shop_accounts", "pos_routes", "pos_sync_intervals", "pos_order_refresh", "pos_connections"])
      expect((await db().unsafe(`select count(*)::int as n from ${table} where ${table === "pos_connections" ? "id" : "connection_id"} = $1`, [cid]))[0].n).toBe(0);
    expect(comparable(await db()`select * from crm_events where brand_id = ${brand} order by id`)).toBe(crmBefore);
    expect((await auditOf("pos.shop_removed")).map((a) => a.detail)).toEqual([{ shopId: SHOP_A, orders: held }]);
  });

  it("T14-R3 a shop whose orders also go to another brand is not removed", async () => {
    const other = ids.brands.shop;
    const cid = await activeShop();
    await sys((tx) => tx`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id)
      values (${brand}, ${cid}, 'tag', 'side-shop', ${other}), (${brand}, ${cid}, 'tag', 'main-shop', ${brand})`);
    const mine = await ingest(cid, { ...formOrder("830111"), tags: [{ id: 2, name: "main-shop" }] });
    const theirs = await ingest(cid, { ...formOrder("830112"), tags: [{ id: 1, name: "side-shop" }] });
    expect(await db()`select id, brand_id from pos_orders where connection_id = ${cid} order by order_external_id`).toEqual([
      { id: mine, brand_id: brand }, { id: theirs, brand_id: other },
    ]);
    await scoped((tx) => disconnectPos(tx, brand, cid, owner));
    const snapshot = async () => comparable(await db()`
      select (select count(*)::int from pos_orders where connection_id = ${cid}) as orders,
        (select count(*)::int from pos_order_matches m join pos_orders o on o.id = m.order_id where o.connection_id = ${cid}) as matches,
        (select count(*)::int from pos_brand_rules where connection_id = ${cid}) as rules,
        (select count(*)::int from pos_shop_accounts where connection_id = ${cid}) as accounts,
        (select count(*)::int from pos_routes where connection_id = ${cid}) as routes,
        (select count(*)::int from pos_connections where id = ${cid}) as connection`);
    const before = await snapshot();
    const refusal = "Some orders of this shop belong to another brand, so it cannot be removed here. Nothing was deleted.";
    const err = await scoped((tx) => deleteImportedOrders(tx, brand, cid, owner, "DELETE")).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe(refusal);
    expect(await snapshot()).toBe(before);
    expect(await auditOf("pos.shop_removed")).toEqual([]);
    // a rule that sends orders to another brand is enough, even before any such order arrived
    await db()`delete from pos_orders where id = ${theirs}`;
    const ruleOnly = await scoped((tx) => deleteImportedOrders(tx, brand, cid, owner, "DELETE")).catch((e) => e);
    expect(ruleOnly.message).toBe(refusal);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where id = ${mine}`)[0].n).toBe(1);
    // with only the brand's own rule left, the shop is removed with its one order
    await db()`delete from pos_brand_rules where connection_id = ${cid} and target_brand_id = ${other}`;
    expect(await scoped((tx) => deleteImportedOrders(tx, brand, cid, owner, "DELETE"))).toBe(1);
    expect((await auditOf("pos.shop_removed")).map((a) => a.detail)).toEqual([{ shopId: SHOP_A, orders: 1 }]);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_connections where id = ${cid}`)[0].n).toBe(0);
  });

  it("Review Focus 5: pressing Sync now five times in a minute queues one reconcile", async () => {
    const cid = await activeShop();
    const presses: boolean[] = [];
    for (let i = 0; i < 5; i++) presses.push(await scoped((tx) => syncNow(tx, brand, cid, owner, new Date(NOW.getTime() + i * 5_000))));
    expect(presses).toEqual([true, false, false, false, false]);
    const jobs = await jobsOf(cid, "pos_reconcile");
    expect(jobs.map((j) => j.idempotency_key)).toEqual([`pos_reconcile:${cid}:manual:${NOW.toISOString()}`]);
    expect(jobs[0].lane).toBe(posLane(cid));
    expect(await auditOf("pos.sync_requested")).toHaveLength(1);
    await expect(scoped((tx) => syncNow(tx, brand, cid, viewer, NOW))).rejects.toBeInstanceOf(AuthError);
    // a shop that is not reading orders is told so
    await db()`update pos_connections set status = 'needs_attention', status_code = 'key_refused' where id = ${cid}`;
    await expect(scoped((tx) => syncNow(tx, brand, cid, owner, NOW))).rejects.toBeInstanceOf(UserError);
    // and so is a brand whose switch is off
    await db()`update pos_connections set status = 'active', status_code = null where id = ${cid}`;
    await sys((tx) => setAttributionEnabled(tx, brand, false, owner));
    expect((await scoped((tx) => syncNow(tx, brand, cid, owner, NOW)).catch((e) => e)).message).toBe(OFF_TEXT);
  });

  it("the diagnostic's Run again queues a manual run, with the typed order numbers when there are some", async () => {
    const cid = await activeShop();
    expect(await scoped((tx) => runDiagnosticAgain(tx, brand, cid, owner, NOW))).toBe(true);
    expect(await scoped((tx) => runDiagnosticAgain(tx, brand, cid, owner, NOW))).toBe(false);
    expect(await scoped((tx) => runDiagnosticAgain(tx, brand, cid, owner, NOW, ["#EX-1001", "EX-1002", "09170000000", "EX-1001"]))).toBe(true);
    const jobs = await jobsOf(cid, "pos_diagnose");
    expect(jobs.map((j) => j.payload)).toEqual([
      { connectionId: cid, kind: "manual", refs: [] },
      { connectionId: cid, kind: "manual", refs: ["EX-1001", "EX-1002"] },
    ]);
    for (const j of jobs) expect([j.lane, j.idempotency_key.startsWith(`pos_diagnose:${cid}:manual:`), j.run_after.getTime() <= Date.now()]).toEqual([posLane(cid), true, true]);
    // a phone number is never stored, not even in a job's payload
    expect(JSON.stringify(await db()`select payload from jobs where kind = 'pos_diagnose'`)).not.toContain("09170000000");
    const many = Array.from({ length: 31 }, (_, i) => `EX-${2000 + i}`);
    expect((await scoped((tx) => runDiagnosticAgain(tx, brand, cid, owner, NOW, many)).catch((e) => e)).message).toBe("Type at most 30 order numbers.");
    // a shop that needs attention may run it (T10-R1); a paused one may not
    await db()`update pos_connections set status = 'needs_attention', status_code = 'ids_not_as_documented' where id = ${cid}`;
    expect(await scoped((tx) => runDiagnosticAgain(tx, brand, cid, owner, new Date(NOW.getTime() + 60_000)))).toBe(true);
    await db()`update pos_connections set status = 'paused', status_code = null where id = ${cid}`;
    await expect(scoped((tx) => runDiagnosticAgain(tx, brand, cid, owner, NOW))).rejects.toBeInstanceOf(UserError);
  });

  it("after a check gives up, Run again queues the check once more", async () => {
    const cid = await activeShop({ status: "needs_attention" });
    await db()`update pos_connections set status_code = 'unreachable' where id = ${cid}`;
    expect(await scoped((tx) => checkAgain(tx, brand, cid, owner, NOW))).toBe(true);
    // the shop is checking again: a second press is told so, and adds nothing
    expect((await scoped((tx) => checkAgain(tx, brand, cid, owner, new Date(NOW.getTime() + 5_000))).catch((e) => e)).message).toBe("Run again is for a shop that needs attention.");
    const [c] = await db()<{ status: string; status_code: string | null }[]>`select status, status_code from pos_connections where id = ${cid}`;
    expect(c).toEqual({ status: "checking", status_code: null });
    expect((await jobsOf(cid, "pos_check")).map((j) => j.idempotency_key)).toEqual([`pos_check:${cid}:again:${NOW.toISOString()}`]);
    // an active shop has nothing to run again
    await db()`update pos_connections set status = 'active' where id = ${cid}`;
    await expect(scoped((tx) => checkAgain(tx, brand, cid, owner, NOW))).rejects.toBeInstanceOf(UserError);
  });

  it("a check that gives up twice in a minute is queued again each time, and the status follows the queue", async () => {
    const cid = await activeShop({ status: "needs_attention" });
    const giveUp = () => db()`update pos_connections set status = 'needs_attention', status_code = 'unreachable' where id = ${cid}`;
    const state = async () => (await db()<{ status: string; status_code: string | null }[]>`select status, status_code from pos_connections where id = ${cid}`)[0];
    await giveUp();
    expect(await scoped((tx) => checkAgain(tx, brand, cid, owner, NOW))).toBe(true);
    await drain(undefined, 50, ["pos_check"]);
    await giveUp();
    const second = new Date(NOW.getTime() + 20_000);
    expect(await scoped((tx) => checkAgain(tx, brand, cid, owner, second))).toBe(true);
    const jobs = await jobsOf(cid, "pos_check");
    expect(jobs).toHaveLength(2);
    expect(jobs.filter((j) => j.status === "queued").map((j) => j.idempotency_key)).toEqual([`pos_check:${cid}:again:${second.toISOString()}`]);
    expect(await state()).toEqual({ status: "checking", status_code: null });
    expect(await auditOf("pos.check_requested")).toHaveLength(2);
    // a press that queues nothing (the same instant again) leaves the shop as it is and writes nothing
    await db()`update jobs set status = 'failed' where kind = 'pos_check' and payload->>'connectionId' = ${cid}`;
    await giveUp();
    expect(await scoped((tx) => checkAgain(tx, brand, cid, owner, second))).toBe(false);
    expect(await state()).toEqual({ status: "needs_attention", status_code: "unreachable" });
    expect(await auditOf("pos.check_requested")).toHaveLength(2);
  });

  it("turning the switch on queues the check that was skipped while it was off", async () => {
    await sys((tx) => setAttributionEnabled(tx, brand, true, owner));
    const r = await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: [ACCT], actor: owner, now: NOW }));
    await sys((tx) => setAttributionEnabled(tx, brand, false, owner));
    await drain(undefined, 50, ["pos_check"]);
    const [skipped] = await db()<{ result: Record<string, unknown> }[]>`select result from jobs where kind = 'pos_check' and payload->>'connectionId' = ${r.connectionId}`;
    expect(skipped.result).toEqual({ skipped: "off" });
    await expect(scoped((tx) => switchAttribution(tx, brand, true, operator, NOW))).rejects.toBeInstanceOf(AuthError);
    expect(await scoped((tx) => switchAttribution(tx, brand, true, owner, NOW))).toBe(1);
    expect((await jobsOf(r.connectionId, "pos_check")).map((j) => [j.idempotency_key, j.status])).toEqual([
      [`pos_check:${r.connectionId}:${NOW.toISOString()}`, "succeeded"],
      [`pos_check:${r.connectionId}:on:${NOW.toISOString()}`, "queued"],
    ]);
    // already on: nothing more
    expect(await scoped((tx) => switchAttribution(tx, brand, true, owner, NOW))).toBe(0);
    // off and on again while the new check still waits: nothing more either
    await scoped((tx) => switchAttribution(tx, brand, false, owner, NOW));
    expect(await scoped((tx) => switchAttribution(tx, brand, true, owner, new Date(NOW.getTime() + HOUR)))).toBe(0);
  });

  it("turning the switch on queues the report that was skipped while it was off, with its order numbers", async () => {
    const cid = await activeShop();
    expect(await scoped((tx) => runDiagnosticAgain(tx, brand, cid, owner, NOW, ["EX-1001"]))).toBe(true);
    await sys((tx) => setAttributionEnabled(tx, brand, false, owner));
    await drain(undefined, 50, ["pos_diagnose"]);
    const [skipped] = await jobsOf(cid, "pos_diagnose");
    expect((await db()<{ result: Record<string, unknown> }[]>`select result from jobs where idempotency_key = ${skipped.idempotency_key}`)[0].result).toEqual({ skipped: "off" });
    const on = new Date(NOW.getTime() + HOUR);
    expect(await scoped((tx) => switchAttribution(tx, brand, true, owner, on))).toBe(1);
    const jobs = await jobsOf(cid, "pos_diagnose");
    expect(jobs.map((j) => [j.idempotency_key, j.status, j.payload, j.lane])).toEqual([
      [skipped.idempotency_key, "succeeded", { connectionId: cid, kind: "manual", refs: ["EX-1001"] }, posLane(cid)],
      [`pos_diagnose:${cid}:on:${on.toISOString()}`, "queued", { connectionId: cid, kind: "manual", refs: ["EX-1001"] }, posLane(cid)],
    ]);
    expect(jobs[1].run_after.getTime()).toBeLessThanOrEqual(Date.now());
    // the same press again queues nothing more
    await scoped((tx) => switchAttribution(tx, brand, false, owner, on));
    expect(await scoped((tx) => switchAttribution(tx, brand, true, owner, on))).toBe(0);
  });

  it("T14-R2 a paused shop stays paused when its key is saved again, and only Resume checks it", async () => {
    const cid = await activeShop();
    await scoped((tx) => pausePos(tx, brand, cid, owner));
    const status = async () => (await db()<{ status: string; key_saved_at: Date }[]>`select status, key_saved_at from pos_connections where id = ${cid}`)[0];
    expect((await status()).status).toBe("paused");
    const later = new Date(NOW.getTime() + HOUR);
    await scoped((tx) => replaceKey(tx, brand, cid, "PK_TEST_PAUSED_0001", owner, later));
    expect(await status()).toEqual({ status: "paused", key_saved_at: later });
    const again = new Date(NOW.getTime() + 2 * HOUR);
    await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: "PK_TEST_PAUSED_0002", adAccountIds: [ACCT], actor: owner, now: again }));
    expect(await status()).toEqual({ status: "paused", key_saved_at: again });
    expect(await jobsOf(cid, "pos_check")).toEqual([]);
    // Resume is the only way out, and it queues the check
    await expect(scoped((tx) => resumePos(tx, brand, cid, operator, NOW))).rejects.toBeInstanceOf(AuthError);
    await scoped((tx) => resumePos(tx, brand, cid, owner, again));
    expect((await status()).status).toBe("checking");
    expect((await jobsOf(cid, "pos_check")).map((j) => j.idempotency_key)).toEqual([`pos_check:${cid}:resume:${again.toISOString()}`]);
    expect((await auditOf("pos.paused")).length + (await auditOf("pos.resumed")).length).toBe(2);
    await expect(scoped((tx) => resumePos(tx, brand, cid, owner, again))).rejects.toBeInstanceOf(UserError);
  });

  it("T14-R2 disconnecting clears a secret that was never shown", async () => {
    await enableAttribution(brand, owner.id);
    const r = await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: [ACCT], actor: owner, now: NOW }));
    await scoped((tx) => disconnectPos(tx, brand, r.connectionId, owner));
    const [c] = await db()<{ pending_secret_ciphertext: string | null; pending_secret_key_version: number | null }[]>`
      select pending_secret_ciphertext, pending_secret_key_version from pos_connections where id = ${r.connectionId}`;
    expect(c).toEqual({ pending_secret_ciphertext: null, pending_secret_key_version: null });
    expect(await scoped((tx) => posPanelSecret(tx, brand, r.connectionId, owner))).toBeNull();
  });

  it("the owner's controls act on their own brand's shop only", async () => {
    const cid = await activeShop();
    const other = ids.brands.shop;
    const otherOwner = { id: owner.id, role: "owner" as Role };
    const attempts: Array<(tx: Tx) => Promise<unknown>> = [
      (tx) => confirmAmounts(tx, other, cid, otherOwner, NOW),
      (tx) => confirmRoute(tx, other, cid, "form", otherOwner, NOW),
      (tx) => syncNow(tx, other, cid, otherOwner, NOW),
      (tx) => runDiagnosticAgain(tx, other, cid, otherOwner, NOW),
      (tx) => checkAgain(tx, other, cid, otherOwner, NOW),
      (tx) => pausePos(tx, other, cid, otherOwner),
      (tx) => resumePos(tx, other, cid, otherOwner, NOW),
      (tx) => deleteImportedOrders(tx, other, cid, otherOwner, "DELETE"),
      (tx) => saveCostInputs(tx, other, cid, { effectiveDate: "2026-12-01", currency: "PHP", cogsBasis: "per_order", cogsValue: 1n, outboundShippingMinor: 0n, failedDeliveryMinor: 0n, returnCostMinor: 0n, paymentFeeBp: 0, otherVariableMinor: 0n }, otherOwner, NOW),
    ];
    await enableAttribution(other, owner.id);
    for (const attempt of attempts) {
      for (const run of [sys, <T,>(fn: (tx: Tx) => Promise<T>) => withBrandScope([other], fn)]) {
        const err = (await run(attempt).catch((e) => e)) as Error;
        expect(err).toBeInstanceOf(UserError);
        expect(err.message).toBe("That Pancake connection does not exist.");
      }
    }
    const [c] = await db()<{ status: string; money_confirmed_at: Date | null }[]>`select status, money_confirmed_at from pos_connections where id = ${cid}`;
    expect(c).toEqual({ status: "active", money_confirmed_at: null });
    expect(await db()`select 1 from jobs where payload->>'connectionId' = ${cid}`).toEqual([]);
  });

  it("no status write is left ungated", () => {
    expect("setConnectionStatus" in connectModule).toBe(false);
    const diag = readFileSync(path.resolve(import.meta.dirname, "..", "src", "pos", "diagnostic.ts"), "utf8");
    expect(diag).not.toContain("setConnectionStatus");
  });
});

describe("sales attribution: a disconnected shop (T14-R1)", () => {
  it("confirming a retired shop's amounts lets the brand's amounts show", async () => {
    const watermark = new Date(NOW.getTime() - 3 * 24 * HOUR);
    await enableAttribution(brand, owner.id);
    const a = await seedPosConnection(brand, { shopId: SHOP_A, accounts: [ACCT], moneyConfirmed: false, watermarkAt: watermark });
    await sys((tx) => setRouteState(tx, a.id, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, watermark));
    await ingest(a.id, formOrder("830201"), watermark);
    await scoped((tx) => disconnectPos(tx, brand, a.id, owner));
    await seedPosConnection(brand, { shopId: SHOP_B, accounts: [ACCT], moneyConfirmed: true, watermarkAt: NOW });
    const before = await scoped((tx) => feedState(tx, brand, NOW));
    expect([before.moneyConfirmed, before.retired]).toEqual([false, [{ id: a.id, shop: SHOP_A, status: "disconnected" }]]);
    // the panel matches the retired shop by its connection, and prints its label cleaned
    await db()`update pos_connections set shop_label = ${"Old <b>shop</b>\u202E"} where id = ${a.id}`;
    const panel = await scoped((tx) => posPanelData(tx, brand, NOW));
    expect(panel!.retired).toEqual([{ connectionId: a.id, shop: "Old 'b'shop'/b'" }]);
    const ui = readFileSync(path.resolve(import.meta.dirname, "..", "src", "ui", "pos-panels.tsx"), "utf8");
    expect(ui).toContain("r.connectionId === shop.id");
    expect(ui).not.toContain("r.shop === shop.shop");
    expect(panel!.disconnected.map((d) => [d.id, d.canConfirmAmounts, d.canRemove])).toEqual([[a.id, true, true]]);
    await scoped((tx) => confirmAmounts(tx, brand, a.id, owner, NOW));
    expect((await scoped((tx) => feedState(tx, brand, NOW))).moneyConfirmed).toBe(true);
    expect((await auditOf("pos.amounts_confirmed")).map((r) => r.target)).toEqual([a.id]);
  });

  it("removing a disconnected shop clears the days it kept unsynced", async () => {
    const watermark = new Date(NOW.getTime() - 3 * 24 * HOUR);
    await enableAttribution(brand, owner.id);
    const a = await seedPosConnection(brand, { shopId: SHOP_A, accounts: [ACCT], moneyConfirmed: false, watermarkAt: watermark });
    await ingest(a.id, formOrder("830301"), watermark);
    await scoped((tx) => disconnectPos(tx, brand, a.id, owner));
    const before = await scoped((tx) => feedState(tx, brand, NOW));
    expect([before.status, before.stale, before.notSyncedSince?.toISOString(), before.moneyConfirmed]).toEqual(["disconnected", true, watermark.toISOString(), false]);
    expect(await scoped((tx) => deleteImportedOrders(tx, brand, a.id, owner, "DELETE"))).toBe(1);
    const after = await scoped((tx) => feedState(tx, brand, NOW));
    expect([after.connected, after.status, after.stale, after.notSyncedSince, after.retired]).toEqual([false, null, false, null, []]);
    // a shop connected later starts clean
    await seedPosConnection(brand, { shopId: SHOP_B, accounts: [ACCT], moneyConfirmed: true, watermarkAt: NOW });
    const fresh = await scoped((tx) => feedState(tx, brand, NOW));
    expect([fresh.status, fresh.stale, fresh.moneyConfirmed, fresh.retired]).toEqual(["active", false, true, []]);
  });
});

describe("sales attribution: the Connections panel's data", () => {
  it("the panel data never holds the key or the secret", async () => {
    await enableAttribution(brand, owner.id);
    const r = await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: [ACCT], actor: owner, now: NOW }));
    const [c] = await db()<{ key_ciphertext: string; hook_secret_sha256: string; pending_secret_ciphertext: string }[]>`
      select key_ciphertext, hook_secret_sha256, pending_secret_ciphertext from pos_connections where id = ${r.connectionId}`;
    const pending = JSON.stringify(await scoped((tx) => posPanelData(tx, brand, NOW)));
    const secret = (await scoped((tx) => posPanelSecret(tx, brand, r.connectionId, owner)))!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const shown = JSON.stringify(await scoped((tx) => posPanelData(tx, brand, NOW)));
    for (const text of [pending, shown])
      for (const bad of [PLANTED_KEY, secret, c.key_ciphertext, c.hook_secret_sha256, c.pending_secret_ciphertext, "key_ciphertext", "hook_secret_sha256"]) expect(text).not.toContain(bad);
    const data = JSON.parse(shown);
    expect(data.connection).toMatchObject({ id: r.connectionId, hookId: r.hookId, webhookUrl: `${env().APP_URL.replace(/\/+$/, "")}/api/pos/pancake/${r.hookId}`, secretPending: false });
    expect(JSON.parse(pending).connection.secretPending).toBe(true);
  });

  it("the panel says when the feed is waiting", async () => {
    const old = new Date(NOW.getTime() - 7 * HOUR);
    const cid = await activeShop({ watermarkAt: old });
    await db()`update pos_connections set last_reconciled_at = ${old} where id = ${cid}`;
    const p = (await scoped((tx) => posPanelData(tx, brand, NOW)))!;
    expect(p.reconcileLine!.startsWith("Last reconciled ")).toBe(true);
    expect(p.reconcileLine!.endsWith("Waiting for the next data refresh. Press Sync now to read Pancake now.")).toBe(true);
    // fresh: no waiting line
    await db()`update pos_connections set watermark_at = ${NOW}, last_reconciled_at = ${NOW} where id = ${cid}`;
    expect((await scoped((tx) => posPanelData(tx, brand, NOW)))!.reconcileLine).not.toContain("Waiting");
    await db()`update pos_connections set status = 'needs_attention', status_code = 'key_refused' where id = ${cid}`;
    const q = (await scoped((tx) => posPanelData(tx, brand, NOW)))!;
    expect(q.statusLine).toBe(`Needs attention: ${POS_STATUS_TEXT.key_refused}`);
    expect(q.connection!.canCheckAgain).toBe(true);
    // the Mac is not online in tests: the waiting tasks are named
    expect(q.waiting).toEqual(expect.any(Number));
    expect(q.macLine).toBe(`Mac offline: ${q.waiting} tasks waiting`);
  });

  it("the panel shows the switch, the routes, the failed count checks and both-source orders", async () => {
    expect(await scoped((tx) => posPanelData(tx, brand, NOW))).toMatchObject({ settings: { enabled: false }, connection: null, shops: [] });
    const cid = await activeShop();
    await sys((tx) => setRouteState(tx, cid, brand, "form", "provisional", ["ad_id", "p_utm_content"], "system:diagnostic", NOW));
    const report = { routes: [{ route: "form", orders: 19, fields: {}, matched: 15, verdict: "can_confirm" }, { route: "manual", orders: 3, fields: {}, matched: 0, verdict: "cannot_carry" }],
      money: { currencies: { PHP: 22 }, unknownCurrency: 0, badAmount: 0, samples: [{ displayRef: "EX-1", amount: "PHP 1,200.00", placedManila: "Dec 8, 10:00 AM" }] } };
    await db()`insert into pos_diagnostic_runs (connection_id, brand_id, kind, state, sample_size, report, created_at) values (${cid}, ${brand}, 'auto', 'done', 22, ${db().json(report as never)}, ${NOW})`;
    await db()`insert into pos_sync_intervals (brand_id, connection_id, kind, basis, range_start, range_end, state)
      values (${brand}, ${cid}, 'count_check', 'inserted_at', '2026-12-08T16:00:00Z', '2026-12-09T16:00:00Z', 'failed')`;
    const o = await ingest(cid, formOrder("830401"));
    await db()`insert into pos_order_xref (order_id, brand_id, source, external_id) values (${o}, ${brand}, 'crm', '830401')`;
    const p = (await scoped((tx) => posPanelData(tx, brand, NOW)))!;
    expect(p.settings).toMatchObject({ enabled: true, purchaseAuthority: "crm" });
    expect(p.routes.map((r) => [r.route, r.label, r.state, r.orders, r.canConfirm])).toEqual([["form", "Form", "provisional", 19, true], ["manual", "Typed in", "disabled", 3, false]]);
    expect(p.connection!.samples).toEqual(report.money.samples);
    expect(p.connection!.amountsLine).toBe("Do these match what POS shows?");
    expect(p.countMismatchDays).toEqual(["2026-12-09"]);
    expect(p.crmLine).toBe("1 order records arrive through both the CRM import and Pancake. Only the chosen source is counted.");
    expect(p.accounts).toEqual([expect.objectContaining({ metaId: ACCT, linked: true })]);
    await scoped((tx) => confirmAmounts(tx, brand, cid, owner, NOW));
    expect((await scoped((tx) => posPanelData(tx, brand, NOW)))!.connection!.amountsLine).toMatch(/^Amounts: confirmed by you on /);
  });

  it("I5 the panel says how many ads reuse an existing post and lists them, read-only, names cleaned", async () => {
    await activeShop();
    const ad = (n: number) => `1202100000000${String(n).padStart(5, "0")}`;
    // 22 existing-post ads: 2 tracked, 14 not tracked per ad, 6 that cannot be checked; and one ordinary ad that is not counted
    const states = [...Array(2).fill("ok"), ...Array(10).fill("missing"), ...Array(4).fill("hardcoded"), ...Array(6).fill("unverifiable")];
    for (const [i, state] of [...states.entries(), [22, "missing"] as const]) {
      const name = i === 0 ? "Promo https://shop.example/MARKER_NOTE" : `Post ad ${i}`;
      await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, management)
        values (${brand}, ${ACCT}, 'ad', ${ad(i)}, null, null, ${name}, 'ACTIVE', 'ACTIVE', 'monitor_only')`;
      await db()`insert into attr_tag_audit (brand_id, ad_account_meta_id, ad_meta_id, uses_existing_post, tag_state, checked_at)
        values (${brand}, ${ACCT}, ${ad(i)}, ${i < 22}, ${state}, ${NOW})`;
    }
    const before = await db()<{ n: number }[]>`select count(*)::int as n from jobs`;
    const p = (await scoped((tx) => posPanelData(tx, brand, NOW)))!;
    const e = p.tagAudit.existingPost;
    expect(e.line).toBe("22 ads reuse an existing post: 14 not tracked, 6 cannot be checked");
    expect(e.ads).toHaveLength(20);
    expect(e.more).toBe(2);
    // not tracked first, then cannot be checked, then tracked; each with its state and the mark
    expect(e.ads[0]).toEqual({ adMetaId: ad(2), name: "Post ad 2", state: "missing", label: "Not tracked", mark: "reuses a post" });
    expect(e.ads.map((a) => a.state)).toEqual([...Array(10).fill("missing"), ...Array(4).fill("hardcoded"), ...Array(6).fill("unverifiable")]);
    expect(e.ads.every((a) => a.mark === "reuses a post")).toBe(true);
    expect(e.ads.map((a) => a.adMetaId)).not.toContain(ad(22));
    // a name holding a link is cleaned
    const text = JSON.stringify(e);
    expect(text).not.toContain("https://");
    expect(text).not.toContain("MARKER_");
    // read-only: nothing queued, nothing written
    expect((await db()<{ n: number }[]>`select count(*)::int as n from jobs`)[0].n).toBe(before[0].n);
  });

  it("I9 the panel says when the webhook last brought a change, and on an active shop silent for a day says to check Pancake", async () => {
    const cid = await activeShop();
    const line = async () => (await scoped((tx) => posPanelData(tx, brand, NOW)))!.shops.find((x) => x.id === cid)!.webhookLine;
    // just connected: nothing yet, and no alarm
    expect(await line()).toBe("Webhook: no change received yet");
    // connected two days ago and still nothing: check Pancake
    await sys((tx) => tx`update pos_connections set key_saved_at = ${new Date(NOW.getTime() - 48 * HOUR)} where id = ${cid}`);
    expect(await line()).toBe("Webhook: no change received yet. Nothing in a day: check that the webhook is still on in Pancake (Settings › Apps › Webhook/API).");
    await sys((tx) => tx`update pos_connections set last_hint_at = ${new Date(NOW.getTime() - 2 * HOUR)} where id = ${cid}`);
    expect(await line()).toBe("Webhook: last change received Dec 10, 10:00 AM");
    await sys((tx) => tx`update pos_connections set last_hint_at = ${new Date(NOW.getTime() - 25 * HOUR)} where id = ${cid}`);
    expect(await line()).toBe("Webhook: last change received Dec 9, 11:00 AM. Nothing in a day: check that the webhook is still on in Pancake (Settings › Apps › Webhook/API).");
    // a paused shop is not expected to hear anything: no hint
    await sys((tx) => tx`update pos_connections set status = 'paused' where id = ${cid}`);
    expect(await line()).toBe("Webhook: last change received Dec 9, 11:00 AM");
  });

  it("M11/M12 Disconnect asks for a typed word, and the Pancake source control says Autopilot keeps the CRM figures", async () => {
    await activeShop();
    const data = (await scoped((tx) => posPanelData(tx, brand, NOW)))!;
    const page = renderToStaticMarkup(createElement(PancakePanel, { brandName: "Brand", data, msg: undefined, error: undefined }));
    expect(page).toContain("Type DISCONNECT to erase this shop&#x27;s key and stop reading it");
    expect(page).toContain("Autopilot&#x27;s decisions keep using the CRM figures until you approve that separately.");
    // the server checks the word, whatever the form sends
    for (const typed of ["", "disconnect now", "DELETE"]) expect(() => confirmDisconnect(typed)).toThrow("Type DISCONNECT to erase this shop's key and stop reading it.");
    expect(() => confirmDisconnect(" DISCONNECT ")).not.toThrow();
  });

  it("T14 an owner of another brand asking for this brand's connection secret gets nothing, and the secret is not consumed", async () => {
    await enableAttribution(brand, owner.id);
    const r = await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: [ACCT], actor: owner, now: NOW }));
    const other = ids.brands.shop;
    // the other brand's scope and id, this brand's connection
    expect(await withBrandScope([other], (tx) => posPanelSecret(tx, other, r.connectionId, owner))).toBeNull();
    // both brands in scope, but the role was computed for the other brand
    expect(await withBrandScope([other, brand], (tx) => posPanelSecret(tx, other, r.connectionId, owner))).toBeNull();
    expect(await auditOf("pos.hook_secret_shown")).toEqual([]);
    const [pending] = await db()<{ p: boolean }[]>`select pending_secret_ciphertext is not null as p from pos_connections where id = ${r.connectionId}`;
    expect(pending.p).toBe(true);
    // this brand's owner still gets it, once
    const secret = await scoped((tx) => posPanelSecret(tx, brand, r.connectionId, owner));
    expect(typeof secret).toBe("string");
  });

  it("the secret is shown once and never leaves the server-rendered body", async () => {
    await enableAttribution(brand, owner.id);
    const r = await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: [ACCT], actor: owner, now: NOW }));
    // a viewer's and an operator's call throw and leave it in place
    for (const who of [viewer, operator]) await expect(scoped((tx) => posPanelSecret(tx, brand, r.connectionId, who))).rejects.toBeInstanceOf(AuthError);
    const first = await scoped((tx) => posPanelSecret(tx, brand, r.connectionId, owner));
    expect(typeof first).toBe("string");
    expect(await scoped((tx) => posPanelSecret(tx, brand, r.connectionId, owner))).toBeNull();
    const [c] = await db()<{ hook_secret_sha256: string }[]>`select hook_secret_sha256 from pos_connections where id = ${r.connectionId}`;
    expect(sha256Hex(first!)).toBe(c.hook_secret_sha256);
    // one audit row, with an empty detail, for the one showing
    const shownRows = await auditOf("pos.hook_secret_shown");
    expect(shownRows).toEqual([{ actor: `user:${owner.id}`, target: r.connectionId, detail: {} }]);
    expect((await scoped((tx) => posPanelData(tx, brand, NOW)))!.connection!.secretShownAt).not.toBeNull();
    for (const t of (await db()`select t::text as t from audit_log t`).map((x) => String(x.t))) expect(t).not.toContain(first!);
    const actions = readFileSync(path.resolve(import.meta.dirname, "..", "src", "app", "actions-pos.ts"), "utf8");
    expect(actions).not.toContain("hookSecret");
    expect(actions).not.toContain("once=");
    const panels = readFileSync(path.resolve(import.meta.dirname, "..", "src", "ui", "pos-panels.tsx"), "utf8");
    expect(panels).not.toContain('"use client"');
    expect(panels).not.toContain("'use client'");
  });

  it("the secret is shown in its own framed document, never in the page's payload, and only to the owner's frame", async () => {
    await enableAttribution(brand, owner.id);
    const r = await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: [ACCT], actor: owner, now: NOW }));
    const [c] = await db()<{ hook_secret_sha256: string }[]>`select hook_secret_sha256 from pos_connections where id = ${r.connectionId}`;
    const pending = async () => (await db()<{ p: boolean }[]>`select pending_secret_ciphertext is not null as p from pos_connections where id = ${r.connectionId}`)[0].p;
    const session = async (who: "owner" | "viewer") => (await login(DEMO_USERS[who], DEMO_PASSWORD)).token;
    const ask = async (token: string | null, headers: Record<string, string> = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" }, conn = r.connectionId) => {
      const res = await secretFrame(new NextRequest(`http://localhost:3200/connections/webhook-secret?b=${brand}&c=${conn}`, {
        headers: { ...headers, ...(token ? { cookie: `${SESSION_COOKIE}=${token}` } : {}) },
      }));
      return { status: res.status, headers: res.headers, body: await res.text() };
    };
    const found = (body: string) => body.match(/<code>([A-Za-z0-9_-]{20,})<\/code>/)?.[1] ?? null;
    // not the owner, not signed in, not a same-origin frame, a prefetch, another brand's connection: nothing is taken
    const ownerToken = await session("owner");
    for (const attempt of [
      await ask(await session("viewer")),
      await ask(null),
      await ask(ownerToken, { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" }),
      await ask(ownerToken, { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" }),
      await ask(ownerToken, { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin", "sec-purpose": "prefetch" }),
      await ask(ownerToken, undefined, "00000000-0000-4000-8000-000000000000"),
    ]) {
      expect(found(attempt.body)).toBeNull();
      expect(attempt.body).not.toContain("Copy this now.");
    }
    expect(await pending()).toBe(true);
    // the owner's frame shows it once, in a document no cache keeps and only this site may frame
    const first = await ask(ownerToken);
    expect(first.status).toBe(200);
    expect(first.body).toContain("Copy this now. It is shown once.");
    const secret = found(first.body)!;
    expect(sha256Hex(secret)).toBe(c.hook_secret_sha256);
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(first.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await pending()).toBe(false);
    const again = await ask(ownerToken);
    expect(found(again.body)).toBeNull();
    expect(again.body).toMatch(/Secret shown on .+\. Lost it\? Make a new one\./);
    expect(await auditOf("pos.hook_secret_shown")).toEqual([{ actor: `user:${owner.id}`, target: r.connectionId, detail: {} }]);
    // the page itself never takes the secret, so its payload (kept by the browser's router for Back) never holds it
    const page = readFileSync(path.resolve(import.meta.dirname, "..", "src", "app", "connections", "page.tsx"), "utf8");
    expect(page).not.toMatch(/posPanelSecret|takePendingSecret/);
  });

  it("every Pancake action is the owner's, and none changes the tag helper", () => {
    const src = readFileSync(path.resolve(import.meta.dirname, "..", "src", "app", "actions-pos.ts"), "utf8");
    const actions = [...src.matchAll(/export async function (\w+)\(fd: FormData\)/g)].map((m) => m[1]);
    expect(actions).toEqual(expect.arrayContaining(["connectPosAction", "replaceKeyAction", "newHookSecretAction", "disconnectPosAction", "enableAttributionAction",
      "confirmAmountsAction", "setAuthorityAction", "confirmRouteAction", "syncNowAction", "runDiagnosticAction", "saveCostsAction"]));
    expect((src.match(/runAction\(fd, \["owner"\]/g) ?? []).length).toBe(actions.length);
    expect(src).not.toMatch(/tag_helper|tagHelper/);
    expect(src).not.toMatch(/log\.|console\./);
    // the actions' modules do not load the diagnostic (and with it the adapters, the ledger and matching)
    const owner = readFileSync(path.resolve(import.meta.dirname, "..", "src", "pos", "owner.ts"), "utf8");
    expect(owner).not.toMatch(/from "(?:\.\/|@\/pos\/)diagnostic"/);
    expect(src).not.toMatch(/from "@\/pos\/diagnostic"/);
    const refs = readFileSync(path.resolve(import.meta.dirname, "..", "src", "pos", "refs.ts"), "utf8");
    expect([...refs.matchAll(/from "([^"]+)"/g)].map((m) => m[1])).toEqual(["@/lib/untrusted"]);
  });

  it("a new webhook secret replaces the old one", async () => {
    await enableAttribution(brand, owner.id);
    const r = await scoped((tx) => connectPos(tx, { brandId: brand, shopId: SHOP_A, apiKey: PLANTED_KEY, adAccountIds: [ACCT], actor: owner, now: NOW }));
    await db()`update pos_connections set status = 'active' where id = ${r.connectionId}`;
    const old = (await scoped((tx) => posPanelSecret(tx, brand, r.connectionId, owner)))!;
    await scoped((tx) => newHookSecret(tx, brand, r.connectionId, owner, NOW));
    const fresh = (await scoped((tx) => posPanelSecret(tx, brand, r.connectionId, owner)))!;
    const [c] = await db()<{ hook_secret_sha256: string; hook_id: string }[]>`select hook_secret_sha256, hook_id from pos_connections where id = ${r.connectionId}`;
    expect([sha256Hex(old) === c.hook_secret_sha256, sha256Hex(fresh) === c.hook_secret_sha256, c.hook_id]).toEqual([false, true, r.hookId]);
    // every refusal of the receiver answers 404 (T8-R1)
    const refused = await handlePosWebhook(r.hookId, JSON.stringify({ id: "830501", shop_id: SHOP_A }), old, NOW).catch((e) => e);
    expect(refused).toBeInstanceOf(InboundError);
    expect(refused.status).toBe(404);
    expect((await handlePosWebhook(r.hookId, JSON.stringify({ id: "830501", shop_id: SHOP_A }), fresh, NOW)).status).toBe(200);
    const replaced = await auditOf("pos.hook_secret_replaced");
    expect(replaced).toHaveLength(1);
    for (const row of await db()`select detail::text as d from audit_log where brand_id = ${brand}`) for (const s of [old, fresh]) expect(String(row.d)).not.toContain(s);
  });

  it("Review Focus 1: without 0019 the panel is absent", async () => {
    await without0019(async (tx) => {
      expect(await posPanelData(tx, brand, NOW)).toBeNull();
    });
  });
});
