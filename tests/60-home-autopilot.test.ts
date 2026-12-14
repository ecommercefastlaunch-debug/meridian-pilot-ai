import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, sys } from "./helpers";
import { at, baseAuthorization, cycleBrand, cycleSeed, secondAccount, setNow, stampSync } from "./cycle-helpers";
import { saveCycleAuthorization } from "@/cycle/authorization";
import type { DemoIds } from "@/demo/seed";
import { withBrandScope } from "@/lib/db";
import { resetEnvCache } from "@/lib/env";
import { setAgentProvider } from "@/agents/llm";
import { ask, tonightCard } from "@/autopilot/chat";
import { recordDecision } from "@/autopilot/decisions";
import { decisionEvidence } from "@/cycle/evidence";
import { NO_PLAN, readDaySheet, recordNoPlanDay, tonight, OBSERVED_LABEL } from "@/cycle/records";
import { editAction, publishPlans, reviewAction } from "@/cycle/plans";
import { NEEDS_ORDERS, VERIFIED_LABEL, estFromLine, estLabel, ownerNumbers, verifiedProfit } from "@/cycle/numbers";
import { CYCLE_TOOLS } from "@/mcp/cycle-tools";
import { ACCOUNT_TOTAL, HOME_BUTTON, LAST_CHANGE_LABEL, ROOM_LEFT_LABEL, homeBlocks, homeButton, lastChangeText, verifiedTitle } from "@/ui/home-data";
import { autopilotTop, heldToday, loadCycle, metaPicture } from "@/ui/autopilot-data";
import { lastFullReviewPublish } from "@/cycle/clock";
import { countLabels } from "@/cycle/numbers";
import { buildKpis, homeTableLabels, outcomeEvent } from "@/ui/kpis";
import { brandMetrics } from "@/domain/measurement";
import { DOES_NOT_RUN, HELD_TODAY, HOLD_GROUP, REVIEW_PLAN, UNPUBLISHED, chip, countdown, planState, tonightStrip, verdictLine } from "@/ui/cycle/labels";
import { thumbImgAttrs } from "@/ui/thumb-img";
import { dayList, needsSpend, notFinalLine } from "@/cycle/numbers";
import { HOME_UNREADABLE } from "@/ui/home-data";
import type { Db } from "@/lib/db";

/** Fix round: with the fault set, the verified reader runs a statement the database refuses; otherwise the real reader runs. */
const fault = vi.hoisted(() => ({ verified: false }));
vi.mock("@/cycle/numbers", async (orig) => {
  const real = await orig<typeof import("@/cycle/numbers")>();
  return { ...real, verifiedProfit: async (tx: Db, ...rest: Parameters<typeof real.verifiedProfit> extends [unknown, ...infer R] ? R : never) => {
    if (fault.verified) await tx`select 1 / 0`;
    return real.verifiedProfit(tx, ...rest);
  } };
});

/**
 * Home and Autopilot answer first (D18, D21), proven through their data loaders on synthetic data and a fake clock: the strip
 * reads the day sheet, "Held today" the stored hold records, Home's blocks the owner-numbers reader. Display only: nothing here
 * changes a plan, a decision or Meta.
 */
const PHP = (n: number) => BigInt(Math.round(n * 100));
const D = "2026-12-12";
const A = "demo_ha_a"; // the winner: the masterclass (PHP 600 before ads)
const IG_MEDIA = "demo_ig_a5_media";
const IG_PICTURE = "https://scontent-a5.cdninstagram.com/v/demo-a5.jpg?oe=1";

let brand: string;
let acct: string;
let ids: DemoIds;
let seed: ReturnType<typeof cycleSeed>;

beforeAll(async () => {
  ({ brand, acct, ids } = await cycleBrand());
  await setNow(at("2026-12-10", "09:00"));
  seed = cycleSeed(brand, acct, ids, at("2026-12-10", "07:00"));
  await seed.adset(A, "demo_ha_ca", "Home answer winner", PHP(1200));
  await seed.discoveryTest({ adset: A, campaign: "demo_ha_ca", state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "ha:winner" });
  await stampSync(brand, acct, at("2026-12-10", "07:00"));
  // M4 / F12: Home's blocks count the brand's outcome event, as its headline does. These cases count purchases, so the brand
  // here sells (the demo brand is a paid training, whose outcome is a registration); restored after the file
  [{ preset: presetWas }] = await db()<{ preset: string | null }[]>`select outcome_preset as preset from brands where id = ${brand}`;
  await db()`update brands set outcome_preset = 'ecommerce' where id = ${brand}`;
}, 120_000);

let presetWas: string | null = null;
afterAll(async () => { await db()`update brands set outcome_preset = ${presetWas} where id = ${brand}`; });

beforeEach(async () => {
  await db()`delete from insights_daily where brand_id = ${brand}`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_summaries where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from autopilot_decisions where brand_id = ${brand} and starts_with(key, 'cycle')`;
});

/** A published plan for D with three actions (+PHP 600/day in all), review closing at 10 PM. */
async function plan(o: { status?: string; actions?: Array<{ kind: string; impact: bigint; exec?: string; extra?: Record<string, unknown> }> } = {}): Promise<{ planId: string; actionIds: string[] }> {
  const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by, summary)
    values (${brand}, ${acct}, ${D}::date, 1, ${o.status ?? "published"}, 'PHP', ${at(D, "20:00")}, ${at(D, "22:00")}, 'test', 'Tonight') returning id`;
  const actions = o.actions ?? [
    { kind: "budget_increase", impact: PHP(300) }, { kind: "budget_increase", impact: PHP(200) }, { kind: "launch_test", impact: PHP(100) },
  ];
  const actionIds: string[] = [];
  for (const [i, a] of actions.entries()) {
    const x = a.extra ?? {};
    const [r] = await db()<{ id: string }[]>`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, idempotency_key, spend_impact_minor, exec_status,
        source_type, candidate_key, post_id, proposed)
      values (${p.id}, ${brand}, ${acct}, ${a.kind}, ${a.kind === "launch_test" ? null : "adset"}, ${a.kind === "launch_test" ? null : `demo_ha_t${i}`}, ${`plan:ha:${p.id}:${i}`},
        ${a.impact}, ${a.exec ?? "not_dispatched"}, ${(x.sourceType as string) ?? null}, ${(x.candidateKey as string) ?? null}, ${(x.postId as string) ?? null},
        ${db().json({ dailyBudgetMinor: String(a.impact), name: "Demo creative" } as never)}) returning id`;
    actionIds.push(r.id);
  }
  return { planId: p.id, actionIds };
}

/** A noon hold record as recordNoon stores it (key, category, subject, cleaned reason, amount). */
async function hold(target: string, category: string, subject: string, reason: string, amount: bigint | null, keyTarget = target) {
  await sys((tx) => recordDecision(tx, {
    brandId: brand, key: `cycle-hold:${acct}:${D}:${keyTarget}`, kind: "hold", adAccountId: acct, adsetMetaId: target, rationale: reason, statusReason: reason, status: "held",
    budgetChangeMinor: amount, currency: "PHP", ruleRef: "cycle:noon", source: "loop", createdAt: at(D, "12:00"),
    evidence: { disposition: "held", links: {}, expected: null, target, subject, category, failedChecks: [], figures: { amountMinor: amount?.toString() ?? null, category } },
  }, { notion: false }));
}

/** A noon draft (plan(), status draft, no deadline) published by the real 8 PM routine: nothing writes the day sheet by hand. */
async function publishedPlan(o: Parameters<typeof plan>[0] = {}) {
  const p = await plan({ ...o, status: "draft" });
  await db()`update daily_plans set published_at = null, review_closes_at = null where id = ${p.planId}`;
  await setNow(at(D, "20:00"));
  await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
  return p;
}
const strip = async (now: Date, owner = true) => (await withBrandScope([brand], (tx) => autopilotTop(tx, brand, now, owner))).lines;
const OWNER = () => ({ id: ids.users.owner, role: "owner" as const });

describe("the strip at the top of Autopilot", () => {
  it("the strip reads tonight's amount, the veto time and what is held", () => {
    const now = at(D, "20:48");
    expect(tonightStrip({ deltaMinor: PHP(600), actions: 3, vetoUntil: at(D, "22:00"), heldMinor: PHP(450) }, "PHP", now))
      .toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min) · PHP 450/day held");
    expect(tonightStrip({ deltaMinor: PHP(200), actions: 1, vetoUntil: null, heldMinor: 0n }, "PHP", now)).toBe("Tonight: +PHP 200/day in 1 action");
    expect(countdown(at(D, "22:00"), at(D, "21:48"))).toBe("12 min");
    // past the deadline the window never reads as open
    expect(countdown(at(D, "22:00"), at(D, "22:30"))).toBe("closed");
    expect(tonightStrip({ deltaMinor: PHP(200), actions: 1, vetoUntil: at(D, "22:00"), heldMinor: 0n }, "PHP", at(D, "22:00"))).toBe("Tonight: +PHP 200/day in 1 action · review closed");
    expect(REVIEW_PLAN).toBe("Review plan");
  });

  it("published by the 8 PM routine, the strip shows the stored veto deadline, and the day sheet has it on record", async () => {
    await publishedPlan();
    await hold(A, "economics", "Home answer winner", "The extra spend cost PHP 500.00 a purchase, above the PHP 400.00 limit.", PHP(450));
    const now = at(D, "20:48");
    await setNow(now);
    const [line] = await strip(now);
    expect(line.tonight).toEqual({ deltaMinor: PHP(600), actions: 3, vetoUntil: at(D, "22:00"), heldMinor: PHP(450) });
    expect(line.text).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min) · PHP 450/day held");
    // the routine wrote the 8 PM state (the deadline) on record; nothing here wrote a sheet
    const sheet = await sys((tx) => readDaySheet(tx, brand, D));
    expect(sheet!.accounts.find((a) => a.accountId === acct)).toMatchObject({ vetoUntil: at(D, "22:00").toISOString(), tonightActions: 3 });
    // the one function every surface calls
    const t = await sys((tx) => tonight(tx, brand, acct, now));
    expect({ deltaMinor: t.deltaMinor, actions: t.actions, vetoUntil: t.vetoUntil, heldMinor: t.heldMinor }).toEqual(line.tonight);
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-09", to: "2026-12-11" }, now));
    expect(n.tonight).toEqual(line.tonight);
    expect((await withBrandScope([brand], (tx) => autopilotTop(tx, brand, now, true))).source).toBe("Meta, synced Dec 10, 7:00 AM");
    // a member who is not the owner is not shown what is held (held today is the owner's)
    expect((await strip(now, false))[0].text).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min)");
    // once review has closed the strip says so, and never that the window is open
    expect((await strip(at(D, "22:01")))[0].text).toBe("Tonight: +PHP 600/day in 3 actions · review closed · PHP 450/day held");
  });

  it("disapproving one of three actions lowers the amount and the count on the strip and on Home at once", async () => {
    const { actionIds } = await publishedPlan();
    const now = at(D, "20:40");
    await setNow(now);
    await sys((tx) => reviewAction(tx, brand, OWNER(), actionIds[0], "disapprove", "app", now));
    const [line] = await strip(now);
    expect(line.tonight).toMatchObject({ deltaMinor: PHP(300), actions: 2 });
    expect(line.text).toBe("Tonight: +PHP 300/day in 2 actions · you can veto until 10:00 PM (1 h 20 min)");
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-09", to: "2026-12-11" }, now));
    expect(n.tonight).toEqual(line.tonight);
    const home = await sys((tx) => homeBlocks(tx, brand, [acct], now));
    expect(home.blocks[0].numbers!.tonight).toEqual(line.tonight);
  });

  it("an edited plan shows the new version's figures: the edit counts once it is approved", async () => {
    const { actionIds } = await publishedPlan();
    await db()`update plan_actions set previous = ${db().json({ dailyBudgetMinor: String(PHP(1000)) } as never)}, proposed = ${db().json({ dailyBudgetMinor: String(PHP(1300)) } as never)} where id = ${actionIds[0]}`;
    const now = at(D, "20:40");
    await setNow(now);
    const next = await sys((tx) => editAction(tx, brand, OWNER(), actionIds[0], { dailyBudgetMinor: PHP(1200) }, now));
    expect(next.version).toBe(2);
    // an edit waits for approval: silence does not cover it, so it is not counted yet
    expect((await strip(now))[0].tonight).toMatchObject({ deltaMinor: PHP(300), actions: 2 });
    const [edited] = await db()<{ id: string }[]>`select id from plan_actions where plan_id = ${next.id} and material_edit`;
    await sys((tx) => reviewAction(tx, brand, OWNER(), edited.id, "approve", "app", now));
    const [line] = await strip(now);
    expect(line.tonight).toMatchObject({ deltaMinor: PHP(500), actions: 3 });
    expect((await sys((tx) => tonight(tx, brand, acct, now))).planVersion).toBe(2);
  });

  it("from noon to 8 PM the strip says the plan is made and when review opens", async () => {
    await plan({ status: "draft" });
    await db()`update daily_plans set published_at = null, review_closes_at = null where brand_id = ${brand}`;
    expect((await strip(at(D, "15:00")))[0].text).toBe("Tonight: +PHP 600/day in 3 actions · plan made, review opens at 8:00 PM");
  });

  it("a plan with no authority, an expired plan or a cycle that is not live: the strip says nothing runs", async () => {
    await plan({ status: "no_authority" });
    expect((await strip(at(D, "20:30")))[0].text).toBe("Tonight: nothing runs · Skipped: no standing authorization");
    await db()`update daily_plans set status = 'expired' where brand_id = ${brand}`;
    expect((await strip(at(D, "20:30")))[0].text).toBe("Tonight: nothing runs · Expired");
    await db()`update daily_plans set status = 'published' where brand_id = ${brand}`;
    await db()`update cycle_settings set enabled = false where brand_id = ${brand}`;
    try {
      expect((await strip(at(D, "20:30")))[0].text).toBe("Tonight: nothing runs · Not live");
      await db()`update cycle_settings set enabled = true where brand_id = ${brand}`;
      await db()`update autopilot_settings set status = 'stopped' where brand_id = ${brand}`;
      expect((await strip(at(D, "20:30")))[0].text).toBe("Tonight: nothing runs · Not live");
    } finally {
      await db()`update cycle_settings set enabled = true where brand_id = ${brand}`;
      await db()`update autopilot_settings set status = 'running' where brand_id = ${brand}`;
    }
  });

  it("fix round: a draft never promises a run when the cycle is paused, after 8 PM, or with no review open", async () => {
    // a draft at 3 PM with the cycle paused: nothing runs (never "review opens at 8:00 PM")
    await plan({ status: "draft" });
    await db()`update daily_plans set published_at = null, review_closes_at = null where brand_id = ${brand}`;
    await db()`update cycle_settings set enabled = false where brand_id = ${brand}`;
    try {
      const [paused] = await strip(at(D, "15:00"));
      expect(paused.text).toBe("Tonight: nothing runs · Not live");
      expect(paused.state).toBe("not_live");
    } finally {
      await db()`update cycle_settings set enabled = true where brand_id = ${brand}`;
    }
    // a draft still unpublished at 9 PM can still be published (and then runs after its full two-hour review): nothing is
    // promised as running, no countdown, and the strip says what would make it run
    const [nine] = await strip(at(D, "21:00"));
    // P3-R19 (replaces the earlier wording, which promised an automatic run): the review closes after the 10 PM call, so it runs
    // only when the owner presses the control before the day ends
    expect(nine.text).toBe("Tonight: Not published for review yet. If it is published before 10:00 PM it gets its full two-hour review; it then runs only when you press Run approved actions now, before 11:59 PM.");
    expect(nine.state).toBe("awaiting_publish");
    expect(planState({ status: "draft", cycleDate: D } as never, at(D, "21:00"), D, true)).toBe("awaiting_publish");
    expect(planState({ status: "draft", cycleDate: D } as never, at(D, "21:59"), D, true)).toBe("awaiting_publish");
    // the chat's card lists nothing as running, and Home's button only offers to see the plan
    const card9 = await withBrandScope([brand], (tx) => tonightCard(tx, brand, at(D, "21:00"), true));
    expect(card9.actions).toEqual([]);
    expect(card9.notRunning.map((x) => x.state)).toEqual(card9.notRunning.map(() => "Not published for review yet"));
    expect(card9.notRunning.length).toBeGreaterThan(0);
    expect(homeButton({ status: "draft", reviewClosesAt: null, cutoffFinishedAt: null }, at(D, "21:00")).label).toBe(HOME_BUTTON.see);
    // from 10 PM a publish could no longer finish its review before midnight: nothing from it runs tonight; Home's button and the
    // chat card agree at 10:05 PM as at 9 PM
    const card10 = await withBrandScope([brand], (tx) => tonightCard(tx, brand, at(D, "22:05"), true));
    expect(card10.actions).toEqual([]);
    expect(card10.notRunning.length).toBeGreaterThan(0);
    expect(card10.notRunning.map((x) => x.state)).toEqual(card10.notRunning.map(() => UNPUBLISHED));
    expect(homeButton({ status: "draft", reviewClosesAt: null, cutoffFinishedAt: null }, at(D, "22:05")).label).toBe(HOME_BUTTON.see);
    expect((await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [acct], at(D, "22:05")))).button.label).toBe(HOME_BUTTON.see);
    expect((await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [acct], at(D, "21:00")))).button.label).toBe(HOME_BUTTON.see);
    // the boundary comes from the cutoff window's own end, less the two-hour review
    expect(lastFullReviewPublish(D)).toEqual(at(D, "22:00"));
    const [late] = await strip(at(D, "22:05"));
    expect(late.text).toBe(`Tonight: nothing runs · ${UNPUBLISHED}`);
    expect(UNPUBLISHED).toBe("The plan was not published for review, so nothing from it runs tonight");
    expect(planState({ status: "draft", cycleDate: D } as never, at(D, "22:00"), D, true)).toBe("unpublished");
    // the waiting actions of a plan from which nothing runs say so (never "Locked")
    const a = { execStatus: "not_dispatched", reviewStatus: "pending", materialEdit: false } as never;
    expect(chip(a, "unpublished")).toEqual({ label: DOES_NOT_RUN, tone: "neutral" });
    expect(chip(a, "not_live")).toEqual({ label: "Does not run tonight", tone: "neutral" });
    expect(chip(a, "awaiting_publish").label).toBe("Pending review");
  });

  it("M13 / F14: tonight matches record keys by exact prefix: another account whose id differs only where this one has '_' is not counted", async () => {
    await plan();
    await hold(A, "economics", "Home answer winner", "Costly.", PHP(100));
    // the same key with the account id's "_" replaced: a LIKE pattern would read "_" as any character and count it
    const twin = acct.replace("_", "X");
    expect(twin).not.toBe(acct);
    await sys((tx) => recordDecision(tx, {
      brandId: brand, key: `cycle-hold:${twin}:${D}:demo_ha_twin`, kind: "hold", adAccountId: acct, adsetMetaId: "demo_ha_twin", rationale: "Twin", statusReason: "Twin", status: "held",
      budgetChangeMinor: PHP(900), currency: "PHP", ruleRef: "cycle:noon", source: "loop", createdAt: at(D, "12:00"),
      evidence: { disposition: "held", links: {}, expected: null, target: "demo_ha_twin", subject: "Twin", category: "economics", failedChecks: [], figures: { amountMinor: String(PHP(900)), category: "economics" } },
    }, { notion: false }));
    const t = await sys((tx) => tonight(tx, brand, acct, at(D, "20:30")));
    expect(t.holdCounts.economics).toBe(1);
    expect(t.heldMinor).toBe(PHP(100));
    expect(t.recordKeys).toEqual([`cycle-hold:${acct}:${D}:${A}`]);
  });

  it("fix round: a hold of a group this reader does not know is still counted, as other", async () => {
    await plan();
    await hold(A, "economics", "Home answer winner", "Costly.", PHP(100));
    await hold("demo_ha_other", "some_new_group", "Another", "Held for a reason from a newer version.", null);
    const t = await sys((tx) => tonight(tx, brand, acct, at(D, "20:30")));
    expect(t.holdCounts).toEqual({ economics: 1, evidence: 0, capacity: 0, authority: 0, other: 1 });
  });

  it("fix round: between 8 and 10 PM a plan that is not live has no countdown; a plan open for review has the one live countdown", async () => {
    await publishedPlan();
    await db()`update cycle_settings set enabled = false where brand_id = ${brand}`;
    try {
      const [line] = await strip(at(D, "20:48"));
      expect(line.state).toBe("not_live_review");
      expect(line.text).toBe("Tonight: nothing runs · Not live");
      expect(line.pageText).not.toMatch(/min|veto/);
    } finally {
      await db()`update cycle_settings set enabled = true where brand_id = ${brand}`;
    }
    const [open] = await strip(at(D, "20:48"));
    expect(open.state).toBe("review");
    // Home and the chat keep the time left in words; the page counts it live beside the line and keeps the absolute time
    expect(open.text).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min)");
    expect(open.pageText).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM");
  });

  it("after the 10 PM run the strip says what ran, from the stored records", async () => {
    const { actionIds } = await plan({ status: "done", actions: [
      { kind: "budget_increase", impact: PHP(300), exec: "executed" }, { kind: "budget_increase", impact: PHP(200), exec: "skipped" },
    ] });
    await db()`update plan_actions set receipt = ${db().json({ at: at(D, "22:02").toISOString() } as never)} where id = ${actionIds[0]}`;
    await db()`insert into cycle_runs (brand_id, routine, slot, caller, status, started_at, finished_at) values (${brand}, 'cutoff', ${at(D, "22:00")}, 'test', 'done', ${at(D, "22:00")}, ${at(D, "22:03")})`;
    for (const [k, status] of [[`cycle:${actionIds[0]}`, "executed"], [`cycle-not:${actionIds[1]}`, "rejected"]] as const) {
      await sys((tx) => recordDecision(tx, { brandId: brand, key: k, kind: "increase", adAccountId: acct, rationale: "Raise", status, currency: "PHP", ruleRef: "cycle:budget_increase", createdAt: at(D, "22:02") }, { notion: false }));
    }
    const now = at(D, "22:10");
    await setNow(now);
    expect((await strip(now))[0].text).toBe("Ran at 10:02 PM · 1 change ran · 1 did not run");
  });

  // I2 / F9: a plan counts as ran only when the PLAN is done, never because a cutoff run finished
  const cutoffRun = (finished: string, status = "partial") =>
    db()`insert into cycle_runs (brand_id, routine, slot, caller, status, started_at, finished_at) values (${brand}, 'cutoff', ${at(D, "22:00")}, 'duet', ${status}, ${at(D, "22:00")}, ${at(D, finished)})`;

  it("a plan published at 9:30 PM keeps its open review after the 10 PM call: deadline and countdown, never 'nothing was sent'", async () => {
    await plan();
    await db()`update daily_plans set published_at = ${at(D, "21:30")}, review_closes_at = ${at(D, "23:30")} where brand_id = ${brand}`;
    await cutoffRun("22:01"); // "Review still open until 11:30 PM": the call finished, the plan did not run
    const [line] = await strip(at(D, "22:05"));
    expect(line.state).toBe("review");
    expect(line.text).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 11:30 PM (1 h 25 min)");
    expect(line.pageText).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 11:30 PM");
    const home = await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [acct], at(D, "22:05")));
    expect(home.button.label).toBe(HOME_BUTTON.review);
    expect(homeButton({ status: "published", reviewClosesAt: at(D, "23:30"), cutoffFinishedAt: at(D, "22:01") }, at(D, "22:05")).label).toBe(HOME_BUTTON.review);
    // after its review closed, before anything ran: review closed, never "See what ran"
    expect(homeButton({ status: "published", reviewClosesAt: at(D, "23:30"), cutoffFinishedAt: at(D, "22:01") }, at(D, "23:35")).label).toBe(HOME_BUTTON.see);
  });

  it("a run stopped with an action deferred says what is still waiting and the control that sends it", async () => {
    const { actionIds } = await plan({ actions: [
      { kind: "budget_increase", impact: PHP(300), exec: "executed" }, { kind: "budget_increase", impact: PHP(200), exec: "deferred" }, { kind: "launch_test", impact: PHP(100) },
    ] });
    await db()`update plan_actions set receipt = ${db().json({ at: at(D, "22:02").toISOString() } as never)} where id = ${actionIds[0]}`;
    await cutoffRun("22:04");
    const [line] = await strip(at(D, "22:10"));
    expect(line.text).toBe("Tonight: 2 waiting; press Run approved actions now before 11:59 PM");
    expect(line.state).toBe("locked");
    expect((await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [acct], at(D, "22:10")))).button.label).toBe(HOME_BUTTON.see);
  });

  it("two accounts: one account's finished run never flips the other account's line", async () => {
    const [g] = await db()<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
    const ash = await secondAccount(brand);
    try {
      // account A's plan ran (done); account B's was published at 9:30 PM and its review is still open
      const { actionIds } = await plan({ status: "done", actions: [{ kind: "budget_increase", impact: PHP(300), exec: "executed" }] });
      await db()`update plan_actions set receipt = ${db().json({ at: at(D, "22:02").toISOString() } as never)} where id = ${actionIds[0]}`;
      await sys((tx) => recordDecision(tx, { brandId: brand, key: `cycle:${actionIds[0]}`, kind: "increase", adAccountId: acct, rationale: "Raise", status: "executed", currency: "PHP", ruleRef: "cycle:budget_increase", createdAt: at(D, "22:02") }, { notion: false }));
      const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by, summary)
        values (${brand}, ${ash}, ${D}::date, 1, 'published', 'PHP', ${at(D, "21:30")}, ${at(D, "23:30")}, 'test', 'Tonight') returning id`;
      await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, idempotency_key, spend_impact_minor, exec_status, proposed)
        values (${p.id}, ${brand}, ${ash}, 'budget_increase', 'adset', 'demo_ha_ash', ${`plan:ha:${p.id}:0`}, ${PHP(150)}, 'not_dispatched', ${db().json({ dailyBudgetMinor: String(PHP(150)) } as never)})`;
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(ash), OWNER()));
      await cutoffRun("22:03", "done");
      const lines = await strip(at(D, "22:10"));
      expect(lines.map((l) => [l.accountId, l.state, l.text])).toEqual([
        [acct, "ran", "Ran at 10:02 PM · 1 change ran"],
        [ash, "review", "Tonight: +PHP 150/day in 1 action · you can veto until 11:30 PM (1 h 20 min)"],
      ].sort((a, b) => a[0].localeCompare(b[0])));
    } finally {
      await db()`delete from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${ash}`;
      await db()`update asset_grants set brand_id = ${g.brand_id} where kind = 'ad_account' and meta_id = ${ash}`;
    }
  });

  it("before noon the strip says no plan yet; a day with no plan gives its stored reason", async () => {
    expect((await strip(at(D, "09:00"))).map((l) => l.text)).toEqual(["Tonight: no plan yet"]);
    await sys((tx) => recordNoPlanDay(tx, brand, acct, D, at(D, "12:30")));
    try {
      expect((await strip(at(D, "20:30"))).map((l) => l.text)).toEqual([NO_PLAN]);
    } finally {
      await db()`delete from autopilot_decisions where brand_id = ${brand} and key = ${`cycle-day:${acct}:${D}`}`;
    }
  });

  it("two accounts: one line each, from each account's own plan", async () => {
    const [g] = await db()<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
    const ash = await secondAccount(brand);
    try {
      await plan();
      const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by, summary)
        values (${brand}, ${ash}, ${D}::date, 1, 'published', 'PHP', ${at(D, "20:00")}, ${at(D, "22:00")}, 'test', 'Tonight') returning id`;
      await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, idempotency_key, spend_impact_minor, exec_status, proposed)
        values (${p.id}, ${brand}, ${ash}, 'budget_increase', 'adset', 'demo_ha_ash', ${`plan:ha:${p.id}:0`}, ${PHP(150)}, 'not_dispatched', ${db().json({ dailyBudgetMinor: String(PHP(150)) } as never)})`;
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(ash), OWNER()));
      const lines = await strip(at(D, "20:48"));
      expect(lines.map((l) => [l.accountId, l.text])).toEqual([
        [acct, "Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min)"],
        [ash, "Tonight: +PHP 150/day in 1 action · you can veto until 10:00 PM (1 h 12 min)"],
      ].sort((a, b) => a[0].localeCompare(b[0])));
    } finally {
      await db()`delete from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${ash}`;
      await db()`update asset_grants set brand_id = ${g.brand_id} where kind = 'ad_account' and meta_id = ${ash}`;
    }
  });
});

describe("held today", () => {
  it("held today is grouped in plain words", async () => {
    await plan();
    await hold(A, "economics", "Home answer winner", "The extra spend cost PHP 500.00 a purchase, above the PHP 400.00 limit.", PHP(500));
    await hold("demo_ha_new", "evidence", "Fresh test", "Not enough matured days yet.", null);
    const holds = await withBrandScope([brand], (tx) => heldToday(tx, brand, acct, D));
    expect(holds).toEqual([
      { category: "economics", subject: "Home answer winner", reason: "The extra spend cost PHP 500.00 a purchase, above the PHP 400.00 limit.", amountMinor: PHP(500) },
      { category: "evidence", subject: "Fresh test", reason: "Not enough matured days yet.", amountMinor: null },
    ]);
    expect(HOLD_GROUP).toEqual({ economics: "Does not pass the profit rule", evidence: "Not enough data yet", capacity: "No room", authority: "Not allowed", other: "Other" });
    expect(HELD_TODAY).toBe("Held today");
    // another day's holds and other records are not today's
    expect(await withBrandScope([brand], (tx) => heldToday(tx, brand, acct, "2026-12-11"))).toEqual([]);
  });

  it("two holds on one target show its amount once with both reasons, so the items add up to the strip's held total", async () => {
    await publishedPlan();
    await hold(A, "economics", "Home answer winner", "Costs too much per purchase.", PHP(450));
    await hold(A, "capacity", "Home answer winner", "No room in today's budget.", PHP(300), `${A}:2`);
    await hold("demo_ha_odd", "mystery", "Odd one", "Held for a reason with no group.", null);
    const holds = await withBrandScope([brand], (tx) => heldToday(tx, brand, acct, D));
    expect(holds).toEqual([
      { category: "economics", subject: "Home answer winner", reason: "Costs too much per purchase. No room in today's budget.", amountMinor: PHP(450) },
      { category: "other", subject: "Odd one", reason: "Held for a reason with no group.", amountMinor: null },
    ]);
    const total = holds.reduce((x, h) => x + (h.amountMinor ?? 0n), 0n);
    expect((await strip(at(D, "20:48")))[0].tonight!.heldMinor).toBe(total);
  });

  it("a long stored subject or reason is clipped, and stays text", async () => {
    await hold(A, "capacity", `<b>${"x".repeat(300)}</b>`, "y".repeat(900), PHP(100));
    const [h] = await withBrandScope([brand], (tx) => heldToday(tx, brand, acct, D));
    expect(h.subject.length).toBeLessThanOrEqual(120);
    expect(h.reason.length).toBeLessThanOrEqual(300);
  });
});

describe("the action card", () => {
  it("the card's verdict line says it was observed before and after", () => {
    expect(verdictLine("Hold: no further increase")).toBe("Hold: no further increase · Observed before and after");
    expect(verdictLine("Hold")).toBe(`Hold · ${OBSERVED_LABEL}`);
  });

  it("the action card's thumbnail is sent with no referrer", () => {
    expect(thumbImgAttrs("https://scontent.example.test/ig/abc.jpg?oe=1")).toEqual({ src: "https://scontent.example.test/ig/abc.jpg?oe=1", referrerPolicy: "no-referrer", alt: "" });
  });

  it("only an https address on Meta's picture hosts is used", () => {
    expect(metaPicture(IG_PICTURE)).toBe(IG_PICTURE);
    expect(metaPicture("https://scontent.xx.fbcdn.net/v/a.jpg")).toBe("https://scontent.xx.fbcdn.net/v/a.jpg");
    for (const bad of ["http://scontent.cdninstagram.com/a.jpg", "https://evil.example/cdninstagram.com/a.jpg", "https://cdninstagram.com.evil.example/a.jpg", "fixture://thumb/1", "javascript:alert(1)", "", null])
      expect(metaPicture(bad)).toBeNull();
  });

  describe("an Instagram launch", () => {
    afterEach(() => setAgentProvider(null));

    it("an Instagram launch card gets Meta's picture address, and nothing is signed for it", async () => {
      const [src] = await db()<{ id: string }[]>`insert into organic_sources (brand_id, platform, owner_meta_id) values (${brand}, 'instagram', 'demo_ig_a5_owner')
        on conflict (brand_id, platform, owner_meta_id) do update set access = 'ok' returning id`;
      await db()`insert into organic_posts (brand_id, source_row_id, platform, owner_meta_id, source_id, format, caption, thumbnail_url, fingerprint, first_seen_at, last_seen_at)
        values (${brand}, ${src.id}, 'instagram', 'demo_ig_a5_owner', ${IG_MEDIA}, 'image', 'A demo post', ${IG_PICTURE}, 'fp-a5', ${at(D, "06:00")}, ${at(D, "06:00")})
        on conflict (brand_id, platform, owner_meta_id, source_id) do update set thumbnail_url = excluded.thumbnail_url`;
      await plan({ actions: [{ kind: "launch_test", impact: PHP(300), extra: { sourceType: "instagram", candidateKey: `instagram:${IG_MEDIA}:${ids.offers.masterclass}`, postId: IG_MEDIA } }] });
      const now = at(D, "20:30");
      await setNow(now);
      const c = await withBrandScope([brand], (tx) => loadCycle(tx, brand, now));
      const a = c.plans[0].actions[0];
      expect(a.thumb).toEqual({ kind: "meta", src: IG_PICTURE });

      // a picture address on any other host is not used
      await db()`update organic_posts set thumbnail_url = 'https://pictures.example/a5.jpg' where brand_id = ${brand} and source_id = ${IG_MEDIA}`;
      expect((await withBrandScope([brand], (tx) => loadCycle(tx, brand, now))).plans[0].actions[0].thumb).toBeNull();
      await db()`update organic_posts set thumbnail_url = ${IG_PICTURE} where brand_id = ${brand} and source_id = ${IG_MEDIA}`;

      // the address goes nowhere else: not the connector's reply, the planner's evidence or the chat's facts
      const status = await CYCLE_TOOLS.cycle_status.run({ brandId: brand, brand: "Demo", now } as never, {});
      const evidence = await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "12:30")));
      process.env.CHAT_PROVIDER = "api";
      resetEnvCache();
      let facts = "";
      setAgentProvider({ name: "anthropic", run: async <T,>(req: { facts?: unknown; untrusted?: unknown }) => { facts = JSON.stringify(req); return { reply: "ok", question: null, actions: [] } as T; } });
      await ask(brand, { id: ids.users.owner, role: "owner" }, { threadId: null, clientId: "ha-client-0001-xxxxxxxx", text: "What is in tonight's plan?", selection: null });
      expect(facts.length).toBeGreaterThan(0);
      for (const out of [JSON.stringify(status, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), JSON.stringify(evidence, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), facts]) {
        expect(out).not.toContain(IG_PICTURE);
        expect(out).not.toMatch(/cdninstagram|fbcdn/);
      }
    });
  });
});

describe("Home", () => {
  it("the Home button follows the day", () => {
    expect(homeButton(null, at(D, "13:00")).label).toBe("See today's plan");
    expect(homeButton({ status: "published", reviewClosesAt: at(D, "22:00"), cutoffFinishedAt: null }, at(D, "20:05")).label).toBe("Review today's plan");
    expect(homeButton({ status: "done", reviewClosesAt: at(D, "22:00"), cutoffFinishedAt: at(D, "22:03") }, at(D, "22:10")).label).toBe("See what ran");
    // a plan made at noon and not yet published: see it
    expect(homeButton({ status: "draft", reviewClosesAt: null, cutoffFinishedAt: null }, at(D, "15:00"), brand)).toEqual({ label: HOME_BUTTON.see, href: `/b/${brand}/autopilot#plan` });
    // review closed, the run not finished yet
    expect(homeButton({ status: "executing", reviewClosesAt: at(D, "22:00"), cutoffFinishedAt: null }, at(D, "22:01")).label).toBe(HOME_BUTTON.see);
  });

  it("M4 / F12: with a lead outcome, the blocks count leads from the same rows as the headline numbers, and say so", async () => {
    await db()`update brands set outcome_preset = 'leadgen' where id = ${brand}`;
    try {
      for (const [d, leads, buys] of [["2026-12-07", 5, 1], ["2026-12-08", 7, 2]] as const) {
        await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
          values (${brand}, ${acct}, 'account', ${acct}, ${d}::date, 'PHP', ${PHP(600)}, 1000, 20, ${db().json({ lead: leads, purchase: buys })}, ${db().json({ purchase: buys * 60_000 })}, ${at("2026-12-10", "07:00")})`;
      }
      const now = at("2026-12-10", "09:00");
      await setNow(now);
      const w = { from: "2026-12-03", to: "2026-12-09" };
      const { blocks } = await sys((tx) => homeBlocks(tx, brand, [acct], now, w));
      // the headline's own reader, as Home's page calls it (the brand's outcome event, account rows, the same dates)
      const head = await sys((tx) => brandMetrics(tx, brand, w.from, w.to, { level: "account", objectIds: [acct], primaryEvent: outcomeEvent("leadgen") }));
      const headCount = (head.daily.get("PHP") ?? []).reduce((x, p) => x + p.conversions, 0);
      expect(headCount).toBe(12);
      expect(blocks[0].numbers).toMatchObject({ event: "lead", purchases: headCount, spendMinor: PHP(1200), cppMinor: PHP(100) });
      expect(countLabels(blocks[0].numbers!.event)).toEqual({ count: "Leads", cost: "Cost per lead", none: "No leads yet" });
      expect(countLabels("purchase").count).toBe("Purchases");
    } finally {
      await db()`update brands set outcome_preset = 'ecommerce' where id = ${brand}`;
    }
  });

  it("U4 (M-6): Home's Top campaigns table and trend chart name the counted event as the block and the headline do", () => {
    // a brand counting registrations: the same label source as the block and the headline
    const reg = countLabels(outcomeEvent("paid_training"));
    expect(reg).toMatchObject({ count: "Registrations", cost: "Cost per registration" });
    expect(homeTableLabels("paid_training")).toEqual({
      count: "Registrations", cost: "Cost per registration", sortCount: "registrations", sortCost: "cost per registration", perDay: "Registrations per day",
    });
    // a brand whose outcome really is leads keeps "Leads"
    expect(homeTableLabels("leadgen")).toEqual({ count: "Leads", cost: "Cost per lead", sortCount: "leads", sortCost: "cost per lead", perDay: "Leads per day" });
    // a purchase brand is unchanged
    expect(homeTableLabels("ecommerce")).toEqual({ count: "Purchases", cost: "Cost per purchase", sortCount: "purchases", sortCost: "cost per purchase", perDay: "Purchases per day" });
  });

  it("U5 (M-5): the estimate's source reads \"(from 1 purchase)\" for one and \"(from N purchases)\" otherwise", () => {
    expect(estFromLine(1, "purchase")).toBe("(from 1 purchase)");
    expect(estFromLine(3, "purchase")).toBe("(from 3 purchases)");
    expect(estFromLine(0, "purchase")).toBe("(from 0 purchases)");
    expect(estFromLine(1, "lead")).toBe("(from 1 lead)");
    expect(estFromLine(2, "lead")).toBe("(from 2 leads)");
  });

  it("I-3 / m-10: a brand counting registrations shows the purchase ROAS, says the estimate is from purchases, and names the count as its headline does", async () => {
    await db()`update brands set outcome_preset = 'paid_training' where id = ${brand}`;
    try {
      // 12 registrations and 3 purchases (PHP 600 each) for PHP 1,200: the purchase ROAS is 1.5
      for (const [d, regs, buys] of [["2026-12-07", 5, 1], ["2026-12-08", 7, 2]] as const) {
        await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
          values (${brand}, ${acct}, 'account', ${acct}, ${d}::date, 'PHP', ${PHP(600)}, 1000, 20, ${db().json({ complete_registration: regs, purchase: buys })}, ${db().json({ purchase: buys * 60_000 })}, ${at("2026-12-10", "07:00")})`;
      }
      const now = at("2026-12-10", "09:00");
      await setNow(now);
      const w = { from: "2026-12-03", to: "2026-12-09" };
      const { blocks } = await sys((tx) => homeBlocks(tx, brand, [acct], now, w));
      const n = blocks[0].numbers!;
      expect(n).toMatchObject({ event: "registration", purchases: 12, spendMinor: PHP(1200), valueMinor: PHP(1800), roas: 1.5 });
      // the same ROAS as the purchase reader's (the chat's and the morning summary's)
      expect(n.roas).toBe((await sys((tx) => ownerNumbers(tx, brand, acct, w, now))).roas);
      expect(n.estFrom).toBe("(from 3 purchases)");
      // one label source: the block and the headline numbers under it name the count and its cost with the same words
      const labels = countLabels(n.event);
      expect(labels).toEqual({ count: "Registrations", cost: "Cost per registration", none: "No registrations yet" });
      const head = await sys((tx) => brandMetrics(tx, brand, w.from, w.to, { level: "account", objectIds: [acct], primaryEvent: outcomeEvent("paid_training") }));
      const kpis = buildKpis("paid_training", head, head, [], { crmScopedToBrand: false, currencies: ["PHP"], syncCovered: true, priorCovered: true })[0].kpis;
      expect(kpis.map((k) => k.label).slice(1, 3)).toEqual([labels.count, labels.cost]);
      // a brand counting purchases: the count is the goal event, so the estimate needs no such words
      await db()`update brands set outcome_preset = 'ecommerce' where id = ${brand}`;
      const sales = (await sys((tx) => homeBlocks(tx, brand, [acct], now, w))).blocks[0].numbers!;
      expect(sales).toMatchObject({ event: "purchase", purchases: 3, roas: 1.5, estFrom: null });
    } finally {
      await db()`update brands set outcome_preset = 'ecommerce' where id = ${brand}`;
    }
  });

  it("Home blocks use the owner numbers and show estimate and verified profit apart", async () => {
    for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 4]] as const) await seed.insight(A, d, PHP(s), p);
    const now = at("2026-12-10", "09:00");
    await setNow(now);
    const { blocks, verified } = await sys((tx) => homeBlocks(tx, brand, [acct], now));
    expect(blocks[0].numbers!.est).toEqual({ kind: "estimate", minor: PHP(3200), basis: "verified" });
    expect(verified.map((v) => v.row)).toEqual([expect.objectContaining({ currency: "PHP", needs: "Needs your order records", covered: null, label: VERIFIED_LABEL })]);
    expect(verified[0].title).toBe(VERIFIED_LABEL);
    expect(NEEDS_ORDERS).toBe("Needs your order records");
    // Home's verified line is the reader's own for the same window (the same covered dates on every surface)
    expect(verified.map((v) => v.row)).toEqual(await sys((tx) => verifiedProfit(tx, brand, blocks[0].numbers!.window, now)));
    // the estimate is for the whole selected window and says so
    expect(blocks[0].numbers!.window).toEqual({ from: "2026-12-03", to: "2026-12-09" });
    expect(estLabel(blocks[0].numbers!.window)).toBe("Est. profit after ads, Dec 3 to Dec 9");
    // every cell is the reader's own figure for the same window
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, blocks[0].numbers!.window, now));
    expect(blocks[0].numbers).toEqual(n);
    expect(blocks[0]).toMatchObject({ accountName: expect.any(String), scope: ACCOUNT_TOTAL, error: null });
    expect(ACCOUNT_TOTAL).toBe("Account total (prospecting and retargeting)");
    expect(blocks[0].accountName).not.toBe(acct);
    expect(n).toMatchObject({ spendMinor: PHP(4000), purchases: 12, cppMinor: 33333n, roas: 1.8 });
    // the brand's role sees the same; another brand's scope sees nothing of it
    const scoped = await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [acct], now));
    expect(scoped.blocks[0].numbers).toEqual(n);
    await expect(withBrandScope([ids.brands.shop], (tx) => homeBlocks(tx, brand, [acct], now))).rejects.toThrow();
    // fix round: a verified figure that cannot be read keeps its line, saying so; the blocks stand
    fault.verified = true;
    try {
      const broken = await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [acct], now));
      expect(broken.verified).toEqual([]);
      expect(broken.verifiedError).toBe(HOME_UNREADABLE);
      expect(HOME_UNREADABLE).toBe("Could not be read");
      expect(broken.blocks[0].numbers).toEqual(n);
    } finally {
      fault.verified = false;
    }
    expect((await sys((tx) => homeBlocks(tx, brand, [acct], now))).verifiedError).toBeNull();
  });

  it("fix round: days that are not final are named truthfully, runs of days as ranges", () => {
    expect(dayList(["2026-12-12", "2026-12-08", "2026-12-10", "2026-12-13"])).toBe("Dec 8, Dec 10, Dec 12 to Dec 13");
    expect(dayList(["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"])).toBe("Dec 8 to Dec 11");
    expect(needsSpend(["2026-12-08", "2026-12-10", "2026-12-12", "2026-12-13"])).toBe("Needs complete ad spend for Dec 8, Dec 10, Dec 12 to Dec 13");
    expect(notFinalLine({ from: "2026-12-08", to: "2026-12-13" }, ["2026-12-08", "2026-12-10", "2026-12-12", "2026-12-13"]))
      .toBe("Dec 8 to Dec 13 are left out: Dec 8, Dec 10, Dec 12 to Dec 13 are not final yet");
  });

  it("an explicit window is used as given, and the button follows today's plan", async () => {
    await seed.insight(A, "2026-12-11", PHP(500), 1);
    await plan();
    const now = at(D, "20:05");
    await setNow(now);
    const { blocks, button } = await sys((tx) => homeBlocks(tx, brand, [acct], now, { from: "2026-12-11", to: "2026-12-11" }));
    expect(blocks[0].numbers).toMatchObject({ window: { from: "2026-12-11", to: "2026-12-11" }, spendMinor: PHP(500), purchases: 1 });
    // one button for the page, under all blocks
    expect(button).toEqual({ label: HOME_BUTTON.review, href: `/b/${brand}/autopilot#plan` });
  });

  it("verified profit is shown once, titled for all the currency's accounts when only some are selected, and blocks use the brand's account label", async () => {
    const [g] = await db()<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
    const ash = await secondAccount(brand);
    await db()`insert into brand_accounts (brand_id, ad_account_meta_id, page_meta_id, name) values (${brand}, ${acct}, 'demo_page_rd', 'Account 1') on conflict do nothing`;
    try {
      const now = at("2026-12-10", "09:00");
      const one = await sys((tx) => homeBlocks(tx, brand, [acct], now));
      expect(one.verified.map((v) => v.title)).toEqual(["Verified net profit, all PHP accounts"]);
      expect(one.blocks[0].accountName).toBe("Account 1");
      const both = await sys((tx) => homeBlocks(tx, brand, [acct, ash], now));
      expect(both.verified.map((v) => v.title)).toEqual(["Verified net profit"]);
      expect(verifiedTitle({ currency: "PHP", minor: 1n, matched: null, needs: null, covered: { from: "2026-12-01", to: "2026-12-11" }, label: "", notFinal: null }, true))
        .toBe("Verified net profit, all PHP accounts, Dec 1 to Dec 11");
    } finally {
      await db()`delete from brand_accounts where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
      await db()`update asset_grants set brand_id = ${g.brand_id} where kind = 'ad_account' and meta_id = ${ash}`;
    }
  });

  it("labels say the last change and the room left in plain words", () => {
    expect([LAST_CHANGE_LABEL, ROOM_LEFT_LABEL]).toEqual(["Last change", "Room left today"]);
    expect(lastChangeText({ at: at("2026-12-06", "22:05"), by: "Ads Pilot", text: "PHP 1,200/day" })).toBe("PHP 1,200/day by Ads Pilot, Dec 6");
    expect(lastChangeText({ at: at("2026-12-08", "15:00"), by: "You", text: "Paused" })).toBe("Paused by you, Dec 8");
    expect(lastChangeText(null)).toBe("No change yet");
  });
});
