import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/lib/env";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, launchMoveId, setNow, measurableStep } from "./cycle-helpers";
import { setAgentProvider, type AgentProvider } from "@/agents/llm";
import { ask } from "@/autopilot/chat";
import { resumeAutomation, stopAutomation } from "@/domain/emergency";
import {
  cancelAction, currentPlans, disapprovedToday, editAction, invalidateAllPending, invalidateFor, publishPlans, reviewAction, reviewAll, submitPlan,
  type PlanActionRow, type PlanSubmission,
} from "@/cycle/plans";
import type { DemoIds } from "@/demo/seed";
import { decisionEvidence } from "@/cycle/evidence";

/** Chat answers in the request here (the agent runtime), not on the Mac. */
const useApiChat = () => { process.env.CHAT_PROVIDER = "api"; resetEnvCache(); };

/**
 * Plans, publishing and review. The noon plan keeps only moves the rules allow today, copied from the
 * rules (never from the submission); RD's review choices are protected until review closes. Demo data
 * only: nothing here calls Meta or a model (the chat case uses a scripted provider).
 */
const D = "2026-12-12";
const NOON = at(D, "12:00");
const EIGHT = at(D, "20:00");
const PHP = (n: number) => BigInt(Math.round(n * 100));

// managed ad sets in act_demo_ph (demo_ ids, the form chat accepts)
const TEST = "demo_pl_test"; // a test past its approved 5 days: pause
const LOSER = "demo_pl_lose"; // a scaling ad set losing money: pause, which funds the promotion below
const READY = "demo_pl_ready"; // a test ready to scale: budget increase funded by pausing LOSER

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let approver: { id: string; role: "approver" };
let operator: { id: string; role: "operator" };
let viewer: { id: string; role: "viewer" };
let asset: string; // the ranked creative a launch_test move would test

const scripted = (out: unknown): AgentProvider => ({ name: "anthropic", run: async <T,>() => out as T });

const sub = (moveIds: string[], account = acct): PlanSubmission => ({ account, summary: "Pause what lost money, scale the winner, test one creative.", actions: moveIds.map((m) => ({ move_id: m })) });
const submit = (moveIds: string[], now = NOON) => sys((tx) => submitPlan(tx, brand, sub(moveIds), now, "test"));
const publish = (now = EIGHT) => sys((tx) => publishPlans(tx, brand, now, "test"));
const actionsOf = (planId: string) => db()<{ id: string; move_id: string; review_status: string; exec_status: string; invalid_reason: string | null; material_edit: boolean; carried_from: string | null; idempotency_key: string; funded_by: string[]; proposed: Record<string, unknown>; spend_impact_minor: bigint }[]>`
  select id, move_id, review_status, exec_status, invalid_reason, material_edit, carried_from, idempotency_key, funded_by, proposed, spend_impact_minor from plan_actions where plan_id = ${planId} order by priority, move_id`;
const byMove = (rows: PlanActionRow[], moveId: string) => rows.find((r) => r.moveId === moveId)!;
const events = (planId: string) => db()<{ action_id: string | null; choice: string; via: string; plan_version: number }[]>`
  select action_id, choice, via, plan_version from plan_review_events where plan_id = ${planId} order by at, created_at`;

/** Submitted at noon with every allowed move, then published at 8 PM. */
async function publishedPlan(moveIds?: string[]) {
  const all = moveIds ?? [`pause:${TEST}`, `pause:${LOSER}`, `budget_increase:${READY}`, launchMoveId(`cand:${asset}`)];
  const { plan } = await submit(all);
  await publish();
  const [current] = await sys((tx) => currentPlans(tx, brand, D));
  expect(current.id).toBe(plan.id);
  return current;
}

beforeAll(async () => {
  useApiChat();
  let o;
  ({ brand, acct, ids, owner: o } = await cycleBrand());
  owner = o;
  await measurableStep(brand, owner); // a 50% step: the PHP 300 ready test's promotion can be measured (final wave I2)
  approver = { id: ids.users.approver, role: "approver" };
  operator = { id: ids.users.operator, role: "operator" };
  viewer = { id: ids.users.viewer, role: "viewer" };
  await setNow(NOON);
  const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));

  await seed.adset(TEST, "c_pl_test", "Masterclass test 1", PHP(300));
  await seed.discoveryTest({ adset: TEST, campaign: "c_pl_test", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "pl:test" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(TEST, d, PHP(200), 0);

  // PHP 3,700 of the PHP 3,900 scaling budget, and PHP 3,000 for no purchase over the last matured days
  await seed.adset(LOSER, "c_pl_lose", "Old winner", PHP(3700));
  await seed.discoveryTest({ adset: LOSER, campaign: "c_pl_lose", state: "scaling", daily: PHP(3700), startedAt: at("2026-11-20", "10:00"), key: "pl:lose" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await seed.insight(LOSER, d, PHP(1000), 0);
  // its last increase passed review (it is paused now for its recent losses, before any increase rule)
  await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at("2026-11-28", "22:00"), status: "passed", baseline: { from: "2026-11-24", to: "2026-11-26", spend: PHP(9000), purchases: 30 } });

  // 12 purchases for PHP 1,200 since Dec 6 (Dec 7-9 are the promotion's baseline): ready to scale, but only PHP 200 of the scaling budget is free
  await seed.adset(READY, "c_pl_ready", "Masterclass ready test", PHP(300));
  await seed.discoveryTest({ adset: READY, campaign: "c_pl_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "pl:ready" });
  for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(READY, d, PHP(200), 2);

  asset = await seed.candidate("Morning routine hook", 10);

  // an object of another brand, in another account
  await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, daily_budget_minor, is_budget_owner)
    values (${ids.brands.client}, 'act_demo_client', 'adset', 'as_client_1', 'c_client_1', 'c_client_1', 'Client ad set', 'ACTIVE', 'ACTIVE', ${PHP(500)}, true)`;
});

beforeEach(async () => {
  // one plan per account and day: start every case from an empty day (truncate skips the append-only row trigger)
  await db()`truncate plan_review_events`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_summaries where brand_id = ${brand}`;
  await db()`delete from alerts where brand_id = ${brand} and kind = 'cycle_plan'`;
});
afterEach(() => setAgentProvider(null));

describe("submitting the noon plan", () => {
  it("offers the moves these cases rely on", async () => {
    const { plan } = await submit([`pause:${TEST}`, `pause:${LOSER}`, `budget_increase:${READY}`, launchMoveId(`cand:${asset}`)]);
    const rows = (await sys((tx) => currentPlans(tx, brand, D)))[0].actions;
    expect(rows.map((r) => r.moveId).sort()).toEqual([`budget_increase:${READY}`, launchMoveId(`cand:${asset}`), `pause:${LOSER}`, `pause:${TEST}`].sort());
    expect(plan.status).toBe("draft");
    expect(plan.version).toBe(1);
  });

  it("stores only allowed moves and rejects invented or foreign ids", async () => {
    const { plan, rejected } = await submit([`pause:${TEST}`, "budget_increase:999", "pause:as_client_1"]);
    expect(rejected).toEqual([
      { move_id: "budget_increase:999", reason: "Not an allowed move today" },
      { move_id: "pause:as_client_1", reason: "Not an allowed move today" },
    ]);
    const [p] = await sys((tx) => currentPlans(tx, brand, D));
    expect(p.id).toBe(plan.id);
    expect(p.actions).toHaveLength(1);
    const a = p.actions[0];
    // copied from the rules, never from the submission
    expect(a).toMatchObject({ moveId: `pause:${TEST}`, kind: "pause", level: "adset", metaId: TEST, campaignMetaId: "c_pl_test", adsetMetaId: TEST, spendImpactMinor: -PHP(300),
      reviewStatus: "pending", execStatus: "not_dispatched", idempotencyKey: `plan:${a.id}:v1`, fundedBy: [] });
    const [obj] = await db()<{ state_hash: string | null }[]>`select state_hash from meta_objects where brand_id = ${brand} and meta_id = ${TEST}`;
    expect(a.preconditions).toEqual({ level: "adset", metaId: TEST, stateHash: obj.state_hash, status: "ACTIVE", dailyBudgetMinor: String(PHP(300)), dataAgeLimitMinutes: 180 });
    expect(a.requestedAt).toEqual(at(D, "22:00"));
    expect(a.expiresAt).toEqual(new Date(at(D, "24:00").getTime() - 1000));
    expect(a.provenance).toMatchObject({ moveId: `pause:${TEST}`, reason: a.reason });
    expect((a.provenance as { skillVersion?: string }).skillVersion).toBeTruthy();
    expect(a.evidence).toMatchObject({ rule: "test_limit" });
    expect(p.projectedSpendMinor).toBe(-PHP(300));
    expect(p.submittedBy).toBe("test");
    // the other brand's object is untouched and has no action anywhere
    expect((await db()<{ n: number }[]>`select count(*)::int as n from plan_actions where meta_id = 'as_client_1'`)[0].n).toBe(0);
  });

  it("one plan per account per day", async () => {
    await submit([`pause:${TEST}`]);
    await expect(submit([`pause:${LOSER}`])).rejects.toThrow("Today's plan for this account was already submitted.");
    await publish();
    await expect(submit([`pause:${LOSER}`], at(D, "19:59"))).rejects.toThrow("already submitted");
  });

  it("is refused outside the plan window", async () => {
    await expect(submit([`pause:${TEST}`], at(D, "11:59"))).rejects.toThrow("The noon plan opens at 12:00 PM Manila time.");
    await expect(submit([`pause:${TEST}`], at(D, "20:00"))).rejects.toThrow("The noon plan window closed at 8:00 PM Manila time.");
    expect((await sys((tx) => currentPlans(tx, brand, D)))).toEqual([]);
  });

  it("an increase whose funding pause was not submitted is rejected; with it, funded_by holds the pause's action id", async () => {
    const alone = await submit([`budget_increase:${READY}`, `pause:${TEST}`]);
    expect(alone.rejected).toEqual([{ move_id: `budget_increase:${READY}`, reason: "Its funding action was not included" }]);
    expect((await actionsOf(alone.plan.id)).map((a) => a.move_id)).toEqual([`pause:${TEST}`]);

    await db()`delete from daily_plans where brand_id = ${brand}`;
    const both = await submit([`budget_increase:${READY}`, `pause:${LOSER}`]);
    expect(both.rejected).toEqual([]);
    const rows = await actionsOf(both.plan.id);
    const pause = rows.find((r) => r.move_id === `pause:${LOSER}`)!;
    const inc = rows.find((r) => r.move_id === `budget_increase:${READY}`)!;
    expect(inc.funded_by).toEqual([pause.id]);
  });

  it("a plan for an account without a standing authorization is stored as no_authority and never published", async () => {
    await db()`update cycle_authorizations set revoked_at = now() where brand_id = ${brand} and revoked_at is null`;
    try {
      const { plan, rejected } = await submit([`pause:${TEST}`]);
      expect(plan.status).toBe("no_authority");
      expect(rejected).toEqual([{ move_id: `pause:${TEST}`, reason: "Not an allowed move today" }]);
      expect(await publish()).toEqual([]);
      expect((await sys((tx) => currentPlans(tx, brand, D)))[0].status).toBe("no_authority");
    } finally {
      await db()`update cycle_authorizations set revoked_at = null where id = (select id from cycle_authorizations where brand_id = ${brand} order by created_at desc limit 1)`;
    }
  });
});

describe("the standing authorization's stop conditions (I5)", () => {
  const setStop = (cpp: bigint | null, days: number | null, roasBp: number | null, from = "2026-12-01") => db()`
    update cycle_authorizations set stop_cpp_minor = ${cpp}, stop_cpp_days = ${days}, stop_roas_bp = ${roasBp}, created_at = ${at(from, "09:00")}
    where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
  afterEach(() => setStop(null, null, null));
  const moveIds = async () => ((await sys((tx) => decisionEvidence(tx, brand, acct, NOON))).allowedMoves.map((m) => m.moveId)).sort();

  // matured days here end 2026-12-09: on 12-08 and 12-09 the managed ad sets spent PHP 1,400 for 2 purchases (PHP 700 each)
  it("cost per purchase above the stop for N days: the evidence offers only pauses, and submit refuses the rest", async () => {
    await setStop(PHP(400), 2, null);
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(ev.allowedMoves.map((m) => m.moveId).sort()).toEqual([`pause:${LOSER}`, `pause:${READY}`, `pause:${TEST}`].sort());
    expect(ev.holds).toContainEqual(expect.objectContaining({ subject: "Stopped", reason: "Stopped: cost per purchase above PHP 400.00 for 2 days. No budget increase, resume or new test is offered for this account until results recover or you change the authorization." }));
    const { rejected } = await submit([`pause:${TEST}`, `budget_increase:${READY}`, launchMoveId(`cand:${asset}`)]);
    expect(rejected.map((r) => r.move_id).sort()).toEqual([`budget_increase:${READY}`, launchMoveId(`cand:${asset}`)].sort());
  });

  it("a stop the results stay inside changes nothing", async () => {
    const before = await moveIds();
    await setStop(PHP(800), 2, null);
    expect(await moveIds()).toEqual(before);
    expect(before).toContain(launchMoveId(`cand:${asset}`));
  });

  it("ROAS below the stop since the authorization started: only pauses", async () => {
    // 12-07..12-09: PHP 3,600 + 1,400 + 1,400 spent; 4 purchases at PHP 600 = PHP 2,400 of value, ROAS 0.37
    await setStop(null, null, 15_000, "2026-12-07");
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(ev.allowedMoves.every((m) => m.kind === "pause")).toBe(true);
    expect(ev.holds[0]?.subject === "Stopped" || ev.holds.some((h) => h.subject === "Stopped")).toBe(true);
    expect(ev.holds.find((h) => h.subject === "Stopped")!.reason).toMatch(/^Stopped: ROAS 0\.\d+ since 2026-12-07 is below 1\.5\./);
  });
});

describe("publishing at 8 PM", () => {
  it("publishes today's draft, raises the alert and writes the evening summary", async () => {
    await expect(publish(at(D, "19:59"))).rejects.toThrow("The evening publish opens at 8:00 PM Manila time.");
    const { plan } = await submit([`pause:${TEST}`, launchMoveId(`cand:${asset}`)]);
    const out = await publish();
    expect(out.map((p) => p.id)).toEqual([plan.id]);
    expect(out[0]).toMatchObject({ status: "published", publishedAt: EIGHT, reviewClosesAt: at(D, "22:00") });
    const [alert] = await db()<{ body: string; severity: string }[]>`select body, severity from alerts where brand_id = ${brand} and kind = 'cycle_plan'`;
    expect(alert.body).toBe("Tonight's plan is ready: 2 actions, runs at 10:00 PM unless you disapprove.");
    const [summary] = await db()<{ body: { plans: Array<{ planId: string; actions: number }> } }[]>`select body from cycle_summaries where brand_id = ${brand} and kind = 'evening' and cycle_date = ${D}`;
    expect(summary.body.plans).toMatchObject([{ planId: plan.id, actions: 2 }]);
    // a second publish finds nothing new to publish
    expect(await publish(at(D, "20:05"))).toEqual([]);
  });

  it("a late publication gets two full hours", async () => {
    await submit([`pause:${TEST}`]);
    const [p] = await publish(at(D, "21:10"));
    expect(p.reviewClosesAt).toEqual(at(D, "23:10"));
    const [alert] = await db()<{ body: string }[]>`select body from alerts where brand_id = ${brand} and kind = 'cycle_plan'`;
    expect(alert.body).toBe("Tonight's plan is ready: 1 action, runs at 11:10 PM unless you disapprove.");
  });

  it("while the cycle is paused it still publishes the plan but sends no review alert (R22b)", async () => {
    await submit([`pause:${TEST}`]);
    await db()`update cycle_settings set enabled = false where brand_id = ${brand}`;
    try {
      const [p] = await publish();
      expect(p.status).toBe("published");
      expect(await db()`select 1 from alerts where brand_id = ${brand} and kind = 'cycle_plan'`).toHaveLength(0);
      expect(await db()`select 1 from cycle_summaries where brand_id = ${brand} and kind = 'evening' and cycle_date = ${D}`).toHaveLength(1);
    } finally {
      await db()`update cycle_settings set enabled = true where brand_id = ${brand}`;
    }
  });
});

describe("review", () => {
  it("approve then reverse, until review closes", async () => {
    const p = await publishedPlan();
    const a = byMove(p.actions, `pause:${TEST}`);
    expect((await sys((tx) => reviewAction(tx, brand, owner, a.id, "approve", "app", at(D, "20:30")))).reviewStatus).toBe("approved");
    expect((await sys((tx) => reviewAction(tx, brand, approver, a.id, "disapprove", "chat", at(D, "21:00")))).reviewStatus).toBe("disapproved");
    await expect(sys((tx) => reviewAction(tx, brand, owner, a.id, "approve", "app", new Date(at(D, "22:00").getTime() + 1000)))).rejects.toThrow("Review closed at 10:00 PM");
    expect((await actionsOf(p.id)).find((x) => x.id === a.id)!.review_status).toBe("disapproved");
    expect((await events(p.id)).map((e) => [e.action_id, e.choice, e.via, e.plan_version])).toEqual([[a.id, "approve", "app", 1], [a.id, "disapprove", "chat", 1]]);
  });

  it("viewers can't review; operators can", async () => {
    const p = await publishedPlan();
    const a = byMove(p.actions, `pause:${TEST}`);
    await expect(sys((tx) => reviewAction(tx, brand, viewer, a.id, "approve", "app", at(D, "20:30")))).rejects.toThrow("Viewers can't review plans");
    await expect(sys((tx) => reviewAll(tx, brand, viewer, p.id, "disapprove", "app", at(D, "20:30")))).rejects.toThrow("Viewers can't review plans");
    expect((await sys((tx) => reviewAction(tx, brand, operator, a.id, "approve", "app", at(D, "20:30")))).reviewStatus).toBe("approved");
  });

  it("approving after review closed, or while the plan is executing, is refused and changes nothing", async () => {
    const p = await publishedPlan();
    const a = byMove(p.actions, `pause:${TEST}`);
    const before = await actionsOf(p.id);
    await expect(sys((tx) => reviewAction(tx, brand, owner, a.id, "approve", "app", at(D, "22:00")))).rejects.toThrow("Review closed at 10:00 PM");
    await expect(sys((tx) => reviewAll(tx, brand, owner, p.id, "approve", "app", at(D, "22:30")))).rejects.toThrow("Review closed at 10:00 PM");

    await db()`update daily_plans set status = 'executing' where id = ${p.id}`;
    await expect(sys((tx) => reviewAction(tx, brand, owner, a.id, "approve", "app", at(D, "21:00")))).rejects.toThrow("This plan is no longer open for review");
    await expect(sys((tx) => reviewAll(tx, brand, owner, p.id, "approve", "app", at(D, "21:00")))).rejects.toThrow("This plan is no longer open for review");
    await expect(sys((tx) => editAction(tx, brand, owner, a.id, { dailyBudgetMinor: PHP(100) }, at(D, "21:00")))).rejects.toThrow("This plan is no longer open for review");

    expect(await actionsOf(p.id)).toEqual(before);
    expect(await events(p.id)).toEqual([]);
  });

  it("disapprove all marks every action and logs one event", async () => {
    const p = await publishedPlan();
    const n = await sys((tx) => reviewAll(tx, brand, owner, p.id, "disapprove", "app", at(D, "20:30")));
    expect(n).toBe(4);
    expect((await actionsOf(p.id)).map((a) => a.review_status)).toEqual(["disapproved", "disapproved", "disapproved", "disapproved"]);
    expect((await events(p.id)).map((e) => [e.action_id, e.choice])).toEqual([[null, "disapprove"]]);
  });

  it("an invalidated action can't be approved", async () => {
    const p = await publishedPlan();
    const a = byMove(p.actions, `pause:${TEST}`);
    await db()`update plan_actions set review_status = 'invalidated', invalid_reason = 'Changed on Meta since the plan was made' where id = ${a.id}`;
    await expect(sys((tx) => reviewAction(tx, brand, owner, a.id, "approve", "app", at(D, "20:30")))).rejects.toThrow("This action was cancelled: Changed on Meta since the plan was made");
    // approve all skips it
    expect(await sys((tx) => reviewAll(tx, brand, owner, p.id, "approve", "app", at(D, "20:30")))).toBe(3);
    expect((await actionsOf(p.id)).find((x) => x.id === a.id)!.review_status).toBe("invalidated");
  });
});

describe("edits and cancel", () => {
  it("a new start can't be later than the standing authorization lasts (M7)", async () => {
    const p = await publishedPlan();
    const B = byMove(p.actions, launchMoveId(`cand:${asset}`));
    const [auth] = await db()<{ expires_at: Date }[]>`select expires_at from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null order by created_at desc limit 1`;
    const after = new Date(auth.expires_at.getTime() + 60_000);
    await expect(sys((tx) => editAction(tx, brand, owner, B.id, { startAt: after }, at(D, "20:30")))).rejects.toThrow(/after your standing authorization ends/);
    expect((await db()<{ status: string }[]>`select status from daily_plans where id = ${p.id}`)[0].status).toBe("published");
    // too close to the last day to finish a test
    await expect(sys((tx) => editAction(tx, brand, owner, B.id, { startAt: new Date(auth.expires_at.getTime() - 2 * 86_400_000) }, at(D, "20:30"))))
      .rejects.toThrow("Too close to the last day of your authorization to finish a test");
    // a start that leaves the test its full days is fine, and it ends on the authorization's last day
    const v2 = await sys((tx) => editAction(tx, brand, owner, B.id, { startAt: new Date(auth.expires_at.getTime() - 5 * 86_400_000) }, at(D, "20:30")));
    expect(v2.version).toBe(2);
    const [e] = await db()<{ end_at: Date }[]>`select end_at from plan_actions where plan_id = ${v2.id} and kind = 'launch_test'`;
    expect(e.end_at).toEqual(auth.expires_at);
  });

  it("a material edit needs explicit approval and keeps other choices", async () => {
    const p = await publishedPlan();
    const A = byMove(p.actions, `pause:${TEST}`);
    const B = byMove(p.actions, launchMoveId(`cand:${asset}`));
    const inc = byMove(p.actions, `budget_increase:${READY}`);
    const lose = byMove(p.actions, `pause:${LOSER}`);
    await sys((tx) => reviewAction(tx, brand, owner, A.id, "approve", "app", at(D, "20:10")));
    await sys((tx) => reviewAction(tx, brand, owner, B.id, "approve", "app", at(D, "20:11")));
    await sys((tx) => reviewAction(tx, brand, owner, lose.id, "disapprove", "app", at(D, "20:12")));

    const v2 = await sys((tx) => editAction(tx, brand, owner, B.id, { dailyBudgetMinor: PHP(250) }, at(D, "20:30")));
    expect(v2).toMatchObject({ version: 2, parentId: p.id, status: "published", publishedAt: EIGHT, reviewClosesAt: at(D, "22:00") });
    expect((await db()<{ status: string }[]>`select status from daily_plans where id = ${p.id}`)[0].status).toBe("superseded");

    const rows = await actionsOf(v2.id);
    expect(rows).toHaveLength(4);
    const nA = rows.find((r) => r.carried_from === A.id)!;
    const nB = rows.find((r) => r.carried_from === B.id)!;
    const nInc = rows.find((r) => r.carried_from === inc.id)!;
    const nLose = rows.find((r) => r.carried_from === lose.id)!;
    expect(nA).toMatchObject({ review_status: "approved", material_edit: false, idempotency_key: `plan:${nA.id}:v2` });
    expect(nLose.review_status).toBe("disapproved");
    expect(nB).toMatchObject({ review_status: "pending", material_edit: true, idempotency_key: `plan:${nB.id}:v2`, spend_impact_minor: PHP(250) });
    expect(nB.proposed.dailyBudgetMinor).toBe(String(PHP(250)));
    expect(nInc.funded_by).toEqual([nLose.id]); // remapped to the new version's ids
    expect(nA.id).not.toBe(A.id);
    // the old version's choices still stand on the old version
    expect((await actionsOf(p.id)).find((r) => r.id === B.id)!.review_status).toBe("approved");
    // the edited action needs its own approval, on version 2
    await expect(sys((tx) => reviewAction(tx, brand, owner, B.id, "approve", "app", at(D, "20:40")))).rejects.toThrow("A newer version of this plan exists");
    expect((await sys((tx) => reviewAction(tx, brand, owner, nB.id, "approve", "app", at(D, "20:40")))).reviewStatus).toBe("approved");
    expect((await sys((tx) => currentPlans(tx, brand, D))).map((x) => x.id)).toEqual([v2.id]);
  });

  it("edits are refused above the standing authorization, and for operators", async () => {
    const p = await publishedPlan();
    const B = byMove(p.actions, launchMoveId(`cand:${asset}`));
    await expect(sys((tx) => editAction(tx, brand, owner, B.id, { dailyBudgetMinor: PHP(5001) }, at(D, "20:30")))).rejects.toThrow("Above your standing authorization (PHP 5,000/day)");
    await expect(sys((tx) => editAction(tx, brand, operator, B.id, { dailyBudgetMinor: PHP(200) }, at(D, "20:30")))).rejects.toThrow("Only the owner or an approver can edit a plan");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from daily_plans where brand_id = ${brand}`)[0].n).toBe(1);
  });

  it("edits can only make a change smaller than the rules offered", async () => {
    const p = await publishedPlan();
    const inc = byMove(p.actions, `budget_increase:${READY}`); // PHP 300 -> PHP 450 offered (a 50% step)
    const test = byMove(p.actions, launchMoveId(`cand:${asset}`)); // PHP 300 a day offered
    const pause = byMove(p.actions, `pause:${TEST}`);
    // a decrease offered from PHP 300 down to PHP 200 (simulated on the pause row: no reverse move in this data)
    await db()`update plan_actions set kind = 'budget_decrease', previous = ${db().json({ dailyBudgetMinor: String(PHP(300)) })}, proposed = ${db().json({ dailyBudgetMinor: String(PHP(200)) })},
      provenance = provenance || ${db().json({ moveProposed: { dailyBudgetMinor: String(PHP(200)) } })}, spend_impact_minor = ${-PHP(100)} where id = ${pause.id}`;
    const before = await actionsOf(p.id);
    const edit = (id: string, v: bigint) => sys((tx) => editAction(tx, brand, owner, id, { dailyBudgetMinor: v }, at(D, "20:30")));
    const SMALLER = "Edits can only make this change smaller";
    await expect(edit(inc.id, PHP(460))).rejects.toThrow(SMALLER); // past the offered step
    await expect(edit(inc.id, PHP(300))).rejects.toThrow(SMALLER); // no longer an increase
    await expect(edit(test.id, PHP(301))).rejects.toThrow(SMALLER); // a test above PHP 300
    await expect(edit(pause.id, PHP(150))).rejects.toThrow(SMALLER); // a decrease below what was offered
    await expect(edit(pause.id, PHP(300))).rejects.toThrow(SMALLER); // no longer a decrease
    expect(await actionsOf(p.id)).toEqual(before);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from daily_plans where brand_id = ${brand}`)[0].n).toBe(1);

    // a smaller increase is accepted
    const v2 = await edit(inc.id, PHP(330));
    const edited = (await actionsOf(v2.id)).find((r) => r.carried_from === inc.id)!;
    expect(edited).toMatchObject({ spend_impact_minor: PHP(30), material_edit: true, review_status: "pending" });
    expect(edited.proposed.dailyBudgetMinor).toBe(String(PHP(330)));
    // a promotion keeps the end date it was reviewed with
    expect(edited.proposed.endTime).toBe(inc.proposed!.endTime);
    expect(typeof edited.proposed.endTime).toBe("string");
    // the bound stays the rules' offer, not the last edit: back up to PHP 450 is still allowed, PHP 451 is not
    await expect(sys((tx) => editAction(tx, brand, owner, edited.id, { dailyBudgetMinor: PHP(451) }, at(D, "20:35")))).rejects.toThrow(SMALLER);
    await sys((tx) => editAction(tx, brand, owner, edited.id, { dailyBudgetMinor: PHP(450) }, at(D, "20:36")));
  });

  it("only an owner or approver can approve an edited action; operators still approve the rest", async () => {
    const p = await publishedPlan();
    const v2 = await sys((tx) => editAction(tx, brand, owner, byMove(p.actions, launchMoveId(`cand:${asset}`)).id, { dailyBudgetMinor: PHP(250) }, at(D, "20:30")));
    const rows = await actionsOf(v2.id);
    const edited = rows.find((r) => r.material_edit)!;
    const plain = rows.find((r) => r.move_id === `pause:${TEST}`)!;
    const MSG = "Only an owner or approver can approve an edited action";
    await expect(sys((tx) => reviewAction(tx, brand, operator, edited.id, "approve", "app", at(D, "20:40")))).rejects.toThrow(MSG);
    // approve all by an operator is refused as a whole while an edited action is unapproved
    await expect(sys((tx) => reviewAll(tx, brand, operator, v2.id, "approve", "app", at(D, "20:40")))).rejects.toThrow(MSG);
    expect((await actionsOf(v2.id)).map((r) => r.review_status)).toEqual(rows.map((r) => r.review_status));
    expect((await sys((tx) => reviewAction(tx, brand, operator, plain.id, "approve", "app", at(D, "20:41")))).reviewStatus).toBe("approved");
    // an operator may still disapprove the edited action, and an approver may approve it
    expect((await sys((tx) => reviewAction(tx, brand, operator, edited.id, "disapprove", "app", at(D, "20:42")))).reviewStatus).toBe("disapproved");
    expect((await sys((tx) => reviewAction(tx, brand, approver, edited.id, "approve", "app", at(D, "20:43")))).reviewStatus).toBe("approved");
    // once approved, approve all by an operator goes through
    expect(await sys((tx) => reviewAll(tx, brand, operator, v2.id, "approve", "app", at(D, "20:44")))).toBe(4);
  });

  it("cancel stops an action that has not been dispatched", async () => {
    const p = await publishedPlan();
    const a = byMove(p.actions, launchMoveId(`cand:${asset}`));
    await expect(sys((tx) => cancelAction(tx, brand, approver, a.id, at(D, "20:30")))).rejects.toThrow("Only the owner or an operator can cancel an action");
    expect((await sys((tx) => cancelAction(tx, brand, operator, a.id, at(D, "22:30")))).execStatus).toBe("cancelled");
    await expect(sys((tx) => cancelAction(tx, brand, owner, a.id, at(D, "22:31")))).rejects.toThrow("This action can no longer be cancelled");
    await db()`update plan_actions set exec_status = 'dispatched' where id = ${byMove(p.actions, `pause:${TEST}`).id}`;
    await expect(sys((tx) => cancelAction(tx, brand, owner, byMove(p.actions, `pause:${TEST}`).id, at(D, "22:31")))).rejects.toThrow("This action can no longer be cancelled");
  });
});

describe("manual changes and disapprovals win", () => {
  it("a manual pause from chat invalidates the pending action on that ad set", async () => {
    const p = await publishedPlan();
    const a = byMove(p.actions, `pause:${TEST}`);
    const other = byMove(p.actions, `pause:${LOSER}`);
    await sys((tx) => reviewAction(tx, brand, owner, other.id, "approve", "app", at(D, "20:10")));
    setAgentProvider(scripted({ reply: "Pausing it.", question: null, actions: [{ type: "pause", level: "adset", metaId: TEST }] }));
    const t = await ask(brand, owner, { threadId: null, clientId: "plans-chat-pause-0001", text: "pause that ad set", selection: null });
    expect(t.actions[0].status).toBe("queued");
    const rows = await actionsOf(p.id);
    expect(rows.find((r) => r.id === a.id)).toMatchObject({ review_status: "invalidated", invalid_reason: "You changed this manually" });
    expect(rows.find((r) => r.id === other.id)!.review_status).toBe("approved");
  });

  it("a disapproved item cannot come back the same day", async () => {
    const p = await publishedPlan();
    await sys((tx) => reviewAction(tx, brand, owner, byMove(p.actions, launchMoveId(`cand:${asset}`)).id, "disapprove", "app", at(D, "20:30")));
    await sys((tx) => reviewAction(tx, brand, owner, byMove(p.actions, `budget_increase:${READY}`).id, "disapprove", "app", at(D, "20:31")));
    // chat test_creative (Task 12) asks this for the creative it would test
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, asset, "launch_test", D))).toBe(true);
    // a budget disapproval covers both directions of budget change on that ad set
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, READY, "budget_decrease", D))).toBe(true);
    // not disapproved: other kinds, objects, accounts and days
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, TEST, "pause", D))).toBe(false);
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, READY, "pause", D))).toBe(false);
    expect(await sys((tx) => disapprovedToday(tx, brand, "act_demo_us", asset, "launch_test", D))).toBe(false);
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, asset, "launch_test", "2026-12-13"))).toBe(false);
    // RD's latest choice decides: editing the disapproved increase makes it pending in version 2, so it no longer blocks
    const v2 = await sys((tx) => editAction(tx, brand, owner, byMove(p.actions, `budget_increase:${READY}`).id, { dailyBudgetMinor: PHP(330) }, at(D, "20:45")));
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, READY, "budget_increase", D))).toBe(false);
    // the disapproved test carried into version 2 still blocks
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, asset, "launch_test", D))).toBe(true);
    // a reversal in the current version clears it
    const testV2 = (await actionsOf(v2.id)).find((r) => r.move_id === launchMoveId(`cand:${asset}`))!;
    await sys((tx) => reviewAction(tx, brand, owner, testV2.id, "approve", "app", at(D, "20:50")));
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, asset, "launch_test", D))).toBe(false);
  });

  it("a disapproval in an earlier version still counts when the current version has no action on that object", async () => {
    const p = await publishedPlan();
    await sys((tx) => reviewAction(tx, brand, owner, byMove(p.actions, launchMoveId(`cand:${asset}`)).id, "disapprove", "app", at(D, "20:30")));
    const v2 = await sys((tx) => editAction(tx, brand, owner, byMove(p.actions, `budget_increase:${READY}`).id, { dailyBudgetMinor: PHP(330) }, at(D, "20:45")));
    // the current version no longer holds the test (removed directly; only the plan versions matter here)
    await db()`delete from plan_actions where plan_id = ${v2.id} and move_id = ${launchMoveId(`cand:${asset}`)}`;
    expect(await sys((tx) => disapprovedToday(tx, brand, acct, asset, "launch_test", D))).toBe(true);
  });

  it("an invalidation after an edit lands on the current version", async () => {
    const p = await publishedPlan();
    await sys((tx) => reviewAction(tx, brand, owner, byMove(p.actions, `pause:${TEST}`).id, "approve", "app", at(D, "20:10")));
    const v2 = await sys((tx) => editAction(tx, brand, owner, byMove(p.actions, launchMoveId(`cand:${asset}`)).id, { dailyBudgetMinor: PHP(250) }, at(D, "20:30")));
    expect(await sys((tx) => invalidateFor(tx, brand, TEST, "You changed this manually"))).toBe(1);
    expect((await actionsOf(v2.id)).find((r) => r.move_id === `pause:${TEST}`)).toMatchObject({ review_status: "invalidated", invalid_reason: "You changed this manually" });
    expect((await actionsOf(p.id)).find((r) => r.move_id === `pause:${TEST}`)!.review_status).toBe("approved"); // the superseded version is left as it was
  });

  it("invalidation waits for the cycle lock held by an edit or review in flight", async () => {
    await publishedPlan();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    // another transaction holds the per-brand cycle lock (as editAction does while it copies a version)
    const holder = sys(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${`cycle:${brand}`}))`;
      locked();
      await held;
    });
    await isLocked;
    let done = false;
    let waiting: Promise<number>;
    try {
      waiting = sys((tx) => invalidateAllPending(tx, brand, "Automation stopped")).then((n) => { done = true; return n; });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
    } finally {
      release(); // never leave the lock held for later cases
      await holder;
    }
    expect(await waiting).toBe(4);
    expect(done).toBe(true);
    // with the pool (no transaction) it runs in its own transaction and still takes the lock
    expect(await invalidateFor(db(), brand, TEST, "You changed this manually")).toBe(0);
  });

  it("emergency stop invalidates every pending action", async () => {
    const p = await publishedPlan();
    const done = byMove(p.actions, `pause:${TEST}`);
    const off = byMove(p.actions, launchMoveId(`cand:${asset}`));
    await sys((tx) => reviewAction(tx, brand, owner, byMove(p.actions, `pause:${LOSER}`).id, "approve", "app", at(D, "20:10")));
    await sys((tx) => reviewAction(tx, brand, owner, off.id, "disapprove", "app", at(D, "20:11")));
    await db()`update plan_actions set exec_status = 'executed' where id = ${done.id}`;
    try {
      await sys((tx) => stopAutomation(tx, brand, owner.id, "Stop everything"));
      const rows = await actionsOf(p.id);
      expect(rows.filter((r) => r.review_status === "invalidated").map((r) => r.move_id).sort()).toEqual([`budget_increase:${READY}`, `pause:${LOSER}`].sort());
      expect(rows.every((r) => r.review_status !== "invalidated" || r.invalid_reason === "Automation stopped")).toBe(true);
      expect(rows.find((r) => r.id === done.id)!.review_status).toBe("pending"); // already ran: left as it is
      expect(rows.find((r) => r.id === off.id)!.review_status).toBe("disapproved"); // RD's disapproval is kept
      expect(await sys((tx) => invalidateAllPending(tx, brand, "Automation stopped"))).toBe(0);
    } finally {
      await sys((tx) => resumeAutomation(tx, brand, owner.id));
    }
  });
});
