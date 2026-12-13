import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, secondAccount, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { withBrandScope } from "@/lib/db";
import { assessIncrease, saveEconomics, thresholds, currentEconomics } from "@/autopilot/economics";
import { recordDecision } from "@/autopilot/decisions";
import { saveSettings } from "@/autopilot/settings";
import { importCrmEvents, type CrmBatch } from "@/domain/crm";
import { publishMorningSummary } from "@/cycle/summary";
import { runDailyLearning } from "@/cycle/learning";
import { OBSERVED_LABEL } from "@/cycle/records";
import {
  EST_LABEL, EST_NOTE, LAST_CHANGE_US, LAST_CHANGE_YOU, MULTI_OFFER, NEEDS_ORDERS, PROFIT_UNVERIFIED, VERIFIED_LABEL,
  matchedLine, needsCosts, ownerNumbers, sourceLine, untiedLine, verifiedProfit,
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

  it("verified net profit says what it needs", async () => {
    await insight(A, "2026-12-08", PHP(1000), 2);
    // no order records
    let [v] = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
    expect(v).toEqual({ currency: "PHP", minor: null, matched: null, needs: NEEDS_ORDERS });
    expect(NEEDS_ORDERS).toBe("Needs your order records");

    // order records, but the offer's fees and cost per sale are not entered
    await sys((tx) => importCrmEvents(tx, brand, batch([order("o-1", "purchase", 600, "demo_ad_1"), order("o-2", "purchase", 600, null)])));
    // the account sells the Bundle only
    await sys((tx) => saveSettings(tx, brand, { offerIds: [bundle] }, "test"));
    await db()`update discovery_tests set offer_id = ${bundle} where brand_id = ${brand} and idempotency_key = 'on:winner'`;
    try {
      [v] = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
      expect(v).toMatchObject({ minor: null, needs: "Needs costs for Bundle", matched: { matched: 1, total: 2 } });
      expect(needsCosts("Bundle")).toBe("Needs costs for Bundle");
    } finally {
      await sys((tx) => saveSettings(tx, brand, { offerIds: [ids.offers.masterclass] }, "test"));
      await db()`update discovery_tests set offer_id = ${ids.offers.masterclass} where brand_id = ${brand} and idempotency_key = 'on:winner'`;
    }

    // the costs entered: revenue PHP 1,200 - fees (3% + PHP 10 each) PHP 56 - cost per sale 2 x PHP 100 - spend PHP 1,000 = PHP -56
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 300, ${PHP(10)}, ${PHP(100)})`;
    [v] = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
    expect(v).toEqual({ currency: "PHP", minor: -PHP(56), matched: { matched: 1, total: 2 }, needs: null });
    expect(matchedLine(31, 40)).toBe("31 of 40 orders matched to an ad");
    expect(VERIFIED_LABEL).toBe("Verified net profit");

    // payment tracking marked down: not shown
    await db()`update tracking_health set status = 'down', detail = 'Manually marked down: test' where brand_id = ${brand}`;
    [v] = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
    expect(v.minor).toBeNull();
    expect(v.needs).toBeTruthy();
    await db()`update tracking_health set status = 'healthy', detail = 'test' where brand_id = ${brand}`;

    // an account with two offers: never shown, never split
    await bundleTest();
    [v] = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
    expect(v).toMatchObject({ minor: null, needs: MULTI_OFFER });
    expect(MULTI_OFFER).toBe("Not shown for accounts with more than one offer");
  });

  it("a duplicate refunded order counts once", async () => {
    await insight(A, "2026-12-08", PHP(100), 1);
    await db()`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor) values (${ids.offers.masterclass}, ${brand}, 'PHP', 0, 0, 0)`;
    const b = batch([order("o-1", "purchase", 600, "demo_ad_1"), order("o-1", "refund", 600, "demo_ad_1", "2026-12-09"), order("o-2", "purchase", 600, "demo_ad_1")]);
    await sys((tx) => importCrmEvents(tx, brand, b));
    const first = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
    const again = await sys((tx) => importCrmEvents(tx, brand, b));
    expect(again).toMatchObject({ inserted: 0, duplicates: 3 });
    const second = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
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
      const rows = await sys((tx) => verifiedProfit(tx, brand, W, NINE));
      expect(rows.map((r) => r.currency)).toEqual(["PHP", "USD"]);
      const php = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
      const usd = await sys((tx) => ownerNumbers(tx, brand, us, W, NINE));
      expect(php).toMatchObject({ currency: "PHP", spendMinor: PHP(1000), purchases: 2 });
      expect(usd).toMatchObject({ currency: "USD", spendMinor: 5000n, purchases: 2, roas: 1.96 });
      // the USD account has no offer in USD: its estimate is not made up
      expect(usd.est.kind).toBe("missing");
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

  it("the last change names who made it, and tonight comes from the day sheet", async () => {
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
      expect(n.lastChange).toEqual({ at: edited, by: LAST_CHANGE_YOU, text: "PHP 1,500/day" });
    } finally {
      await db()`update meta_objects set daily_budget_minor = ${PHP(1200)}, manual_override_until = null where brand_id = ${brand} and meta_id = ${A}`;
    }

    expect(n.tonight).toBeNull();
    const sheet = { date: "2026-12-10", writtenAt: NINE.toISOString(), accounts: [{ accountId: acct, currency: "PHP", planId: null, planVersion: null, noPlanReason: null,
      tonightDeltaMinor: String(PHP(600)), tonightActions: 3, vetoUntil: at("2026-12-10", "22:00").toISOString(), roomLeftMinor: null, heldMinor: String(PHP(450)),
      holdCounts: { economics: 1, evidence: 0, capacity: 0, authority: 0 }, recordKeys: [] }] };
    await db()`insert into cycle_summaries (brand_id, kind, cycle_date, body) values (${brand}, 'daily', '2026-12-10', ${db().json(sheet as never)})
      on conflict (brand_id, kind, cycle_date) do update set body = excluded.body`;
    try {
      n = await sys((tx) => ownerNumbers(tx, brand, acct, W, NINE));
      expect(n.tonight).toEqual({ deltaMinor: PHP(600), actions: 3, vetoUntil: at("2026-12-10", "22:00"), heldMinor: PHP(450) });
      expect(typeof n.roomLeftMinor === "bigint" || n.roomLeftMinor === null).toBe(true);
    } finally {
      await db()`delete from cycle_summaries where brand_id = ${brand} and kind = 'daily'`;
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
      expect(y).toMatchObject({ spendMinor: String(n.spendMinor), purchases: n.purchases, cppMinor: String(n.cppMinor), roas: n.roas,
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
