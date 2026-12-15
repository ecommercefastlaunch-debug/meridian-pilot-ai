import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import { withBrandScope, type Tx } from "@/lib/db";
import { ADSET_A, ADSET_B, AD_A, AD_B, CAMPAIGN_1, enableAttribution, seedAd, seedPosConnection, seedSpend } from "./pos-helpers";
import { order } from "./pos-fixtures";
import type { DemoIds } from "@/demo/seed";
import { addDaysLocal } from "@/domain/slots";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import { recordAudience, snapshotHistory } from "@/attribution/history";
import { setRouteState } from "@/attribution/routes";
import { rematchOrder } from "@/attribution/match";
import type { Scope } from "@/attribution/report";
import { EXAMPLE_IDS, seedPosExample } from "@/demo/pos-example";
import { BLOCK_TEXT, leadingIndicators, marginalCpp, matureOutcomes, posReadiness, shadowVerdict, type Block } from "@/attribution/readiness";

/**
 * Task 12 of the sales attribution plan: read functions a later, separately approved Autopilot step could use. Leading
 * indicators for early tests; mature collected outcomes, marginal CPP and the blocks that stop a POS-based recommendation to
 * scale. Nothing here is read by the live Autopilot, and every reader runs under the pages' role (`withBrandScope`). Every id
 * is synthetic.
 */
const ACCT = "act_demo_ph";
const NOW = new Date("2026-06-30T04:00:00Z"); // 30 June, 12:00 PM in Manila
const LINK = "https://shop.example/p";
const CR_A = "120210000000000901", CR_B = "120210000000000902";

let ids: DemoIds;
let brand: string;
let owner: { id: string; role: "owner" };

const read = <T>(fn: (tx: Tx) => Promise<T>) => withBrandScope([brand], fn);
const scope = (from: string, to = from, o: Partial<Scope> = {}): Scope => ({ accountIds: [ACCT], from, to, ...o });
const period = (from: string, days = 7) => ({ from, to: addDaysLocal(from, days - 1) });

beforeEach(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  // the demo's own Meta numbers are dated by the real clock; every figure below comes from rows these tests write
  await db()`delete from insights_daily where brand_id = ${brand}`;
});

/** A connected shop: amounts confirmed, fed until NOW, the form route verified. */
async function shop(): Promise<string> {
  await enableAttribution(brand, owner.id);
  const c = await seedPosConnection(brand, { accounts: [ACCT], moneyConfirmed: true, watermarkAt: NOW });
  await sys((tx) => setRouteState(tx, c.id, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, NOW));
  return c.id;
}

/** Ads A and B in two ad sets of one campaign, with creative and audience history from 1 January. */
async function twoAds(): Promise<void> {
  const { assetId } = await seedAd(brand, ACCT, { ad: AD_A, adset: ADSET_A, campaign: CAMPAIGN_1, name: "Ad A (test)", creative: CR_A });
  await seedAd(brand, ACCT, { ad: AD_B, adset: ADSET_B, campaign: CAMPAIGN_1, name: "Ad B (test)", creative: CR_B, assetId });
  const since = new Date("2026-01-01T00:00:00Z");
  await sys(async (tx) => {
    await snapshotHistory(tx, brand, since);
    await recordAudience(tx, brand, ACCT, ADSET_A, { geo_locations: { countries: ["PH"] } }, since, since);
    await recordAudience(tx, brand, ACCT, ADSET_B, { geo_locations: { countries: ["PH"] }, flexible_spec: [{ interests: [{ id: "6003000000001" }] }] }, since, since);
  });
}

/** Applies one snapshot through the ledger and decides its match, as the worker would. */
async function ingest(cid: string, o: Record<string, unknown> & { id: string }): Promise<void> {
  const id = await sys(async (tx) => {
    const c = await loadConnectionCtx(tx, cid);
    return (await applyOrderSnapshot(tx, c!, order(o), "detail", NOW)).orderId!;
  });
  await sys((tx) => rematchOrder(tx, id, NOW));
}

/** An order of `ad` (none: no ad id) placed on `day` at 10:00 Manila, in POS status `status` (16: collected at PHP 1,200). */
const placed = (id: string, ad: string | null, day: string, status = 16) => ({
  id, ...(ad ? { ad_id: ad, p_utm_content: ad } : {}), link: LINK, cod: 1200, total_price: 1200, status,
  inserted_at: `${day}T02:00:00`, updated_at: `${day}T08:00:00`,
  status_history: [{ status: 0, updated_at: `${day}T02:00:00` }, { status, updated_at: `${day}T08:00:00` }],
});

/** `n` orders spread over the `spread` days from `from`. */
async function orders(cid: string, prefix: string, n: number, ad: string | null, from: string, status = 16, spread = 7): Promise<void> {
  for (let k = 0; k < n; k++) await ingest(cid, placed(`${prefix}${String(k).padStart(2, "0")}`, ad, addDaysLocal(from, k % spread), status));
}

const rowCounts = async () =>
  (await db()<{ decisions: number; actions: number; proposals: number; jobs: number; calls: number }[]>`
    select (select count(*)::int from autopilot_decisions) as decisions, (select count(*)::int from plan_actions) as actions,
      (select count(*)::int from proposals) as proposals, (select count(*)::int from jobs) as jobs, (select count(*)::int from pos_calls) as calls`)[0];

describe("sales attribution: readiness for a later Autopilot step", () => {
  it("A6.3 marginal CPP and what blocks it", async () => {
    const cid = await shop();
    await twoAds();
    const W0 = "2026-05-04", W1 = "2026-05-11", W2 = "2026-05-18", W3 = "2026-05-25", W4 = "2026-06-01";
    // spend first, so every order finds its ad delivering
    for (const [day, minor] of [[W0, 300000n], [W1, 300000n], [W2, 420000n], [W3, 420000n], [W4, 420000n]] as const) await seedSpend(brand, ACCT, AD_A, day, minor);
    await orders(cid, "90", 9, AD_A, W0);
    await orders(cid, "91", 10, AD_A, W1);
    await orders(cid, "92", 12, AD_A, W2);
    await orders(cid, "93", 10, AD_A, W3);
    await orders(cid, "94", 12, AD_A, W4);
    await orders(cid, "95", 8, null, W4); // on the form route with no ad id: W4's match coverage is 12 of 20
    const m = (baseline: { from: string; to: string }, test: { from: string; to: string }) => read((tx) => marginalCpp(tx, brand, ADSET_A, baseline, test, NOW));

    // the brief's PHP 600: PHP 1,200 more spend for 2 more kept purchases
    const ok = await m(period(W1), period(W2));
    expect(ok).toMatchObject({ value: 60000n, currency: "PHP", extraSpendMinor: 120000n, extraKept: 2, baselineKept: 10, testKept: 12 });
    // volume, assumptions and uncertainty are said in plain words
    const note = (ok as { rangeNote: string }).rangeNote;
    expect(note).toContain("10 kept purchases in the baseline and 12 in the test");
    expect(note).toContain("7 days each");
    expect(note).toContain("no upper limit");
    // the baseline has had a week longer to settle, and the note says so
    expect(note).toContain("The baseline period is 7 days older, so more of its late returns have landed; the marginal cost may read slightly low.");
    // the average collected CPP at or below the target never reads as a reason to increase
    const w1 = await read((tx) => shadowVerdict(tx, brand, ADSET_A, scope(W1, period(W1).to), 40000n, NOW));
    expect(w1).toEqual({
      line: "If Autopilot used collected sales: Ad A (test) ad set would not increase on this alone. At or below your PHP 400 target on collected sales; an increase would still need a marginal CPP test and your margin. Not used for decisions.",
    });
    // a test period must come after its baseline
    expect((await m(period(W2), period(W1))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["periods_differ"]) });
    // an ad set Ads Pilot does not know is blocked outright, never read across every ad account of the brand
    expect(await read((tx) => marginalCpp(tx, brand, "120210000000009999", period(W1), period(W2), NOW))).toEqual({ blocked: ["too_few_kept_purchases"] });

    expect(await m(period(W1), period(W3))).toEqual({ blocked: ["no_extra_kept_purchases"] });
    expect((await m(period(W0), period(W2))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["too_few_kept_purchases"]) });
    expect((await m(period(W1), period("2026-06-23"))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["still_collecting"]) });
    expect((await m(period(W1), period(W2, 6))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["periods_differ"]) });
    expect((await m(period(W1), period(W4))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["coverage_low"]) });
    // overlapping periods are not a baseline and a test
    expect((await m(period(W1), period("2026-05-14"))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["periods_differ"]) });

    await db()`update pos_connections set watermark_at = ${new Date(NOW.getTime() - 13 * 3_600_000)} where id = ${cid}`;
    expect((await m(period(W1), period(W2))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["feed_stale"]) });
    await db()`update pos_connections set watermark_at = ${NOW} where id = ${cid}`;

    await db()`update pos_connections set money_confirmed_at = null where id = ${cid}`;
    expect((await m(period(W1), period(W2))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["amounts_unconfirmed"]) });
    await db()`update pos_connections set money_confirmed_at = ${NOW} where id = ${cid}`;
    expect(await m(period(W1), period(W2))).toMatchObject({ value: 60000n });

    // a test that did not spend more prices nothing
    await seedSpend(brand, ACCT, AD_A, W2, 300000n);
    expect((await m(period(W1), period(W2))) as { blocked: Block[] }).toMatchObject({ blocked: expect.arrayContaining(["no_extra_spend"]) });

    // the scope-level list: a clean mature week holds no block but its volume
    expect(await read((tx) => posReadiness(tx, brand, scope(W1, period(W1).to), NOW))).toEqual([]);
    expect(await read((tx) => posReadiness(tx, brand, scope(W0, period(W0).to), NOW))).toEqual(["too_few_kept_purchases"]);
    expect(await read((tx) => posReadiness(tx, brand, scope(W4, period(W4).to), NOW))).toEqual(["coverage_low"]);
    // every block has words for the owner
    for (const b of Object.keys(BLOCK_TEXT) as Block[]) expect(BLOCK_TEXT[b].length).toBeGreaterThan(10);
  });

  it("undelivered COD is never failure evidence", async () => {
    const cid = await shop();
    await twoAds();
    const day = "2026-06-28";
    await seedSpend(brand, ACCT, AD_A, day, 100000n);
    await orders(cid, "96", 8, AD_A, day, 2, 1); // shipped, not delivered yet
    for (const k of [8, 9]) await ingest(cid, placed(`96${k}`, AD_A, day, 6)); // canceled
    const lead = await read((tx) => leadingIndicators(tx, brand, scope(day), NOW));
    expect([lead.placed, lead.confirmed, lead.canceled]).toEqual([10, 8, 2]);
    // only canceled and deleted orders count against the ad; the 8 on their way count for nothing either way
    expect(lead.earlyCancelRatePct).toEqual({ value: 20 });
    expect(await read((tx) => matureOutcomes(tx, brand, scope(day), NOW))).toEqual({ unavailable: "still collecting" });
    expect(await read((tx) => posReadiness(tx, brand, scope(day), NOW))).toContain("still_collecting");
    expect(await read((tx) => shadowVerdict(tx, brand, ADSET_A, scope(day), 40000n, NOW))).toBeNull();
  });

  it("leading indicators carry their counts and their label", async () => {
    const cid = await shop();
    await twoAds();
    const day = "2026-06-01";
    await seedSpend(brand, ACCT, AD_A, day, 100000n, { purchases: 3 });
    await db()`update insights_daily set link_clicks = 40, landing_page_views = 30 where brand_id = ${brand} and object_meta_id = ${AD_A}`;
    await orders(cid, "97", 5, AD_A, day, 1, 1); // confirmed
    for (let k = 5; k < 10; k++) await ingest(cid, placed(`97${String(k).padStart(2, "0")}`, AD_A, day, 0)); // new
    const lead = await read((tx) => leadingIndicators(tx, brand, scope(day), NOW));
    expect(lead).toEqual({
      currency: "PHP", spendMinor: 100000n, linkClicks: 40n, landingPageViews: 30n, metaPurchases: 3n, placed: 10, confirmed: 5, canceled: 0,
      confirmationRatePct: { value: 50 }, costPerPlaced: { value: 10000n }, costPerConfirmed: { value: 20000n }, earlyCancelRatePct: { value: 0 },
      label: "Leading indicators, not a verdict",
    });
    const none = await read((tx) => leadingIndicators(tx, brand, scope("2026-06-02"), NOW));
    expect([none.placed, none.confirmationRatePct, none.earlyCancelRatePct, none.costPerPlaced]).toEqual([0, { unavailable: "no orders" }, { unavailable: "no orders" }, { unavailable: "no spend" }]);
    // a feed that does not cover the day gives no count at all, never a 0
    await db()`update pos_connections set watermark_at = ${new Date("2026-05-01T00:00:00Z")} where id = ${cid}`;
    const stale = await read((tx) => leadingIndicators(tx, brand, scope(day), NOW));
    expect([stale.placed, stale.confirmed, stale.canceled, stale.spendMinor]).toEqual([null, null, null, 100000n]);
    expect(stale.confirmationRatePct).toEqual({ unavailable: expect.stringContaining("Orders not synced since") });
    expect(stale.costPerPlaced).toEqual({ unavailable: expect.stringContaining("Orders not synced since") });
    expect(await read((tx) => matureOutcomes(tx, brand, scope(day), NOW))).toEqual({ unavailable: expect.stringContaining("Orders not synced since") });
    // a campaign with nothing in a day the feed does not cover: the feed's reason, never "no orders"
    expect(await read((tx) => matureOutcomes(tx, brand, scope(day, day, { campaignId: "120210000000009998" }), NOW))).toEqual({ unavailable: expect.stringContaining("Orders not synced since") });
    expect(await read((tx) => matureOutcomes(tx, brand, { accountIds: ["act_demo_client"], from: day, to: day, campaignId: CAMPAIGN_1 }, NOW)))
      .toEqual({ unavailable: "No connected shop sells through these ad accounts" });
  });

  it("the shadow line says what a collected-sales rule would do and changes nothing", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const before = await rowCounts();
    const line = (adset: string) => read((tx) => shadowVerdict(tx, brand, adset, ex.scope, 40000n, NOW));
    // ad set A: 6 kept purchases (fewer than marginal CPP needs) at PHP 500.00, and the line is still shown
    expect(await line(EXAMPLE_IDS.adsetA)).toEqual({ line: "If Autopilot used collected sales: Broad (DEMO) would hold (above your PHP 400 target). Not used for decisions." });
    // ad set B: PHP 333.33 is under the target, but 9 kept purchases are too few to increase on
    expect(await line(EXAMPLE_IDS.adsetB)).toEqual({
      line: "If Autopilot used collected sales: Interest set (DEMO) would not increase on this alone. At or below your PHP 400 target on collected sales; an increase would still need a marginal CPP test and your margin. Not used for decisions.",
    });
    expect(await read((tx) => shadowVerdict(tx, brand, EXAMPLE_IDS.adsetA, ex.scope, null, NOW))).toBeNull();
    // the mature example as a whole
    const outcome = await read((tx) => matureOutcomes(tx, brand, ex.scope, NOW));
    expect(outcome).toEqual({
      kept: 15, netCollectedMinor: { value: 1800000n }, collectedCpp: { value: 40000n }, collectedRoasX100: { value: 300 },
      contribution: { unavailable: "needs your costs: cost of goods, outbound shipping, failed delivery, return costs, payment and COD fees, other variable costs" },
      settledPct: 88, coveragePct: 100,
    });
    await read(async (tx) => {
      await leadingIndicators(tx, brand, ex.scope, NOW);
      await posReadiness(tx, brand, ex.scope, NOW);
      await marginalCpp(tx, brand, EXAMPLE_IDS.adsetA, { from: ex.scope.from, to: ex.scope.to }, { from: addDaysLocal(ex.scope.to, 1), to: addDaysLocal(ex.scope.to, 7) }, NOW);
    });
    // readers write nothing: no decision, plan action, proposal, job or provider call
    expect(await rowCounts()).toEqual(before);

    // too few kept purchases in the scope, low coverage and an open reconciliation never hide the line
    const aLine = { line: "If Autopilot used collected sales: Broad (DEMO) would hold (above your PHP 400 target). Not used for decisions." };
    const twoDays = { ...ex.scope, to: addDaysLocal(ex.scope.from, 1) };
    expect(await read((tx) => posReadiness(tx, brand, twoDays, NOW))).toContain("too_few_kept_purchases");
    expect(await read((tx) => shadowVerdict(tx, brand, EXAMPLE_IDS.adsetA, twoDays, 40000n, NOW))).toEqual(aLine);
    // 11 orders with no ad id (25 matched of 36: 69%) and one with an unreadable amount
    for (let k = 0; k < 11; k++) await ingest(ex.connectionId, { ...placed(`98${String(k).padStart(2, "0")}`, null, ex.scope.from), shop_id: EXAMPLE_IDS.shop });
    await ingest(ex.connectionId, { ...placed("9811", null, ex.scope.from), shop_id: EXAMPLE_IDS.shop, total_price: "abc" });
    expect(await read((tx) => posReadiness(tx, brand, ex.scope, NOW))).toEqual(["reconciliation_open", "coverage_low"]);
    expect(await line(EXAMPLE_IDS.adsetA)).toEqual(aLine);
    // spend the scope cannot set against its orders (the shop also sells through an ad account outside it): no line
    await db()`insert into pos_shop_accounts (connection_id, brand_id, ad_account_meta_id) values (${ex.connectionId}, ${brand}, 'act_synthetic_other')`;
    expect(await read((tx) => posReadiness(tx, brand, ex.scope, NOW))).toContain("spend_unavailable");
    expect(await line(EXAMPLE_IDS.adsetA)).toBeNull();
    await db()`delete from pos_shop_accounts where connection_id = ${ex.connectionId} and ad_account_meta_id = 'act_synthetic_other'`;
    expect(await line(EXAMPLE_IDS.adsetA)).toEqual(aLine);

    // what Autopilot itself decided is named beside it, read only
    await db()`insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, campaign_meta_id, adset_meta_id, rationale, rule_ref, status, created_at)
      values (${brand}, 'test:readiness', 'increase', ${ex.scope.accountIds[0]}, ${EXAMPLE_IDS.campaign}, ${EXAMPLE_IDS.adsetA}, 'synthetic', 'test', 'executed', ${new Date("2026-06-29T04:00:00Z")})`;
    expect(await line(EXAMPLE_IDS.adsetA)).toEqual({
      line: "If Autopilot used collected sales: Broad (DEMO) would hold (above your PHP 400 target). Autopilot decided: increase the budget (Jun 29). Not used for decisions.",
    });

    // a stale feed or unconfirmed amounts: no line at all
    await db()`update pos_connections set watermark_at = ${new Date(NOW.getTime() - 13 * 3_600_000)} where id = ${ex.connectionId}`;
    expect(await line(EXAMPLE_IDS.adsetA)).toBeNull();
    await db()`update pos_connections set watermark_at = ${NOW}, money_confirmed_at = null where id = ${ex.connectionId}`;
    expect(await line(EXAMPLE_IDS.adsetA)).toBeNull();
  });

  it("nothing on the live Autopilot path imports the readiness readers, and they reach no provider client", () => {
    const src = path.resolve(import.meta.dirname, "..", "src");
    const specifiers = (file: string) => [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((x) => x[1]);
    const resolve = (from: string, spec: string): string | null => {
      const base = spec.startsWith("@/") ? path.join(src, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
      if (!base) return null;
      for (const f of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        try {
          if (statSync(f).isFile()) return f;
        } catch {
          // not this one
        }
      }
      return null;
    };
    // the readers' closure
    const seen = new Set<string>();
    const walk = (f: string) => {
      if (seen.has(f)) return;
      seen.add(f);
      for (const s of specifiers(f)) {
        const r = resolve(f, s);
        if (r) walk(r);
      }
    };
    walk(path.join(src, "attribution", "readiness.ts"));
    const rel = [...seen].map((f) => path.relative(src, f));
    expect(rel.filter((f) => /^(pos\/(pancake\/client|pancake\/adapter|connect|sync|sim|ledger|jobs|schedule|keys|diagnostic)|jobs\/|cycle\/|worker\/)/.test(f))).toEqual([]);
    // the live paths: nothing imports readiness
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = path.join(dir, n);
        return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : [];
      });
    const live = [
      ...["cycle", "agents", "autopilot", "worker", "jobs"].flatMap((d) => files(path.join(src, d))),
      ...["guards", "rules", "budget", "executor", "launch"].map((n) => path.join(src, "domain", `${n}.ts`)),
    ];
    const target = path.join(src, "attribution", "readiness.ts");
    expect(live.filter((f) => specifiers(f).some((s) => resolve(f, s) === target)).map((f) => path.relative(src, f))).toEqual([]);
  });
});
