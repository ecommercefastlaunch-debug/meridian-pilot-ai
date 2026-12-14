import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, secondAccount, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { withBrandScope } from "@/lib/db";
import { assessIncrease, saveEconomics, thresholds, currentEconomics } from "@/autopilot/economics";
import { recordDecision } from "@/autopilot/decisions";
import { saveSettings } from "@/autopilot/settings";
import { importCrmEvents, type CrmBatch } from "@/domain/crm";
import { afterEach } from "vitest";
import { publishMorningSummary } from "@/cycle/summary";
import { runDailyLearning } from "@/cycle/learning";
import { OBSERVED_LABEL, ROOM_NOT_CONNECTED, ROOM_OTHER_CURRENCY, roomLeftWhy } from "@/cycle/records";
import { lastChangeText } from "@/ui/home-data";
import {
  EST_LABEL, EST_NOTE, LAST_CHANGE_US, LAST_CHANGE_YOU, MULTI_OFFER, NEEDS_ORDERS, PROFIT_UNVERIFIED, VERIFIED_LABEL,
  matchedLine, needsCosts, ownerNumbers, sourceLine, untiedLine, verifiedProfit,
  NEEDS_ONE_TZ, NEEDS_TZ, oneCurrency, currencyMismatch, needsCostEntries, needsRealCosts, needsSpend, partialLine, roasShown,
} from "@/cycle/numbers";

/**
 * One reader for the owner's figures (D14-D17, D26), on synthetic data and a fake clock: spend, purchases, cost per purchase and
 * ROAS for a window; the estimate with its basis; verified net profit or what it needs; the last change; tonight; the source.
 */
const PHP = (n: number) => BigInt(Math.round(n * 100));
const W = { from: "2026-12-07", to: "2026-12-09" };
const NINE = at("2026-12-10", "09:00");

const A = "demo_on_a"; // the winner: offer 1 (the masterclass, PHP 600 before ads)
const A_CAMPAIGN = "demo_on_ca";
const B = "demo_on_b"; // the Bundle's ad set (PHP 1,000 before ads), only in the two-offer cases
const C = "demo_on_c"; // an ad set tied to no offer

let brand: string;
let acct: string;
let ids: DemoIds;
let seed: ReturnType<typeof cycleSeed>;
let bundle: string;

const insight = (adset: string, date: string, spend: bigint, purchases: number) => seed.insight(adset, date, spend, purchases);
const bundleTest = () => seed.discoveryTest({ adset: B, campaign: "demo_on_cb", state: "scaling", daily: PHP(500), startedAt: at("2026-11-25", "10:00"), key: "on:bundle", offer: bundle });
const restoreEconomics = () => sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, "test"));
const order = (external: string, type: "purchase" | "refund", value: number, ad: string | null, day = "2026-12-08") =>
  ({ external_id: external, event_type: type, occurred_at: `${day}T04:00:00+00:00`, value: String(value), currency: "PHP", ad_id: ad });

beforeAll(async () => {
  ({ brand, acct, ids } = await cycleBrand());
  await setNow(NINE);
  seed = cycleSeed(brand, acct, ids, at("2026-12-10", "07:00"));
  await seed.adset(A, A_CAMPAIGN, "Owner numbers winner", PHP(1200));
  await seed.discoveryTest({ adset: A, campaign: A_CAMPAIGN, state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "on:winner" });
  bundle = await seed.secondOffer("Bundle", PHP(1000), PHP(300));
  await stampSync(brand, acct, at("2026-12-10", "07:00"));
}, 120_000);

beforeEach(async () => {
  await db()`delete from insights_daily where brand_id = ${brand}`;
  await db()`delete from discovery_tests where brand_id = ${brand} and idempotency_key = 'on:bundle'`;
  await db()`delete from crm_events where brand_id = ${brand}`;
  await db()`delete from tracking_health where brand_id = ${brand}`;
  await db()`delete from offer_costs where brand_id = ${brand}`;
});

describe("the estimate", () => {
  it("estimated profit for PHP 4,000 and 12 purchases is PHP 3,200 and says it is an estimate", async () => {
    for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 4]] as const) await insight(A, d, PHP(s), p);
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
    expect(n).toMatchObject({ accountId: acct, currency: "PHP", window: W, spendMinor: PHP(4000), purchases: 12, cppMinor: 33333n, roas: 1.8, untiedPurchases: 0, offers: 1,
      est: { kind: "estimate", minor: PHP(3200), basis: "verified" } });
    expect(EST_LABEL).toBe("Est. profit after ads");
    expect(EST_NOTE).toBe("Estimate. Not verified profit.");
  });

  it("without verified costs the estimate is replaced by the unverified line", async () => {
    await insight(A, "2026-12-08", PHP(1333), 4);
    await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: false, targetCppMinor: PHP(400), source: "test" }, "test"));
    try {
      const n = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
      expect(n.est).toEqual({ kind: "estimate", minor: null, basis: "targets" });
      expect(PROFIT_UNVERIFIED).toBe("Profit unverified: enter this offer's real costs");
      // the figures themselves are still shown
      expect(n).toMatchObject({ spendMinor: PHP(1333), purchases: 4 });
    } finally {
      await restoreEconomics();
    }
  });

  it("two offers: profit is summed by each ad set's own offer and untied purchases are named", async () => {
    await bundleTest();
    await insight(A, "2026-12-08", PHP(2000), 6);
    await insight(B, "2026-12-08", PHP(1500), 3);
    await insight(C, "2026-12-08", PHP(500), 2);
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
    // 6 x PHP 600 + 3 x PHP 1,000 - PHP 4,000 (the untied ad set's spend stays in)
    expect(n).toMatchObject({ spendMinor: PHP(4000), purchases: 11, offers: 2, untiedPurchases: 2, est: { kind: "estimate", minor: PHP(2600), basis: "verified" } });
    expect(untiedLine(2)).toBe("2 purchases are not tied to an offer, so they are left out");
  });

  it("a window with no data has no figures, and no purchases means no cost per purchase", async () => {
    const empty = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
    expect(empty).toMatchObject({ days: 0, spendMinor: null, purchases: null, cppMinor: null, roas: null, est: { kind: "missing" } });
    expect(empty.noData).toBeTruthy();
    await insight(A, "2026-12-08", PHP(700), 0);
    const none = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
    expect(none).toMatchObject({ days: 1, spendMinor: PHP(700), purchases: 0, cppMinor: null, roas: 0, est: { kind: "estimate", minor: -PHP(700) } });
  });
});

describe("verified net profit", () => {
  const batch = (events: CrmBatch["events"]): CrmBatch => ({ source: "shop", events });
  /** Orders carry no offer: with a second offer on record there is no verified figure, so these cases set the Bundle aside. */
  /** Archived well before every window here (an offer archived inside a window still counts for it). */
  const shelve = (offer: string, on: boolean) => db()`update offers set archived_at = ${on ? at("2026-11-01", "00:00") : null} where id = ${offer}`;
  /**
   * Verified profit needs every window day's ad spend final (read after the day matured): these cases read on Dec 13, after a
   * refresh at 7 AM that read the window again. Rows inserted by `insight` are stamped as read then.
   */
  const LATE = at("2026-12-13", "09:00");
  const REREAD = at("2026-12-13", "07:00");
  const vp = async (w: typeof W = W) => {
    await db()`update insights_daily set fetched_at = ${REREAD} where brand_id = ${brand} and fetched_at = ${at("2026-12-10", "07:00")}`;
    return sys((tx) => verifiedProfit(tx, brand, w, LATE));
  };
  beforeEach(async () => { await shelve(bundle, true); await stampSync(brand, acct, REREAD); });
  afterEach(async () => { await shelve(bundle, false); await stampSync(brand, acct, at("2026-12-10", "07:00")); });

  it("verified net profit says what it needs", async () => {
    await insight(A, "2026-12-08", PHP(1000), 2);
    // no order records
    let [v] = await vp();
    expect(v).toEqual({ currency: "PHP", minor: null, matched: null, needs: NEEDS_ORDERS, covered: null, label: VERIFIED_LABEL, notFinal: null });
    expect(NEEDS_ORDERS).toBe("Needs your order records");

    // order records, but the offer's fees and cost per sale are not entered
    await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1"), order("o-2", "purchase", 600, null)])));
    // the account sells the Bundle only (the masterclass set aside)
    await shelve(bundle, false);
    await shelve(ids.offers.masterclass, true);
    await sys((tx) => saveSettings(tx, brand, { offerIds: [bundle] }, "test"));
    await db()`update discovery_tests set offer_id = ${bundle} where brand_id = ${brand} and idempotency_key = 'on:winner'`;
    try {
      [v] = await vp();
      // Setup says its costs are real; Settings has no fees or cost per sale for it: the line names Settings
      expect(v).toMatchObject({ minor: null, needs: needsCostEntries("Bundle"), matched: { matched: 1, total: 2 } });
      expect(needsCostEntries("Bundle")).toBe(`Needs costs for Bundle: enter its payment fees and cost per sale in Settings, "Costs and margin"`);
      expect(needsCosts("Bundle")).toBe("Needs costs for Bundle");
      // Setup's box unticked: the line names Setup
      await sys((tx) => saveEconomics(tx, brand, bundle, { currency: "PHP", revenueMinor: PHP(1000), costsKnown: false, targetCppMinor: PHP(400), source: "test" }, "test"));
      [v] = await vp();
      expect(v.needs).toBe(needsRealCosts("Bundle"));
      expect(needsRealCosts("Bundle")).toBe(`Needs costs for Bundle: tick "These costs are real (any may be zero)" under "What an order is worth" in Autopilot's Setup`);
    } finally {
      await sys((tx) => saveEconomics(tx, brand, bundle, { currency: "PHP", revenueMinor: PHP(1000), costsKnown: true, desiredContributionMinor: PHP(300), source: "test" }, "test"));
      await sys((tx) => saveSettings(tx, brand, { offerIds: [ids.offers.masterclass] }, "test"));
      await db()`update discovery_tests set offer_id = ${ids.offers.masterclass} where brand_id = ${brand} and idempotency_key = 'on:winner'`;
      await shelve(ids.offers.masterclass, false);
      await shelve(bundle, true);
    }

    // the costs entered: revenue PHP 1,200 - fees (3% + PHP 10 each) PHP 56 - cost per sale 2 x PHP 100 - spend PHP 1,000 = PHP -56
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 300, ${PHP(10)}, ${PHP(100)})`;
    [v] = await vp();
    expect(v).toEqual({ currency: "PHP", minor: -PHP(56), matched: { matched: 1, total: 2 }, needs: null, covered: W, label: "Verified net profit, Dec 7 to Dec 9", notFinal: null });
    expect(matchedLine(31, 40)).toBe("31 of 40 orders matched to an ad");
    expect(VERIFIED_LABEL).toBe("Verified net profit");

    // payment tracking marked down: not shown
    await db()`update tracking_health set status = 'down', detail = 'Manually marked down: test' where brand_id = ${brand}`;
    [v] = await vp();
    expect(v.minor).toBeNull();
    expect(v.needs).toBeTruthy();
    await db()`update tracking_health set status = 'healthy', detail = 'test' where brand_id = ${brand}`;

    // an account with two offers: never shown, never split
    await shelve(bundle, false);
    await bundleTest();
    [v] = await vp();
    expect(v).toMatchObject({ minor: null, needs: MULTI_OFFER });
    expect(MULTI_OFFER).toBe("Not shown for accounts with more than one offer");
  });

  it("a second offer on record, even one no ad sells, means no verified figure", async () => {
    await insight(A, "2026-12-08", PHP(100), 1);
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 0, 0, 0)`;
    await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1")])));
    expect((await vp())[0]).toMatchObject({ minor: PHP(500), needs: null });
    // the Bundle is back on record: no ad set sells it, but an order cannot be told apart by offer
    await shelve(bundle, false);
    expect((await vp())[0]).toMatchObject({ minor: null, needs: MULTI_OFFER });
  });

  it("verified profit counts only the final part of the window", async () => {
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 0, 0, 0)`;
    await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1", "2026-12-07"), order("o-2", "purchase", 600, "demo_ad_1", "2026-12-09")])));
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await insight(A, d, PHP(100), 1);
    // every day final: the figure for the whole window (PHP 1,200 - PHP 300), no line under it
    expect((await vp())[0]).toMatchObject({ minor: PHP(900), needs: null, covered: W, label: "Verified net profit, Dec 7 to Dec 9", notFinal: null });
    // a gap: Dec 8's rows were read before the day was final. Only Dec 7 counts (PHP 600 - PHP 100); Dec 9's order and spend stay out
    await db()`update insights_daily set fetched_at = ${at("2026-12-08", "18:00")} where brand_id = ${brand} and date = '2026-12-08'`;
    expect((await vp())[0]).toMatchObject({
      minor: PHP(500), needs: null, covered: { from: "2026-12-07", to: "2026-12-07" }, label: "Verified net profit, Dec 7",
      notFinal: "Dec 8 to Dec 9 are left out: Dec 8 is not final yet",
    });
    // no final day at all: the "Needs" sentence
    await db()`delete from insights_daily where brand_id = ${brand}`;
    await stampSync(brand, acct, at("2026-12-07", "07:00"));
    try {
      expect((await vp())[0]).toMatchObject({ minor: null, covered: null, label: VERIFIED_LABEL, notFinal: null, needs: "Needs complete ad spend for Dec 7 to Dec 9" });
      // runs of days as ranges, never one range over days that are fine (fix round)
      expect(needsSpend(["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-09"])).toBe("Needs complete ad spend for Dec 3 to Dec 5, Dec 9");
    } finally {
      await stampSync(brand, acct, REREAD);
    }
    // a window that runs to today: the figure for its final days, and the plain figures say how much is final
    for (const d of ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"]) await insight(A, d, PHP(100), 1);
    const T = { from: "2026-12-09", to: "2026-12-13" };
    expect((await vp(T))[0]).toMatchObject({ minor: PHP(400), covered: { from: "2026-12-09", to: "2026-12-10" }, label: "Verified net profit, Dec 9 to Dec 10", notFinal: "Dec 11 to Dec 13 are not final yet" });
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, T, LATE));
    expect(n).toMatchObject({ coveredDays: 2, totalDays: 5, partial: partialLine(2, 5) });
    expect(partialLine(2, 5)).toBe("Complete for 2 of 5 days");
    expect((await sys((tx) => ownerNumbers(tx, brand, acct, W, LATE))).partial).toBeNull();
  });

  it("a 13-day window whose last two days are not final shows the first 11 days' verified figure, labelled with those dates", async () => {
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 300, ${PHP(10)}, ${PHP(100)})`;
    const days = Array.from({ length: 13 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
    for (const [i, d] of days.entries()) await insight(A, d, PHP(100 + i * 10), 1);
    // one order a day, each at 01:00 Manila (Dec 12 and Dec 13's orders must stay out with their spend)
    await sys((tx) => importCrmEvents(tx, brand, batch(days.map((d, i) => ({ external_id: `d-${d}`, event_type: "purchase" as const, occurred_at: `${d}T01:00:00+08:00`, value: String(500 + i), currency: "PHP", ad_id: i % 2 ? null : "demo_ad_1" })))));
    // read on Dec 14 after a 7 AM re-read: Dec 1 to Dec 11 are final (matured, 48 h lag), Dec 12 and Dec 13 are not yet
    const READ = at("2026-12-14", "09:00");
    await db()`update insights_daily set fetched_at = ${at("2026-12-14", "07:00")} where brand_id = ${brand}`;
    const full = { from: "2026-12-01", to: "2026-12-13" };
    const first11 = { from: "2026-12-01", to: "2026-12-11" };
    const [v] = await sys((tx) => verifiedProfit(tx, brand, full, READ));
    const [eleven] = await sys((tx) => verifiedProfit(tx, brand, first11, READ));
    expect(eleven).toMatchObject({ needs: null, covered: first11, notFinal: null });
    expect(v).toEqual({ ...eleven, label: "Verified net profit, Dec 1 to Dec 11", notFinal: "Dec 12 to Dec 13 are not final yet" });
    expect(v.minor).not.toBeNull();
    // by hand: 11 orders (PHP 500..510) - fees (3% + PHP 10 each) - cost per sale 11 x PHP 100 - spend (PHP 100..200)
    const revenue = days.slice(0, 11).reduce((n, _, i) => n + PHP(500 + i), 0n);
    const fees = (revenue * 300n) / 10_000n + 11n * PHP(10);
    const spend = days.slice(0, 11).reduce((n, _, i) => n + PHP(100 + i * 10), 0n);
    expect(v.minor).toBe(revenue - fees - PHP(1100) - spend);
    expect(v.matched).toEqual({ matched: 6, total: 11 });
  });

  it("an offer archived inside the window still counts as an offer on record for it", async () => {
    await insight(A, "2026-12-08", PHP(100), 1);
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 0, 0, 0)`;
    await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1")])));
    expect((await vp())[0]).toMatchObject({ minor: PHP(500), needs: null });
    // the Bundle archived on Dec 8, inside the Dec 7 to Dec 9 window: its orders may be in it
    await db()`update offers set archived_at = ${at("2026-12-08", "10:00")} where id = ${bundle}`;
    expect((await vp())[0]).toMatchObject({ minor: null, needs: MULTI_OFFER });
    // archived before the window: not on record for it
    await db()`update offers set archived_at = ${at("2026-12-06", "10:00")} where id = ${bundle}`;
    expect((await vp())[0]).toMatchObject({ minor: PHP(500), needs: null });
  });

  it("an account whose time zone is unknown has its own words; room left says why it is not given", async () => {
    await insight(A, "2026-12-08", PHP(100), 1);
    await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1")])));
    const [m] = await db()<{ id: string; tz: string | null }[]>`select ma.id, ma.timezone_name as tz from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.meta_id = ${acct}`;
    await db()`update meta_assets set timezone_name = null where id = ${m.id}`;
    try {
      expect((await vp())[0]).toMatchObject({ minor: null, needs: NEEDS_TZ });
      expect(NEEDS_TZ).toBe("Needs this account's time zone from Meta; refresh the account");
    } finally {
      await db()`update meta_assets set timezone_name = ${m.tz} where id = ${m.id}`;
    }
    expect(await sys((tx) => roomLeftWhy(tx, brand, "act_demo_not_here", "PHP"))).toEqual({ minor: null, reason: ROOM_NOT_CONNECTED });
    expect(await sys((tx) => roomLeftWhy(tx, brand, acct, "USD"))).toEqual({ minor: null, reason: ROOM_OTHER_CURRENCY });
  });

  it("orders are cut at the accounts' own midnights", async () => {
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 0, 0, 0)`;
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await insight(A, d, 0n, 0);
    // Manila (UTC+8): 00:30 Dec 7 and 23:30 Dec 9 are in; 23:59 Dec 6 and 00:01 Dec 10 are out
    const ev = (id: string, local: string) => ({ external_id: id, event_type: "purchase" as const, occurred_at: `${local}+08:00`, value: "100", currency: "PHP", ad_id: "demo_ad_1" });
    await sys((tx) => importCrmEvents(tx, brand, batch([ev("in-1", "2026-12-07T00:30:00"), ev("in-2", "2026-12-09T23:30:00"), ev("out-1", "2026-12-06T23:59:00"), ev("out-2", "2026-12-10T00:01:00")])));
    expect((await vp())[0]).toMatchObject({ minor: PHP(200), matched: { matched: 2, total: 2 }, needs: null });
  });

  it("accounts of one currency in different time zones: no verified figure", async () => {
    const [g] = await db()<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
    const ash = await secondAccount(brand);
    const [m] = await db()<{ id: string; tz: string | null }[]>`select ma.id, ma.timezone_name as tz from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.meta_id = ${ash}`;
    await db()`update meta_assets set timezone_name = 'Asia/Tokyo' where id = ${m.id}`;
    try {
      await insight(A, "2026-12-08", PHP(100), 1);
      await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1")])));
      expect((await vp())[0]).toMatchObject({ minor: null, needs: NEEDS_ONE_TZ });
      expect(NEEDS_ONE_TZ).toBe("Needs accounts in one time zone");
    } finally {
      await db()`update meta_assets set timezone_name = ${m.tz} where id = ${m.id}`;
      await db()`update asset_grants set brand_id = ${g.brand_id} where kind = 'ad_account' and meta_id = ${ash}`;
    }
  });

  it("I3 / F11: accounts in two currencies: no verified figure, and the line names both currencies", async () => {
    const [g] = await db()<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
    const ash = await secondAccount(brand);
    const [m] = await db()<{ id: string; currency: string | null }[]>`select ma.id, ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.meta_id = ${ash}`;
    await db()`update meta_assets set currency = 'USD' where id = ${m.id}`;
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 0, 0, 0)`;
    try {
      for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await insight(A, d, PHP(100), 1);
      await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1")])));
      // the USD account spent in the window, read final: the PHP orders may have come from either account's ads
      for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) {
        await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
          values (${brand}, ${ash}, 'account', ${ash}, ${d}::date, 'USD', 5000, 100, 1, '{}', '{}', ${REREAD})`;
      }
      await stampSync(brand, ash, REREAD);
      const all = await vp();
      expect(all.map((v) => v.currency)).toEqual(["PHP", "USD"]);
      expect(all[0]).toMatchObject({ currency: "PHP", minor: null, needs: oneCurrency(["PHP", "USD"]) });
      expect(all[1].minor).toBeNull();
      expect(oneCurrency(["PHP", "USD"])).toBe("Needs ad spend in one currency: this brand's accounts report in PHP and USD");
      // with no spend and every day final in the USD account, the PHP figure stands
      await db()`delete from insights_daily where brand_id = ${brand} and ad_account_meta_id = ${ash}`;
      expect((await vp())[0]).toMatchObject({ currency: "PHP", minor: PHP(600 - 300), needs: null });
    } finally {
      await db()`delete from insights_daily where brand_id = ${brand} and ad_account_meta_id = ${ash}`;
      await db()`delete from sync_state where brand_id = ${brand} and ad_account_meta_id = ${ash}`;
      await db()`update meta_assets set currency = ${m.currency} where id = ${m.id}`;
      await db()`update asset_grants set brand_id = ${g.brand_id} where kind = 'ad_account' and meta_id = ${ash}`;
    }
  });

  it("a duplicate refunded order counts once", async () => {
    await insight(A, "2026-12-08", PHP(100), 1);
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 0, 0, 0)`;
    const b = batch([order("o-1", "purchase", 600, "demo_ad_1"), order("o-1", "refund", 600, "demo_ad_1", "2026-12-09"), order("o-2", "purchase", 600, "demo_ad_1")]);
    await sys((tx) => importCrmEvents(tx, brand, b));
    const first = await vp();
    const again = await sys((tx) => importCrmEvents(tx, brand, b));
    expect(again).toMatchObject({ inserted: 0, duplicates: 3 });
    const second = await vp();
    const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from crm_events where brand_id = ${brand} and external_id = 'o-1'`;
    expect(n).toBe(2); // the purchase and its refund, not 4
    expect(second).toEqual(first);
    // PHP 1,200 in sales - PHP 600 refunded - PHP 100 spend
    expect(second[0]).toMatchObject({ minor: PHP(500), matched: { matched: 2, total: 2 }, needs: null });
  });

  it("two currencies are never added together", async () => {
    const us = "act_demo_us";
    const [g] = await db()<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = ${us}`;
    await db()`update asset_grants set brand_id = ${brand}, verification_status = 'verified' where kind = 'ad_account' and meta_id = ${us}`;
    try {
      await insight(A, "2026-12-08", PHP(1000), 2);
      await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
        values (${brand}, ${us}, 'account', ${us}, '2026-12-08', 'USD', 5000, 1000, 20, ${db().json({ purchase: 2 })}, ${db().json({ purchase: 9800 })}, ${NINE})`;
      const rows = await vp();
      expect(rows.map((r) => r.currency)).toEqual(["PHP", "USD"]);
      const php = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
      const usd = await sys((tx) => ownerNumbers(tx, brand, us, W, NINE));
      expect(php).toMatchObject({ currency: "PHP", spendMinor: PHP(1000), purchases: 2 });
      expect(usd).toMatchObject({ currency: "USD", spendMinor: 5000n, purchases: 2, roas: 1.96 });
      // the USD account has no offer in USD: its estimate is not made up
      expect(usd.est.kind).toBe("missing");
      // an offer whose values are in PHP sold from the USD account: the reason says so (it is not missing costs)
      await db()`update discovery_tests set ad_account_meta_id = ${us} where brand_id = ${brand} and idempotency_key = 'on:winner'`;
      await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
        values (${brand}, ${us}, 'adset', ${A}, '2026-12-08', 'USD', 5000, 1000, 20, ${db().json({ purchase: 2 })}, ${db().json({ purchase: 9800 })}, ${NINE})`;
      try {
        const mixed = await sys((tx) => ownerNumbers(tx, brand, us, W, NINE));
        expect(mixed.est).toEqual({ kind: "missing", text: currencyMismatch("PHP", "USD") });
        expect(currencyMismatch("PHP", "USD")).toBe("This offer's values are in PHP; this account reports in USD, so profit is not shown");
      } finally {
        await db()`update discovery_tests set ad_account_meta_id = ${acct} where brand_id = ${brand} and idempotency_key = 'on:winner'`;
      }
    } finally {
      await db()`update asset_grants set brand_id = ${g.brand_id} where kind = 'ad_account' and meta_id = ${us}`;
    }
  });
});

describe("where the figures come from", () => {
  it("the source line names Meta and the last sync time", async () => {
    const seven = at("2026-12-10", "19:00");
    await stampSync(brand, acct, at("2026-12-10", "18:02"));
    try {
      expect(await sys((tx) => sourceLine(tx, brand, [acct], seven))).toBe("Meta, synced 6:02 PM");
      expect((await sys((tx) => ownerNumbers(tx, brand, acct, W, seven))).source).toBe("Meta, synced 6:02 PM");

      // with two accounts the older sync is named, so a stale account is never hidden
      const ash = await secondAccount(brand);
      await stampSync(brand, ash, at("2026-12-09", "09:15"));
      expect(await sys((tx) => sourceLine(tx, brand, [acct, ash], seven))).toBe("Meta, synced yesterday 9:15 AM");

      // a source that lost access says so
      const [c] = await db()<{ id: string; status: string }[]>`select mc.id, mc.status from asset_grants g join meta_assets ma on ma.id = g.asset_id join meta_connections mc on mc.id = ma.connection_id
        where g.brand_id = ${brand} and g.meta_id = ${acct}`;
      await db()`update meta_connections set status = 'expired' where id = ${c.id}`;
      try {
        expect(await sys((tx) => sourceLine(tx, brand, [acct], seven))).toBe("Meta: needs reconnecting (last synced 6:02 PM)");
      } finally {
        await db()`update meta_connections set status = ${c.status} where id = ${c.id}`;
      }
      // never synced
      await db()`delete from sync_state where brand_id = ${brand} and ad_account_meta_id = ${ash}`;
      expect(await sys((tx) => sourceLine(tx, brand, [ash], seven))).toBe("Meta: not synced yet");
    } finally {
      await stampSync(brand, acct, at("2026-12-10", "07:00"));
    }
  });

  it("reads only the brand's own accounts, in the role the pages use", async () => {
    await insight(A, "2026-12-08", PHP(1000), 2);
    const n = await withBrandScope([brand], (tx) => ownerNumbers(tx, brand, acct, W, NINE));
    expect(n).toMatchObject({ spendMinor: PHP(1000), purchases: 2, est: { kind: "estimate", minor: PHP(200) } });
    await expect(withBrandScope([brand], (tx) => ownerNumbers(tx, brand, "act_demo_us", W, NINE))).rejects.toThrow();
    // another brand's scope sees none of these rows
    await expect(withBrandScope([ids.brands.shop], (tx) => ownerNumbers(tx, brand, acct, W, NINE))).rejects.toThrow();
  });

  it("the last change names who made it, and tonight is read live from the stored plan", async () => {
    const changed = at("2026-12-06", "22:05");
    await db()`delete from autopilot_decisions where brand_id = ${brand} and key = 'cycle:on-last'`;
    await sys((tx) => recordDecision(tx, {
      brandId: brand, key: "cycle:on-last", kind: "increase", adAccountId: acct, adsetMetaId: A, rationale: "Raise the winner", oldValue: { dailyBudgetMinor: String(PHP(1000)) },
      newValue: { dailyBudgetMinor: String(PHP(1200)) }, budgetChangeMinor: PHP(200), currency: "PHP", ruleRef: "cycle:budget_increase", status: "executed", createdAt: changed,
    }, { notion: false }));
    let n = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
    expect(n.lastChange).toEqual({ at: changed, by: LAST_CHANGE_US, text: "PHP 1,200/day" });

    // a later edit made in Ads Manager (the snapshot saw it at 3 PM on Dec 8)
    const edited = at("2026-12-08", "15:00");
    await db()`update meta_objects set daily_budget_minor = ${PHP(1500)}, manual_override_until = ${new Date(edited.getTime() + 7 * 86_400_000)} where brand_id = ${brand} and meta_id = ${A}`;
    try {
      n = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
      // M8 / F13 (changed by ruling: it used to show the object's current budget as if that were the change): a snapshot
      // difference says only that the object was changed, and when that was noticed
      expect(n.lastChange).toEqual({ at: edited, by: LAST_CHANGE_YOU, text: "Changed", noticed: true });
      expect(lastChangeText(n.lastChange)).toBe("Changed by you, noticed Dec 8");
    } finally {
      await db()`update meta_objects set daily_budget_minor = ${PHP(1200)}, manual_override_until = null where brand_id = ${brand} and meta_id = ${A}`;
    }

    expect(n.tonight).toBeNull();
    const sheet = { date: "2026-12-10", writtenAt: NINE.toISOString(), accounts: [{ accountId: acct, currency: "PHP", planId: null, planVersion: null, noPlanReason: null,
      tonightDeltaMinor: String(PHP(600)), tonightActions: 3, vetoUntil: at("2026-12-10", "22:00").toISOString(), roomLeftMinor: null, heldMinor: String(PHP(450)),
      holdCounts: { economics: 1, evidence: 0, capacity: 0, authority: 0 }, recordKeys: [] }] };
    await db()`insert into cycle_summaries (brand_id, kind, cycle_date, body) values (${brand}, 'daily', '2026-12-10', ${db().json(sheet as never)})
      on conflict (brand_id, kind, cycle_date) do update set body = excluded.body`;
    // a stored sheet is a snapshot: tonight is read live from the stored plan (two actions, PHP 300/day) and its hold records
    const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by, summary)
      values (${brand}, ${acct}, '2026-12-10', 1, 'published', 'PHP', ${at("2026-12-10", "20:00")}, ${at("2026-12-10", "22:00")}, 'test', 'Tonight') returning id`;
    for (const [i, impact] of [PHP(200), PHP(100)].entries()) {
      await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, idempotency_key, spend_impact_minor, exec_status)
        values (${p.id}, ${brand}, ${acct}, 'budget_increase', 'adset', ${`demo_on_t${i}`}, ${`plan:on:${p.id}:${i}`}, ${impact}, 'not_dispatched')`;
    }
    await sys((tx) => recordDecision(tx, { brandId: brand, key: `cycle-hold:${acct}:2026-12-10:${A}`, kind: "hold", adAccountId: acct, adsetMetaId: A, rationale: "Held", statusReason: "Held",
      status: "held", budgetChangeMinor: PHP(450), currency: "PHP", ruleRef: "cycle:noon", source: "loop", createdAt: at("2026-12-10", "12:00"),
      evidence: { disposition: "held", links: {}, expected: null, target: A, subject: "Winner", category: "economics" } }, { notion: false }));
    try {
      n = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
      expect(n.tonight).toEqual({ deltaMinor: PHP(300), actions: 2, vetoUntil: at("2026-12-10", "22:00"), heldMinor: PHP(450) });
      expect(typeof n.roomLeftMinor === "bigint" || n.roomLeftReason !== null).toBe(true);
    } finally {
      await db()`delete from cycle_summaries where brand_id = ${brand} and kind = 'daily'`;
      await db()`delete from daily_plans where id = ${p.id}`;
      await db()`delete from autopilot_decisions where brand_id = ${brand} and starts_with(key, 'cycle-hold:')`;
    }
  });
});

describe("every surface reads the same figures", () => {
  it("the morning summary reads its figures from ownerNumbers", async () => {
    for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 4]] as const) await insight(A, d, PHP(s), p);
    await insight(C, "2026-12-09", PHP(100), 1);
    await bundleTest();
    // a measured increase on record: PHP 4,000 and 12 purchases after, PHP 3,000 and 10 before (the PHP 500 hold)
    const th = thresholds(await sys((tx) => currentEconomics(tx, ids.offers.masterclass)), "PHP");
    const assessment = assessIncrease({ baseline: { days: 3, spendMinor: PHP(3000), purchases: 10, valueMinor: PHP(6000), matured: true, covered: true },
      after: { days: 3, spendMinor: PHP(4000), purchases: 12, valueMinor: PHP(7200), matured: true, covered: true }, thresholds: th, currency: "PHP", minPurchases: 1, allowReverse: false });
    expect(assessment.verdict).toBe("hold");
    await seed.increase({ adset: A, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-06", "22:05"), status: "held", assessment,
      baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 } });
    try {
      const eight = at("2026-12-10", "08:00");
      const s = await sys((tx) => publishMorningSummary(tx, brand, eight));
      const n = await sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-09", to: "2026-12-09" }, eight));
      const y = s.yesterday.find((r) => r.accountId === acct)!;
      expect(n.untiedPurchases).toBe(1);
      expect(y).toMatchObject({ spendMinor: String(n.spendMinor), purchases: n.purchases, cppMinor: String(n.cppMinor), roas: roasShown(n.roas!),
        contributionMinor: n.est.kind === "estimate" && n.est.minor !== null ? String(n.est.minor) : null, untied: untiedLine(1), source: n.source });
      expect(y.contributionMinor).toBe(String(4n * PHP(600) - PHP(1433)));
      // every measured result says how it was measured
      const measured = s.increases.filter((x) => x.verdict !== null);
      expect(measured.length).toBe(1);
      for (const x of measured) expect(x.text.endsWith(OBSERVED_LABEL)).toBe(true);
      for (const line of s.text.split("\n").filter((l) => l.startsWith("Increase:") && !/being measured/.test(l))) expect(line.endsWith(OBSERVED_LABEL)).toBe(true);
      expect(JSON.stringify(s)).not.toMatch(/profit/i);
    } finally {
      await db()`delete from increase_records where brand_id = ${brand}`;
      await db()`delete from proposals where brand_id = ${brand} and idempotency_key like 'seed-increase:%'`;
      await db()`delete from cycle_summaries where brand_id = ${brand}`;
    }
  });

  it("the reader, the morning summary and the learning outcome agree on the PHP 500 hold", async () => {
    const D = "2026-12-12";
    for (const [d, p] of [["2026-12-03", 4], ["2026-12-04", 3], ["2026-12-05", 3]] as const) await insight(A, d, PHP(1000), p);
    for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 4]] as const) await insight(A, d, PHP(s), p);
    // the review days were read again after they matured (a refresh on Dec 12)
    await db()`update insights_daily set fetched_at = ${at(D, "21:30")} where brand_id = ${brand}`;
    await stampSync(brand, acct, at(D, "21:30"));
    const changedAt = at("2026-12-06", "10:00");
    const { proposalId } = await seed.increase({ adset: A, previous: PHP(1000), next: PHP(1200), effectiveAt: changedAt, baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 } });
    await db()`delete from autopilot_decisions where brand_id = ${brand} and key = 'cycle:on-agree'`;
    const d = await sys((tx) => recordDecision(tx, {
      brandId: brand, key: "cycle:on-agree", kind: "increase", adAccountId: acct, campaignMetaId: A_CAMPAIGN, adsetMetaId: A, rationale: "Raise the winner",
      oldValue: { dailyBudgetMinor: String(PHP(1000)) }, newValue: { dailyBudgetMinor: String(PHP(1200)) }, budgetChangeMinor: PHP(200), currency: "PHP",
      ruleRef: "cycle:budget_increase", status: "executed", proposalId, nextEvaluationAt: at("2026-12-09", "10:00"), createdAt: changedAt,
    }));
    try {
      await setNow(at(D, "23:00"));
      await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
      const [row] = await db()<{ outcome: Record<string, unknown> }[]>`select outcome from autopilot_decisions where id = ${d.id}`;
      const after = row.outcome.after as Record<string, unknown>;

      const n = await sys((tx) => ownerNumbers(tx, brand, acct, W, at(D, "23:00")));
      expect(n).toMatchObject({ spendMinor: PHP(4000), purchases: 12, est: { kind: "estimate", minor: PHP(3200) } });
      expect(row.outcome).toMatchObject({ verdict: "hold", incremental_cpp: "PHP 500.00" });
      expect(after).toMatchObject({ spendMinor: String(n.spendMinor), purchases: n.purchases, cppMinor: String(n.cppMinor), contributionMinor: String(PHP(3200)) });

      // the morning summary for Dec 9 and the reader for Dec 9
      const s = await sys((tx) => publishMorningSummary(tx, brand, at("2026-12-10", "08:00")));
      const day = await sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-09", to: "2026-12-09" }, at("2026-12-10", "08:00")));
      expect(s.yesterday.find((r) => r.accountId === acct)).toMatchObject({ spendMinor: String(day.spendMinor), purchases: day.purchases, contributionMinor: String(PHP(1067)) });

      // the learning day entry labels its measured lines
      const [entry] = await db()<{ payload: Record<string, string> }[]>`select payload from notion_outbox where brand_id = ${brand} and stable_key = ${`day:${D}`}`;
      expect(entry.payload.cost.endsWith(OBSERVED_LABEL)).toBe(true);
      expect(entry.payload.earned.endsWith(OBSERVED_LABEL)).toBe(true);
    } finally {
      await setNow(NINE);
      await stampSync(brand, acct, at("2026-12-10", "07:00"));
      await db()`delete from autopilot_decisions where brand_id = ${brand} and key = 'cycle:on-agree'`;
      await db()`delete from increase_records where brand_id = ${brand}`;
      await db()`delete from proposals where brand_id = ${brand} and idempotency_key like 'seed-increase:%'`;
      await db()`delete from cycle_summaries where brand_id = ${brand}`;
      await db()`delete from cycle_runs where brand_id = ${brand}`;
    }
  });
});
