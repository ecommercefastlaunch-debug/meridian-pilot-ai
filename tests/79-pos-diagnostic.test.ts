import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { setNow } from "./cycle-helpers";
import { ADSET_A, ADSET_B, AD_A, AD_B, CAMPAIGN_1, SHOP_A, SHOP_B, enableAttribution, seedAd, seedPosConnection, seedSpend } from "./pos-helpers";
import { fixtureOrders, order } from "./pos-fixtures";
import type { DemoIds } from "@/demo/seed";
import { SimPosAdapter, SimShop, type SimFault } from "@/pos/sim";
import { enqueuePosJob, reconcileSlot } from "@/pos/keys";
import { applyOrderSnapshot, loadConnectionCtx, markDirty } from "@/pos/ledger";
import { PosApiError, type RawOrder } from "@/pos/types";
import { loadConnection } from "@/pos/connect";
import { confirmRoute } from "@/pos/owner";
import { posPanelData } from "@/ui/pos-panel-data";
import { withBrandScope } from "@/lib/db";
import { HANDLERS } from "@/jobs/handlers";
import type { JobRow } from "@/jobs/queue";
import { MAX_REFS, UNKNOWN_AD_LABEL, buildDiagnostic, contractOf, inspectFile, runDiagnose, type DiagnosticReport } from "@/pos/diagnostic";

/**
 * Task 10 of the sales attribution plan: the 30-order diagnostic. Connecting a shop reads its 30 most recent orders (one list
 * page, one detail read each), stores them through the normal path, and writes a report of attribution coverage, the ads
 * matched, conflicts and what tracking is missing, before any history is imported. The same report runs offline over a file.
 * Every shop is the simulated shop; every id and value is synthetic.
 */
const ACCT = "act_demo_ph";
const NOW = new Date("2026-12-10T04:00:00Z");
/** The backfill cutoff: the moment the shop was connected. Every fixture order was updated in the 30 days before it. */
const CUTOFF = new Date("2026-12-09T16:00:00Z");
const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "pos", "orders.json");
const LIST = "GET /shops/{shop}/orders";
const DETAIL = "GET /shops/{shop}/orders/{order}";
const LINK = "https://shop.example/p/serum";

let ids: DemoIds;
let brand: string;

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  await enableAttribution(brand, ids.users.owner);
  await seedAd(brand, ACCT, { ad: AD_A, adset: ADSET_A, campaign: CAMPAIGN_1, name: "Ad A (test)" });
  await seedAd(brand, ACCT, { ad: AD_B, adset: ADSET_B, campaign: CAMPAIGN_1, name: "Ad B (test)" });
  // both ads delivered the day before the first fixture order; 120210000000000901 and 902 are seeded nowhere
  for (const ad of [AD_A, AD_B]) await seedSpend(brand, ACCT, ad, "2026-11-30", 50_000n, { impressions: 1000 });
  await setNow(NOW);
});

const shop = async (shopId: string) => (await seedPosConnection(brand, { shopId, accounts: [ACCT], watermarkAt: CUTOFF })).id;
const put = (cid: string, raw: Record<string, unknown>) => sys((tx) => SimShop.put(tx, cid, raw));
const fault = (cid: string, f: SimFault) => sys((tx) => SimShop.fault(tx, cid, f));
const calls = async (cid: string, endpoint?: string) =>
  (await db()<{ n: number }[]>`select count(*)::int as n from pos_calls where connection_id = ${cid} and (${endpoint ?? null}::text is null or endpoint = ${endpoint ?? null})`)[0].n;
const runRow = async (runId: string) =>
  (await db()<{ kind: string; state: string; sample_size: number; report: DiagnosticReport }[]>`select kind, state, sample_size, report from pos_diagnostic_runs where id = ${runId}`)[0];
const jobKeys = async (cid: string, kind: string) =>
  (await db()<{ idempotency_key: string }[]>`select idempotency_key from jobs where kind = ${kind} and payload->>'connectionId' = ${cid} order by idempotency_key`).map((r) => r.idempotency_key);
const counts = (r: DiagnosticReport) => Object.fromEntries(Object.entries(r.classes).map(([k, v]) => [k, v.count]));
const sorted = (a: string[]) => [...a].sort();
const matchOf = async (cid: string, displayRef: string) =>
  db()<{ state: string; provisional: boolean; route_config_version: number | null }[]>`
    select m.state, m.provisional, m.route_config_version from pos_order_matches m join pos_orders o on o.id = m.order_id
    where o.connection_id = ${cid} and o.display_ref = ${displayRef} order by m.decided_at`;

/** The A1.1 shop: the 30 fixture rows, run once and shared by the tests that read its result. */
let a11: Promise<{ cid: string; runId: string; contractOk: boolean; callsBefore: number }> | null = null;
function fixtureShop() {
  a11 ??= (async () => {
    const cid = await shop(SHOP_A);
    for (const raw of fixtureOrders()) await put(cid, raw);
    const callsBefore = await calls(cid);
    const r = await runDiagnose(cid, NOW);
    return { cid, runId: r.runId, contractOk: r.contractOk, callsBefore };
  })();
  return a11;
}

describe("sales attribution: the 30-order diagnostic", () => {
  it("A1.1 the diagnostic tells the classes apart", async () => {
    const { cid, runId, contractOk } = await fixtureShop();
    expect(contractOk).toBe(true);
    const { report } = await runRow(runId);
    expect(report.sampleSize).toBe(30);
    expect(counts(report)).toEqual({ matched: 15, missing_id: 6, unresolved_macro: 2, invalid_format: 1, unknown_ad: 2, conflict: 2, wrong_shop: 1, non_meta: 1 });
    expect(report.money.unknownCurrency).toBe(1);
    expect(report.conflicts).toEqual({ ids_disagree: 2, wrong_account: 0, hierarchy_mismatch: 0, ad_not_delivering: 0 });
    // each class lists its own order numbers
    expect(sorted(report.classes.matched.orders)).toEqual(Array.from({ length: 15 }, (_, i) => String(10401 + i)));
    expect(sorted(report.classes.missing_id.orders)).toEqual(["10416", "10417", "10418", "10427", "10428", "10429"]);
    expect(sorted(report.classes.unresolved_macro.orders)).toEqual(["10419", "10420"]);
    expect(report.classes.invalid_format.orders).toEqual(["10421"]);
    expect(sorted(report.classes.unknown_ad.orders)).toEqual(["10422", "10423"]);
    expect(sorted(report.classes.conflict.orders)).toEqual(["10424", "10425"]);
    expect(report.classes.non_meta.orders).toEqual(["10426"]);
    expect(report.classes.wrong_shop.orders).toEqual(["10430"]);
    // the ads matched, with the names Ads Pilot already holds; the unknown ads by reason, each with its own words
    expect(report.matchedAds).toEqual([
      { adMetaId: AD_A, adName: "Ad A (test)", orders: 8 },
      { adMetaId: AD_B, adName: "Ad B (test)", orders: 7 },
    ]);
    expect(report.unknownAds).toEqual({ not_in_mirror: 2, insights_not_synced: 0, delivery_unknown: 0 });
    expect(UNKNOWN_AD_LABEL).toEqual({
      not_in_mirror: "Not in Ads Pilot yet",
      insights_not_synced: "Waiting for Meta's numbers",
      delivery_unknown: "Ads Pilot cannot confirm the ad was running that day",
    });
    // 29 orders of this shop stored, the other shop's row refused
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${cid}`)[0].n).toBe(29);
    expect(report.money.currencies).toEqual({ PHP: 28, XXX: 1 });
    // the contract, per route, the stages and the payment evidence
    expect(report.contract).toMatchObject({ idIsKey: true, listDetailAgree: true, timeForm: "utc_no_zone", neededFields: 12, listFields: 12, detailFields: 12 });
    const routes = Object.fromEntries(report.routes.map((r) => [r.route, r]));
    expect(routes.form).toMatchObject({ orders: 25, matched: 15, verdict: "needs_check" });
    expect(routes.form.fields).toMatchObject({ ad_id: 20, p_utm_content: 22, link: 25 });
    expect(routes.manual).toMatchObject({ orders: 3, matched: 0, verdict: "cannot_carry" });
    expect(routes.marketplace).toMatchObject({ orders: 1, matched: 0, verdict: "cannot_carry" });
    expect(Object.values(report.stages).reduce((a, b) => a + (b ?? 0), 0)).toBe(29);
    expect(report.stages.collected).toBeGreaterThan(0);
    expect(report.unknownStatusCodes).toEqual([]);
    expect(report.historyHasTimes).toBe(true);
    expect(report.payment.cod.cod).toBe(28);
    // which source supplies which field: no hint arrived, so the webhook supplies none
    expect(report.sources.hinted).toBe(0);
    expect(report.sources.fields.ad_id).toEqual(["list", "detail"]);
  });

  it("the sample is 31 reads and goes through the normal path", async () => {
    const cid = await shop("900301");
    for (let i = 1; i <= 30; i++)
      await put(cid, order({ id: `93010000000000${String(i).padStart(2, "0")}`, display_id: String(20000 + i), shop_id: "900301", ad_id: AD_A, link: LINK, inserted_at: `2026-12-0${1 + (i % 5)}T0${i % 10}:00:00`, updated_at: `2026-12-06T0${i % 10}:00:00` }));
    const before = await calls(cid);
    const r = await runDiagnose(cid, NOW);
    expect(r.contractOk).toBe(true);
    expect((await calls(cid)) - before).toBe(31);
    expect((await calls(cid, LIST)) + (await calls(cid, DETAIL))).toBe(31);
    expect(await calls(cid, LIST)).toBe(1);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${cid} and applied_from = 'detail'`)[0].n).toBe(30);
    const runs = await db()<{ kind: string; sample_size: number }[]>`select kind, sample_size from pos_diagnostic_runs where connection_id = ${cid}`;
    expect(runs).toEqual([{ kind: "auto", sample_size: 30 }]);
  });

  it("the sample is the 30 most recent orders, picked by their own times and never by the provider's order", async () => {
    const cid = await shop("900302");
    // 35 orders, put newest first, so the list's own order (newest put last) starts with the oldest: the 5 oldest must still
    // be left out
    for (let i = 35; i >= 1; i--)
      await put(cid, order({ id: `93020000000000${String(i).padStart(2, "0")}`, display_id: String(30000 + i), shop_id: "900302", link: LINK,
        inserted_at: new Date(Date.UTC(2026, 11, 1, i)).toISOString().slice(0, 19), updated_at: "2026-12-08T00:00:00" }));
    const r = await runDiagnose(cid, NOW);
    const { report } = await runRow(r.runId);
    expect(report.sampleSize).toBe(30);
    const all = Object.values(report.classes).flatMap((c) => c.orders);
    expect(sorted(all)).toEqual(Array.from({ length: 30 }, (_, i) => String(30006 + i)));
  });

  it("a clean sample starts the import by itself, a broken contract does not", async () => {
    const { cid } = await fixtureShop();
    expect(await jobKeys(cid, "pos_backfill")).toEqual([`pos_backfill:${cid}:start`]);
    expect(await jobKeys(cid, "pos_reconcile")).toEqual([`pos_reconcile:${cid}:${reconcileSlot(NOW).toISOString()}`]);
    // R1/R7: everything it queued is due now; nothing arms a future run
    const late = await db()`select 1 from jobs where payload->>'connectionId' = ${cid} and run_after > created_at + interval '1 minute'`;
    expect(late).toHaveLength(0);
    expect((await loadConnection(db(), cid))!.status).toBe("active");

    const broken = await shop("900303");
    await put(broken, order({ id: "9303000000000001", display_id: "40001", shop_id: "900303", ad_id: AD_A, link: LINK }));
    await put(broken, order({ id: "9303000000000002", display_id: "40002", shop_id: "900303", ad_id: AD_B, link: LINK }));
    // the detail path does not answer for an id the list gave: ids do not behave as documented
    await fault(broken, { type: "detail_404", orderId: "9303000000000002" });
    const r = await runDiagnose(broken, NOW);
    expect(r.contractOk).toBe(false);
    const c = (await loadConnection(db(), broken))!;
    expect([c.status, c.statusCode]).toEqual(["needs_attention", "ids_not_as_documented"]);
    expect(await jobKeys(broken, "pos_backfill")).toEqual([]);
    expect(await jobKeys(broken, "pos_reconcile")).toEqual([]);
    // nothing applied on an unproven contract (T5-R1), so nothing to re-match either
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${broken}`)[0].n).toBe(0);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_routes where connection_id = ${broken}`)[0].n).toBe(0);
    const row = await runRow(r.runId);
    expect(row.state).toBe("contract_failed");
    expect(row.report.contract).toMatchObject({ idIsKey: false });
  });

  it("routes the sample supports start provisional, the others disabled", async () => {
    const cid = await shop("900304");
    await put(cid, order({ id: "9304000000000001", display_id: "50001", shop_id: "900304", ad_id: AD_A, p_utm_content: AD_A, link: LINK }));
    await put(cid, order({ id: "9304000000000002", display_id: "50002", shop_id: "900304", link: LINK }));
    await put(cid, order({ id: "9304000000000003", display_id: "50003", shop_id: "900304", conversation_id: "conv_test_1" }));
    await put(cid, order({ id: "9304000000000004", display_id: "50004", shop_id: "900304", conversation_id: "conv_test_2" }));
    await runDiagnose(cid, NOW);
    const routes = await db()<{ route_key: string; state: string; ad_fields: string[]; config_version: number }[]>`
      select route_key, state, ad_fields, config_version from pos_routes where connection_id = ${cid} and superseded_at is null order by route_key`;
    expect(routes).toEqual([
      { route_key: "chat", state: "disabled", ad_fields: ["ad_id"], config_version: 1 },
      { route_key: "form", state: "provisional", ad_fields: ["ad_id", "p_utm_content"], config_version: 1 },
    ]);
    // a second run whose sample still carries no id on a route changes no route
    await runDiagnose(cid, NOW, { kind: "manual" });
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_routes where connection_id = ${cid}`)[0].n).toBe(2);
  });

  it("C1 a route the first sample could not support becomes provisional once a later sample carries an id, and can be confirmed", async () => {
    const cid = await shop("900319");
    await put(cid, order({ id: "9404000000000001", display_id: "91901", shop_id: "900319", conversation_id: "conv_test_9" }));
    await put(cid, order({ id: "9404000000000002", display_id: "91902", shop_id: "900319", ad_id: AD_A, link: LINK }));
    await runDiagnose(cid, NOW);
    const open = () => db()<{ route_key: string; state: string; config_version: number }[]>`
      select route_key, state, config_version from pos_routes where connection_id = ${cid} and superseded_at is null order by route_key`;
    expect(await open()).toEqual([
      { route_key: "chat", state: "disabled", config_version: 1 },
      { route_key: "form", state: "provisional", config_version: 1 },
    ]);
    // the owner sees a confirm control on the chat route anyway: it can carry an ad id
    const panel1 = (await withBrandScope([brand], (tx) => posPanelData(tx, brand, NOW)))!;
    const chat1 = panel1.shops.find((s) => s.id === cid)!.routes.find((r) => r.route === "chat")!;
    expect(chat1).toMatchObject({ state: "disabled", canConfirm: true });

    // a later order on the chat route carries an ad id: the next sample moves the route to provisional (a new version)
    await put(cid, order({ id: "9404000000000003", display_id: "91903", shop_id: "900319", conversation_id: "conv_test_10", ad_id: AD_B }));
    await runDiagnose(cid, NOW, { kind: "manual" });
    expect(await open()).toEqual([
      { route_key: "chat", state: "provisional", config_version: 2 },
      { route_key: "form", state: "provisional", config_version: 1 },
    ]);
    // the order the first sample stored on that route is decided again under the new version
    expect(await matchOf(cid, "91901")).toContainEqual({ state: "unattributed", provisional: true, route_config_version: 2 });
    expect((await matchOf(cid, "91903")).at(-1)).toEqual({ state: "matched", provisional: true, route_config_version: 2 });
    const panel2 = (await withBrandScope([brand], (tx) => posPanelData(tx, brand, NOW)))!;
    expect(panel2.shops.find((s) => s.id === cid)!.routes.find((r) => r.route === "chat")).toMatchObject({ state: "provisional", canConfirm: true });

    // confirmed: verified, and the order is matched for good
    await withBrandScope([brand], (tx) => confirmRoute(tx, brand, cid, "chat", { id: ids.users.owner, role: "owner" }, NOW));
    await drain(undefined, 50, ["attr_rematch"]);
    expect((await open()).find((r) => r.route_key === "chat")).toEqual({ route_key: "chat", state: "verified", config_version: 3 });
    expect((await matchOf(cid, "91903")).at(-1)).toEqual({ state: "matched", provisional: false, route_config_version: 3 });
  });

  it("I2 the report says, without values, whether prepaid amounts, refund records and exchanges were seen, and flags a return placed before its original", async () => {
    // a plain sample: none of the three seen
    const plain = await shop("900320");
    await put(plain, order({ id: "9405000000000001", display_id: "92001", shop_id: "900320", total_price: 500, cod: 500, link: LINK }));
    const a = (await runRow((await runDiagnose(plain, NOW)).runId)).report;
    expect(a.contractChecks).toEqual({ prepaidSeen: false, refunds: { field: "refunds", seen: false }, exchangeSeen: false, exchangeRules: 0, returnsBeforeOriginal: { count: 0, orders: [] } });

    // a shop with a kind rule for exchanges: a prepaid order, a refund record, an exchange, and a return placed BEFORE the order it names
    const busy = (await seedPosConnection(brand, { shopId: "900321", accounts: [ACCT], watermarkAt: CUTOFF,
      contract: { kindRules: [{ field: "order_kind_code", equals: "EX", kind: "exchange" }], refundField: "refund_list" } })).id;
    await put(busy, order({ id: "9407000000000001", display_id: "92101", shop_id: "900321", total_price: 777, prepaid: 777, link: LINK }));
    await put(busy, order({ id: "9407000000000002", display_id: "92102", shop_id: "900321", total_price: 500, cod: 500,
      refund_list: [{ id: "rf_test_1", amount: 100, inserted_at: "2026-12-02T00:00:00" }], link: LINK }));
    await put(busy, order({ id: "9407000000000003", display_id: "92103", shop_id: "900321", total_price: 500, order_kind_code: "EX", link: LINK }));
    await put(busy, order({ id: "9407000000000004", display_id: "92104", shop_id: "900321", total_price: 300, inserted_at: "2026-12-01T01:00:00", updated_at: "2026-12-03T00:00:00",
      order_returned_ids: ["9407000000000005"] }));
    await put(busy, order({ id: "9407000000000005", display_id: "92105", shop_id: "900321", total_price: 300, inserted_at: "2026-12-02T01:00:00", updated_at: "2026-12-02T01:00:00" }));
    const b = (await runRow((await runDiagnose(busy, NOW)).runId)).report;
    expect(b.contractChecks).toEqual({ prepaidSeen: true, refunds: { field: "refund_list", seen: true }, exchangeSeen: true, exchangeRules: 1, returnsBeforeOriginal: { count: 1, orders: ["92104"] } });
    // no amount rides along with the flags
    expect(JSON.stringify(b.contractChecks)).not.toMatch(/777|100|rf_test/);
    // the panel says it in words
    const panel = (await withBrandScope([brand], (tx) => posPanelData(tx, brand, NOW)))!;
    const lines = panel.shops.find((s) => s.id === busy)!.checkLines;
    expect(lines).toEqual([
      "Prepaid amounts seen: yes",
      "Refund records seen (refund_list): yes",
      "Exchange or replacement orders seen: yes",
      "1 return was placed before the order it points to (92104). The link may run the other way: check these in POS before trusting returns.",
    ]);
  });

  it("the report holds no customer data", async () => {
    const { cid, runId } = await fixtureShop();
    const text = JSON.stringify((await runRow(runId)).report);
    expect(text).not.toContain("MARKER_");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("shop.example");
    // the stored orders carry no customer field either
    const stored = JSON.stringify(await db()`select * from pos_orders where connection_id = ${cid}`, (_k, v) => (typeof v === "bigint" ? String(v) : v));
    expect(stored).not.toContain("MARKER_");

    // provider text where an order number or a currency code should be, and an ad name holding a link, never ride along
    const odd = await shop("900308");
    await db()`update meta_objects set name = ${"Ad A https://shop.example/MARKER_NOTE"} where meta_id = ${AD_A} and level = 'ad'`;
    try {
      await put(odd, order({ id: "9308000000000001", display_id: "MARKER_NAME 0917", shop_id: "900308", ad_id: AD_A, link: LINK }));
      await put(odd, order({ id: "9308000000000002", display_id: "80102", shop_id: "900308", order_currency: "MARKER_NOTE https://shop.example/", link: LINK }));
      await put(odd, order({ id: "9308000000000003", display_id: "80103", shop_id: SHOP_B, link: `${LINK}?MARKER_PHONE`, bill_full_name: "MARKER_NAME" }));
      const r = await runDiagnose(odd, NOW);
      const report = (await runRow(r.runId)).report;
      const oddText = JSON.stringify(report);
      expect(oddText).not.toContain("MARKER_");
      expect(oddText).not.toContain("https://");
      expect(oddText).not.toContain("shop.example");
      expect(report.classes.matched.orders).toEqual(["(no order number)"]);
      expect(report.matchedAds).toEqual([{ adMetaId: AD_A, adName: "Ad A", orders: 1 }]);
    } finally {
      await db()`update meta_objects set name = ${"Ad A (test)"} where meta_id = ${AD_A} and level = 'ad'`;
    }
  });

  it("routes exist before any match is made, and stored matches keep the real route state", async () => {
    const { cid, runId } = await fixtureShop();
    const { report } = await runRow(runId);
    // manual orders: route disabled in the ledger, missing an id in the report
    for (const ref of ["10427", "10428", "10429"]) {
      expect(await matchOf(cid, ref)).toEqual([{ state: "route_disabled", provisional: false, route_config_version: 1 }]);
      expect(report.classes.missing_id.orders).toContain(ref);
    }
    expect(await matchOf(cid, "10426")).toEqual([{ state: "route_disabled", provisional: false, route_config_version: 1 }]);
    expect(report.classes.non_meta.orders).toEqual(["10426"]);
    // form orders: one decision each, made under the route the diagnostic created, provisional
    expect(await matchOf(cid, "10401")).toEqual([{ state: "matched", provisional: true, route_config_version: 1 }]);
    expect(await matchOf(cid, "10422")).toEqual([{ state: "unknown_ad", provisional: true, route_config_version: 1 }]);
    const unversioned = await db()`select 1 from pos_order_matches m join pos_orders o on o.id = m.order_id
      where o.connection_id = ${cid} and coalesce(m.route_config_version, 0) = 0`;
    expect(unversioned).toHaveLength(0);
  });

  it("three sample amounts in Manila time", async () => {
    const cid = await shop("900305");
    await put(cid, order({ id: "9305000000000001", display_id: "60001", shop_id: "900305", total_price: 1299, inserted_at: "2026-12-01T16:30:00", updated_at: "2026-12-02T00:00:00" }));
    await put(cid, order({ id: "9305000000000002", display_id: "60002", shop_id: "900305", total_price: 899, inserted_at: "2026-11-30T01:00:00", updated_at: "2026-12-02T00:00:00" }));
    await put(cid, order({ id: "9305000000000003", display_id: "60003", shop_id: "900305", total_price: "99900", order_currency: "PHP100", inserted_at: "2026-11-29T01:00:00", updated_at: "2026-12-02T00:00:00" }));
    await put(cid, order({ id: "9305000000000004", display_id: "60004", shop_id: "900305", total_price: 500, inserted_at: "2026-11-28T01:00:00", updated_at: "2026-12-02T00:00:00" }));
    // newer, but its amount cannot be valued: never a sample
    await put(cid, order({ id: "9305000000000005", display_id: "60005", shop_id: "900305", total_price: 1299, order_currency: "XXX", inserted_at: "2026-12-03T00:00:00", updated_at: "2026-12-03T00:00:00" }));
    const r = await runDiagnose(cid, NOW);
    const { report } = await runRow(r.runId);
    expect(report.money.samples).toEqual([
      { displayRef: "60001", amount: "PHP 1,299.00", placedManila: "Dec 2, 12:30 AM" },
      { displayRef: "60002", amount: "PHP 899.00", placedManila: "Nov 30, 9:00 AM" },
      { displayRef: "60003", amount: "PHP 999.00", placedManila: "Nov 29, 9:00 AM" },
    ]);
    expect(report.money.currencies).toEqual({ PHP: 3, PHP100: 1, XXX: 1 });
  });

  it("the offline inspector reads a file and nothing else", async () => {
    const expected = { matched: 0, unknown_ad: 17, conflict: 2, missing_id: 6, unresolved_macro: 2, invalid_format: 1, non_meta: 1, wrong_shop: 1 };
    const r = inspectFile(readFileSync(FIXTURE, "utf8"), { shopId: SHOP_A });
    expect(counts(r)).toEqual(expected);
    expect(r.money.unknownCurrency).toBe(1);
    expect(r.conflicts.ids_disagree).toBe(2);
    expect(r.matchedAds).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("MARKER_");
    expect(JSON.stringify(r)).not.toContain("https://");
    // with the database unreachable it still answers: it never opens one
    vi.resetModules();
    vi.doMock("@/lib/db", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/lib/db")>();
      const refuse = () => {
        throw new Error("the inspector must not open a database");
      };
      return { ...real, sql: refuse, withSystem: refuse, withBrandScope: refuse };
    });
    try {
      const fresh = await import("@/pos/diagnostic");
      expect(counts(fresh.inspectFile(readFileSync(FIXTURE, "utf8"), { shopId: SHOP_A }))).toEqual(expected);
    } finally {
      vi.doUnmock("@/lib/db");
      vi.resetModules();
    }
    // the owner's script prints the same report: it reads a file, and imports no database
    const script = readFileSync(path.resolve(import.meta.dirname, "..", "scripts", "pos-inspect.ts"), "utf8");
    expect(script).toContain("inspectFile");
    expect(script).not.toMatch(/from\s+["']@\/lib\/db["']/);
  });

  it("buildDiagnostic is pure: the same rows give the same report", () => {
    const rows = [{ list: null, detail: null, decision: null, refused: "wrong_shop" as const }];
    expect(buildDiagnostic(rows, new Map())).toEqual(buildDiagnostic(rows, new Map()));
    expect(buildDiagnostic(rows, new Map()).classes.wrong_shop.count).toBe(1);
  });

  it("checking specific orders re-reads them", async () => {
    const { cid } = await fixtureShop();
    const list = await calls(cid, LIST), detail = await calls(cid, DETAIL);
    const r = await runDiagnose(cid, NOW, { kind: "manual", refs: ["10401", "10422", "77777"] });
    expect(await calls(cid, LIST)).toBe(list);
    expect((await calls(cid, DETAIL)) - detail).toBe(2);
    const row = await runRow(r.runId);
    expect([row.kind, row.sample_size]).toEqual(["manual", 3]);
    expect(row.report.classes.matched.orders).toEqual(["10401"]);
    expect(row.report.classes.unknown_ad.orders).toEqual(["10422"]);
    expect(row.report.classes.missing_id.orders).toEqual(["77777 (not imported yet)"]);
    // checking orders imports nothing new and starts nothing new
    expect(await jobKeys(cid, "pos_backfill")).toEqual([`pos_backfill:${cid}:start`]);
  });

  it("the job runs the sample and keeps its result free of customer data", async () => {
    const cid = await shop("900306");
    await put(cid, order({ id: "9306000000000001", display_id: "70001", shop_id: "900306", ad_id: AD_A, link: LINK, bill_full_name: "MARKER_NAME" }));
    await sys(async (tx) => {
      const c = (await loadConnection(tx, cid))!;
      await enqueuePosJob(tx, { id: cid, brandId: c.brandId, tenantId: c.tenantId }, "pos_diagnose", `pos_diagnose:${cid}:auto`);
    });
    await drain(undefined, 1, ["pos_diagnose"]);
    const [job] = await db()<{ status: string; result: Record<string, unknown> }[]>`select status, result from jobs where idempotency_key = ${`pos_diagnose:${cid}:auto`}`;
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatchObject({ contractOk: true, sampleSize: 1 });
    expect(JSON.stringify(job.result)).not.toContain("MARKER_");
    // a job that names no connection, or a brand with the switch off, reads nothing
    expect(await HANDLERS.pos_diagnose({ kind: "pos_diagnose", payload: {} } as unknown as JobRow)).toEqual({ skipped: "off" });
  });

  it("list, detail and webhook: which source supplies which field", async () => {
    const cid = await shop("900309");
    // the list leaves out the courier fee and the ad id; the detail carries them; a webhook announced the second order
    await sys((tx) => SimShop.put(tx, cid, order({ id: "9309000000000001", display_id: "90001", shop_id: "900309", ad_id: AD_A, partner_fee: 35, link: LINK }), { listOmits: ["partner_fee", "ad_id"] }));
    await sys((tx) => SimShop.put(tx, cid, order({ id: "9309000000000002", display_id: "90002", shop_id: "900309", ad_id: AD_A, partner_fee: 35, link: LINK }), { listOmits: ["partner_fee", "ad_id"] }));
    await sys(async (tx) => {
      const c = (await loadConnection(tx, cid))!;
      await markDirty(tx, { id: cid, brandId: c.brandId }, "9309000000000002", "hint", NOW);
    });
    const r = await runDiagnose(cid, NOW);
    const { report } = await runRow(r.runId);
    expect(report.sources.hinted).toBe(1);
    expect(report.sources.fields).toMatchObject({ id: ["list", "detail", "webhook"], partner_fee: ["detail"], ad_id: ["detail"], status: ["list", "detail"] });
    // id, status, both times, currency, number (list) plus the fee and the ad id (detail); no price, discount, shipping or COD fields
    expect(report.contract).toMatchObject({ listFields: 6, detailFields: 8, neededFields: 12 });
  });

  it("a second shop's order is counted, never read again and never stored", async () => {
    const cid = await shop("900307");
    await put(cid, order({ id: "9307000000000001", display_id: "80001", shop_id: "900307", link: LINK }));
    await put(cid, order({ id: "9307000000000002", display_id: "80002", shop_id: SHOP_B, link: LINK }));
    const before = await calls(cid, DETAIL);
    const r = await runDiagnose(cid, NOW);
    expect((await calls(cid, DETAIL)) - before).toBe(1);
    expect((await runRow(r.runId)).report.classes.wrong_shop).toEqual({ count: 1, orders: ["80002"] });
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${cid}`)[0].n).toBe(1);
  });

  describe("fix round 1", () => {
    const shopWith = async (shopId: string, status: string) => (await seedPosConnection(brand, { shopId, accounts: [ACCT], watermarkAt: CUTOFF, status })).id;
    const stored = async (cid: string) => (await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${cid}`)[0].n;
    const allJobs = async (cid: string) => (await db()<{ n: number }[]>`select count(*)::int as n from jobs where payload->>'connectionId' = ${cid}`)[0].n;
    const runs = async (cid: string) => (await db()<{ n: number }[]>`select count(*)::int as n from pos_diagnostic_runs where connection_id = ${cid}`)[0].n;

    it("a list that leaves fields out still agrees with its detail; two values that differ do not", async () => {
      const cid = await shop("900401");
      for (let i = 1; i <= 3; i++)
        await sys((tx) => SimShop.put(tx, cid, order({ id: `940100000000000${i}`, display_id: String(91000 + i), shop_id: "900401", ad_id: AD_A, link: LINK }),
          { listOmits: ["order_currency", "inserted_at", "display_id"] }));
      const r = await runDiagnose(cid, NOW);
      expect(r.contractOk).toBe(true);
      expect(await jobKeys(cid, "pos_backfill")).toEqual([`pos_backfill:${cid}:start`]);
      expect((await runRow(r.runId)).report.contract).toMatchObject({ idIsKey: true, listDetailAgree: true });
      expect(await stored(cid)).toBe(3);

      // both sides carry a value and the values differ: not the same order
      const ctxA = { shopId: SHOP_A, kindRules: [], refundField: "refunds", prepaidVerified: false };
      const { normalizeOrder } = await import("@/pos/pancake/normalize");
      const n = (raw: RawOrder) => normalizeOrder(raw, ctxA) as Exclude<ReturnType<typeof normalizeOrder>, { refused: unknown }>;
      const list = n(order({ id: "9401000000000009", display_id: "91009" }));
      for (const detail of [
        n(order({ id: "9401000000000009", display_id: "91010" })),
        n(order({ id: "9401000000000009", display_id: "91009", inserted_at: "2026-12-01T05:00:00" })),
        n(order({ id: "9401000000000009", display_id: "91009", order_currency: "VND" })),
      ])
        expect(contractOf([{ list, detail, decision: null }])).toMatchObject({ listDetailAgree: false });
      // a list row without the value agrees
      const thin = n(order({ id: "9401000000000009" }));
      expect(contractOf([{ list: thin, detail: list, decision: null }])).toEqual({ idIsKey: true, listDetailAgree: true });
    });

    it("T10-R1 Run again works on a shop that needs attention and revives it; the automatic run does not", async () => {
      const cid = await shopWith("900402", "needs_attention");
      await db()`update pos_connections set status_code = 'ids_not_as_documented' where id = ${cid}`;
      await put(cid, order({ id: "9402000000000001", display_id: "92001", shop_id: "900402", ad_id: AD_A, link: LINK }));
      expect(await runDiagnose(cid, NOW)).toEqual({ runId: "", contractOk: false, skipped: "not active" });
      expect(await calls(cid)).toBe(0);

      const r = await runDiagnose(cid, NOW, { kind: "manual" });
      expect(r.contractOk).toBe(true);
      const c = (await loadConnection(db(), cid))!;
      expect([c.status, c.statusCode]).toEqual(["active", null]);
      expect(await jobKeys(cid, "pos_backfill")).toEqual([`pos_backfill:${cid}:start`]);
      expect(await jobKeys(cid, "pos_reconcile")).toEqual([`pos_reconcile:${cid}:${reconcileSlot(NOW).toISOString()}`]);
      expect(await stored(cid)).toBe(1);

      // still broken: it stays needs_attention and starts nothing
      const bad = await shopWith("900403", "needs_attention");
      await put(bad, order({ id: "9403000000000001", display_id: "93001", shop_id: "900403", link: LINK }));
      await fault(bad, { type: "detail_404", orderId: "9403000000000001" });
      expect((await runDiagnose(bad, NOW, { kind: "manual" })).contractOk).toBe(false);
      expect((await loadConnection(db(), bad))!.status).toBe("needs_attention");
      expect(await jobKeys(bad, "pos_backfill")).toEqual([]);

      // never a paused or disconnected shop
      for (const status of ["paused", "disconnected"]) {
        const p = await shopWith(status === "paused" ? "900404" : "900405", status);
        expect((await runDiagnose(p, NOW, { kind: "manual" })).skipped).toBe("not active");
        expect(await calls(p)).toBe(0);
      }
    });

    it("an empty list of order numbers runs the normal sample", async () => {
      const cid = await shop("900406");
      await put(cid, order({ id: "9406000000000001", display_id: "94001", shop_id: "900406", link: LINK }));
      await put(cid, order({ id: "9406000000000002", display_id: "94002", shop_id: "900406", link: LINK }));
      const r = await runDiagnose(cid, NOW, { kind: "manual", refs: [] });
      expect(await calls(cid, LIST)).toBe(1);
      expect([(await runRow(r.runId)).kind, (await runRow(r.runId)).sample_size]).toEqual(["manual", 2]);
    });

    it("re-reading order numbers never makes more than 30 detail reads, even when a number names many orders", async () => {
      const cid = await shop("900407");
      const raws = Array.from({ length: MAX_REFS + 5 }, (_, i) =>
        order({ id: `94070000000000${String(i + 1).padStart(2, "0")}`, display_id: "95555", shop_id: "900407", link: LINK }));
      for (const raw of raws) await put(cid, raw);
      await sys(async (tx) => {
        const c = (await loadConnectionCtx(tx, cid))!;
        for (const raw of raws) await applyOrderSnapshot(tx, c, raw, "detail", NOW);
      });
      const r = await runDiagnose(cid, NOW, { kind: "manual", refs: ["95555", "95556"] });
      expect(await calls(cid, DETAIL)).toBe(MAX_REFS);
      expect((await runRow(r.runId)).sample_size).toBeLessThanOrEqual(MAX_REFS);
    });

    it("an order number shaped like a phone number, and a currency code that is not one, are never stored", async () => {
      const cid = await shop("900408");
      await put(cid, order({ id: "9408000000000001", display_id: "09170000000", shop_id: "900408", link: LINK }));
      await put(cid, order({ id: "9408000000000002", display_id: "+639170000000", shop_id: "900408", link: LINK }));
      await put(cid, order({ id: "9408000000000003", display_id: "96003", shop_id: "900408", order_currency: "MARKER_NOTE", link: LINK }));
      // T10-R2: long plain order numbers are order numbers; only the Philippine mobile forms are phone-shaped
      await put(cid, order({ id: "9408000000000004", display_id: "639170000000", shop_id: "900408", link: LINK }));
      await put(cid, order({ id: "9408000000000005", display_id: "1234567890", shop_id: "900408", link: LINK }));
      await put(cid, order({ id: "9408000000000006", display_id: "123456789012", shop_id: "900408", link: LINK }));
      const r = await runDiagnose(cid, NOW);
      const report = (await runRow(r.runId)).report;
      const text = JSON.stringify(report);
      expect(text).not.toContain("9170000000");
      expect(text).not.toContain("MARKER_");
      expect(report.money.currencies).toEqual({ PHP: 5, "(unknown)": 1 });
      expect(report.classes.missing_id.orders).toEqual(expect.arrayContaining(["1234567890", "123456789012"]));
      expect(report.classes.missing_id.orders.filter((o) => o === "(no order number)")).toHaveLength(3);
      expect(report.money.unknownCurrency).toBe(1);
      // a typed order number shaped like a phone number is not kept either
      const m = await runDiagnose(cid, NOW, { kind: "manual", refs: ["0917 000 0000", "0917-000-0000", "09170000000", "96003", "1234567890"] });
      const typed = (await runRow(m.runId)).report;
      expect(JSON.stringify(typed)).not.toMatch(/0917|63917/);
      expect(typed.sampleSize).toBe(2);
    });

    it("a provider failure in the middle of the sample writes nothing", async () => {
      const cid = await shop("900409");
      for (let i = 1; i <= 20; i++)
        await put(cid, order({ id: `94090000000000${String(i).padStart(2, "0")}`, display_id: String(97000 + i), shop_id: "900409", link: LINK }));
      const real = SimPosAdapter.prototype.getOrder;
      let n = 0;
      const spy = vi.spyOn(SimPosAdapter.prototype, "getOrder").mockImplementation(async function (this: SimPosAdapter, id: string) {
        if (++n === 15) throw new PosApiError({ status: 500, endpoint: "GET /shops/{shop}/orders/{order}", kind: "server" });
        return real.call(this, id);
      });
      try {
        await expect(runDiagnose(cid, NOW)).rejects.toBeInstanceOf(PosApiError);
      } finally {
        spy.mockRestore();
      }
      expect(n).toBe(15);
      expect(await runs(cid)).toBe(0);
      expect(await stored(cid)).toBe(0);
      expect(await allJobs(cid)).toBe(0);
      expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_routes where connection_id = ${cid}`)[0].n).toBe(0);
    });
  });
});
