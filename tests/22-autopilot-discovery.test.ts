import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, seedLegacyBrandAutopilot, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { makeDemoVideo } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { saveEconomics } from "@/autopilot/economics";
import { getSettings, saveSettings, suppressTests } from "@/autopilot/settings";
import { enableCycle, pauseCycle } from "@/cycle/authorization";
import { advanceTests, judge, refreshCandidates, rankedCandidates, slotView, startTests, DiscoveryError } from "@/autopilot/discovery";
import { runCycle, acquireLease } from "@/autopilot/loop";
import { thresholds } from "@/autopilot/economics";
import { advanceSimClock, appNow } from "@/lib/clock";
import { syncInsights, syncStructure } from "@/domain/sync";
import { localDate, localTime, addDaysLocal } from "@/domain/slots";

/**
 * Discovery tests on the simulated Meta adapter (APP_ENV=demo): no money moves. The brief's case:
 * PHP 1,000 testing budget, PHP 300 per test -> three tests (three campaigns, three ad sets, three ads),
 * PHP 900 committed once, PHP 100 left unassigned; a fourth request is queued, never funded twice.
 */
const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";
const PHP = (n: number) => BigInt(n * 100);
let ids: DemoIds;
let brand: string;
const LAUNCH_JOBS = ["launch_scan", "launch_import", "launch_covers", "launch_batch_execute", "reuse_check"];

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_discovery", "Creatives to test", null, [IDENTITY]);
    await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
  });
  for (const [n, tone] of [["a", "A"], ["b", "B"], ["c", "A"], ["d", "B"], ["e", "A"]] as const) {
    const clip = await makeDemoVideo(2 + "abcde".indexOf(n), tone);
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: `disc_file_${n}_0001`, parentId: "fld_discovery", name: `hook-${n}.mp4`, bytes: clip, owner: IDENTITY, visibleTo: [IDENTITY] }));
  }
  // importing the folder prepares each file with AI copy (fixture in demo) that passes the claims check
  await sys((tx) => createFolderBatch(tx, { brandId: brand, userId: ids.users.owner, offerId: ids.offers.masterclass, links: ["https://drive.google.com/drive/folders/fld_discovery"], paths: [], remember: false }));
  await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
  await db()`update variants set internal_screening = 'passed' where offer_id = ${ids.offers.masterclass} and internal_screening = 'needs_review'`;
  // owner-approved economics: PHP 600 per order before ads, PHP 200 desired -> CPP limit PHP 400
  await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, `user:${ids.users.owner}`));
  await db()`insert into portfolio_limits (tenant_id, currency, daily_limit_minor) values (${ids.tenantId}, 'PHP', ${PHP(50_000)}) on conflict (tenant_id, currency) do update set daily_limit_minor = excluded.daily_limit_minor`;
});

/**
 * Brand-wide Autopilot can no longer be started (I1: savePolicyVersion refuses it; startAutopilot is deleted).
 * The cases below exercise the discovery machinery the daily cycle still reuses (createTest, slots, the ledger,
 * judge), so they run on the pre-0013 state seeded directly. The cycle's own launch path is covered in tests 34 and 41.
 */
describe("Autopilot settings", () => {
  it("the legacy start path needs the seeded pre-0013 brand-wide policy; nothing in the app can create it", async () => {
    await sys((tx) => saveSettings(tx, brand, { accountIds: ["act_demo_ph"], offerIds: [ids.offers.masterclass], currency: "PHP", markets: ["PH"] }, "test"));
    await sys((tx) => saveSettings(tx, brand, { dailyBudgetMinor: PHP(5000), reserveMinor: PHP(500), testAllocationMinor: PHP(1000), testDailyMinor: PHP(300) }, "test"));
    await sys((tx) => saveSettings(tx, brand, { testMaxSpendMinor: PHP(1200), testMaxDays: 5 }, "test"));
    await expect(sys((tx) => startTests(tx, brand, { count: 1, key: "chat:not-started", actor: "test" }))).rejects.toThrow(DiscoveryError);
    await seedLegacyBrandAutopilot(brand, ids.users.owner);
    expect((await sys((tx) => getSettings(tx, brand))).status).toBe("running");
  });

  it("ranks approved Drive creatives and says why each earned its place", async () => {
    const r = await sys((tx) => refreshCandidates(tx, brand));
    expect(r.eligible).toBeGreaterThanOrEqual(4);
    const top = await sys((tx) => rankedCandidates(tx, brand));
    expect(top[0].reasons.join(" ")).toMatch(/Approved file and copy from Drive/);
    expect(top[0].reasons.join(" ")).toMatch(/Never run as an ad/);
  });
});

describe("discovery tests: 1 campaign, 1 ad set, 1 ad each, inside the testing budget", () => {
  it("'Start three PHP 300 tests': three tests, PHP 900 committed once, PHP 100 left", async () => {
    const r = await sys((tx) => startTests(tx, brand, { count: 3, key: "chat:msg-1", actor: `user:${ids.users.owner}` }));
    expect(r.started).toHaveLength(3);
    expect(r.queued).toHaveLength(0);
    expect(r.slots.committedMinor).toBe(PHP(900));
    expect(r.slots.unassignedMinor).toBe(PHP(100));
    expect(r.slots.openSlots).toBe(0);
    await drain(undefined, 60, LAUNCH_JOBS);
    await sys((tx) => advanceTests(tx, brand));
    const tests = await db()<{ state: string; campaign_meta_id: string | null; adset_meta_id: string | null; ad_meta_id: string | null; batch_id: string }[]>`select state, campaign_meta_id, adset_meta_id, ad_meta_id, batch_id from discovery_tests where brand_id = ${brand} order by created_at`;
    expect(tests.map((t) => t.state)).toEqual(["testing", "testing", "testing"]);
    // exactly one campaign, one ad set and one ad per test, all distinct
    expect(new Set(tests.map((t) => t.campaign_meta_id)).size).toBe(3);
    expect(new Set(tests.map((t) => t.adset_meta_id)).size).toBe(3);
    expect(new Set(tests.map((t) => t.ad_meta_id)).size).toBe(3);
    for (const t of tests) {
      const ads = await db()<{ n: number }[]>`select count(*)::int as n from demo_meta_state where kind = 'ad' and data->>'adset_id' = ${t.adset_meta_id}`;
      expect(ads[0].n).toBe(1);
      const sets = await db()<{ n: number }[]>`select count(*)::int as n from demo_meta_state where kind = 'adset' and data->>'campaign_id' = ${t.campaign_meta_id}`;
      expect(sets[0].n).toBe(1);
    }
    // the ledger holds each test's PHP 300 once
    const res = await db()<{ total: bigint; n: number }[]>`select coalesce(sum(daily_delta_minor), 0)::bigint as total, count(*)::int as n from budget_reservations br
      join schedule_batches b on b.proposal_id = br.proposal_id where b.purpose = 'discovery' and b.brand_id = ${brand}`;
    expect(res[0].n).toBe(3);
    expect(BigInt(res[0].total)).toBe(PHP(900));
  });

  it("the same message sent twice starts nothing new", async () => {
    const again = await sys((tx) => startTests(tx, brand, { count: 3, key: "chat:msg-1", actor: `user:${ids.users.owner}` }));
    expect(again.duplicate).toBe(true);
    expect(again.started).toHaveLength(3);
    const n = await db()<{ n: number }[]>`select count(*)::int as n from discovery_tests where brand_id = ${brand}`;
    expect(n[0].n).toBe(3);
  });

  it("'Start one more' while all slots are funded: queued with the reason; a simultaneous tick cannot fund it twice", async () => {
    const [chat, tick] = await Promise.all([
      sys((tx) => startTests(tx, brand, { count: 1, key: "chat:msg-2", actor: `user:${ids.users.owner}` })),
      sys((tx) => advanceTests(tx, brand)),
    ]);
    expect(chat.started).toHaveLength(0);
    expect(chat.queued).toHaveLength(1);
    expect(chat.constraint).toMatch(/queued for the next free slot/);
    expect(chat.constraint).toMatch(/PHP 100\.00 is less than one PHP 300\.00 test/);
    expect(tick.filled).toBe(0);
    const s = await sys((tx) => getSettings(tx, brand));
    const v = await sys((tx) => slotView(tx, s));
    expect(v.committedMinor).toBe(PHP(900));
    expect(v.queued).toBe(1);
  });

  it("pausing the daily cycle blocks new tests; turning it back on allows them again", async () => {
    await sys((tx) => pauseCycle(tx, brand, ids.users.owner, "test"));
    await expect(sys((tx) => startTests(tx, brand, { count: 1, key: "chat:msg-3", actor: "test" }))).rejects.toThrow(DiscoveryError);
    await sys((tx) => enableCycle(tx, brand, { id: ids.users.owner, role: "owner" }));
    expect((await sys((tx) => getSettings(tx, brand))).status).toBe("running");
  });

  it("'Stop all testing until Monday 8:00' suppresses replacements until then", async () => {
    const monday = new Date(Date.now() + 3 * 86_400_000);
    await sys((tx) => suppressTests(tx, brand, monday, "Stop all testing until Monday", "test"));
    await expect(sys((tx) => startTests(tx, brand, { count: 1, key: "chat:msg-4", actor: "test" }))).rejects.toThrow(/Testing is paused until/);
    await db()`update autopilot_settings set suppress_tests_until = null where brand_id = ${brand}`;
  });
});

// ------------------------------------------------------------------------------- simulated days

const H = 3_600_000;
const now = () => sys((tx) => appNow(tx));
const today = async () => localDate("Asia/Manila", await now());
/** One account-local day of results for an ad set, as the insights sync would store it (simulated spend). */
async function day(adset: string, date: string, spendPhp: number, purchases: number, valuePhp: number) {
  const fetched = await now();
  await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
    values (${brand}, 'act_demo_ph', 'adset', ${adset}, ${date}, 'PHP', ${PHP(spendPhp)}, ${spendPhp * 40}, ${spendPhp / 5}, ${db().json({ purchase: purchases } as never)}, ${db().json({ purchase: valuePhp * 100 } as never)}, ${fetched})
    on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting) do update set spend_minor = excluded.spend_minor, actions = excluded.actions, action_values = excluded.action_values, fetched_at = excluded.fetched_at`;
}
const freshen = async () => { const f = await now(); await db()`update insights_daily set fetched_at = ${f} where brand_id = ${brand}`; };
const tests = () => db()<{ id: string; state: string; state_reason: string | null; adset_meta_id: string | null }[]>`select id, state, state_reason, adset_meta_id from discovery_tests where brand_id = ${brand} order by created_at`;
const budgetOf = async (adset: string) => BigInt((await db()<{ b: bigint }[]>`select daily_budget_minor as b from meta_objects where meta_id = ${adset}`)[0].b);

describe("judging a test", () => {
  const th = thresholds({ offerId: "o", version: 1, currency: "PHP", revenueMinor: PHP(600), refundBp: 0, cogsMinor: 0n, paymentFeeMinor: 0n, fulfillmentMinor: 0n, desiredContributionMinor: PHP(200), costsKnown: true, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "t", effectiveDate: "2026-12-01" }, "PHP");
  const base = { state: "testing", started_at: new Date(Date.now() - 80 * H), max_spend_minor: PHP(1200), max_days: 5, paused_at: null };
  const ev = (spend: number, purchases: number, value: number, fetchedAt: Date | null = new Date()) => ({ spendMinor: PHP(spend), purchases, valueMinor: PHP(value), impressions: 0, linkClicks: 0, days: 3, lastDate: null, fetchedAt });
  const rules = { minPurchases: 3, conversionLagHours: 72 };
  it("never judges on stale or missing reporting", () => {
    expect(judge(base, ev(900, 0, 0, null), th, rules, new Date())).toBeNull();
    expect(judge(base, ev(900, 0, 0, new Date(Date.now() - 5 * H)), th, rules, new Date())).toBeNull();
  });
  it("never stops a test on a few hours of no purchases", () => {
    expect(judge({ ...base, started_at: new Date(Date.now() - 6 * H) }, ev(150, 0, 0), th, rules, new Date())).toBeNull();
  });
  it("promotes on enough purchases inside the CPP limit after the conversion lag", () => {
    expect(judge(base, ev(900, 6, 3600), th, rules, new Date())?.state).toBe("ready_to_scale");
  });
  it("stops a clear loser: twice the CPP limit with no purchase", () => {
    const v = judge(base, ev(900, 0, 0), th, rules, new Date());
    expect(v?.state).toBe("stopped");
    expect(v?.pause).toBe(true);
  });
  it("at its spend limit without a verdict: paused while late purchases are counted", () => {
    const v = judge(base, ev(1200, 2, 1200), th, rules, new Date());
    expect(v?.state).toBe("awaiting_attribution");
    expect(v?.pause).toBe(true);
  });
});

describe("the Autopilot cycle over simulated days (no money moves)", () => {
  let winner: string, loser: string, weak: string;

  it("one worker at a time: a second worker cannot take the brand's lease", async () => {
    expect(await sys((tx) => acquireLease(tx, `autopilot:${brand}`, "worker:a", 60_000))).toBe(true);
    expect(await sys((tx) => acquireLease(tx, `autopilot:${brand}`, "worker:b", 60_000))).toBe(false);
    const r = await runCycle(brand, "worker:b");
    expect(r.skipped).toMatch(/Another worker/);
    await db()`delete from worker_leases`;
  });

  it("day 3: the winner is promoted and raised one step, the loser paused, the freed slot refilled", async () => {
    const [a, b, c] = await tests();
    winner = a.adset_meta_id!; loser = b.adset_meta_id!; weak = c.adset_meta_id!;
    await advanceSimClock(db(), 73 * H);
    // I9: keep the promotion out of the last hour before Manila midnight, so the review five days later
    // lands on the same simulated date whatever time of day the suite runs
    if (localTime("Asia/Manila", await now()) >= "23:00") await advanceSimClock(db(), 2 * H);
    await syncStructure(brand, "act_demo_ph"); await syncInsights(brand, "act_demo_ph");
    // The simulated adapter reports every account-local date from each ad set's start through today (today partial).
    // Started late in the Manila evening, 73 h (+2 h) spans four dates, not three: the launch day kept the adapter's
    // full-day spend on top of the three days seeded below and pushed the weak test to its limit. Judge only the seeded days.
    await db()`delete from insights_daily where brand_id = ${brand} and level = 'adset' and object_meta_id = any(${[winner, loser, weak]})`;
    const t0 = await today();
    for (const d of [3, 2, 1]) {
      const date = addDaysLocal(t0, -d);
      await day(winner, date, 300, 2, 1200); // CPP PHP 150, ROAS 4
      await day(loser, date, 300, 0, 0);
      await day(weak, date, 300, d === 2 ? 1 : 0, d === 2 ? 600 : 0);
    }
    const r = await runCycle(brand, "worker:a");
    expect(r.ran).toBe(true);
    expect(r.promoted).toBe(1);
    expect(r.tests!.paused).toBeGreaterThanOrEqual(1);
    await drain(undefined, 80);
    const after = await tests();
    expect(after[0].state).toBe("scaling");
    expect(after[1].state).toBe("stopped");
    expect(after[1].state_reason).toMatch(/no purchase/);
    expect(after[2].state).toBe("testing"); // one purchase, PHP 900: not yet at its limit, not a clear loser
    expect(await budgetOf(winner)).toBe(PHP(360)); // +20%
    const [ls] = await db()<{ status: string }[]>`select status from meta_objects where meta_id = ${loser}`;
    expect(ls.status).toBe("PAUSED");
    // the queued fourth test took a freed slot
    expect(after.filter((t) => ["launching", "testing"].includes(t.state)).length).toBeGreaterThanOrEqual(2);
    const dec = await db()<{ kind: string }[]>`select kind from autopilot_decisions where brand_id = ${brand}`;
    expect(dec.map((d) => d.kind)).toEqual(expect.arrayContaining(["promote", "stop_test"]));
    const outbox = await db()<{ collection: string }[]>`select distinct collection from notion_outbox where brand_id = ${brand}`;
    expect(outbox.map((o) => o.collection)).toEqual(expect.arrayContaining(["decisions", "daily_summary"]));
  });

  it("the same cycle replayed changes nothing twice", async () => {
    const before = await db()<{ n: number }[]>`select count(*)::int as n from proposals where brand_id = ${brand}`;
    await runCycle(brand, "worker:a");
    const after = await db()<{ n: number }[]>`select count(*)::int as n from proposals where brand_id = ${brand}`;
    expect(after[0].n).toBe(before[0].n);
  });

  it("the brief's case: an extra PHP 1,000 for 1 extra purchase holds, even though the pooled CPP is under PHP 400", async () => {
    // 5 days later the increase is due for review; the two matured days after it spent PHP 1,600 for 5 purchases
    const [inc] = await db()<{ id: string }[]>`select id from autopilot_decisions where brand_id = ${brand} and kind = 'promote' and key like 'promote:%'`; // the loop's scaling decision, not the judge's verdict row (test:<id>:ready_to_scale)
    const incDay = await today(); // the promotion ran on this simulated day
    // advance to the moment the review falls due (cooldown plus conversion lag after the promotion), not a fixed
    // number of hours from "now": the review must land on incDay + 5 whatever time of day the suite runs (I9)
    const [due] = await db()<{ at: Date }[]>`select next_evaluation_at as at from autopilot_decisions where id = ${inc.id}`;
    await advanceSimClock(db(), due.at.getTime() - (await now()).getTime() + 60_000);
    expect(await today()).toBe(addDaysLocal(incDay, 5));
    await day(winner, addDaysLocal(incDay, 1), 800, 3, 1800);
    await day(winner, addDaysLocal(incDay, 2), 800, 2, 1200);
    for (const d of [3, 4]) await day(winner, addDaysLocal(incDay, d), 360, 2, 1200);
    await freshen();
    const r = await runCycle(brand, "worker:a");
    expect(r.held).toBeGreaterThanOrEqual(1);
    expect(r.increased).toBe(0);
    const [d] = await db()<{ outcome: Record<string, string>; outcome_label: string }[]>`select outcome, outcome_label from autopilot_decisions where id = ${inc.id}`;
    expect(d.outcome_label).toBe("contradicted");
    expect(d.outcome.verdict).toBe("hold");
    expect(d.outcome.extra_spend).toBe(PHP(1000).toString());
    expect(d.outcome.extra_purchases).toBe(1);
    expect(d.outcome.incremental_cpp).toBe(PHP(1000).toString());
    expect(d.outcome.incremental_contribution).toBe((-PHP(400)).toString());
    expect(await budgetOf(winner)).toBe(PHP(360)); // no further scaling
    // pooled over both windows the CPP still looks fine: PHP 2,500 / 11 purchases = PHP 227
    const pooled = Number(PHP(900 + 1600)) / 11;
    expect(pooled).toBeLessThan(Number(PHP(400)));
  });
});
