import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, drain, DemoAdapter, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, demoAdset, launchMoveId, secondAccount, setNow, stampSync, measurableStep } from "./cycle-helpers";
import { makeDemoVideo } from "@/demo/seed";
import type { DemoIds } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { approveFolderBatch, approveStandingBatch, chooseCover, createFolderBatch, getFolderBatch, redraftCopy, saveFolderSettings, saveItemCopy, setExcluded } from "@/launch/batch";
import { syncLocalAssets } from "@/library/sync";
import { accountSlots, candidateByKey, creativeRefusedReason, reconcileTests, refreshCandidates, testCreative } from "@/autopilot/discovery";
import { stopAutomation, resumeAutomation } from "@/domain/emergency";
import { syncStructure } from "@/domain/sync";
import { adapterForConnection } from "@/meta";
import type { MetaAdapter } from "@/meta/types";
import type { AdapterFactory } from "@/domain/executor";
import { MetaApiError } from "@/meta/errors";
import { appNow } from "@/lib/clock";
import { LaneDeferred } from "@/meta/lanes";
import { CYCLE_ACTIONS, saveCycleAuthorization, type CycleAuthorization } from "@/cycle/authorization";
import { decisionEvidence } from "@/cycle/evidence";
import { currentPlans, editAction, publishPlans, reviewAction, submitPlan, type PlanActionRow } from "@/cycle/plans";
import { refreshData } from "@/cycle/refresh";
import { CUTOFF_DEADLINE_MS, eligibleActions, expireStalePlans, META_WAIT, NOT_READ, runApprovedNow, runCutoff } from "@/cycle/cutoff";
import { CYCLE_MISSED_START, executeFolderBatch, LAUNCH_AD_REFUSED, NOT_SENT_TITLE } from "@/launch/publish";
import { JOURNAL_NOT_SENT, journalSeam } from "@/meta/journal";
import { cutoffSyncFactory, ensureFresh, SyncWriteRefused } from "@/cycle/freshness";
import { withdrawAction } from "@/cycle/expire";
import { reconcileUnknownWrites } from "@/cycle/unknown-writes";
import { describeCutoff } from "@/ui/cycle/labels";
import { ownerNumbers } from "@/cycle/numbers";
import { lastChangeText } from "@/ui/home-data";

/**
 * The 10 PM cutoff on the simulated Meta adapter (APP_ENV=demo): no money moves. The cutoff is the only
 * place the daily cycle writes to Meta; these cases check it writes once, only what review left standing,
 * inside the standing authorization, and stops the moment automation is stopped.
 */
// a cutoff case does several full syncs on the simulated adapter; on a loaded machine one can pass the suite's 30 s default
// without anything being wrong, so this file allows more (only time to finish: every assertion stays as it is)
vi.setConfig({ testTimeout: 120_000 });

const D = "2026-12-12";
const NEXT = "2026-12-13";
const NOON = at(D, "12:00");
const EIGHT = at(D, "20:00");
const TEN = at(D, "22:00");
const PHP = (n: number) => BigInt(Math.round(n * 100));
const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";

// managed ABO ad sets in act_demo_ph, one campaign each, on the demo adapter
const TEST = "demo_co_test"; // a test past its approved 5 days: pause
const LOSER = "demo_co_lose"; // a losing scaling ad set: pause, which funds the increase below
const READY = "demo_co_ready"; // a test ready to scale: budget increase funded by pausing LOSER
const OBJECTS = [
  { adset: TEST, campaign: "demo_co_c_test", name: "Cutoff test 1", budget: PHP(300) },
  { adset: LOSER, campaign: "demo_co_c_lose", name: "Cutoff old winner", budget: PHP(3700) },
  { adset: READY, campaign: "demo_co_c_ready", name: "Cutoff ready test", budget: PHP(300) },
];

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let launchAsset: string; // the top-ranked ready Drive creative (has a prepared video); launchMove sets it to the one the rules offer
let initialLaunchAsset: string;

/** Puts the demo Meta objects back as the plan expects them and re-syncs the mirror. */
async function resetMeta() {
  await DemoAdapter.clearFaults(db());
  for (const o of OBJECTS) await demoAdset(brand, acct, owner, o);
  // the re-sync above is our own reset, not a person's edit on Meta
  await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${brand}`;
  // fresh data for the 10 PM cutoff, on the application clock the guards read
  await stampSync(brand, acct, at(D, "21:30"));
}

/** The key of launchAsset's top eligible candidate (the one the direct testCreative calls launch). */
async function launchKey(): Promise<string> {
  const [k] = await db()<{ key: string }[]>`select key from discovery_candidates where brand_id = ${brand} and asset_id = ${launchAsset} order by (status = 'eligible') desc, rank desc limit 1`;
  return k.key;
}

const plans = () => sys((tx) => currentPlans(tx, brand, D));
const moveOf = (kind: string, metaId?: string) => `${kind}:${metaId ?? ""}`;

/**
 * The launch_test move the rules offer today (the top-ranked creative), and launchAsset becomes that move's creative. Several
 * creatives share the top rank here (three Drive creatives at 90 in beforeAll). The planner's evidence orders a tie of rank by
 * candidate key (`byRank` in src/cycle/evidence.ts, keys hold random UUIDs) and numbers the candidates in that order, and the
 * moves keep it (a stable sort by that number in src/cycle/moves.ts); beforeAll's own pick (`order by rank desc limit 1`)
 * follows the rows' order instead. When the two disagreed, a case marked the wrong creative's copy and the launch ran. A case
 * that changes the planned creative must change the one the plan launches, not the one that happened to come first.
 */
async function launchMove(): Promise<string> {
  const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  const m = ev.allowedMoves.find((x) => x.kind === "launch_test");
  expect(m, "a launch_test move is offered").toBeTruthy();
  const key = m!.moveId.slice("launch_test:".length).split("@")[0];
  const [c] = await db()<{ asset_id: string | null }[]>`select asset_id from discovery_candidates where brand_id = ${brand} and key = ${key}`;
  expect(c?.asset_id, "the offered creative has a library row").toBeTruthy();
  launchAsset = c.asset_id!;
  return m!.moveId;
}

/** Submitted at noon, published (8 PM by default). */
async function published(moveIds: string[], publishAt = EIGHT) {
  await setNow(NOON);
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Cutoff case", actions: moveIds.map((m) => ({ move_id: m })) }, NOON, "test"));
  expect(rejected).toEqual([]);
  await sys((tx) => publishPlans(tx, brand, publishAt, "test"));
  const [p] = await plans();
  expect(p.status).toBe("published");
  return p;
}

const byMove = (rows: PlanActionRow[], moveId: string) => rows.find((r) => r.moveId === moveId)!;
const review = (a: PlanActionRow, choice: "approve" | "disapprove", now = at(D, "21:00")) => sys((tx) => reviewAction(tx, brand, owner, a.id, choice, "app", now));
const actionsNow = async () => (await plans())[0].actions;

/** The demo adapter with a hook before every call; counts status and budget writes. */
function hookFactory(before: (prop: string, args: unknown[], writes: string[]) => Promise<void> | void): { factory: AdapterFactory; writes: string[] } {
  const writes: string[] = [];
  const factory: AdapterFactory = async (connectionId, priority) => {
    const inner = await adapterForConnection(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          await before(prop, args, writes);
          if (prop === "setStatus" || prop === "setDailyBudget") writes.push(`${prop}:${String(args[1])}`);
          return v.apply(target, args);
        };
      },
    }) as MetaAdapter;
  };
  return { factory, writes };
}

/** Meta asks the cutoff to wait whenever it reads this object (the action is deferred, nothing is sent). */
const busyOn = (metaId: string) => hookFactory((prop, args) => {
  if (prop === "getObject" && args[1] === metaId) throw new MetaApiError("throttled", "Meta asked us to slow down");
});

const standingAuth = async () => (await db()<{ id: string; approved_by: string }[]>`select id, approved_by from cycle_authorizations where brand_id = ${brand} and revoked_at is null`)[0];

async function cutoff(now = TEN, factory?: AdapterFactory) {
  await setNow(now);
  return runCutoff(brand, now, { caller: "test", factory });
}

beforeAll(async () => {
  ({ brand, acct, ids, owner } = await cycleBrand());
  await measurableStep(brand, owner); // a 50% step: the PHP 300 ready test's promotion can be measured (final wave I2)

  // two Drive creatives, imported and prepared (copy passes the claims check), so a test can really launch
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_cutoff", "Cutoff creatives", null, [IDENTITY]);
    await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
  });
  for (const n of ["a", "b"]) {
    const clip = await makeDemoVideo(2 + "ab".indexOf(n), n === "a" ? "A" : "B");
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: `cut_file_${n}_0001`, parentId: "fld_cutoff", name: `cutoff-${n}.mp4`, bytes: clip, owner: IDENTITY, visibleTo: [IDENTITY] }));
  }
  await sys((tx) => createFolderBatch(tx, { brandId: brand, userId: ids.users.owner, offerId: ids.offers.masterclass, links: ["https://drive.google.com/drive/folders/fld_cutoff"], paths: [], remember: false }));
  await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
  await db()`update variants set internal_screening = 'passed' where offer_id = ${ids.offers.masterclass} and internal_screening = 'needs_review'`;
  // One import transaction gives both clips the same created_at, and refreshCandidates lists Drive videos by created_at alone: a
  // tie comes back in the order the rows happen to lie on disk, which a later update of a row can flip, and the flip moves the
  // "same opening line" penalty from one clip to the other between two refreshes. Spread the tie by file name, so the order never
  // depends on the disk: cutoff-a stays the newest. (launchMove handles the other tie: equal ranks.)
  await db()`update videos v set created_at = v.created_at - make_interval(secs => r.n * 0.001)
    from (select id, row_number() over (partition by created_at order by original_filename, id) - 1 as n from videos where brand_id = ${brand}) r
    where v.id = r.id and r.n > 0`;
  await sys((tx) => syncLocalAssets(tx, brand));
  await sys((tx) => refreshCandidates(tx, brand));

  await setNow(NOON);
  await resetMeta();
  const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
  await seed.discoveryTest({ adset: TEST, campaign: "demo_co_c_test", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "co:test" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(TEST, d, PHP(200), 0);
  await seed.discoveryTest({ adset: LOSER, campaign: "demo_co_c_lose", state: "scaling", daily: PHP(3700), startedAt: at("2026-11-20", "10:00"), key: "co:lose" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await seed.insight(LOSER, d, PHP(1000), 0);
  await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at("2026-11-28", "22:00"), status: "passed", baseline: { from: "2026-11-24", to: "2026-11-26", spend: PHP(9000), purchases: 30 } });
  // started a week ago with the six days before D reported, so three full matured days (Dec 7-9) are the promotion's baseline
  await seed.discoveryTest({ adset: READY, campaign: "demo_co_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "co:ready" });
  for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(READY, d, PHP(200), 2);

  const [top] = await db()<{ asset_id: string }[]>`select asset_id from discovery_candidates where brand_id = ${brand} and status = 'eligible' and video_id is not null and asset_id is not null order by rank desc limit 1`;
  launchAsset = initialLaunchAsset = top.asset_id;
}, 180_000);

beforeEach(async () => {
  launchAsset = initialLaunchAsset;
  await db()`truncate plan_review_events`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from meta_calls`; // each case starts with Meta's hourly call budget unused
  await db()`delete from autopilot_decisions where brand_id = ${brand} and key like 'cycle:%'`;
  await db()`update automation_controls set automation_stopped = false, reason = null where brand_id = ${brand}`;
  // earlier cases' cycle writes: their cooldowns and reservations must not leak into the next case
  await db()`delete from budget_reservations where proposal_id in (select id from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle')`;
  await db()`delete from increase_records where proposal_id in (select id from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle')`;
  await db()`delete from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle' and action <> 'schedule_delivery'`;
  await db()`update proposals set status = 'cancelled' where brand_id = ${brand} and proposed_by = 'agent:cycle' and status <> 'executed'`;
  await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and created_by = 'agent:cycle' and state not in ('cancelled')`;
  // the seeded tests go back to their seeded states: a refresh in an earlier case may have moved them on (reconcileTests)
  await db()`update discovery_tests set state = case idempotency_key when 'co:test' then 'testing' when 'co:lose' then 'scaling' else 'ready_to_scale' end,
    state_reason = null, paused_at = null, decided_at = null where brand_id = ${brand} and created_by = 'test' and idempotency_key in ('co:test', 'co:lose', 'co:ready')`;
  // an earlier case's launched test is taken down, so its budget does not count against the next case
  const launched = (await db()<{ id: string | null }[]>`
    select unnest(array[i.campaign_meta_id, i.adset_meta_id, i.ad_meta_id]) as id from schedule_items i join schedule_batches b on b.id = i.batch_id
    where b.brand_id = ${brand} and b.requested_by = 'agent:cycle'`).map((r) => r.id).filter((x): x is string => !!x);
  await db()`update demo_meta_state set data = data || '{"status":"ARCHIVED"}'::jsonb where meta_id = any(${launched})`;
  await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where meta_id = any(${launched})`;
  await db()`update schedule_items set status = 'cancelled' where batch_id in (select id from schedule_batches where brand_id = ${brand} and requested_by = 'agent:cycle')`;
  await db()`update discovery_candidates set status = 'eligible' where brand_id = ${brand} and status = 'testing' and video_id is not null`;
  await resetMeta();
});

describe("eligibleActions (pure)", () => {
  const base = { reviewStatus: "pending", execStatus: "not_dispatched", materialEdit: false, fundedBy: [], priority: 10, startAt: null, campaignMetaId: "c1", expiresAt: null, invalidReason: null, spendImpactMinor: 0n };
  const act = (id: string, kind: string, o: Partial<PlanActionRow> = {}) => ({ ...base, id, kind, ...o }) as unknown as PlanActionRow;
  const auth = { id: "auth", actions: [...CYCLE_ACTIONS], campaign_ids: null } as never;
  const ctx = { authorization: auth, policyVersionId: "v1", planPolicyVersionId: "v1", stopped: false, discoveryStopped: false, now: TEN };

  it("orders pauses, decreases, increases, then tests, and drops what was disapproved, edited or unfunded", () => {
    const actions = [
      act("t", "launch_test", { priority: 40 }), act("i", "budget_increase", { priority: 30, fundedBy: ["p2"] }), act("d", "budget_decrease", { priority: 20 }),
      act("p", "pause", { reviewStatus: "approved" }), act("p2", "pause", { reviewStatus: "disapproved" }), act("e", "budget_decrease", { materialEdit: true }),
      act("x", "pause", { execStatus: "executed" }),
    ];
    const r = eligibleActions(actions, ctx);
    expect(r.run.map((a) => a.id)).toEqual(["p", "d", "t"]);
    expect(r.skipped).toEqual([
      { id: "p2", reason: "You disapproved this" }, { id: "e", reason: "Edited after publication and not approved" }, { id: "i", reason: "Its funding action did not run" },
    ]);
  });

  it("drops everything when the limits changed, and tests when discovery is stopped", () => {
    expect(eligibleActions([act("p", "pause")], { ...ctx, policyVersionId: "v2" }).skipped).toEqual([{ id: "p", reason: "Your limits changed after this plan was published" }]);
    expect(eligibleActions([act("p", "pause")], { ...ctx, authorization: null }).skipped[0].reason).toBe("This account has no standing authorization");
    expect(eligibleActions([act("p", "pause"), act("t", "launch_test")], { ...ctx, discoveryStopped: true }).skipped).toEqual([{ id: "t", reason: "New tests are stopped" }]);
    expect(eligibleActions([act("p", "pause")], { ...ctx, stopped: true }).skipped).toEqual([{ id: "p", reason: "Automation stopped" }]);
  });
});

describe("the 10 PM cutoff", () => {
  it("runs approved and no-objection actions once, after review closes", async () => {
    const p = await published([moveOf("pause", LOSER), moveOf("budget_increase", READY), moveOf("pause", TEST)]);
    await review(byMove(p.actions, moveOf("pause", LOSER)), "approve");
    await review(byMove(p.actions, moveOf("pause", TEST)), "disapprove");
    // the increase stays pending: no objection
    await expect(cutoff(at(D, "21:59"))).rejects.toThrow("The cutoff opens at 10:00 PM Manila time.");
    const c = countingFactory();
    const report = await cutoff(TEN, c.factory);
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER))).toMatchObject({ execStatus: "executed", skipReason: null });
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "executed", skipReason: null });
    expect(byMove(rows, moveOf("pause", TEST))).toMatchObject({ execStatus: "skipped", skipReason: "You disapproved this" });
    // the pause that funds the increase runs first, then the increase, at the stored value, then the promotion's end date
    expect(c.writes).toEqual([`setStatus:${LOSER}`, `setDailyBudget:${READY}`, `setAdSetSchedule:${READY}`]);
    const inc = byMove(rows, moveOf("budget_increase", READY));
    const [o] = await db()<{ daily_budget_minor: bigint; status: string }[]>`select daily_budget_minor, status from meta_objects where meta_id = ${READY}`;
    expect(String(o.daily_budget_minor)).toBe(String((inc.proposed as { dailyBudgetMinor: string }).dailyBudgetMinor));
    expect(inc.receipt).toMatchObject({ proposal_id: inc.proposalId, outcome: "executed", readback: { daily_budget_minor: String(o.daily_budget_minor) } });
    expect((await plans())[0].status).toBe("done");
    expect(report.plans[0]).toMatchObject({ planId: p.id, result: "Ran: 2 ran, 1 skipped" });
    // a decision per executed action, looked at again after the conversion lag, and queued for Notion
    const decisions = await db()<{ key: string; next_evaluation_at: Date }[]>`select key, next_evaluation_at from autopilot_decisions where brand_id = ${brand} and key like 'cycle:%' order by key`;
    expect(decisions).toHaveLength(2);
    // timed from when each action ran (the simulated clock keeps moving during the run)
    for (const d of decisions) expect(d.next_evaluation_at.getTime() - (TEN.getTime() + 72 * 3_600_000)).toBeGreaterThanOrEqual(0);
    for (const d of decisions) expect(d.next_evaluation_at.getTime() - (TEN.getTime() + 72 * 3_600_000)).toBeLessThan(60_000);
    const [notion] = await db()<{ n: number }[]>`select count(*)::int as n from notion_outbox n join autopilot_decisions d on n.stable_key = 'decision:' || d.id::text
      where n.brand_id = ${brand} and n.collection = 'decisions' and d.key like 'cycle:%'`;
    expect(notion.n).toBe(2);
    const [alert] = await db()<{ body: string }[]>`select body from alerts where brand_id = ${brand} and kind = 'cycle_result' and dedupe_key = ${`cycle_result:${p.id}`}`;
    expect(alert.body).toBe("2 ran, 1 skipped.");
  });

  it("records the standing authorization as the owner's approval of each executed proposal (R1)", async () => {
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    await cutoff(TEN, countingFactory().factory);
    const rows = await actionsNow();
    const [auth] = await db()<{ id: string; approved_by: string }[]>`select id, approved_by from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    for (const a of rows) {
      expect(a.execStatus).toBe("executed");
      const [ap] = await db()<{ decided_by: string; note: string; input_hash: string; decision: string }[]>`select decided_by, note, input_hash, decision from approvals where proposal_id = ${a.proposalId}`;
      const [pr] = await db()<{ input_hash: string; proposed_by: string; rule_ref: string; params: Record<string, unknown> }[]>`select input_hash, proposed_by, rule_ref, params from proposals where id = ${a.proposalId}`;
      expect(ap).toMatchObject({ decided_by: auth.approved_by, decision: "approve", input_hash: pr.input_hash, note: `Standing authorization ${auth.id}, plan v${p.version}, review closed 10:00 PM` });
      expect(pr).toMatchObject({ proposed_by: "agent:cycle", rule_ref: `cycle:${a.id}` });
      expect(pr.params.plan_action_key).toBe(a.idempotencyKey);
    }
    // the brand stays in approval mode
    const [mode] = await db()<{ mode: string }[]>`select pv.mode from policies p join policy_versions pv on pv.id = p.current_version_id where p.brand_id = ${brand} and p.scope = 'brand'`;
    expect(mode.mode).toBe("approval");
  });

  it("repeated 10 PM calls cannot repeat a Meta write", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    const c = countingFactory();
    await cutoff(at(D, "22:00"), c.factory);
    await cutoff(at(D, "22:01"), c.factory);
    await Promise.all([runCutoff(brand, at(D, "22:02"), { caller: "test", factory: c.factory }), runCutoff(brand, at(D, "22:02"), { caller: "test", factory: c.factory })]);
    expect(c.writes.length).toBe(2);
  });

  it("two overlapping first calls still write each action once", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    const c = countingFactory();
    await setNow(TEN);
    await Promise.all([runCutoff(brand, TEN, { caller: "test", factory: c.factory }), runCutoff(brand, TEN, { caller: "test", factory: c.factory })]);
    expect([...c.writes].sort()).toEqual([`setStatus:${LOSER}`, `setStatus:${TEST}`]);
    expect((await actionsNow()).map((a) => a.execStatus)).toEqual(["executed", "executed"]);
  });

  it("a second 10 PM call that runs while the first is sending a funding pause sends nothing twice, and the increase still runs once after its pause", async () => {
    // the finished test is already off, so today's ledger has room for the 50% step on its own: the second call judges the
    // increase before the pause it depends on has run (its saving is not counted while the first call is sending it)
    await db()`update demo_meta_state set data = data || '{"status":"PAUSED"}'::jsonb where meta_id = ${TEST}`;
    await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED' where meta_id = ${TEST}`;
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await setNow(TEN);
    // while the first call is sending the funding pause, a second 10 PM call runs from start to finish
    let second: Promise<unknown> | null = null;
    const h = hookFactory(async (prop, args) => {
      if (prop === "setStatus" && args[1] === LOSER && !second) {
        second = runCutoff(brand, TEN, { caller: "test", factory: h.factory });
        await second;
      }
    });
    await runCutoff(brand, TEN, { caller: "test", factory: h.factory });
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "executed", skipReason: null });
    expect(h.writes).toEqual([`setStatus:${LOSER}`, `setDailyBudget:${READY}`]);
    expect((await plans())[0].status).toBe("done");
  });

  it("disapproving a funding pause blocks the dependent increase", async () => {
    const p = await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await review(byMove(p.actions, moveOf("pause", LOSER)), "disapprove");
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER))).toMatchObject({ execStatus: "skipped", skipReason: "You disapproved this" });
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "skipped", skipReason: "Its funding action did not run" });
    expect(c.writes).toEqual([]);
  });

  it("a 22:00 call before a late review closes does nothing; the owner's later run does", async () => {
    await published([moveOf("pause", TEST)], at(D, "21:10"));
    const c = countingFactory();
    const early = await cutoff(TEN, c.factory);
    expect(early.plans[0].result).toBe("Review still open until 11:10 PM");
    expect(c.writes).toEqual([]);
    expect((await actionsNow())[0].execStatus).toBe("not_dispatched");
    const [run] = await db()<{ status: string; caller: string }[]>`select status, caller from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(run.status).toBe("partial");
    await setNow(at(D, "23:15"));
    const later = await runApprovedNow(brand, owner, at(D, "23:15"), c.factory);
    expect(later.plans[0].result).toBe("Ran: 1 ran, 0 skipped");
    expect(c.writes).toEqual([`setStatus:${TEST}`]);
  });

  it("a 10 PM call a few seconds before an on-time review closes waits for it, then runs the plan", async () => {
    // Duet's 8 PM call landed 3 seconds late, so the two-hour review closes at 10:00:03 PM; the 10 PM call lands at 10:00:00
    await published([moveOf("pause", TEST)], new Date(EIGHT.getTime() + 3000));
    const c = countingFactory();
    const started = Date.now();
    const report = await cutoff(TEN, c.factory);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
    expect(report.plans[0].result).toBe("Ran: 1 ran, 0 skipped");
    expect(c.writes).toEqual([`setStatus:${TEST}`]);
    const [run] = await db()<{ status: string }[]>`select status from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(run.status).toBe("done");
  });

  it("stops claiming new actions at its time limit, says so, and the next call sends the rest (R30)", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    // a wall clock that jumps past the limit as soon as the first write is sent
    let wall = 1_000_000;
    const h = hookFactory((prop) => { if (prop === "setStatus") wall += CUTOFF_DEADLINE_MS; });
    await setNow(TEN);
    const first = await runCutoff(brand, TEN, { caller: "test", factory: h.factory, startedAtMs: 1_000_000, wallNow: () => wall });
    expect(h.writes).toHaveLength(1);
    expect(first.stopped).toBe("Stopped before the time limit; 1 action not sent yet. Call run_cutoff again or press Run approved actions now before 11:59 PM.");
    const rows = await actionsNow();
    expect(rows.map((r) => r.execStatus).sort()).toEqual(["executed", "not_dispatched"]);
    expect((await plans())[0].status).toBe("executing");
    expect(first.plans[0].result).toBe("Running: 1 ran, 0 skipped, 1 waiting");
    const [run] = await db()<{ status: string }[]>`select status from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(run.status).toBe("partial");
    expect(describeCutoff(first)).toContain("Stopped before the time limit; 1 action not sent yet.");

    // the next call for the slot resumes: only the unsent action is sent, once
    const c = countingFactory();
    const second = await cutoff(at(D, "22:06"), c.factory);
    expect(c.writes).toHaveLength(1);
    expect(c.writes[0]).not.toBe(h.writes[0]); // the other object
    expect(second.stopped).toBeUndefined();
    expect(second.plans[0].result).toBe("Ran: 2 ran, 0 skipped");
    const [done] = await db()<{ status: string }[]>`select status from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(done.status).toBe("done");
  });

  it("counts the time before it started and the wait for review toward its limit (R30)", async () => {
    // the request started 250 s ago (on the wall clock): nothing is claimed
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    const c = countingFactory();
    await setNow(TEN);
    const late = await runCutoff(brand, TEN, { caller: "test", factory: c.factory, startedAtMs: Date.now() - CUTOFF_DEADLINE_MS });
    expect(c.writes).toEqual([]);
    expect(late.stopped).toBe("Stopped before the time limit; 2 actions not sent yet. Call run_cutoff again or press Run approved actions now before 11:59 PM.");
    expect((await actionsNow()).map((r) => r.execStatus)).toEqual(["not_dispatched", "not_dispatched"]);
  });

  it("the wait for a review about to close counts toward the limit (R30)", async () => {
    await published([moveOf("pause", TEST)], new Date(EIGHT.getTime() + 3000));
    const c = countingFactory();
    await setNow(TEN);
    // a 2-second limit, shorter than the 3-second wait for review to close
    const r = await runCutoff(brand, TEN, { caller: "test", factory: c.factory, deadlineMs: 2000 });
    expect(c.writes).toEqual([]);
    expect(r.stopped).toBe("Stopped before the time limit; 1 action not sent yet. Call run_cutoff again or press Run approved actions now before 11:59 PM.");
  });

  it("a plan that finished with nothing sent says so, in the result and the alert (R30)", async () => {
    const p = await published([moveOf("pause", TEST)]);
    await review(byMove(p.actions, moveOf("pause", TEST)), "disapprove");
    const c = countingFactory();
    const report = await cutoff(TEN, c.factory);
    expect(c.writes).toEqual([]);
    expect(report.plans[0].result).toBe("Finished, nothing sent: 0 ran, 1 skipped");
    const [alert] = await db()<{ title: string; body: string }[]>`select title, body from alerts where brand_id = ${brand} and kind = 'cycle_result' and dedupe_key = ${`cycle_result:${p.id}`}`;
    expect(alert).toMatchObject({ title: "Tonight's plan finished. Nothing was sent.", body: "0 ran, 1 skipped." });
  });

  it("a plan with an unconfirmed change and nothing else sent never says nothing was sent (R30)", async () => {
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    await review(byMove(p.actions, moveOf("pause", TEST)), "disapprove");
    // LOSER was claimed at 10 PM and the run died mid-send: it may have reached Meta
    await db()`update plan_actions set exec_status = 'dispatched', dispatched_at = ${TEN} where id = ${byMove(p.actions, moveOf("pause", LOSER)).id}`;
    const c = countingFactory();
    const report = await cutoff(at(D, "22:20"), c.factory);
    expect(c.writes).toEqual([]);
    expect(byMove(await actionsNow(), moveOf("pause", LOSER)).execStatus).toBe("ambiguous");
    expect(report.plans[0].result).toBe("Finished, not confirmed: 0 ran, 1 skipped, 1 unconfirmed");
    const [alert] = await db()<{ title: string }[]>`select title from alerts where brand_id = ${brand} and kind = 'cycle_result' and dedupe_key = ${`cycle_result:${p.id}`}`;
    expect(alert.title).toBe("Tonight's plan finished. Some changes are not confirmed.");
    expect(JSON.stringify(report)).not.toMatch(/nothing (was )?sent/i);
  });

  it("an increase whose funding pause Meta asked to wait is left for later, then sent once the pause runs (R30)", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const busy = busyOn(LOSER);
    await cutoff(TEN, busy.factory);
    let rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("deferred");
    // Part 2 final M5: a fixed sentence; Meta's own words only in the receipt
    expect(byMove(rows, moveOf("pause", LOSER))).toMatchObject({ skipReason: META_WAIT, receipt: { outcome: "deferred", detail: "Meta asked us to slow down" } });
    expect(META_WAIT).toBe("Meta asked Ads Pilot to wait, or was briefly unavailable, so this was not sent yet. A later run before 11:59 PM can still send it.");
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "not_dispatched", skipReason: null });
    expect(busy.writes).toEqual([]);
    const [run] = await db()<{ status: string }[]>`select status from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(run.status).toBe("partial");
    // the retry before 11:59 PM: the pause runs, then the increase it pays for
    const c = countingFactory();
    await cutoff(at(D, "22:30"), c.factory);
    rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "executed", skipReason: null });
    expect(c.writes).toEqual([`setStatus:${LOSER}`, `setDailyBudget:${READY}`, `setAdSetSchedule:${READY}`]);
  });

  it("if that funding pause finally fails, the increase is skipped for want of funding and never sent (R30)", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await cutoff(TEN, busyOn(LOSER).factory);
    const h = hookFactory((prop, args) => { if (prop === "setStatus" && args[1] === LOSER) throw new Error("Ad set is archived"); });
    await cutoff(at(D, "22:30"), h.factory);
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("failed");
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "skipped", skipReason: "Its funding action did not run" });
    expect(h.writes.filter((w) => w.startsWith("setDailyBudget"))).toEqual([]);
  });

  it("if that funding pause is still waiting at midnight, both expire and the increase says why (R30)", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await cutoff(TEN, busyOn(LOSER).factory);
    await setNow(at(NEXT, "00:05"));
    await sys((tx) => expireStalePlans(tx, brand, at(NEXT, "00:05")));
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER))).toMatchObject({ execStatus: "expired", skipReason: "Not run by 11:59 PM" });
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "expired", skipReason: "Its funding action did not run" });
  });

  it("a cutoff call at 11:59:59 that reaches nothing in time: the increase expires for want of time, like its pause (I8)", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const c = countingFactory();
    await cutoff(new Date(at(D, "24:00").getTime() - 1000), c.factory);
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", LOSER))).toMatchObject({ execStatus: "expired", skipReason: "Not run by 11:59 PM" });
    expect(byMove(rows, moveOf("budget_increase", READY))).toMatchObject({ execStatus: "expired", skipReason: "Not run by 11:59 PM" });
    expect(c.writes).toEqual([]);
  });

  it("a run stopped at its time limit tells the owner once, and leaves plans already finished as they are (R30)", async () => {
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    // another account's plan for the same night, already finished
    const [other] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by)
      values (${brand}, 'act_other_done', ${D}::date, 1, 'done', 'PHP', ${EIGHT}, ${TEN}, 'test') returning id`;
    const c = countingFactory();
    await setNow(TEN);
    const r = await runCutoff(brand, TEN, { caller: "test", factory: c.factory, startedAtMs: Date.now() - CUTOFF_DEADLINE_MS });
    expect(c.writes).toEqual([]);
    expect(r.plans.find((x) => x.planId === p.id)!.result).toBe("Not started before the time limit");
    expect(r.plans.find((x) => x.planId === other.id)!.result).toBe("Finished, nothing sent");
    await runCutoff(brand, at(D, "22:01"), { caller: "test", factory: c.factory, startedAtMs: Date.now() - CUTOFF_DEADLINE_MS });
    const runs = await db()<{ id: string }[]>`select id from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(runs).toHaveLength(1); // both calls belong to the one 10 PM run
    const alerts = await db()<{ title: string; body: string }[]>`select title, body from alerts where brand_id = ${brand} and kind = 'cycle_stopped' and dedupe_key like ${"cycle_stopped:" + runs[0].id}`;
    expect(alerts).toEqual([{ title: "The 10 PM run stopped at the time limit", body: "2 actions not sent yet. Press Run approved actions now before 11:59 PM." }]);
    // I8: a later call that finishes the run resolves it, so the owner is not told to act on a run that is done
    const open = () => db()<{ status: string }[]>`select status from alerts where brand_id = ${brand} and dedupe_key = ${"cycle_stopped:" + runs[0].id}`;
    expect((await open())[0].status).not.toBe("resolved");
    await runCutoff(brand, at(D, "22:10"), { caller: "test", factory: c.factory });
    expect(c.writes.sort()).toEqual([`setStatus:${LOSER}`, `setStatus:${TEST}`]);
    expect((await open())[0].status).toBe("resolved");
  });

  it("an object changed on Meta is skipped as stale", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    await DemoAdapter.humanEdit(db(), TEST, { daily_budget: PHP(250).toString() }); // someone edited it in Ads Manager
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", TEST))).toMatchObject({ execStatus: "skipped", skipReason: "Changed on Meta since the plan was made", reviewStatus: "invalidated" });
    expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
    expect(c.writes).toEqual([`setStatus:${LOSER}`]);
  });

  it("a change seen by the 6 PM refresh is skipped the same way", async () => {
    await published([moveOf("pause", TEST)]);
    await DemoAdapter.humanEdit(db(), TEST, { name: "Renamed by hand" });
    await syncStructure(brand, acct);
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect((await actionsNow())[0]).toMatchObject({ execStatus: "skipped", skipReason: "Changed on Meta since the plan was made" });
    expect(c.writes).toEqual([]);
  });

  it("an object deleted on Meta is skipped", async () => {
    await published([moveOf("pause", TEST)]);
    await DemoAdapter.humanEdit(db(), TEST, { status: "ARCHIVED" });
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect((await actionsNow())[0]).toMatchObject({ execStatus: "skipped", skipReason: "This ad set no longer exists on Meta" });
    expect(c.writes).toEqual([]);
  });

  it("limits changed after publish skip everything", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    await sys((tx) => saveCycleAuthorization(tx, brand, {
      adAccountId: acct, actions: [...CYCLE_ACTIONS], campaignIds: null, dailyBudgetMinor: PHP(5000), currency: "PHP", testDailyMinor: PHP(300), reserveMinor: PHP(100),
      stopCppMinor: null, stopCppDays: null, stopRoasBp: null, lifetimeEnvelopeMinor: null, expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }, owner));
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    const rows = await actionsNow();
    expect(rows.map((r) => [r.execStatus, r.skipReason])).toEqual([["skipped", "Your limits changed after this plan was published"], ["skipped", "Your limits changed after this plan was published"]]);
    expect(c.writes).toEqual([]);
  });

  it("a budget cut after publish skips unfunded tests", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    // the portfolio limit is lowered after publication: the PHP 300 the pause frees is not enough for a PHP 300 test plus what already runs
    const [{ used }] = await db()<{ used: bigint }[]>`
      select coalesce(sum(o.daily_budget_minor), 0)::bigint as used from meta_objects o join brands b on b.id = o.brand_id
      join meta_assets a on a.kind = 'ad_account' and a.meta_id = o.ad_account_meta_id
      where b.tenant_id = ${ids.tenantId} and o.is_budget_owner and o.status = 'ACTIVE' and a.currency = 'PHP'
        and coalesce(o.effective_status, '') not in ('DELETED','ARCHIVED','DISAPPROVED','CAMPAIGN_PAUSED')
        and not exists (select 1 from meta_objects c where c.meta_id = o.campaign_meta_id and c.meta_id <> o.meta_id and coalesce(c.status, '') <> 'ACTIVE')`;
    const [before] = await db()<{ daily_limit_minor: bigint }[]>`select daily_limit_minor from portfolio_limits where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
    await db()`update portfolio_limits set daily_limit_minor = ${BigInt(used) - PHP(300) + PHP(100)} where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const rows = await actionsNow();
      expect(byMove(rows, moveOf("pause", TEST)).execStatus).toBe("executed");
      expect(byMove(rows, launch)).toMatchObject({ execStatus: "skipped", skipReason: "Not enough room in today's budget" });
      expect(c.writes).toEqual([`setStatus:${TEST}`]);
    } finally {
      await db()`update portfolio_limits set daily_limit_minor = ${before.daily_limit_minor} where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
    }
  });

  it("emergency stop during review means nothing runs", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    await sys((tx) => stopAutomation(tx, brand, owner.id, "Owner pressed stop"));
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const rows = await actionsNow();
      expect(rows.map((r) => [r.execStatus, r.skipReason])).toEqual([["cancelled", "Automation stopped"], ["cancelled", "Automation stopped"]]);
      expect(c.writes).toEqual([]);
    } finally {
      await sys((tx) => resumeAutomation(tx, brand, owner.id));
    }
  });

  it("an emergency stop between claim and write cancels the rest, with no further write", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY), moveOf("pause", TEST)]);
    const writes: string[] = [];
    let stopped = false;
    // the stop lands while the cutoff checks the second object on Meta, after it was claimed
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (prop === "setStatus" || prop === "setDailyBudget") writes.push(`${String(prop)}:${String(args[1])}`);
            if (prop === "getObject" && writes.length === 1 && args[1] !== writes[0].split(":")[1] && !stopped) {
              stopped = true;
              await sys((tx) => stopAutomation(tx, brand, owner.id, "Owner pressed stop"));
            }
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    try {
      await cutoff(TEN, factory);
      expect(stopped).toBe(true);
      expect(writes).toHaveLength(1);
      const rows = await actionsNow();
      const ran = rows.filter((r) => r.execStatus === "executed");
      expect(ran).toHaveLength(1);
      const rest = rows.filter((r) => r.execStatus !== "executed");
      expect(rest.map((r) => [r.execStatus, r.skipReason])).toEqual([["cancelled", "Automation stopped"], ["cancelled", "Automation stopped"]]);
      // the claimed one has no proposal: nothing was even proposed after the stop
      for (const r of rest) expect(r.proposalId).toBeNull();
    } finally {
      await sys((tx) => resumeAutomation(tx, brand, owner.id));
    }
  });

  it("Part 2 final M5: an object Meta refuses to read is skipped with a fixed sentence; Meta's own words only in the receipt", async () => {
    await published([moveOf("pause", LOSER)]);
    const raw = "(#10) Raw Meta text https://graph.example/x access_token=abc";
    const h = hookFactory((prop, args) => { if (prop === "getObject" && args[1] === LOSER) throw new MetaApiError("permission", raw, { code: 10 }); });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), moveOf("pause", LOSER));
    expect(a).toMatchObject({ execStatus: "skipped", skipReason: NOT_READ, receipt: { outcome: "skipped", detail: expect.stringContaining("Raw Meta text") } });
    expect(NOT_READ).toBe("This could not be read on Meta, so nothing was sent. The next plan can offer it again.");
    expect(h.writes).toEqual([]);
  });

  it("Part 2 final M5: a daily-cycle launch that reaches its start too late never asks for a new start time", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    // the first attempt is deferred after its test and batch were prepared (nothing on Meta)
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("deferred");
    const [b] = await db()<{ id: string; version: number }[]>`select b.id, b.version from discovery_tests t join schedule_batches b on b.id = t.batch_id where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
    // its 10:30 PM start is 5 minutes away when the batch is about to be sent
    await setNow(at(D, "22:25"));
    const out = await executeFolderBatch(b.id, b.version, countingFactory().factory);
    expect(out).toMatchObject({ status: "missed", detail: CYCLE_MISSED_START });
    expect(out.detail).not.toMatch(/Choose a new start time/);
  });

  it("M1 / F15: a launch whose journal cannot be written is not sent, and never reads as Meta's refusal", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const twinRows = async () => (await db()<{ n: number }[]>`select count(*)::int as n from demo_meta_state where kind in ('campaign', 'adset', 'ad', 'creative')`)[0].n;
    const before = await twinRows();
    journalSeam.beforeInsert = async () => { throw new Error("database unavailable: too many clients already"); };
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      // the funding pause only stops spend: it is sent without its journal row. The launch's first call (counted here, outside
      // the journal) is refused by the journal before it leaves: the simulated Meta holds nothing new
      expect(c.writes).toEqual([`setStatus:${TEST}`, `createCampaign:${acct}`]);
      expect(await twinRows()).toBe(before);
    } finally {
      journalSeam.beforeInsert = null;
    }
    const a = byMove(await actionsNow(), launch);
    expect({ execStatus: a.execStatus, skipReason: a.skipReason }).toEqual({ execStatus: "failed", skipReason: JOURNAL_NOT_SENT });
    expect(JSON.stringify(a.receipt)).not.toMatch(/database|too many clients/);
    const [alert] = await db()<{ title: string; body: string }[]>`select title, body from alerts where brand_id = ${brand} and kind = 'launch_failed' order by created_at desc limit 1`;
    expect(alert.title).toBe(NOT_SENT_TITLE);
    expect(NOT_SENT_TITLE).toBe("A launch batch was not sent");
    expect(JSON.stringify(alert)).not.toMatch(/Meta did not accept|Meta refused|database/);
  });

  it("a plan not run by 23:59 expires", async () => {
    await published([moveOf("pause", TEST)]);
    const c = countingFactory();
    await expect(runApprovedNow(brand, owner, at(NEXT, "00:01"), c.factory)).rejects.toThrow("Approved actions can run only after review closes and before 11:59 PM");
    await setNow(at(NEXT, "00:05"));
    await refreshData(brand, at(NEXT, "00:05"), { caller: "test", factory: c.factory });
    const [p] = await db()<{ status: string }[]>`select status from daily_plans where brand_id = ${brand} and cycle_date = ${D}`;
    expect(p.status).toBe("expired");
    const [a] = await db()<{ exec_status: string; skip_reason: string }[]>`select exec_status, skip_reason from plan_actions where brand_id = ${brand}`;
    expect(a).toEqual({ exec_status: "expired", skip_reason: "Not run by 11:59 PM" });
    expect(c.writes).toEqual([]);
    expect(await sys((tx) => expireStalePlans(tx, brand, at(NEXT, "00:06")))).toBe(0);
  });

  it("an ambiguous write is reconciled, not retried", async () => {
    await published([moveOf("pause", TEST)]);
    await DemoAdapter.injectFault(db(), "cutoff_timeout", { type: "write_timeout_after_apply", op: "setStatus:PAUSED", times: 1 });
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect((await actionsNow())[0].execStatus).toBe("executed");
    expect(c.writes).toEqual([`setStatus:${TEST}`]);
    await cutoff(at(D, "22:30"), c.factory);
    expect(c.writes).toHaveLength(1);
  });

  it("the Mac being offline does not stop the cutoff", async () => {
    await db()`delete from worker_heartbeats`;
    await published([moveOf("pause", TEST)]);
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect((await actionsNow())[0].execStatus).toBe("executed");
  });

  it("what noon offers under a smaller per-change limit, 10 PM accepts", async () => {
    try {
      await measurableStep(brand, owner, 50, 2000);                          // step 50%, limit 20%: PHP 60 a day on the PHP 300 winner cannot be measured
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
      expect(e.allowedMoves.some((m) => m.moveId === moveOf("budget_increase", READY))).toBe(false);
      expect(e.holds.some((h) => h.reason.startsWith("Increase per step is 50%, but Largest single increase in Settings, Automation is 20%"))).toBe(true);
      await measurableStep(brand, owner, 50, 4500);                          // limit 45%: PHP 135 a day, PHP 405 over 3 days
      const p = await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
      expect(byMove(p.actions, moveOf("budget_increase", READY)).proposed).toMatchObject({ dailyBudgetMinor: "43500" });
      await cutoff(TEN, countingFactory().factory);
      expect(byMove(await actionsNow(), moveOf("budget_increase", READY))).toMatchObject({ execStatus: "executed", skipReason: null });
    } finally { await measurableStep(brand, owner); }
  });
});

describe("run approved actions now", () => {
  it("is owner only, and only between review close and 11:59 PM", async () => {
    await published([moveOf("pause", TEST)], at(D, "21:10"));
    const c = countingFactory();
    await expect(runApprovedNow(brand, { id: ids.users.operator, role: "operator" }, at(D, "23:15"), c.factory)).rejects.toThrow("Only the owner can run approved actions now");
    await expect(runApprovedNow(brand, { id: ids.users.approver, role: "approver" }, at(D, "23:15"), c.factory)).rejects.toThrow("Only the owner can run approved actions now");
    await expect(runApprovedNow(brand, owner, at(D, "22:30"), c.factory)).rejects.toThrow("Review is still open until 11:10 PM");
    await expect(runApprovedNow(brand, owner, at(D, "21:30"), c.factory)).rejects.toThrow("Approved actions can run only after review closes and before 11:59 PM");
    await expect(runApprovedNow(brand, owner, at(NEXT, "00:01"), c.factory)).rejects.toThrow("Approved actions can run only after review closes and before 11:59 PM");
    expect(c.writes).toEqual([]);
    const [run] = await db()<{ n: number }[]>`select count(*)::int as n from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(run.n).toBe(0);
  });
});

describe("new tests at the cutoff", () => {
  it("a cycle test runs in the plan action's account at the planned start", async () => {
    const launch = await launchMove();
    // the account's PHP 5,000 already carries PHP 4,800 a day; pausing the finished test makes room for the new one
    const p = await published([moveOf("pause", TEST), launch]);
    // the owner moves the start to 11:45 PM (an edit needs the owner's explicit approval)
    const start = at(D, "23:45");
    const v2 = await sys((tx) => editAction(tx, brand, owner, byMove(p.actions, launch).id, { startAt: start }, at(D, "20:30")));
    const [edited] = (await plans()).filter((x) => x.id === v2.id);
    await review(byMove(edited.actions, launch), "approve");
    // account_ids[0] is another account: the test must still run in the plan's account
    await db()`update autopilot_settings set account_ids = ${["act_demo_us", acct]} where brand_id = ${brand}`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const a = byMove(await actionsNow(), launch);
      expect(byMove(await actionsNow(), moveOf("pause", TEST)).execStatus).toBe("executed");
      expect(a).toMatchObject({ execStatus: "executed", skipReason: null });
      const r = a.receipt as { test_id: string; adset: string; ad: string; campaign: string; proposal_id: string };
      expect(r.adset).toBeTruthy();
      expect(c.writes.length).toBeGreaterThan(0);
      const [t] = await db()<{ ad_account_meta_id: string; created_by: string; idempotency_key: string }[]>`select ad_account_meta_id, created_by, idempotency_key from discovery_tests where id = ${r.test_id}`;
      expect(t).toEqual({ ad_account_meta_id: acct, created_by: "agent:cycle", idempotency_key: a.idempotencyKey });
      const [adset] = await db()<{ account_meta_id: string; start_time: string }[]>`select account_meta_id, data->>'start_time' as start_time from demo_meta_state where kind = 'adset' and meta_id = ${r.adset}`;
      expect(adset.account_meta_id).toBe(acct);
      expect(new Date(adset.start_time)).toEqual(start);
      // approved by the owner's standing authorization, bound to the batch proposal
      const [auth] = await db()<{ id: string; approved_by: string }[]>`select id, approved_by from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
      const [ap] = await db()<{ decided_by: string; note: string }[]>`select decided_by, note from approvals where proposal_id = ${r.proposal_id}`;
      expect(ap).toEqual({ decided_by: auth.approved_by, note: `Standing authorization ${auth.id}, plan v2, review closed 10:00 PM` });
      // the test's settings are saved in the name of that owner, never of nobody
      const [tmpl] = await db()<{ created_by: string | null }[]>`select l.created_by from launch_templates l join schedule_batches b on b.template_id = l.id where b.id = (select batch_id from discovery_tests where id = ${r.test_id})`;
      expect(tmpl.created_by).toBe(auth.approved_by);
      // a repeat call never launches it again
      const before = c.writes.length;
      await cutoff(at(D, "22:20"), c.factory);
      expect(c.writes.length).toBe(before);
    } finally {
      await db()`update autopilot_settings set account_ids = ${[acct]} where brand_id = ${brand}`;
    }
  });

  it("when the owner who gave the authorization is no longer owner, nothing is approved or written", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    await db()`update brand_memberships set role = 'approver' where brand_id = ${brand} and user_id = ${owner.id}`;
    const [{ started }] = await db()<{ started: Date }[]>`select now() as started`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const rows = await actionsNow();
      expect(rows.map((r) => [r.execStatus, r.skipReason])).toEqual([
        ["skipped", "The owner who gave the standing authorization is no longer the owner"], ["skipped", "The owner who gave the standing authorization is no longer the owner"],
      ]);
      expect(c.writes).toEqual([]);
      const [n] = await db()<{ proposals: number; approvals: number; tests: number }[]>`
        select (select count(*)::int from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle' and created_at > ${started}) as proposals,
          (select count(*)::int from approvals a join proposals p on p.id = a.proposal_id where p.brand_id = ${brand} and p.proposed_by = 'agent:cycle' and a.created_at > ${started}) as approvals,
          (select count(*)::int from discovery_tests where brand_id = ${brand} and created_by = 'agent:cycle' and state <> 'cancelled') as tests`;
      expect(n).toEqual({ proposals: 0, approvals: 0, tests: 0 });
      // the launch path's own approval refuses too, not only the cutoff's check before it
      const [auth] = await db()<{ id: string; approved_by: string }[]>`select id, approved_by from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
      const candidateKey = await launchKey();
      await expect(sys((tx) => testCreative(tx, brand, { candidateKey, dailyMinor: PHP(300), key: "direct:owner-gone", actor: "agent:cycle",
        standing: { authorizationId: auth.id, adAccountId: acct, approvedBy: auth.approved_by, note: "n", ruleRef: "cycle:direct" } })))
        .rejects.toThrow("The owner who gave the standing authorization is no longer the owner");
      expect((await db()<{ n: number }[]>`select count(*)::int as n from discovery_tests where idempotency_key = 'direct:owner-gone'`)[0].n).toBe(0);
    } finally {
      await db()`update brand_memberships set role = 'owner' where brand_id = ${brand} and user_id = ${owner.id}`;
    }
  });

  it("copy the claims check flagged for a person is skipped, and nothing is written", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const [cand] = await db()<{ video_id: string }[]>`select video_id from discovery_candidates where brand_id = ${brand} and asset_id = ${launchAsset}`;
    await db()`update variants set internal_screening = 'needs_review' where video_id = ${cand.video_id}`;
    const [{ started }] = await db()<{ started: Date }[]>`select now() as started`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const a = byMove(await actionsNow(), launch);
      // the planned copy changed state after noon: the re-check before the first dispatch removes the launch, with why
      expect(a.execStatus).toBe("skipped");
      expect(a.reviewStatus).toBe("invalidated");
      expect(a.skipReason).toBe("No longer qualifies: The claims check asked a person to read this copy; the daily cycle does not approve it. The next plan is made at 12:00 PM on 2026-12-13.");
      // only the pause reached Meta
      expect(c.writes).toEqual([`setStatus:${TEST}`]);
      const [n] = await db()<{ tests: number; approved: number }[]>`
        select (select count(*)::int from discovery_tests where brand_id = ${brand} and created_by = 'agent:cycle' and state <> 'cancelled') as tests,
          (select count(*)::int from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle' and action = 'schedule_delivery' and status in ('approved', 'executing', 'executed') and created_at > ${started}) as approved`;
      expect(n).toEqual({ tests: 0, approved: 0 });
    } finally {
      await db()`update variants set internal_screening = 'passed' where video_id = ${cand.video_id}`;
    }
  });

  it("copy that fails the claims check after noon is removed with that reason, and nothing is written for it", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const [cand] = await db()<{ video_id: string }[]>`select video_id from discovery_candidates where brand_id = ${brand} and asset_id = ${launchAsset}`;
    await db()`update variants set internal_screening = 'failed' where video_id = ${cand.video_id}`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const a = byMove(await actionsNow(), launch);
      expect({ exec: a.execStatus, review: a.reviewStatus }).toEqual({ exec: "skipped", review: "invalidated" });
      expect(a.skipReason).toBe("No longer qualifies: The copy no longer passes the claims check. The next plan is made at 12:00 PM on 2026-12-13.");
      expect(c.writes).toEqual([`setStatus:${TEST}`]);
    } finally {
      await db()`update variants set internal_screening = 'passed' where video_id = ${cand.video_id}`;
    }
  });

  it("two candidates of one creative in one plan: only the approved one runs, with its own copy", async () => {
    // a second passed copy variant of the same video and offer, newer than the first: two candidates of one library row
    const [first] = await db()<{ key: string; video_id: string; variant_id: string; offer_id: string }[]>`
      select key, video_id, variant_id, offer_id from discovery_candidates where brand_id = ${brand} and asset_id = ${launchAsset} and status = 'eligible' order by rank desc limit 1`;
    const [second] = await db()<{ id: string; primary_text: string }[]>`
      insert into variants (brand_id, video_id, offer_id, label, primary_text, headline, description, cta_type, language, claim_ids, internal_screening, screening, created_by)
      select brand_id, video_id, offer_id, 'Sibling', 'A different opening line for the same video', headline, description, cta_type, language, claim_ids, 'passed', screening, 'test'
      from variants where id = ${first.variant_id} returning id, primary_text`;
    const [own] = await db()<{ primary_text: string }[]>`select primary_text from variants where id = ${first.variant_id}`;
    const siblingKey = `drive:${first.video_id}:${second.id}:${first.offer_id}`;
    // room for two new tests: the ready winner's slot is not funded today (the next case's beforeEach puts it back)
    await db()`update discovery_tests set state = 'awaiting_attribution' where brand_id = ${brand} and idempotency_key = 'co:ready'`;
    try {
      await sys((tx) => refreshCandidates(tx, brand));
      // the two siblings rank first today (earlier cases' launches moved the ranks of the other creatives)
      await db()`update discovery_candidates set rank = 999 where brand_id = ${brand} and key in (${first.key}, ${siblingKey})`;
      const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
      expect(ev.allowedMoves.map((m) => m.moveId)).toEqual(expect.arrayContaining([launchMoveId(first.key), launchMoveId(siblingKey)]));
      const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER), launchMoveId(first.key), launchMoveId(siblingKey)]);
      await review(byMove(p.actions, launchMoveId(first.key)), "approve");
      await review(byMove(p.actions, launchMoveId(siblingKey)), "disapprove");
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const rows = await actionsNow();
      const a = byMove(rows, launchMoveId(first.key));
      expect(a.execStatus).toBe("executed");
      expect(byMove(rows, launchMoveId(siblingKey)).execStatus).not.toBe("executed");
      const r = a.receipt as { test_id: string; batch_id: string; ad: string };
      const [t] = await db()<{ key: string; offer_id: string }[]>`select c.key, t.offer_id from discovery_tests t join discovery_candidates c on c.id = t.candidate_id where t.id = ${r.test_id}`;
      expect(t).toEqual({ key: first.key, offer_id: first.offer_id });
      const [it] = await db()<{ variant_id: string }[]>`select variant_id from schedule_items where batch_id = ${r.batch_id}`;
      expect(it.variant_id).toBe(first.variant_id);
      // the creative Meta got carries the approved candidate's own copy, never the newer sibling's
      const creatives = await db()<{ message: string }[]>`select data->>'message' as message from demo_meta_state where kind = 'creative' and account_meta_id = ${acct}`;
      expect(creatives.map((x) => x.message)).toContain(own.primary_text);
      expect(creatives.map((x) => x.message)).not.toContain(second.primary_text);
      const [n] = await db()<{ n: number }[]>`select count(*)::int as n from discovery_tests t join discovery_candidates c on c.id = t.candidate_id where c.key = ${siblingKey}`;
      expect(n.n).toBe(0);
    } finally {
      await db()`delete from discovery_candidates where brand_id = ${brand} and key = ${siblingKey}`;
      await db()`update variants set superseded_by = ${first.variant_id} where id = ${second.id}`;
      await sys((tx) => refreshCandidates(tx, brand)); // the ranks as the rules give them
    }
  });
});

describe("one sender, one clock (review fix round 1)", () => {
  it("a cutoff test launch leaves no worker job behind (R17)", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("executed");
    const batch = (a.receipt as { batch_id: string }).batch_id;
    const [jobs] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'launch_batch_execute' and payload->>'batchId' = ${batch}`;
    expect(jobs.n).toBe(0);
    const before = c.writes.length;
    await drain(c.factory, 20, ["launch_batch_execute"]);
    expect(c.writes.length).toBe(before);
  });

  it("a deferred cycle test is sent by nothing else, and is withdrawn when its plan expires", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    // Meta's write lane is busy when the test is about to be created: the launch waits
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("deferred");
    const [t] = await db()<{ id: string; batch_id: string }[]>`select id, batch_id from discovery_tests where brand_id = ${brand} and idempotency_key = ${a.idempotencyKey}`;
    const [jobs] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'launch_batch_execute' and payload->>'batchId' = ${t.batch_id}`;
    expect(jobs.n).toBe(0);
    const c = countingFactory();
    await setNow(at(D, "22:05"));
    await drain(c.factory, 20, ["launch_batch_execute"]);
    expect(c.writes).toEqual([]);
    // midnight passes without another cutoff call: the plan expires, and the test, its batch and its approval are withdrawn
    await setNow(at(NEXT, "00:05"));
    expect(await sys((tx) => expireStalePlans(tx, brand, at(NEXT, "00:05")))).toBe(1);
    const [row] = await db()<{ exec_status: string; skip_reason: string }[]>`select exec_status, skip_reason from plan_actions where id = ${a.id}`;
    expect(row).toEqual({ exec_status: "expired", skip_reason: "Not run by 11:59 PM" });
    const [after] = await db()<{ state: string; batch: string; proposal: string }[]>`
      select t.state, b.status as batch, p.status as proposal from discovery_tests t join schedule_batches b on b.id = t.batch_id join proposals p on p.id = b.proposal_id where t.id = ${t.id}`;
    expect(after).toEqual({ state: "cancelled", batch: "cancelled", proposal: "cancelled" });
    await drain(c.factory, 20, ["launch_batch_execute"]);
    expect(c.writes).toEqual([]);
  });

  it("each claim reads the clock again: past 11:59 PM the rest expire, with no write", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    let moved = false;
    // the first change is read back from Meta just as the clock passes midnight
    const h = hookFactory(async (prop, _args, writes) => {
      if (prop === "getObject" && writes.length === 1 && !moved) {
        moved = true;
        await setNow(at(NEXT, "00:00"));
      }
    });
    await setNow(at(D, "23:58"));
    await runApprovedNow(brand, owner, at(D, "23:58"), h.factory);
    expect(moved).toBe(true);
    expect(h.writes).toHaveLength(1);
    const rows = await actionsNow();
    expect(rows.filter((r) => r.execStatus === "executed")).toHaveLength(1);
    expect(rows.filter((r) => r.execStatus !== "executed").map((r) => [r.execStatus, r.skipReason, r.proposalId])).toEqual([["expired", "Not run by 11:59 PM", null]]);
  });

  it("a stop right after the proposal was made cancels that proposal too", async () => {
    await published([moveOf("pause", TEST)]);
    // the stop lands while the cutoff records its proposal (after the last check before it)
    await db().unsafe(`create or replace function test_stop_on_cycle_proposal() returns trigger language plpgsql as $$
      begin update automation_controls set automation_stopped = true, reason = 'Owner pressed stop' where brand_id = new.brand_id; return new; end $$`);
    await db().unsafe(`create trigger test_stop_on_cycle_proposal after insert on proposals for each row when (new.proposed_by = 'agent:cycle') execute function test_stop_on_cycle_proposal()`);
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const [a] = await actionsNow();
      expect(a).toMatchObject({ execStatus: "cancelled", skipReason: "Automation stopped" });
      expect(a.proposalId).toBeTruthy();
      const [p] = await db()<{ status: string; status_reason: string }[]>`select status, status_reason from proposals where id = ${a.proposalId}`;
      expect(p).toEqual({ status: "cancelled", status_reason: "Automation stopped" });
      expect(c.writes).toEqual([]);
    } finally {
      await db().unsafe(`drop trigger if exists test_stop_on_cycle_proposal on proposals`);
      await db().unsafe(`drop function if exists test_stop_on_cycle_proposal()`);
      await sys((tx) => resumeAutomation(tx, brand, owner.id));
    }
  });

  it("an action left dispatched by a crash is settled from its proposal, or marked unconfirmed, and never sent again", async () => {
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    // the first run sends TEST; Meta asks it to wait on LOSER
    await cutoff(TEN, busyOn(LOSER).factory);
    const sent = byMove(await actionsNow(), moveOf("pause", TEST));
    expect(sent.execStatus).toBe("executed");
    expect(byMove(await actionsNow(), moveOf("pause", LOSER)).execStatus).toBe("deferred");
    // the Mac died mid-send: both rows were claimed at 10 PM and never settled
    await db()`update plan_actions set exec_status = 'dispatched', dispatched_at = ${TEN}, proposal_id = null, receipt = null, skip_reason = null where plan_id = ${p.id}`;
    const c = countingFactory();
    await cutoff(at(D, "22:05"), c.factory);
    // five minutes on, they may still be on their way: left alone
    expect((await actionsNow()).map((r) => r.execStatus)).toEqual(["dispatched", "dispatched"]);
    await cutoff(at(D, "22:20"), c.factory);
    const rows = await actionsNow();
    const loser = byMove(rows, moveOf("pause", LOSER));
    expect(byMove(rows, moveOf("pause", TEST))).toMatchObject({ execStatus: "executed", proposalId: sent.proposalId });
    expect(byMove(rows, moveOf("pause", TEST)).receipt).toMatchObject({ proposal_id: sent.proposalId, outcome: "executed" });
    expect(loser.execStatus).toBe("ambiguous");
    expect(c.writes).toEqual([]);
    const [alert] = await db()<{ title: string }[]>`select title from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_unconfirmed:${loser.id}`}`;
    expect(alert.title).toBe("A planned change may or may not have reached Meta; check it");
  });

  it("an object changed on Meta after the plan was made is skipped even when the mirror already caught up", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    await cutoff(TEN, busyOn(LOSER).factory);
    expect(byMove(await actionsNow(), moveOf("pause", LOSER)).execStatus).toBe("deferred");
    // someone renames it in Ads Manager and a sync picks that up before the cutoff resumes (no re-check runs on a resumed plan)
    await DemoAdapter.humanEdit(db(), LOSER, { name: "Renamed by hand" });
    await syncStructure(brand, acct);
    await db()`update meta_objects set manual_override_until = null where meta_id = ${LOSER}`; // the plan's own check, not the override guard
    const c = countingFactory();
    await cutoff(at(D, "22:20"), c.factory);
    expect(byMove(await actionsNow(), moveOf("pause", LOSER))).toMatchObject({ execStatus: "skipped", skipReason: "Changed on Meta since the plan was made" });
    expect(c.writes).toEqual([]);
  });

  it("the standing approval refuses a batch in another account, or after the authorization ended", async () => {
    const auth = await standingAuth();
    const standing = { authorizationId: auth.id, adAccountId: acct, approvedBy: auth.approved_by, note: "n", ruleRef: "cycle:direct" };
    await setNow(TEN);
    const ROLLBACK = "rolled back on purpose";
    const candidateKey = await launchKey();
    await expect(sys(async (tx) => {
      await tx`update meta_objects set status = 'PAUSED' where meta_id = ${TEST}`; // room for one more test
      const { test } = await testCreative(tx, brand, { candidateKey, dailyMinor: PHP(300), key: "direct:standing-checks", actor: "agent:cycle", standing, startAt: at(D, "22:30"), endAt: at("2026-12-17", "22:30") });
      // the batch goes back to waiting for approval, as before the cycle approved it
      const [b] = await tx<{ proposal_id: string }[]>`select proposal_id from schedule_batches where id = ${test.batch_id}`;
      await tx`update proposals set status = 'cancelled' where id = ${b.proposal_id}`;
      await tx`update schedule_batches set status = 'awaiting_approval', proposal_id = null where id = ${test.batch_id}`;
      await tx`update schedule_items set status = 'review_pending', proposal_id = null where batch_id = ${test.batch_id}`;
      const v = (await getFolderBatch(tx, test.batch_id!)).version;
      await expect(approveStandingBatch(tx, brand, test.batch_id!, v, { ...standing, adAccountId: "act_demo_us" })).rejects.toThrow("This test is not in the account the standing authorization covers");
      await expect(approveStandingBatch(tx, brand, test.batch_id!, v, { ...standing, authorizationId: crypto.randomUUID() })).rejects.toThrow("This account's standing authorization changed or ended");
      throw new Error(ROLLBACK);
    })).rejects.toThrow(ROLLBACK);
  });

  it("a decision record that fails after a change ran raises an alert instead of vanishing", async () => {
    await published([moveOf("pause", TEST)]);
    await db().unsafe(`create or replace function test_fail_cycle_decision() returns trigger language plpgsql as $$ begin raise exception 'decision log is down'; end $$`);
    await db().unsafe(`create trigger test_fail_cycle_decision before insert on autopilot_decisions for each row when (new.key like 'cycle:%') execute function test_fail_cycle_decision()`);
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const [a] = await actionsNow();
      expect(a.execStatus).toBe("executed");
      expect(c.writes).toEqual([`setStatus:${TEST}`]);
      const [alert] = await db()<{ title: string; body: string }[]>`select title, body from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_decision:${a.id}`}`;
      expect(alert.title).toBe("A planned change ran, but its decision record was not saved");
      expect(alert.body).toContain("decision log is down");
    } finally {
      await db().unsafe(`drop trigger if exists test_fail_cycle_decision on autopilot_decisions`);
      await db().unsafe(`drop function if exists test_fail_cycle_decision()`);
    }
  });
});

describe("fix wave (R31)", () => {
  it("C1: Meta stops answering after a test was switched on: unconfirmed, alerted, never withdrawn, money kept counted", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    let activated = false;
    // the ads, ad set and campaign are switched on, then Meta stops answering when the ad set is read back
    const h = hookFactory((prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE") activated = true;
      if (prop === "getObject" && args[0] === "adset" && activated) throw new MetaApiError("transient", "Meta is temporarily unavailable");
    });
    let created: string[] = [];
    try {
      await cutoff(TEN, h.factory);
      expect(activated).toBe(true);
      const a = byMove(await actionsNow(), launch);
      const [t] = await db()<{ id: string; state: string; batch_id: string; launch_id: string; batch_status: string; proposal_id: string }[]>`
        select t.id, t.state, t.batch_id, b.launch_id, b.status as batch_status, b.proposal_id from discovery_tests t join schedule_batches b on b.id = t.batch_id
        where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
      created = (await db()<{ meta_id: string }[]>`select meta_id from launch_steps where launch_id = ${t.launch_id} and meta_id is not null and (step_key in ('campaign','adset') or step_key like 'adset:%' or step_key like 'ad:%')`).map((r) => r.meta_id);
      expect(created.length).toBeGreaterThanOrEqual(3);
      // never "deferred": a later call must not send it, and expiry must not withdraw it
      expect(a.execStatus).toBe("ambiguous");
      for (const id of created) expect(a.skipReason).toContain(id);
      const [alert] = await db()<{ kind: string; title: string; body: string }[]>`select kind, title, body from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_unconfirmed:${a.id}`}`;
      expect(alert).toMatchObject({ kind: "cycle_unconfirmed", title: "A planned change may or may not have reached Meta; check it" });
      for (const id of created) expect(alert.body).toContain(id);
      // the objects exist on Meta (switched on): their money stays counted
      const [res] = await db()<{ status: string }[]>`select status from budget_reservations where proposal_id = ${t.proposal_id}`;
      expect(res?.status).toBe("held");
      // a later call never sends it again
      const writes = h.writes.length;
      await cutoff(at(D, "22:30"), h.factory);
      expect(h.writes.length).toBe(writes);
      // midnight: nothing withdraws the test, its batch or its approval
      await setNow(at(NEXT, "00:05"));
      await sys((tx) => expireStalePlans(tx, brand, at(NEXT, "00:05")));
      const [after] = await db()<{ state: string; batch: string; proposal: string; reservation: string }[]>`
        select t.state, b.status as batch, p.status as proposal, (select status from budget_reservations where proposal_id = p.id) as reservation
        from discovery_tests t join schedule_batches b on b.id = t.batch_id join proposals p on p.id = b.proposal_id where t.id = ${t.id}`;
      expect(after.state).toBe("unknown");
      expect(after.batch).not.toBe("cancelled");
      expect(after.proposal).not.toBe("cancelled");
      expect(after.reservation).toBe("held");
      // and withdrawing it directly (any other path) refuses too, and tells the owner
      await db()`delete from alerts where dedupe_key = ${`cycle_unconfirmed:${a.id}`}`;
      await sys((tx) => withdrawAction(tx, { id: a.id, brand_id: brand, kind: "launch_test", idempotency_key: a.idempotencyKey, proposal_id: t.proposal_id }, "Not run by 11:59 PM"));
      const [still] = await db()<{ state: string }[]>`select state from discovery_tests where id = ${t.id}`;
      expect(still.state).toBe("unknown");
      const [again] = await db()<{ body: string }[]>`select body from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_unconfirmed:${a.id}`}`;
      expect(again.body).toContain(created[0]);
    } finally {
      // what this case left on the simulated Meta must not count against the next case
      await db()`update demo_meta_state set data = data || '{"status":"ARCHIVED"}'::jsonb where meta_id = any(${created})`;
      await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where meta_id = any(${created})`;
    }
  });

  it("a PENDING launch deferred mid-dispatch is left alone by a late 18:00-slot refresh, and the next call in time sends it", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]); // never reviewed: the launch stays pending at its noon start (10:30 PM)
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory);
    const a = byMove(await actionsNow(), launch);
    expect({ review: a.reviewStatus, exec: a.execStatus }).toEqual({ review: "pending", exec: "deferred" });
    await setNow(at(D, "22:10"));
    const r = await refreshData(brand, at(D, "22:10"), { caller: "test", factory: countingFactory().factory });
    expect(r.flagged).toEqual([]);
    const mid = byMove(await actionsNow(), launch);
    expect({ review: mid.reviewStatus, exec: mid.execStatus }).toEqual({ review: "pending", exec: "deferred" });
    const [t] = await db()<{ state: string }[]>`select state from discovery_tests where brand_id = ${brand} and idempotency_key = ${a.idempotencyKey}`;
    expect(t.state).not.toBe("cancelled");
    // 10:14 PM is still more than 15 minutes before 10:30 PM: Meta answers again and the pending launch is sent
    await cutoff(at(D, "22:14"), countingFactory().factory);
    const done = byMove(await actionsNow(), launch);
    expect({ review: done.reviewStatus, exec: done.execStatus }).toEqual({ review: "pending", exec: "executed" });
  });

  it("a launch deferred mid-dispatch survives an 18:00-slot refresh after 10 PM and the next cutoff call", async () => {
    const launch = await launchMove();
    const p = await published([moveOf("pause", TEST), launch]);
    // the owner starts it at 11:00 PM, so the 10:15 PM call is still more than 15 minutes before its start
    const start = at(D, "23:00");
    const v2 = await sys((tx) => editAction(tx, brand, owner, byMove(p.actions, launch).id, { startAt: start }, at(D, "20:30")));
    await review(byMove((await plans()).find((x) => x.id === v2.id)!.actions, launch), "approve");
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("deferred");
    const [own] = await db()<{ status: string }[]>`
      select c.status from discovery_tests t join discovery_candidates c on c.id = t.candidate_id where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
    expect(own.status).toBe("testing");
    // its candidate is now "testing" through this action's own test; the late refresh (still the 18:00 slot) must leave the
    // executing plan alone. Both calls stay more than 15 minutes before the test's reviewed start (11:00 PM), so it can still be sent.
    await setNow(at(D, "22:10"));
    const r = await refreshData(brand, at(D, "22:10"), { caller: "test", factory: countingFactory().factory });
    expect(r.flagged).toEqual([]);
    const mid = byMove(await actionsNow(), launch);
    expect({ review: mid.reviewStatus, exec: mid.execStatus }).toEqual({ review: "approved", exec: "deferred" });
    const testState = async () => (await db()<{ state: string }[]>`select state from discovery_tests where brand_id = ${brand} and idempotency_key = ${a.idempotencyKey}`)[0].state;
    expect(await testState()).not.toBe("cancelled");
    // Meta answers again: the next call sends it
    await cutoff(at(D, "22:15"), countingFactory().factory);
    const done = byMove(await actionsNow(), launch);
    expect({ review: done.reviewStatus, exec: done.execStatus }).toEqual({ review: "approved", exec: "executed" });
    expect(await testState()).not.toBe("cancelled");
    // the reviewed start was never re-dated by the retry; the ad set ends 5 days after it
    const [adset] = await db()<{ s: string; e: string }[]>`select data->>'start_time' as s, data->>'end_time' as e from demo_meta_state where kind = 'adset' and meta_id = ${(done.receipt as { adset: string }).adset}`;
    expect([new Date(adset.s), new Date(adset.e)]).toEqual([start, new Date(start.getTime() + 5 * 86_400_000)]);
  });

  it("a deferred launch whose reviewed start is under 15 minutes away at the retry is skipped, never re-dated, and its prepared test withdrawn", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("deferred");
    // 10:20 PM: the reviewed 10:30 PM start is 10 minutes away
    const c = countingFactory();
    await cutoff(at(D, "22:20"), c.factory);
    expect(byMove(await actionsNow(), launch)).toMatchObject({ execStatus: "skipped", skipReason: "Its start time passed before it could be sent", startAt: at(D, "22:30") });
    expect(c.writes).toEqual([]);
    const [t] = await db()<{ state: string; batch: string; cand: string }[]>`select t.state, b.status as batch, c.status as cand from discovery_tests t
      join schedule_batches b on b.id = t.batch_id join discovery_candidates c on c.id = t.candidate_id where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
    expect(t).toEqual({ state: "cancelled", batch: "cancelled", cand: "eligible" }); // the next plan can offer it again
  });

  it("copy flagged for a person between a deferred attempt and its retry: nothing launches, the claims reason is given, the prepared test is withdrawn", async () => {
    const launch = await launchMove();
    const p = await published([moveOf("pause", TEST), launch]);
    const v2 = await sys((tx) => editAction(tx, brand, owner, byMove(p.actions, launch).id, { startAt: at(D, "23:00") }, at(D, "20:30")));
    await review(byMove((await plans()).find((x) => x.id === v2.id)!.actions, launch), "approve");
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory); // the pre-dispatch re-check passed; the launch waits for Meta
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("deferred");
    // the planned candidate's own copy variant
    const [own] = await db()<{ variant_id: string }[]>`select variant_id from discovery_candidates where brand_id = ${brand} and key = ${a.candidateKey}`;
    await db()`update variants set internal_screening = 'needs_review' where id = ${own.variant_id}`;
    try {
      const c = countingFactory();
      await cutoff(at(D, "22:15"), c.factory);
      expect(byMove(await actionsNow(), launch)).toMatchObject({ execStatus: "skipped", skipReason: "The claims check asked a person to read this copy; the daily cycle does not approve it" });
      expect(c.writes).toEqual([]);
      const [t] = await db()<{ state: string; batch: string }[]>`select t.state, b.status as batch from discovery_tests t join schedule_batches b on b.id = t.batch_id
        where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
      expect(t).toEqual({ state: "cancelled", batch: "cancelled" });
    } finally {
      await db()`update variants set internal_screening = 'passed' where id = ${own.variant_id}`;
    }
  });

  it("an ad set whose end on Meta differs from the approved one is never switched on", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const activated: string[] = [];
    // Meta keeps a different end time than the one sent (an hour later)
    const h = hookFactory((prop, args) => {
      if (prop === "createAdSet") {
        const spec = args[1] as { endTime?: string };
        if (spec.endTime) spec.endTime = new Date(Date.parse(spec.endTime) + 3_600_000).toISOString();
      }
      if (prop === "setStatus" && args[2] === "ACTIVE") activated.push(String(args[1]));
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), launch);
    expect(activated).toEqual([]);
    // the launch fails saying why; nothing can spend, so its money is not held
    expect(a.execStatus).toBe("failed");
    expect(a.skipReason).toMatch(/^Read-back before switching on did not match: the end time of ad set \S+ on Meta differs from the approved one\. Nothing was switched on\./);
    const proposal = (a.receipt as { proposal_id: string }).proposal_id;
    expect((await db()`select count(*)::int as n from budget_reservations where proposal_id = ${proposal} and status = 'held'`)[0].n).toBe(0);
  });

  /** The structure sync after a launch: no hold on the launch's objects and no manual-edit alert for them. */
  async function noOutsideEdit(objects: string[]) {
    await setNow(at(NEXT, "00:05"));
    await syncStructure(brand, acct);
    const held = await db()<{ meta_id: string }[]>`select meta_id from meta_objects where meta_id = any(${objects}) and manual_override_until is not null`;
    expect(held).toEqual([]);
    const alerts = await db()<{ title: string }[]>`select title from alerts where brand_id = ${brand} and kind = 'manual_override' and dedupe_key = any(${objects.map((o) => `manual:${o}`)})`;
    expect(alerts).toEqual([]);
  }

  it("C1 (I-1): a test the 10 PM run launches is its own write at the next structure sync, and Home's last change is Ads Pilot's", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    await cutoff(TEN);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("executed");
    const r = a.receipt as { campaign: string; adset: string; ad: string };
    const objects = [r.campaign, r.adset, r.ad];
    expect(objects.every(Boolean)).toBe(true);
    await noOutsideEdit(objects);
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, { from: D, to: D }, at(NEXT, "00:10")));
    expect(lastChangeText(n.lastChange)).toMatch(/^New test at PHP [\d,.]+\/day by Ads Pilot, Dec 12$/);
  });

  it("C1 (I-1): a launch whose switch-on fails part-way and is paused back is its own write at the next structure sync", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const switchedOn: string[] = [];
    // the ad's read-back after the switch-on is refused: the ad, ad set and campaign already switched on are paused back
    const h = hookFactory((prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE") switchedOn.push(String(args[1]));
      if (switchedOn.length && prop === "getObject" && args[0] === "ad") throw new MetaApiError("invalid", "Meta refused to read the ad");
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("failed");
    const objects = [...new Set(switchedOn)];
    expect(objects.length).toBe(3); // the ad, its ad set and the campaign
    for (const o of objects) {
      const [st] = await db()<{ status: string }[]>`select data->>'status' as status from demo_meta_state where meta_id = ${o}`;
      expect(st.status).toBe("PAUSED");
    }
    await noOutsideEdit(objects);
  });

  /** The launch's batch, proposal, money and test after the run. */
  const launchState = async (idempotencyKey: string) => (await db()<{ state: string; batch: string; proposal: string; reservation: string }[]>`
    select t.state, b.status as batch, p.status as proposal, (select status from budget_reservations where proposal_id = p.id) as reservation
    from discovery_tests t join schedule_batches b on b.id = t.batch_id join proposals p on p.id = b.proposal_id
    where t.brand_id = ${brand} and t.idempotency_key = ${idempotencyKey}`)[0];
  const stored = async (metaId: string) => (await db()<{ status: string }[]>`select status from meta_objects where meta_id = ${metaId}`)[0]?.status;
  const onMeta = async (metaId: string) => (await db()<{ status: string }[]>`select data->>'status' as status from demo_meta_state where meta_id = ${metaId}`)[0].status;
  /** Meta's hourly call budget runs out at the first call `exhaustsAt` picks: that call and every one after it are refused. */
  const budgetRunsOut = (exhaustsAt: (prop: string, args: unknown[]) => boolean, also?: (prop: string, args: unknown[]) => void) => {
    let out = false;
    const seen: string[] = [];
    const h = hookFactory((prop, args) => {
      also?.(prop, args);
      if (!out && exhaustsAt(prop, args)) out = true;
      if (out) {
        seen.push(`${prop}:${String(args[0])}:${String(args[1])}:${String(args[2] ?? "")}`);
        throw new LaneDeferred(`meta:${acct}`, Date.now() + 3_600_000, "hourly call budget for this Meta connection used");
      }
    });
    return { ...h, refused: seen };
  };

  it("U2 (M-1): the campaign's read-back never costs a launch its outcome; with the budget gone at that read only its stored state is missing", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    let switched = false;
    const h = budgetRunsOut((prop, args) => switched && prop === "getObject" && args[0] === "campaign", (prop, args) => {
      if (prop === "setStatus" && args[0] === "campaign" && args[2] === "ACTIVE") switched = true;
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), launch);
    // the outcome is the one before the campaign read-back existed: the launch succeeds, its money is committed
    expect(a.execStatus).toBe("executed");
    expect(a.receipt).toMatchObject({ campaign: expect.any(String), adset: expect.any(String), ad: expect.any(String) });
    expect(await launchState(a.idempotencyKey!)).toEqual({ state: "scheduled", batch: "scheduled", proposal: "executed", reservation: "committed" });
    // the campaign read-back was the only refused call of the launch, so its ad set and ad read-backs ran first
    expect(h.refused[0]).toMatch(/^getObject:campaign:/);
    const r = a.receipt as { campaign: string; adset: string; ad: string };
    expect(await onMeta(r.campaign)).toBe("ACTIVE");
    expect(await stored(r.adset)).toBe("ACTIVE");
    expect(await stored(r.ad)).toBe("ACTIVE");
    // only the campaign's stored state is missing: it is still the paused state stored when it was created
    expect(await stored(r.campaign)).toBe("PAUSED");
  });

  it("U2 (M-1): a pause-back sends every pause before any read-back; with the budget gone at the first read everything is still paused back", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const switchedOn: string[] = [];
    let pausing = false;
    // the ad's read-back after the switch-on is refused, so everything switched on is paused back; the budget runs out at
    // the first read after a pause
    const h = budgetRunsOut((prop) => pausing && prop === "getObject", (prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE") switchedOn.push(String(args[1]));
      if (prop === "setStatus" && args[2] === "PAUSED" && switchedOn.length) pausing = true;
      if (switchedOn.length && !pausing && prop === "getObject" && args[0] === "ad") throw new MetaApiError("invalid", "Meta refused to read the ad");
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), launch);
    const objects = [...new Set(switchedOn)];
    expect(objects.length).toBe(3); // the ad, its ad set and the campaign
    // every pause was sent and took: the outcome is a full pause-back, as before the read-backs existed
    for (const o of objects) expect(await onMeta(o)).toBe("PAUSED");
    expect(h.writes.filter((w) => objects.some((o) => w === `setStatus:${o}`)).length).toBe(6); // three on, three off
    expect(h.refused.every((c) => c.startsWith("getObject:"))).toBe(true);
    expect(a.execStatus).toBe("failed");
    const st = await launchState(a.idempotencyKey!);
    expect(st.reservation).toBe("released");
    expect(st.state).toBe("failed");
    // only the stored paused state is missing: each object's read-back after the pauses was refused, so the ad set keeps the
    // ACTIVE state its switch-on read-back stored
    expect(h.refused.length).toBe(3);
    for (const o of objects) expect(h.refused.some((c) => c.includes(`:${o}:`))).toBe(true);
    const adset = (await db()<{ meta_id: string }[]>`select meta_id from meta_objects where meta_id = any(${objects}) and level = 'adset'`)[0].meta_id;
    expect(await stored(adset)).toBe("ACTIVE");
  });

  it("V1 (m-1): a pause-back whose campaign pause is refused stores the campaign as read back, so the next sync raises no false manual edit", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const switchedOn: string[] = [];
    // the ad's read-back after the switch-on is refused, so everything is paused back; Meta refuses the campaign's pause
    const h = hookFactory((prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE") switchedOn.push(String(args[1]));
      if (switchedOn.length && prop === "getObject" && args[0] === "ad") throw new MetaApiError("invalid", "Meta refused to read the ad");
      if (prop === "setStatus" && args[0] === "campaign" && args[2] === "PAUSED") throw new MetaApiError("invalid", "Meta refused to pause the campaign");
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), launch);
    const campaign = switchedOn[switchedOn.length - 1]; // ads first, then the ad set, then the campaign
    expect(switchedOn.length).toBe(3);
    // the outcome, money and receipt are those of a failed pause-back, unchanged: "may be live", money held, test unknown
    expect(a.execStatus).toBe("ambiguous");
    expect(a.skipReason).toBe(`This test was switched on, did not read back as approved, and pausing it again failed for campaign ${campaign}; it may be live and will not be sent again. Check it in Ads Manager.`);
    expect(a.receipt).toMatchObject({ outcome: "ambiguous", item_status: "failed", campaign: null, adset: null, ad: null,
      detail: `Switching on failed: Meta refused to read the ad. Pausing it again failed for campaign ${campaign}, which may still be on: check Ads Manager now.` });
    expect(await launchState(a.idempotencyKey!)).toEqual({ state: "unknown", batch: "failed", proposal: "failed", reservation: "held" });
    expect(await onMeta(campaign)).toBe("ACTIVE");
    // stored as Meta reads it back: ACTIVE, as our own write
    expect(await stored(campaign)).toBe("ACTIVE");
    await noOutsideEdit([campaign]);
  });

  it("C1: a wait before anything reached Meta is still only deferred", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("deferred");
    const [n] = await db()<{ n: number }[]>`select count(*)::int as n from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_unconfirmed:${a.id}`}`;
    expect(n.n).toBe(0);
  });
  it("I3: a person can neither edit nor approve a test the daily cycle prepared", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(TEN, lane.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("deferred");
    const [b] = await db()<{ id: string; version: number; status: string; proposal_id: string; template_id: string }[]>`
      select b.id, b.version, b.status, b.proposal_id, b.template_id from discovery_tests t join schedule_batches b on b.id = t.batch_id where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
    const [item] = await db()<{ id: string }[]>`select id from schedule_items where batch_id = ${b.id} limit 1`;
    const person = { id: owner.id, role: "owner" };
    const LOCKED = "This test belongs to tonight's plan; review it on the Autopilot page";
    await expect(sys((tx) => approveFolderBatch(tx, brand, b.id, b.version, person))).rejects.toThrow(LOCKED);
    await expect(sys((tx) => setExcluded(tx, brand, item.id, true, owner.id))).rejects.toThrow(LOCKED);
    await expect(sys((tx) => saveItemCopy(tx, brand, item.id, { primaryText: "Changed by hand", headline: "Changed", ctaType: "LEARN_MORE" }, owner.id))).rejects.toThrow(LOCKED);
    await expect(sys((tx) => chooseCover(tx, brand, item.id, { ms: 0 }, owner.id))).rejects.toThrow(LOCKED);
    await expect(sys((tx) => redraftCopy(tx, brand, item.id, owner.id))).rejects.toThrow(LOCKED);
    const [tmpl] = await db()<{ ad_account_meta_id: string; page_meta_id: string }[]>`select ad_account_meta_id, page_meta_id from launch_templates where id = ${b.template_id}`;
    await expect(sys((tx) => saveFolderSettings(tx, brand, b.id, { adAccountId: tmpl.ad_account_meta_id, pageId: tmpl.page_meta_id } as never, owner.id))).rejects.toThrow(LOCKED);
    // nothing about the batch moved
    const [same] = await db()<{ version: number; status: string; proposal_id: string }[]>`select version, status, proposal_id from schedule_batches where id = ${b.id}`;
    expect(same).toEqual({ version: b.version, status: b.status, proposal_id: b.proposal_id });
  });
});

describe("account and scope (finish-core)", () => {
  it("a cycle test launches in the account's currency even when the brand setting names another currency, and another account's tests do not block it", async () => {
    const [grant] = await db()<{ brand_id: string; verification_status: string }[]>`select brand_id, verification_status from asset_grants where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
    const ash = await secondAccount(brand);
    await db()`update autopilot_settings set currency = 'USD' where brand_id = ${brand}`;
    await cycleSeed(brand, acct, ids, at(D, "11:30")).discoveryTest({ adset: "as_ash_1", campaign: "c_ash_1", state: "testing", daily: PHP(900), startedAt: at("2026-12-10", "10:00"), key: "co:ash", account: ash });
    try {
      const launch = await launchMove();
      await published([moveOf("pause", TEST), launch]);
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      expect(byMove(await actionsNow(), launch)).toMatchObject({ execStatus: "executed", skipReason: null });
      expect(c.writes.length).toBeGreaterThan(0);
      const written = c.writes.map((w) => w.slice(w.indexOf(":") + 1));
      const owners = new Map((await db()<{ meta_id: string; account_meta_id: string }[]>`select meta_id, account_meta_id from demo_meta_state where meta_id = any(${written})`).map((r) => [r.meta_id, r.account_meta_id]));
      for (const id of written) expect(id === acct || owners.get(id) === acct, `${id} is an object of ${acct}`).toBe(true);
    } finally {
      await db()`delete from discovery_tests where brand_id = ${brand} and idempotency_key = 'co:ash'`;
      await db()`update autopilot_settings set currency = 'PHP' where brand_id = ${brand}`;
      await db()`update asset_grants set brand_id = ${grant.brand_id}, verification_status = ${grant.verification_status} where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
    }
  });

  it("an ad set whose campaign is monitor-only is not offered at noon and not written at 10 PM", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]); // the pause funds the increase
    await db()`update meta_objects set management = 'monitor_only' where meta_id = 'demo_co_c_ready'`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).skipReason).toContain("Its campaign is monitor-only; opt the campaign into management first");
      expect(c.writes).toEqual(["setStatus:demo_co_lose"]); // only the pause
      const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
      expect(ev.allowedMoves.some((m) => m.metaId === READY)).toBe(false);
      expect(ev.holds.some((h) => h.reason.endsWith("is not managed by Ads Pilot, so it is left alone."))).toBe(true);
    } finally {
      await db()`update meta_objects set management = 'managed' where meta_id = 'demo_co_c_ready'`;
    }
  });

  it("a revoked authorization means nothing is written", async () => {
    await published([moveOf("pause", TEST), moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const [{ id }] = await db()<{ id: string }[]>`select id from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    await db()`update cycle_authorizations set revoked_at = ${at(D, "21:00")} where brand_id = ${brand} and revoked_at is null`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      for (const a of await actionsNow()) expect(a).toMatchObject({ execStatus: "skipped", skipReason: "This account has no standing authorization" });
      expect(c.writes).toEqual([]);
    } finally {
      await db()`update cycle_authorizations set revoked_at = null where id = ${id}`;
    }
  });

  it("the cutoff refuses an increase that would break the cash ceiling, and writes nothing for it", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]); // the pause funds the increase
    // after publication the owner's total limit is set to one centavo on the same policy version (so the plan's limits still match)
    const [{ id: version }] = await db()<{ id: string }[]>`select policy_version_id as id from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    await db()`update policy_versions set lifetime_envelope_minor = 1 where id = ${version}`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const rows = await actionsNow();
      expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
      // revalidation before the first dispatch re-derives the plan: the ceiling no longer has room, so the increase is removed (decision 7)
      expect(byMove(rows, moveOf("budget_increase", READY)).skipReason).toMatch(/^No longer qualifies: Cash ceiling:/);
      expect(c.writes).not.toContain(`setDailyBudget:${READY}`);
    } finally {
      await db()`update policy_versions set lifetime_envelope_minor = null where id = ${version}`;
    }
  });
});

describe("audit reproductions (finish-core step 1)", () => {
  describe("a launch from an existing Page post", () => {
    const POST = "demo_page_rd_555";
    let LAUNCH_POST: string; // set once the brand exists
    let postAsset: string;
    beforeEach(async (ctx) => {
      LAUNCH_POST = launchMoveId(`post:${POST}:${ids.offers.masterclass}`);
      // the first case's post is gone on Meta (the library still lists it, as a sync before the deletion left it)
      const unavailable = ctx.task.name.includes("Meta no longer returns");
      postAsset = await cycleSeed(brand, acct, ids, at(D, "11:30")).postCandidate("Post only", 99, POST, { unavailable });
      // the finished test is already off (the next case's resetMeta turns it back on), so the account has room for a new test without a pause in the plan
      await db()`update demo_meta_state set data = data || '{"status":"PAUSED"}'::jsonb where meta_id = ${TEST}`;
      await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED' where meta_id = ${TEST}`;
    });
    const dropPost = async () => {
      await db()`delete from discovery_candidates where brand_id = ${brand} and post_id = ${POST}`;
      await db()`delete from library_assets where id = ${postAsset}`;
    };

    it("a post Meta no longer returns is skipped at the cutoff and writes nothing", async () => {
      try {
        await published([LAUNCH_POST]);
        const c = countingFactory();
        await cutoff(TEN, c.factory);
        const a = byMove(await actionsNow(), LAUNCH_POST);
        expect(a.execStatus).toBe("skipped");
        expect(a.skipReason).toBe("The post is no longer available");
        expect(c.writes).toEqual([]);
      } finally { await dropPost(); }
    });

    it("a post-only launch move reaches the launch with its asset", async () => {
      try {
        await published([LAUNCH_POST]);
        const c = countingFactory();
        await cutoff(TEN, c.factory);
        const a = byMove(await actionsNow(), LAUNCH_POST);
        expect(a.execStatus).toBe("executed");
        const r = a.receipt as { test_id: string; ad: string };
        const [t] = await db()`select source, source_ref from discovery_tests where id = ${r.test_id}`;
        expect(t).toEqual({ source: "post", source_ref: POST });
        expect(c.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(1);
        expect(c.writes.some((w) => w.startsWith("uploadVideo:") || w.startsWith("uploadImage:"))).toBe(false);
      } finally { await dropPost(); }
    });
  });

  it("a launched test is linked to its Meta ids and leaves launching", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    await cutoff(TEN, countingFactory().factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("executed");
    const r = a.receipt as { test_id: string; adset: string };
    expect(r.adset).toBeTruthy();
    await setNow(at(NEXT, "06:00"));
    await refreshData(brand, at(NEXT, "06:00"), { caller: "test", factory: countingFactory().factory });
    const [t] = await db()<{ adset_meta_id: string | null; state: string }[]>`select adset_meta_id, state from discovery_tests where id = ${r.test_id}`;
    expect(t).toMatchObject({ adset_meta_id: r.adset, state: expect.stringMatching(/^(scheduled|testing)$/) });
  });

  it("an unchanged ad set with worse purchases since noon is not raised at 22:00", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    // after the plan was published, the ad set's purchases fall to nothing (read by the 21:30 sync); the ad set itself is unchanged on Meta
    await db()`update insights_daily set actions = '{"purchase":0}', fetched_at = ${at(D, "21:30")} where object_meta_id = ${READY}`;
    try {
      const c = countingFactory();
      await cutoff(TEN, c.factory);
      const rows = await actionsNow();
      const inc = byMove(rows, moveOf("budget_increase", READY));
      expect({ execStatus: inc.execStatus, raised: c.writes.includes(`setDailyBudget:${READY}`) }).toEqual({ execStatus: "skipped", raised: false });
      expect(inc.skipReason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/);
      expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
    } finally {
      await db()`update insights_daily set actions = '{"purchase":2}', fetched_at = ${at(D, "11:30")} where object_meta_id = ${READY}`;
    }
  });

  it("late review: a plan published at 9:10 PM is revalidated when the owner's run starts at 11:15 PM, not at 10 PM", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)], at(D, "21:10"));
    try {
      // at 10:30 PM a sync reads the ad set's purchases falling to nothing; the ad set itself is unchanged on Meta
      await setNow(at(D, "22:30"));
      await db()`update insights_daily set actions = '{"purchase":0}', fetched_at = ${at(D, "22:30")} where object_meta_id = ${READY}`;
      await stampSync(brand, acct, at(D, "22:30"));
      const c = countingFactory();
      const early = await cutoff(TEN, c.factory);
      expect(early.plans[0].result).toBe("Review still open until 11:10 PM");
      expect((await actionsNow()).map((a) => [a.reviewStatus, a.execStatus])).toEqual([["pending", "not_dispatched"], ["pending", "not_dispatched"]]);
      await setNow(at(D, "23:15"));
      await runApprovedNow(brand, owner, at(D, "23:15"), c.factory);
      const rows = await actionsNow();
      const inc = byMove(rows, moveOf("budget_increase", READY));
      expect(inc.execStatus).toBe("skipped");
      expect(inc.skipReason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/);
      expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
      expect(c.writes).toEqual([`setStatus:${LOSER}`]);
    } finally {
      await db()`update insights_daily set actions = '{"purchase":2}', fetched_at = ${at(D, "11:30")} where object_meta_id = ${READY}`;
      await setNow(NOON);
    }
  });
});

describe("freshness at the cutoff (finish-core)", () => {
  const MOVES = [moveOf("pause", TEST), moveOf("pause", LOSER), moveOf("budget_increase", READY)];
  /** Tonight's plan, with the data last refreshed at 18:00 (240 minutes old at 10 PM; the limit is 180). */
  const staleDay = async (publishAt = EIGHT) => {
    await published(MOVES, publishAt);
    await stampSync(brand, acct, at(D, "18:00"));
  };
  /** The demo adapter, with every insights read failing. */
  const insightsDown = () => hookFactory((prop) => {
    if (prop === "getInsightsDaily") throw new MetaApiError("transient", "Meta is temporarily unavailable");
  });
  const syncedAt = async (kind: string) => (await db()<{ last_success_at: Date }[]>`
    select last_success_at from sync_state where brand_id = ${brand} and ad_account_meta_id = ${acct} and kind = ${kind}`)[0].last_success_at;
  const lists = (reads: string[]) => reads.filter((r) => r.startsWith("listObjects:")).length;
  const revalidatedAt = async () => (await db()<{ revalidated_at: Date | null }[]>`select revalidated_at from daily_plans where brand_id = ${brand} and cycle_date = ${D}`)[0].revalidated_at;

  it("the cutoff refreshes 240-minute-old data itself, then the increase runs", async () => {
    await staleDay();
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).execStatus).toBe("executed");
    expect(c.reads.some((r) => r.startsWith("getInsightsDaily:"))).toBe(true);
  });

  it("a failed refresh at 22:00 blocks added exposure and reports the missing check; the pauses still run", async () => {
    await staleDay();
    const h = insightsDown();
    await cutoff(TEN, h.factory);
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("pause", TEST)).execStatus).toBe("executed");
    expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
    const inc = byMove(rows, moveOf("budget_increase", READY));
    expect(inc.execStatus).toBe("deferred");
    expect(inc.skipReason).toMatch(/^Not sent: insights data is 240 minutes old \(limit 180\) and the refresh failed: Meta is temporarily unavailable\. Pauses and decreases still ran\./);
    expect(inc.skipReason).toMatch(/It can still run before 11:59 PM if a refresh succeeds; otherwise the next plan is made at 12:00 PM on 2026-12-13\.$/);
    expect(h.writes.filter((w) => w.endsWith(`:${READY}`))).toEqual([]);
    expect(await syncedAt("insights")).toEqual(at(D, "18:00")); // never stamped by the failed sync
    expect(await revalidatedAt()).toBeNull(); // the re-derivation is not counted as done on stale data
    // not sent by 11:59 PM: the expired increase still says which check was missing
    await sys((tx) => expireStalePlans(tx, brand, at(NEXT, "00:30")));
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).skipReason).toMatch(/^Not run by 11:59 PM\. Before that: Not sent: insights data is 240 minutes old \(limit 180\) and the refresh failed: /);
  });

  it("stale at 22:00, the refresh fails; a later call that night refreshes successfully: the plan is revalidated and the increase runs", async () => {
    await staleDay();
    await cutoff(TEN, insightsDown().factory);
    expect(byMove(await actionsNow(), moveOf("pause", LOSER)).execStatus).toBe("executed");
    expect(await revalidatedAt()).toBeNull();
    const later = countingFactory();
    await cutoff(at(D, "22:10"), later.factory);
    expect(lists(later.reads)).toBeGreaterThan(0);
    expect(await revalidatedAt()).not.toBeNull();
    const rows = await actionsNow();
    expect(byMove(rows, moveOf("budget_increase", READY)).execStatus).toBe("executed");
    expect(later.writes).toContain(`setDailyBudget:${READY}`);
    expect(later.writes.filter((w) => w.startsWith("setStatus:"))).toEqual([]); // the pauses already ran and are not sent again
  });

  it("a refresh past its budget while applying a page it already received: the cutoff waits for that, and its own pause is not taken for a manual edit", async () => {
    await staleDay();
    const EARLY = "demo_co_aaa"; // listed before LOSER in the ad set page; applying it is slow
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, 'adset', ${EARLY}, ${db().json({
      id: EARLY, account: acct, level: "adset", name: "Slow to apply", campaign_id: "demo_co_c_test", status: "PAUSED", daily_budget: "10000", optimization_goal: "OFFSITE_CONVERSIONS", updated_time: new Date().toISOString() } as never)})
      on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
    await db().unsafe(`create or replace function t34_slow_apply() returns trigger language plpgsql as $$ begin perform pg_sleep(1.5); return new; end $$;
      create trigger t34_slow_apply before insert or update on meta_objects for each row when (new.meta_id = '${EARLY}') execute function t34_slow_apply();`);
    await db()`delete from alerts where brand_id = ${brand} and dedupe_key = ${`manual:${LOSER}`}`;
    try {
      const c = countingFactory();
      await setNow(TEN);
      const started = Date.now();
      await runCutoff(brand, TEN, { caller: "test", factory: c.factory, syncBudgetMs: 300 });
      const elapsed = Date.now() - started;
      // whatever the abandoned sync still had in hand lands on its own time: wait for it (a fixed sleep was too short on a busy machine)
      let early: { meta_id: string } | undefined;
      for (const until = Date.now() + 20_000; !early && Date.now() < until; await new Promise((r) => setTimeout(r, 100))) {
        [early] = await db()<{ meta_id: string }[]>`select meta_id from meta_objects where meta_id = ${EARLY}`;
      }
      expect(early).toBeTruthy(); // the ad set page came back in time and was applied
      const rows = await actionsNow();
      expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
      const inc = byMove(rows, moveOf("budget_increase", READY));
      expect(inc.execStatus).toBe("deferred");
      expect(inc.skipReason).toMatch(/and the refresh ran out of time\./);
      const [o] = await db()<{ status: string; manual_override_until: Date | null; pause_reason: string | null }[]>`
        select status, manual_override_until, pause_reason from meta_objects where meta_id = ${LOSER}`;
      expect(o).toEqual({ status: "PAUSED", manual_override_until: null, pause_reason: "agent" });
      expect(await db()`select 1 from alerts where brand_id = ${brand} and dedupe_key = ${`manual:${LOSER}`}`).toHaveLength(0);
      expect(elapsed).toBeGreaterThanOrEqual(1500); // it waited for the page being applied before its own writes
    } finally {
      await db().unsafe(`drop trigger if exists t34_slow_apply on meta_objects; drop function if exists t34_slow_apply();`);
      await db()`delete from demo_meta_state where meta_id = ${EARLY}`;
      await db()`delete from meta_objects where meta_id = ${EARLY}`;
    }
  });

  it("the cutoff's refresh adapter refuses every write and still reads", async () => {
    const c = countingFactory();
    const [conn] = await db()<{ connection_id: string }[]>`select connection_id from meta_assets where kind = 'ad_account' and meta_id = ${acct}`;
    const a = await cutoffSyncFactory(c.factory, () => false)(conn.connection_id, "read");
    await expect(a.setStatus("adset", READY, "PAUSED")).rejects.toThrow(SyncWriteRefused);
    await expect(a.setDailyBudget("adset", READY, PHP(500))).rejects.toThrow(SyncWriteRefused);
    await expect(a.setAdSetSchedule(READY, null, null)).rejects.toThrow(SyncWriteRefused);
    await expect(a.createCampaign(acct, {} as never)).rejects.toThrow(SyncWriteRefused);
    expect(c.writes).toEqual([]);
    expect((await a.getObject("adset", READY)).metaId).toBe(READY);
  });

  it("a refresh that runs out of time is not counted as fresh", async () => {
    await staleDay();
    const h = hookFactory(async (prop) => {
      if (prop === "listObjects") await new Promise((r) => setTimeout(r, 50));
    });
    await setNow(TEN);
    await runCutoff(brand, TEN, { caller: "test", factory: h.factory, syncBudgetMs: 10 });
    const rows = await actionsNow();
    const inc = byMove(rows, moveOf("budget_increase", READY));
    expect(inc.execStatus).toBe("deferred");
    expect(inc.skipReason).toMatch(/^Not sent: structure data is 240 minutes old \(limit 180\) and the refresh ran out of time\. /);
    expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed");
    expect(h.writes.filter((w) => w.endsWith(`:${READY}`))).toEqual([]);
    await new Promise((r) => setTimeout(r, 150)); // the abandoned read returns and is dropped
    expect(await syncedAt("structure")).toEqual(at(D, "18:00"));
    expect(await syncedAt("insights")).toEqual(at(D, "18:00"));
  });

  it("with under a minute left the cutoff starts no refresh: the pause runs and the increase waits", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await stampSync(brand, acct, at(D, "18:00")); await setNow(TEN);
    const c = countingFactory(); const start = 1_000_000;
    await runCutoff(brand, TEN, { caller: "test", factory: c.factory, startedAtMs: start, wallNow: () => start + CUTOFF_DEADLINE_MS - 50_000 }); // 50 s left, less than the 60 s kept for sending
    expect(c.reads.some((r) => r.startsWith("listObjects:"))).toBe(false);
    expect(byMove(await actionsNow(), moveOf("pause", LOSER)).execStatus).toBe("executed");
    const inc = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(inc.execStatus).toBe("deferred");
    expect(inc.skipReason).toMatch(/and the refresh ran out of time\. Pauses and decreases still ran\./);
  });

  it("I1: a call after one whose refresh ran out of time starts its own refresh and gets fresh data", async () => {
    await staleDay();
    await setNow(TEN);
    // the first call's structure read takes longer than its budget, so it is cut off with its sync still waiting on Meta
    const slow = hookFactory(async (prop) => {
      if (prop === "listObjects") await new Promise((r) => setTimeout(r, 300));
    });
    const first = await ensureFresh(brand, acct, TEN, { factory: slow.factory, budgetMs: 20 });
    expect(first).toMatchObject({ fresh: false, synced: true, error: null });
    // the second call does not join the cut-off sync: it reads Meta itself and its data is fresh
    const c = countingFactory();
    const second = await ensureFresh(brand, acct, TEN, { factory: c.factory, budgetMs: 10_000 });
    expect(second).toMatchObject({ fresh: true, synced: true, error: null });
    expect(lists(c.reads)).toBeGreaterThan(0);
    // the cutoff's sync reads only the recent days: one insights report per level, no history chunk
    expect(c.reads.filter((r) => r.startsWith("getInsightsDaily:"))).toHaveLength(4);
    await new Promise((r) => setTimeout(r, 350)); // the abandoned read returns and is dropped; the stamp stays the second call's
    expect((await syncedAt("structure")).getTime()).toBeGreaterThanOrEqual(TEN.getTime());
  });

  it("the cutoff's own sync is not a fifth refresh and writes nothing", async () => {
    // a plan with only a new test (the finished test is already off, so the account has room; the next case's resetMeta turns it back on)
    await db()`update demo_meta_state set data = data || '{"status":"PAUSED"}'::jsonb where meta_id = ${TEST}`;
    await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED' where meta_id = ${TEST}`;
    const launch = await launchMove();
    await published([launch]);
    await stampSync(brand, acct, at(D, "18:00"));
    const refreshes = async () => (await db()<{ n: number }[]>`select count(*)::int as n from cycle_runs where brand_id = ${brand} and routine = 'refresh'`)[0].n;
    const before = await refreshes();
    const c = countingFactory({ inner: insightsDown().factory });
    await cutoff(TEN, c.factory);
    expect(byMove(await actionsNow(), launch).execStatus).toBe("deferred");
    expect(lists(c.reads)).toBeGreaterThan(0); // it did read Meta
    expect(c.writes).toEqual([]);
    expect(await refreshes()).toBe(before);
  });

  it("duplicate calls: once the data is fresh a second call does not sync again", async () => {
    await staleDay();
    // the first call refreshes, then Meta asks it to wait on the increase, which is left for a later call
    const first = countingFactory({ inner: busyOn(READY).factory });
    await cutoff(TEN, first.factory);
    expect(lists(first.reads)).toBeGreaterThan(0);
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).execStatus).toBe("deferred");
    const second = countingFactory();
    await cutoff(at(D, "22:02"), second.factory);
    expect(lists(second.reads)).toBe(0);
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).execStatus).toBe("executed");
  });

  it("no read and no write before review closes", async () => {
    await staleDay(at(D, "21:10"));
    const c = countingFactory();
    const r = await cutoff(TEN, c.factory);
    expect(r.plans[0].result).toBe("Review still open until 11:10 PM");
    expect(c.reads).toEqual([]);
    expect(c.writes).toEqual([]);
  });

  it("eligibleActions defers only what adds spend when the data is stale", () => {
    const base = { reviewStatus: "pending", execStatus: "not_dispatched", materialEdit: false, fundedBy: [], priority: 10, startAt: null, campaignMetaId: "c1", expiresAt: null, invalidReason: null, spendImpactMinor: 0n };
    const act = (id: string, kind: string) => ({ ...base, id, kind }) as unknown as PlanActionRow;
    const auth = { id: "auth", actions: [...CYCLE_ACTIONS], campaign_ids: null } as never;
    const r = eligibleActions([act("p", "pause"), act("d", "budget_decrease"), act("i", "budget_increase"), act("t", "launch_test")],
      { authorization: auth, policyVersionId: "v1", planPolicyVersionId: "v1", stopped: false, discoveryStopped: false, now: TEN, staleReason: "x" });
    expect(r.run.map((a) => a.id)).toEqual(["p", "d"]);
    expect(r.deferred).toEqual([{ id: "i", reason: "x" }, { id: "t", reason: "x" }]);
    expect(r.skipped).toEqual([]);
  });
});

describe("test lifecycle (finish-core)", () => {
  type CycleTest = { id: string; state: string; batch_id: string; campaign_meta_id: string | null; adset_meta_id: string | null; ad_meta_id: string | null; schedule_item_id: string | null; started_at: Date | null; paused_at: Date | null };
  type Item = { id: string; status: string; campaign_meta_id: string | null; adset_meta_id: string | null; ad_meta_id: string | null; slot_start: Date | null; slot_end: Date | null };
  const cycleTest = async () => (await db()<CycleTest[]>`
    select id, state, batch_id, campaign_meta_id, adset_meta_id, ad_meta_id, schedule_item_id, started_at, paused_at from discovery_tests
    where brand_id = ${brand} and created_by = 'agent:cycle' order by created_at desc limit 1`)[0];
  const itemOf = async (batchId: string) => (await db()<Item[]>`
    select id, status, campaign_meta_id, adset_meta_id, ad_meta_id, slot_start, slot_end from schedule_items where batch_id = ${batchId} order by created_at limit 1`)[0];
  /** Tonight's plan pauses the finished test and launches the top creative; the cutoff sends it. */
  const launched = async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect(byMove(await actionsNow(), launch).execStatus).toBe("executed");
    return { launch, c };
  };
  const unlink = (id: string) => db()`update discovery_tests set state = 'launching', campaign_meta_id = null, adset_meta_id = null, ad_meta_id = null, schedule_item_id = null, started_at = null where id = ${id}`;

  it("a failed second object: the test fails, frees its slot once, and is never sent again", async () => {
    await DemoAdapter.injectFault(db(), "adset", { type: "write_invalid", op: "createAdSet", times: 1, message: "Invalid targeting" });
    const move = await launchMove();
    await published([moveOf("pause", TEST), move]); const c = countingFactory(); await cutoff(TEN, c.factory);
    // Part 2 final M5: the owner reads a fixed sentence; Meta's own words are in the receipt only
    const failed = byMove(await actionsNow(), move);
    expect(failed).toMatchObject({ execStatus: "failed", skipReason: LAUNCH_AD_REFUSED });
    expect(failed.skipReason).not.toContain("Invalid targeting");
    expect((failed.receipt as { detail: string }).detail).toContain("Invalid targeting");
    const [t] = await db()`select id, state from discovery_tests where brand_id = ${brand} and created_by = 'agent:cycle' order by created_at desc limit 1`;
    expect(t.state).toBe("failed");
    const [auth] = await db()<CycleAuthorization[]>`select * from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    const committed = async () => (await sys((tx) => accountSlots(tx, brand, acct, "PHP", auth, TEN))).committedMinor;
    const after = await committed();
    expect((await sys((tx) => reconcileTests(tx, brand, at(D, "22:10")))).changed).toEqual([]);
    expect(await committed()).toBe(after);
    const n = c.writes.length; await cutoff(at(D, "22:20"), c.factory); expect(c.writes.length).toBe(n);
  });

  it("M6: a creative Meta refuses is set aside until its source changes, and the next plan does not offer it", async () => {
    const move = await launchMove();
    await published([moveOf("pause", TEST), move]);
    await DemoAdapter.injectFault(db(), "creative_refused", { type: "write_invalid", op: "createCreative", times: 1, message: "Creative rejected (DEMO)" });
    await cutoff(TEN, countingFactory().factory);
    const a = byMove(await actionsNow(), move);
    expect(a).toMatchObject({ execStatus: "failed", receipt: { creativeRefused: true } });
    await sys((tx) => refreshCandidates(tx, brand));
    const why = creativeRefusedReason(new Date((a.receipt as { at: string }).at));
    expect(why).toBe(`Meta refused this creative on ${new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric" }).format(TEN)}; it is not offered again until its source changes or 7 days have passed`);
    expect(await sys((tx) => candidateByKey(tx, brand, a.candidateKey!))).toMatchObject({ status: "blocked", blocked_reason: why });
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT, "12:00")));
    expect(ev.allowedMoves.some((m) => m.candidateKey === a.candidateKey)).toBe(false);
  });

  it("M6: Meta asking to wait at creative creation is not a refusal: the creative is never set aside for it", async () => {
    const move = await launchMove();
    await published([moveOf("pause", TEST), move]);
    const h = hookFactory((prop) => { if (prop === "createCreative") throw new MetaApiError("throttled", "(#80004) too many calls", { code: 80004 }); });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), move);
    // part of it was created before the wait, so it is unconfirmed, never marked refused
    expect(a.execStatus).toBe("ambiguous");
    expect((a.receipt ?? {}) as Record<string, unknown>).not.toHaveProperty("creativeRefused");
    await sys((tx) => refreshCandidates(tx, brand));
    expect((await sys((tx) => candidateByKey(tx, brand, a.candidateKey!)))!.blocked_reason ?? "").not.toMatch(/Meta refused this creative/);
  });

  it("C4: a refused creative's block lifts 7 days after the refusal, by the application clock, even when its source never changes", async () => {
    const move = await launchMove();
    await published([moveOf("pause", TEST), move]);
    await DemoAdapter.injectFault(db(), "creative_refused", { type: "write_invalid", op: "createCreative", times: 1, message: "Creative rejected (DEMO)" });
    await cutoff(TEN, countingFactory().factory);
    const a = byMove(await actionsNow(), move);
    expect(a.receipt).toMatchObject({ creativeRefused: true });
    const refusedAt = new Date((a.receipt as { at: string }).at);
    try {
      await setNow(new Date(refusedAt.getTime() + 7 * 86_400_000 - 60_000));
      await sys((tx) => refreshCandidates(tx, brand));
      expect(await sys((tx) => candidateByKey(tx, brand, a.candidateKey!))).toMatchObject({ status: "blocked", blocked_reason: creativeRefusedReason(refusedAt) });
      await setNow(new Date(refusedAt.getTime() + 7 * 86_400_000));
      await sys((tx) => refreshCandidates(tx, brand));
      expect(await sys((tx) => candidateByKey(tx, brand, a.candidateKey!))).toMatchObject({ status: "eligible", blocked_reason: null });
    } finally {
      await setNow(TEN);
    }
  });

  it("C4: a permission error at creative creation is not about the creative: the launch fails and nothing is set aside", async () => {
    const move = await launchMove();
    await published([moveOf("pause", TEST), move]);
    const h = hookFactory((prop) => { if (prop === "createCreative") throw new MetaApiError("permission", "(#200) Requires ads_management permission", { code: 200 }); });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), move);
    expect(a.execStatus).toBe("failed");
    expect((a.receipt ?? {}) as Record<string, unknown>).not.toHaveProperty("creativeRefused");
    await sys((tx) => refreshCandidates(tx, brand));
    expect((await sys((tx) => candidateByKey(tx, brand, a.candidateKey!)))!.blocked_reason ?? "").not.toMatch(/Meta refused this creative/);
  });

  it("an expired test moves to awaiting attribution at its confirmed end", async () => {
    await launched();
    const t = await cycleTest();
    const item = await itemOf(t.batch_id);
    expect(item.slot_start && item.slot_end && item.ad_meta_id).toBeTruthy();
    // Meta delivered it inside its window: the ad shows impressions in Insights (synthetic)
    await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
      values (${brand}, ${acct}, 'ad', ${item.ad_meta_id}, ${NEXT}, 'PHP', ${PHP(250)}, 900, 12, ${db().json({ purchase: 0 })}, ${db().json({ purchase: 0 })}, ${at(NEXT, "12:00")})
      on conflict do nothing`;
    const past = new Date(item.slot_end!.getTime() + 3_600_000);
    await setNow(past);
    await refreshData(brand, past, { caller: "test", factory: countingFactory().factory });
    expect((await itemOf(t.batch_id)).status).toBe("completed");
    const done = await cycleTest();
    expect(done.state).toBe("awaiting_attribution");
    expect(done.started_at?.toISOString()).toBe(item.slot_start!.toISOString());
    expect(done.paused_at?.toISOString()).toBe(item.slot_end!.toISOString());
  });

  it("restart: a launch whose receipt was lost is linked from the stored schedule item, with no write", async () => {
    const { launch, c } = await launched();
    const a = byMove(await actionsNow(), launch);
    const t = await cycleTest();
    const item = await itemOf(t.batch_id);
    const n = c.writes.length;
    // the run died after Meta answered and before the receipt was stored
    await db()`update plan_actions set exec_status = 'dispatched', dispatched_at = ${new Date(at(D, "22:20").getTime() - 11 * 60_000)}, receipt = null where id = ${a.id}`;
    await unlink(t.id);
    await cutoff(at(D, "22:20"), c.factory);
    await setNow(at(D, "22:30"));
    await refreshData(brand, at(D, "22:30"), { caller: "test", factory: c.factory });
    expect(byMove(await actionsNow(), launch).execStatus).toBe("executed");
    expect(await cycleTest()).toMatchObject({ campaign_meta_id: item.campaign_meta_id, adset_meta_id: item.adset_meta_id, ad_meta_id: item.ad_meta_id, schedule_item_id: item.id, state: expect.stringMatching(/^(scheduled|testing)$/) });
    expect(c.writes.length).toBe(n);
  });

  it("a repeated refresh changes nothing the second time", async () => {
    await launched();
    const t = await cycleTest();
    await unlink(t.id);
    const now = at(D, "22:10");
    expect((await sys((tx) => reconcileTests(tx, brand, now))).changed.map((x) => x.testId)).toContain(t.id);
    expect((await sys((tx) => reconcileTests(tx, brand, now))).changed).toEqual([]);
  });

  it("a test left as a paused draft (an environment that does not activate ads) is stopped with that reason", async () => {
    await launched();
    const t = await cycleTest();
    expect(t.state).toBe("scheduled");
    // as the staging path leaves it: created paused on Meta, read back, never switched on
    await db()`update schedule_items set status = 'paused_draft_verified' where id = ${t.schedule_item_id}`;
    await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED' where meta_id = ${t.adset_meta_id}`;
    await sys((tx) => reconcileTests(tx, brand, at(D, "22:20"), { testId: t.id }));
    const [after] = await db()<{ state: string; state_reason: string }[]>`select state, state_reason from discovery_tests where id = ${t.id}`;
    expect(after).toEqual({ state: "stopped", state_reason: "Created paused on Meta and never switched on: this environment does not activate ads" });
  });

  it("a scheduled test paused before it delivers is stopped, frees its slot once, and is never offered a pause again", async () => {
    // the owner's ROAS stop is breached (managed ROAS about 1.0 since 12-01), so the plan offers a pause for every ad set
    // still spending, the scheduled test included (moves.ts)
    const setStop = (roasBp: number | null) => db()`update cycle_authorizations set stop_roas_bp = ${roasBp}, created_at = ${at("2026-12-01", "09:00")}
      where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    await launched();
    const t = await cycleTest();
    expect(t.state).toBe("scheduled");
    const [row] = await db()<{ daily_budget_minor: bigint; candidate_id: string }[]>`select daily_budget_minor, candidate_id from discovery_tests where id = ${t.id}`;
    const [auth] = await db()<CycleAuthorization[]>`select * from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    const committed = async () => (await sys((tx) => accountSlots(tx, brand, acct, "PHP", auth, TEN))).committedMinor;
    const pauses = async (hhmm: string) => (await sys((tx) => decisionEvidence(tx, brand, acct, at(D, hhmm)))).allowedMoves.filter((m) => m.kind === "pause").map((m) => m.metaId);
    try {
      await setStop(15_000);
      expect(await pauses("22:10")).toContain(t.adset_meta_id);
      const before = await committed();
      // paused in Ads Manager before its start: the mirror and the schedule monitor see it on the next refresh
      await DemoAdapter.humanEdit(db(), t.adset_meta_id!, { status: "PAUSED" });
      await setNow(at(D, "22:20"));
      await refreshData(brand, at(D, "22:20"), { caller: "test", factory: countingFactory().factory });
      const [after] = await db()<{ state: string; state_reason: string; paused_at: Date | null; decided_at: Date | null }[]>`
        select state, state_reason, paused_at, decided_at from discovery_tests where id = ${t.id}`;
      expect(after).toMatchObject({ state: "stopped", state_reason: "Paused before it delivered" });
      expect(after.paused_at?.toISOString()).toBe(at(D, "22:20").toISOString()); // no pause proposal ran on it: the refresh's now
      expect(after.decided_at?.toISOString()).toBe(at(D, "22:20").toISOString());
      expect((await db()<{ status: string }[]>`select status from discovery_candidates where id = ${row.candidate_id}`)[0].status).toBe("tested");
      expect(await committed()).toBe(before - BigInt(row.daily_budget_minor));
      // freed exactly once: another pass changes nothing
      expect((await sys((tx) => reconcileTests(tx, brand, at(D, "22:25")))).changed).toEqual([]);
      expect(await committed()).toBe(before - BigInt(row.daily_budget_minor));
      expect(await pauses("22:30")).not.toContain(t.adset_meta_id);
    } finally {
      await setStop(null);
    }
  });

  it("one test that cannot be reconciled is skipped and reported; the others are still followed", async () => {
    await launched();
    const good = await cycleTest();
    await unlink(good.id);
    // a second launching test on the same batch, created first, whose every update fails in the database
    const [bad] = await db()<{ id: string }[]>`
      insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days,
        batch_id, state, idempotency_key, created_by, created_at)
      select brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days,
        batch_id, 'launching', 'bad:row', 'test', created_at - interval '1 minute' from discovery_tests where id = ${good.id}
      returning id`;
    await db().unsafe(`create or replace function t34_refuse() returns trigger language plpgsql as $$ begin raise exception 'refused for this row'; end $$;
      create trigger t34_refuse before update on discovery_tests for each row when (old.idempotency_key = 'bad:row') execute function t34_refuse();`);
    try {
      const r = await sys((tx) => reconcileTests(tx, brand, at(D, "22:10")));
      expect(r.errors).toEqual([{ testId: bad.id, error: "refused for this row" }]);
      expect(r.changed.map((x) => [x.testId, x.to])).toContainEqual([good.id, "scheduled"]);
      expect((await cycleTest()).state).toBe("scheduled");
      // the refresh keeps going and counts it
      await setNow(at(D, "22:20"));
      const report = await refreshData(brand, at(D, "22:20"), { caller: "test", factory: countingFactory().factory });
      expect(report.testErrors).toBe(1);
    } finally {
      await db().unsafe(`drop trigger if exists t34_refuse on discovery_tests; drop function if exists t34_refuse();`);
      await db()`delete from discovery_tests where id = ${bad.id}`;
    }
  });

  /**
   * Tonight's test is created and switched on, then Meta stops answering (the same hook as C1): with `applied` false the
   * switch-on itself never reaches Meta, so everything it created stays paused. The test is left unknown.
   */
  const switchOnUnanswered = async (applied: boolean) => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    let activated = false;
    const h = hookFactory((prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE") {
        if (!applied) throw new MetaApiError("transient", "Meta is temporarily unavailable");
        activated = true;
      }
      if (prop === "getObject" && args[0] === "adset" && activated) throw new MetaApiError("transient", "Meta is temporarily unavailable");
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), launch);
    expect(a.execStatus).toBe("ambiguous");
    const t = await cycleTest();
    expect(t.state).toBe("unknown");
    const [b] = await db()<{ launch_id: string }[]>`select launch_id from schedule_batches where id = ${t.batch_id}`;
    const created = (await db()<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${b.launch_id} and meta_id is not null
      and (step_key in ('campaign', 'adset') or step_key like 'adset:%' or step_key like 'ad:%')`);
    return { a, t, created };
  };
  const archive = async (ids: string[]) => {
    await db()`update demo_meta_state set data = data || '{"status":"ARCHIVED"}'::jsonb where meta_id = any(${ids})`;
    await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where meta_id = any(${ids})`;
  };

  it("a switch-on whose answer was lost but that did reach Meta: the next refresh follows the live test again, with no write", async () => {
    const { a, t, created } = await switchOnUnanswered(true);
    try {
      const adset = created.find((s) => s.step_key === "adset" || s.step_key.startsWith("adset:"))!.meta_id;
      // before a sync that saw Meta after the test became unknown, nothing is assumed
      expect((await sys((tx) => reconcileTests(tx, brand, at(D, "22:30")))).changed).toEqual([]);
      const c = countingFactory();
      await setNow(at(NEXT, "00:00"));
      await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: c.factory });
      expect(await cycleTest()).toMatchObject({ state: expect.stringMatching(/^(scheduled|testing)$/), adset_meta_id: adset });
      const item = await itemOf(t.batch_id);
      expect(item).toMatchObject({ status: expect.stringMatching(/^(meta_scheduled|eligible|delivering)$/), adset_meta_id: adset });
      const after = byMove(await actionsNow(), a.moveId!);
      expect(after.execStatus).toBe("executed");
      expect(after.receipt).toMatchObject({ outcome: "reconciled" });
      const [res] = await db()<{ status: string }[]>`select r.status from budget_reservations r join schedule_batches b on b.proposal_id = r.proposal_id where b.id = ${t.batch_id}`;
      expect(res.status).toBe("committed");
      expect(c.writes).toEqual([]);
      // a second refresh changes nothing more and still writes nothing
      await setNow(at(NEXT, "06:00"));
      await refreshData(brand, at(NEXT, "06:00"), { caller: "test", factory: c.factory });
      expect((await cycleTest()).state).toMatch(/^(scheduled|testing)$/);
      expect(c.writes).toEqual([]);
    } finally {
      await archive(created.map((s) => s.meta_id));
    }
  });

  it("a switch-on that never reached Meta: the next refresh sees nothing able to spend, and the test fails", async () => {
    const { created } = await switchOnUnanswered(false);
    try {
      expect(created.length).toBeGreaterThanOrEqual(3);
      const c = countingFactory();
      await setNow(at(NEXT, "00:00"));
      await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: c.factory });
      expect(await cycleTest()).toMatchObject({ state: "failed" });
      expect(c.writes).toEqual([]);
      // I3: the launch it failed is closed: its money is no longer counted, its batch and approval are not left approved
      const [after] = await db()<{ batch: string; proposal: string; reservation: string }[]>`
        select b.status as batch, p.status as proposal, (select status from budget_reservations where proposal_id = p.id) as reservation
        from schedule_batches b join proposals p on p.id = b.proposal_id where b.id = ${(await cycleTest()).batch_id}`;
      expect(after.reservation).toBe("released");
      expect(after.batch).not.toBe("approved");
      expect(after.proposal).not.toMatch(/^(approved|executing)$/);
    } finally {
      await archive(created.map((s) => s.meta_id));
    }
  });

  /** The objects tonight's launch created on Meta (campaign, ad sets, ads), from its stored steps. */
  const createdBy = async (batchId: string) => {
    const [b] = await db()<{ launch_id: string }[]>`select launch_id from schedule_batches where id = ${batchId}`;
    return db()<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${b.launch_id} and meta_id is not null
      and (step_key in ('campaign', 'adset') or step_key like 'adset:%' or step_key like 'ad:%')`;
  };
  const statusOnMeta = async (metaId: string) => (await db()<{ status: string }[]>`select data->>'status' as status from demo_meta_state where meta_id = ${metaId} and kind <> 'fault'`)[0]?.status;

  it("Part 2 final I2: a stop pressed while tonight's launch is being created leaves it paused; the batch fails with the stop as its reason", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const activated: string[] = [];
    let stopped = false;
    // the stop lands after the ads were created and read back paused, before anything is switched on
    const h = hookFactory(async (prop, args) => {
      if (prop === "getObject" && args[0] === "campaign" && !stopped) {
        stopped = true;
        await sys((tx) => stopAutomation(tx, brand, owner.id, "Owner pressed stop"));
      }
      if (prop === "setStatus" && args[2] === "ACTIVE") activated.push(String(args[1]));
    });
    try {
      await cutoff(TEN, h.factory);
      expect(stopped).toBe(true);
      expect(activated).toEqual([]);
      const a = byMove(await actionsNow(), launch);
      expect(a.execStatus).toBe("failed");
      expect(a.skipReason).toBe("Automation stopped: the launch was created paused on Meta and was not switched on, so nothing can spend.");
      const t = await cycleTest();
      expect(t.state).toBe("failed");
      const made = await createdBy(t.batch_id);
      expect(made.length).toBeGreaterThanOrEqual(3);
      for (const m of made) expect(await statusOnMeta(m.meta_id)).toBe("PAUSED");
      // nothing can spend, so its money is not held
      const proposal = (a.receipt as { proposal_id: string }).proposal_id;
      expect((await db()`select count(*)::int as n from budget_reservations where proposal_id = ${proposal} and status = 'held'`)[0].n).toBe(0);
    } finally {
      await sys((tx) => resumeAutomation(tx, brand, owner.id));
    }
  });

  /** Tonight's launch is switched on, then Meta reads its ad set back with another end time; `pauseFails` makes pausing that ad set back fail. */
  const readBackAfterSwitchOn = async (pauseFails: boolean) => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    let activated = false;
    let edited = false;
    const h = hookFactory(async (prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE") activated = true;
      if (prop === "getObject" && args[0] === "adset" && activated && !edited) {
        edited = true;
        const id = String(args[1]);
        const [row] = await db()<{ end: string }[]>`select data->>'end_time' as end from demo_meta_state where meta_id = ${id} and kind <> 'fault'`;
        await DemoAdapter.humanEdit(db(), id, { end_time: new Date(Date.parse(row.end) + 3_600_000).toISOString() });
        if (pauseFails) await DemoAdapter.injectFault(db(), `pause_fail:${id}`, { type: "pause_fail", metaId: id });
      }
    });
    await cutoff(TEN, h.factory);
    expect(edited).toBe(true);
    const a = byMove(await actionsNow(), launch);
    const t = await cycleTest();
    const made = await createdBy(t.batch_id);
    const adset = made.find((m) => m.step_key.startsWith("adset"))!.meta_id;
    const [res] = await db()<{ status: string }[]>`select r.status from budget_reservations r join schedule_batches b on b.proposal_id = r.proposal_id where b.id = ${t.batch_id}`;
    const [alert] = await db()<{ severity: string; body: string }[]>`select severity, body from alerts where brand_id = ${brand} and kind = 'launch_failed' and dedupe_key like ${`launch_failed:${t.batch_id}:%`} order by created_at desc limit 1`;
    return { a, t, made, adset, reservation: res?.status, alert };
  };

  it("Part 2 final I3: a read-back mismatch after the switch-on pauses the ads, ad set and campaign again, and says so", async () => {
    const { a, t, made, reservation, alert } = await readBackAfterSwitchOn(false);
    try {
      expect(a.execStatus).toBe("failed");
      expect(a.skipReason).toMatch(/^Read-back after switching on did not match: the end time of ad set \S+ on Meta differs from the approved one\. Everything was paused again\.$/);
      expect(t.state).toBe("failed");
      expect(made.some((m) => m.step_key === "campaign")).toBe(true);
      for (const m of made) expect(await statusOnMeta(m.meta_id)).toBe("PAUSED");
      expect(reservation).toBe("released");
      expect(alert.severity).toBe("warning");
    } finally {
      await DemoAdapter.clearFaults(db());
    }
  });

  it("Part 2 final I3: a pause-back that fails keeps the money counted, names what may still be on, is critical, and leaves the test unknown", async () => {
    const { a, t, adset, reservation, alert } = await readBackAfterSwitchOn(true);
    try {
      expect(a.execStatus).toBe("ambiguous");
      expect(a.skipReason).toBe(`This test was switched on, did not read back as approved, and pausing it again failed for ad set ${adset}; it may be live and will not be sent again. Check it in Ads Manager.`);
      expect(t.state).toBe("unknown");
      expect(await statusOnMeta(adset)).toBe("ACTIVE");
      expect(reservation).toBe("held");
      expect(alert.severity).toBe("critical");
      expect(alert.body).toContain(`Pausing it again failed for ad set ${adset}, which may still be on`);
      expect(alert.body).not.toContain("Everything was paused again");
    } finally {
      await DemoAdapter.clearFaults(db());
    }
  });

  it("Part 2 last corrections C1: a sign-in that expires during the switch-on keeps the money counted, names what may be on, and leaves the test unknown", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    let switched = 0;
    // the first switch-on reaches Meta; the sign-in is revoked before the second
    const h = hookFactory(async (prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE" && ++switched === 2) await DemoAdapter.injectFault(db(), "revoked_mid_switch_on", { type: "token_revoked" });
    });
    try {
      await cutoff(TEN, h.factory);
      expect(switched).toBe(2);
      const a = byMove(await actionsNow(), launch);
      const t = await cycleTest();
      const made = await createdBy(t.batch_id);
      expect(made.some((m) => m.step_key.startsWith("ad:"))).toBe(true);
      expect(a.execStatus).toBe("ambiguous");
      expect(a.skipReason).not.toContain("nothing was sent");
      expect(t.state).toBe("unknown");
      const [res] = await db()<{ status: string }[]>`select r.status from budget_reservations r join schedule_batches b on b.proposal_id = r.proposal_id where b.id = ${t.batch_id}`;
      expect(res.status).toBe("held");
      const [alert] = await db()<{ severity: string; body: string }[]>`select severity, body from alerts where brand_id = ${brand} and kind = 'launch_failed' and dedupe_key like ${`launch_failed:${t.batch_id}:%`} order by created_at desc limit 1`;
      expect(alert.severity).toBe("critical");
      expect(alert.body).not.toContain("nothing was sent");
      expect(alert.body).toMatch(/^Meta sign-in expired or was revoked while the launch was being switched on, so it could not be paused again: .+ may be on\. Reconnect Meta in Connections and check Ads Manager now\.$/);
      for (const m of made) expect(alert.body).toContain(m.meta_id);
    } finally {
      await DemoAdapter.clearFaults(db());
      await db()`update meta_connections set status = 'active', status_detail = null where status = 'expired'`;
    }
  });

  it("X2: a sign-in that expires during the switch-on says so on the card, in our own words, and the test is still followed", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    let switched = 0;
    const h = hookFactory(async (prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE" && ++switched === 2) await DemoAdapter.injectFault(db(), "revoked_mid_switch_on", { type: "token_revoked" });
    });
    try {
      await cutoff(TEN, h.factory);
      const a = byMove(await actionsNow(), launch);
      const t = await cycleTest();
      const made = await createdBy(t.batch_id);
      // unchanged behaviour: unconfirmed, the test unknown, the money held
      expect(a.execStatus).toBe("ambiguous");
      expect(t.state).toBe("unknown");
      const [res] = await db()<{ status: string }[]>`select r.status from budget_reservations r join schedule_batches b on b.proposal_id = r.proposal_id where b.id = ${t.batch_id}`;
      expect(res.status).toBe("held");
      // the card says what happened, from the alert's fixed sentence: never "Meta stopped answering", never Meta's own words
      expect(a.skipReason).toMatch(/^Meta sign-in expired or was revoked while the launch was being switched on, so it could not be paused again: .+ may be on, and it will not be sent again\. Reconnect Meta in Connections and check it in Ads Manager\.$/);
      expect(a.skipReason).not.toContain("stopped answering");
      expect(a.skipReason).not.toContain("Error validating access token");
      for (const m of made) expect(a.skipReason).toContain(m.meta_id);
    } finally {
      await DemoAdapter.clearFaults(db());
      await db()`update meta_connections set status = 'active', status_detail = null where status = 'expired'`;
    }
  });

  /**
   * Final wave C2: a test the cycle paused at its spend limit, a refresh (the schedule monitor sees its paused ad set), then
   * judged ready; the next night's plan holds one resume carrying the end date at the test budget. `run` continues into
   * that night's cutoff and returns the writes it made.
   */
  const pausedWinner = async (check: (o: { adset: string; testId: string; itemId: string; writes: string[] }) => Promise<void>, run: boolean) => {
    const N2 = "2026-12-14";
    // a plan for another day: submitted at its noon, published at its 8 PM
    const publishedOn = async (date: string, moveIds: string[]) => {
      await setNow(at(date, "12:00"));
      const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "C2 case", actions: moveIds.map((m) => ({ move_id: m })) }, at(date, "12:00"), "test"));
      expect(rejected).toEqual([]);
      await sys((tx) => publishPlans(tx, brand, at(date, "20:00"), "test"));
      const [p] = await sys((tx) => currentPlans(tx, brand, date));
      expect(p.status).toBe("published");
      return p;
    };
    // that evening's refresh has synced the account (the 18:00 recheck reads that sync), then the cutoff runs
    const cutoffOn = async (date: string, factory: AdapterFactory) => {
      await setNow(at(date, "21:30"));
      await syncStructure(brand, acct, countingFactory().factory);
      await stampSync(brand, acct, at(date, "21:30"));
      await setNow(at(date, "22:00"));
      return runCutoff(brand, at(date, "22:00"), { caller: "test", factory });
    };
    // night 1: the test is launched; it delivered for its 5 days (the same delivered item the monitor watches)
    await launched();
    const w = await cycleTest();
    const adset = w.adset_meta_id!;
    expect(adset).toBeTruthy();
    await db()`update schedule_items set status = 'delivering', first_delivery_at = ${at(D, "22:30")} where id = ${w.schedule_item_id}`;
    await db()`update discovery_tests set state = 'testing', started_at = ${new Date(at(NEXT, "12:00").getTime() - 6 * 86_400_000)} where id = ${w.id}`;
    // room on the scaling budget for its promotion: the old winner runs at PHP 3,000 (PHP 900 of PHP 3,900 free)
    await db()`update demo_meta_state set data = data || '{"daily_budget":"300000"}'::jsonb where meta_id = ${LOSER}`;
    await db()`update meta_objects set daily_budget_minor = 300000 where meta_id = ${LOSER}`;
    try {
      // night 2: the cycle pauses it at its approved limit
      await publishedOn(NEXT, [moveOf("pause", adset)]);
      const c2 = countingFactory();
      await cutoffOn(NEXT, c2.factory);
      expect(c2.writes).toEqual([`setStatus:${adset}`]);
      const pauseReason = async () => (await db()<{ pause_reason: string | null }[]>`select pause_reason from meta_objects where meta_id = ${adset}`)[0].pause_reason;
      expect(await pauseReason()).toBe("agent");
      // a refresh: the monitor sees the paused ad set of a delivering item; it is Ads Pilot's own pause, not a person's
      await setNow(at(N2, "00:00"));
      await refreshData(brand, at(N2, "00:00"), { caller: "test", factory: countingFactory().factory });
      expect(await pauseReason()).toBe("agent");
      const [item] = await db()<{ status: string; status_reason: string }[]>`select status, status_reason from schedule_items where id = ${w.schedule_item_id}`;
      expect(item.status).toBe("held");
      expect(item.status_reason).toMatch(/^Paused by Ads Pilot/);
      expect(item.status_reason).not.toMatch(/by a person/);
      // judged ready after attribution (the verdict itself is covered in tests/22 and tests/31)
      await db()`update discovery_tests set state = 'ready_to_scale', decided_at = ${at(N2, "06:00")} where id = ${w.id}`;
      // night 3: the plan holds one resume, carrying the end date at the test budget; no increase the same night
      const p = await publishedOn(N2, [moveOf("resume", adset)]);
      const [auth] = await db()<{ expires_at: Date }[]>`select expires_at from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
      expect(p.actions.map((x) => x.kind)).toEqual(["resume"]);
      expect(p.actions[0].proposed).toMatchObject({ status: "ACTIVE", endTime: auth.expires_at.toISOString() });
      expect(p.actions[0].spendImpactMinor).toBe(30000n);
      expect(await sys(async (tx) => (await decisionEvidence(tx, brand, acct, at(N2, "12:00"))).allowedMoves.filter((m) => m.metaId === adset).map((m) => m.kind))).toEqual(["resume"]);
      expect(await pauseReason()).toBe("agent");
      const writes: string[] = [];
      if (run) {
        const h = hookFactory((prop, args) => {
          if (prop === "setAdSetSchedule") writes.push(`setAdSetSchedule:${String(args[0])}`);
          if (prop === "setStatus") writes.push(`setStatus:${String(args[1])}:${String(args[2])}`);
        });
        await cutoffOn(N2, h.factory);
      }
      await check({ adset, testId: w.id, itemId: w.schedule_item_id!, writes });
    } finally {
      await db()`update demo_meta_state set data = data || '{"status":"ARCHIVED"}'::jsonb where meta_id = ${adset}`;
      await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where meta_id = ${adset}`;
    }
  };

  it("C2: a winner the cycle paused at its limit keeps Ads Pilot's pause reason, and the next plan offers only its resume with the end date", async () => {
    await pausedWinner(async () => undefined, false);
  });

  // the per-change limit judges the change in the ad set's budget (none for a resume); its whole budget still counts everywhere else
  it("C2: that resume runs at the cutoff: end date then switch-on, the test scaling, no cooldown or person skip", async () => {
    await pausedWinner(async ({ adset, writes }) => {
      const [a] = (await sys((tx) => currentPlans(tx, brand, "2026-12-14")))[0].actions;
      expect({ exec: a.execStatus, skip: a.skipReason }).toEqual({ exec: "executed", skip: null });
      expect(writes).toEqual([`setAdSetSchedule:${adset}`, `setStatus:${adset}:ACTIVE`]);
      expect((await cycleTest()).state).toBe("scaling");
      const skips = await db()<{ n: number }[]>`select count(*)::int as n from plan_actions where brand_id = ${brand} and (skip_reason like '%Cooldown%' or skip_reason like '%Paused by a person%' or skip_reason like '%per-change limit%')`;
      expect(skips[0].n).toBe(0);
    }, true);
  });

  /**
   * Final wave C1: real Meta classifies a lost answer on a POST (a timeout, a 5xx) as `ambiguous`, which the launch turns
   * into a failed batch. With `applied` the campaign switch-on reaches Meta before its answer is lost (everything is live);
   * without it the first switch-on is lost before it applies (everything stays paused). `beforeApply` runs right before
   * the first switch-on is applied (the ad and ad set are switched on before the campaign).
   */
  const switchOnAmbiguous = async (applied: boolean, o: { beforeApply?: () => Promise<void> } = {}) => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    const writes: string[] = [];
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (typeof prop !== "string" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (prop === "setStatus" && args[2] === "ACTIVE") {
              if (!writes.length) await o.beforeApply?.(); // before the first switch-on applies: everything is still paused
              writes.push(`setStatus:${String(args[0])}:${String(args[1])}`);
              if (applied && args[0] === "campaign") {
                await v.apply(target, args);
                throw new MetaApiError("ambiguous", "Network failure or timeout on setStatus: AbortError");
              }
              if (!applied) throw new MetaApiError("ambiguous", "Network failure or timeout on setStatus: AbortError");
            }
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    await cutoff(TEN, factory);
    const a = byMove(await actionsNow(), launch);
    const t = await cycleTest();
    const [b] = await db()<{ launch_id: string; proposal_id: string }[]>`select launch_id, proposal_id from schedule_batches where id = ${t.batch_id}`;
    const created = (await db()<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${b.launch_id} and meta_id is not null
      and (step_key in ('campaign', 'adset') or step_key like 'adset:%' or step_key like 'ad:%')`);
    const reservation = async () => (await db()<{ status: string }[]>`select status from budget_reservations where proposal_id = ${b.proposal_id}`)[0]?.status;
    return { a, t, b, created, reservation, writes };
  };

  it("C1: an ambiguous switch-on that did reach Meta: unconfirmed, money kept, and the next refresh follows the live test", async () => {
    const { a, t, created, reservation, writes } = await switchOnAmbiguous(true);
    try {
      expect(writes.some((w) => w.startsWith("setStatus:campaign:"))).toBe(true);
      expect(created.length).toBeGreaterThanOrEqual(3);
      expect(a.execStatus).toBe("ambiguous");
      expect(t.state).toBe("unknown");
      expect(await reservation()).toBe("held");
      const [alert] = await db()<{ kind: string; body: string }[]>`select kind, body from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_unconfirmed:${a.id}`} and resolved_at is null`;
      expect(alert?.kind).toBe("cycle_unconfirmed");
      for (const s of created) expect(alert.body).toContain(s.meta_id);
      // the next refresh sees it live and follows it again, with no write
      const c = countingFactory();
      await setNow(at(NEXT, "00:00"));
      await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: c.factory });
      expect((await cycleTest()).state).toMatch(/^(scheduled|testing)$/);
      expect(await reservation()).toBe("committed");
      expect(byMove(await actionsNow(), a.moveId!).execStatus).toBe("executed");
      expect(c.writes).toEqual([]);
    } finally {
      await archive(created.map((s) => s.meta_id));
    }
  });

  it("C1: a structure sync that listed the launch before its switch-on applied is not proof that it failed", async () => {
    const { a, created, reservation } = await switchOnAmbiguous(true, { beforeApply: async () => { await syncStructure(brand, acct); } }); // starts after the claim, sees everything paused
    try {
      expect((await cycleTest()).state).toBe("unknown");
      await sys((tx) => reconcileTests(tx, brand, at(D, "22:10")));          // no newer sync: that one must not count
      expect((await cycleTest()).state).toBe("unknown");
      expect(await reservation()).toBe("held");
      expect(byMove(await actionsNow(), a.moveId!).execStatus).toBe("ambiguous");
      await setNow(at(NEXT, "00:00"));
      await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: countingFactory().factory }); // a sync started afterwards finds it active
      expect((await cycleTest()).state).toMatch(/^(scheduled|testing)$/);
      expect(await reservation()).toBe("committed");
    } finally { await archive(created.map((s) => s.meta_id)); }
  });

  it("C1: an ambiguous switch-on that never applied: unknown at first, then failed with its money released", async () => {
    const { a, t, created, reservation } = await switchOnAmbiguous(false);
    try {
      expect(created.length).toBeGreaterThanOrEqual(3);
      expect(a.execStatus).toBe("ambiguous");
      expect(t.state).toBe("unknown");
      expect(await reservation()).toBe("held");
      const c = countingFactory();
      await setNow(at(NEXT, "00:00"));
      await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: c.factory });
      expect((await cycleTest()).state).toBe("failed");
      expect(await reservation()).toBe("released");
      expect(byMove(await actionsNow(), a.moveId!)).toMatchObject({ execStatus: "failed", skipReason: "The launch did not reach Meta" });
      const [n] = await db()<{ n: number }[]>`select count(*)::int as n from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_unconfirmed:${a.id}`} and resolved_at is null`;
      expect(n.n).toBe(0);
      expect(c.writes).toEqual([]);
    } finally {
      await archive(created.map((s) => s.meta_id));
    }
  });


  it("I5: a lost switch-on first read back after its window ended without delivery: one event, the test failed, and the next refresh changes nothing", async () => {
    const { a, t, created } = await switchOnAmbiguous(true);
    try {
      expect(t.state).toBe("unknown");
      // nothing it created ever delivers, and no refresh runs until after its window has ended
      await db()`update demo_meta_state set data = data - 'activated_on' where meta_id = any(${created.map((x) => x.meta_id)})`;
      const it0 = await itemOf(t.batch_id);
      const after = new Date(it0.slot_end!.getTime() + 3_600_000);
      const events = async () => (await db()<{ to_status: string }[]>`select to_status from schedule_events where item_id = ${it0.id} order by created_at, id`).map((e) => e.to_status);
      const before = (await events()).length;
      const refresh = async (when: Date) => {
        await setNow(when);
        const c = countingFactory();
        await refreshData(brand, when, { caller: "test", factory: c.factory });
        expect(c.writes).toEqual([]);
      };
      await refresh(after);
      const first = (await events()).slice(before);
      expect(first.filter((e) => e === "meta_scheduled")).toHaveLength(1);
      expect((await itemOf(t.batch_id)).status).toBe("missed");
      expect((await cycleTest()).state).toBe("failed");
      expect(byMove(await actionsNow(), a.moveId!).execStatus).toBe("executed");
      // a second refresh: the item stays missed, no new event, the test stays failed
      await refresh(new Date(after.getTime() + 6 * 3_600_000));
      expect((await events()).slice(before)).toEqual(first);
      expect((await itemOf(t.batch_id)).status).toBe("missed");
      expect((await cycleTest()).state).toBe("failed");
    } finally {
      await archive(created.map((s) => s.meta_id));
    }
  });

  it("a lost-answer launch read back live closes its launch-failed alert", async () => {
    const { a, t, created } = await switchOnAmbiguous(true);
    try {
      expect(t.state).toBe("unknown");
      const [b] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${t.batch_id}`;
      const alertOf = async (key: string) => (await db()<{ resolved_at: Date | null }[]>`select resolved_at from alerts where brand_id = ${brand} and dedupe_key = ${key} order by created_at desc limit 1`)[0];
      const failedKey = `launch_failed:${t.batch_id}:${b.version}`;
      expect(await alertOf(failedKey)).toMatchObject({ resolved_at: null });
      expect(await alertOf(`cycle_unconfirmed:${a.id}`)).toMatchObject({ resolved_at: null });
      await setNow(at(NEXT, "00:00"));
      await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: countingFactory().factory });
      expect((await cycleTest()).state).toMatch(/^(scheduled|testing)$/);
      expect((await alertOf(failedKey)).resolved_at).not.toBeNull();
      expect((await alertOf(`cycle_unconfirmed:${a.id}`)).resolved_at).not.toBeNull();
    } finally {
      await archive(created.map((s) => s.meta_id));
    }
  });

  it("a launch only partly on Meta asks the owner to act, without names or ids", async () => {
    const launch = await launchMove();
    await published([moveOf("pause", TEST), launch]);
    // the ad set is created but its answer is lost, and the search for it fails too: the launch stops with the campaign and
    // ad set on Meta and no ad
    await DemoAdapter.injectFault(db(), "partly_adset", { type: "write_timeout_after_apply", op: "createAdSet", times: 1 });
    const h = hookFactory((prop, args) => {
      if (prop === "findByClientRef" && args[1] === "adset") throw new MetaApiError("transient", "Meta is temporarily unavailable");
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), launch);
    const t = await cycleTest();
    let created: string[] = [];
    try {
      expect(a.execStatus).toBe("ambiguous");
      expect(t.state).toBe("unknown");
      await setNow(at(NEXT, "00:00"));
      await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: countingFactory().factory });
      const [b] = await db()<{ launch_id: string; name: string | null }[]>`select launch_id, name from schedule_batches where id = ${t.batch_id}`;
      const steps = await db()<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${b.launch_id} and meta_id is not null
        and (step_key in ('campaign', 'adset') or step_key like 'adset:%' or step_key like 'ad:%')`;
      created = steps.map((x) => x.meta_id);
      expect(steps.map((x) => x.step_key.replace(/:.*/, "")).sort()).toEqual(["adset", "campaign"]);
      const alerts = await db()<{ kind: string; title: string; body: string; dedupe_key: string }[]>`
        select kind, title, body, dedupe_key from alerts where brand_id = ${brand} and kind = 'launch_partly_on' and resolved_at is null`;
      expect(alerts).toEqual([{
        kind: "launch_partly_on", dedupe_key: `launch_partly:${a.id}`, title: "A test launch is only partly on Meta",
        body: "Meta has the campaign and ad set of tonight's test but not all of it. Nothing of it can spend: it was left paused. Ads Pilot will not send it again or remove it. Remove it in Ads Manager if you do not want it.",
      }]);
      const body = alerts[0].body;
      // no id of anything on the simulated Meta, and not the name of what this launch created
      const onMeta = await db()<{ meta_id: string; name: string | null }[]>`select meta_id, data->>'name' as name from demo_meta_state where kind not in ('fault', 'counter')`;
      for (const o of onMeta) {
        expect(body).not.toContain(o.meta_id);
        if (o.name && created.includes(o.meta_id)) expect(body).not.toContain(o.name);
      }
      if (b.name) expect(body).not.toContain(b.name);
      // a second refresh raises it no second time
      await setNow(at(NEXT, "06:00"));
      await refreshData(brand, at(NEXT, "06:00"), { caller: "test", factory: countingFactory().factory });
      const [n] = await db()<{ n: number }[]>`select count(*)::int as n from alerts where brand_id = ${brand} and dedupe_key = ${`launch_partly:${a.id}`}`;
      expect(n.n).toBe(1);
    } finally {
      await DemoAdapter.clearFaults(db());
      await archive(created);
    }
  });

  it("a failed test never turns a scheduled batch into failed", async () => {
    // a lost switch-on read back live (its batch scheduled), then its window ends without delivery: the test fails
    const { t, created } = await switchOnAmbiguous(true);
    try {
      await db()`update demo_meta_state set data = data - 'activated_on' where meta_id = any(${created.map((x) => x.meta_id)})`;
      const it0 = await itemOf(t.batch_id);
      const after = new Date(it0.slot_end!.getTime() + 3_600_000);
      await setNow(after);
      await refreshData(brand, after, { caller: "test", factory: countingFactory().factory });
      expect((await cycleTest()).state).toBe("failed");
      const [b] = await db()<{ status: string }[]>`select status from schedule_batches where id = ${t.batch_id}`;
      expect(b.status).toBe("scheduled");
    } finally {
      await archive(created.map((s) => s.meta_id));
    }
  });

  it("no lifecycle refresh writes to Meta", async () => {
    await launched();
    const c = countingFactory();
    for (const hm of ["00:00", "06:00", "12:00", "18:00"]) {
      await setNow(at(NEXT, hm));
      await refreshData(brand, at(NEXT, hm), { caller: "test", factory: c.factory });
    }
    expect(c.writes).toEqual([]);
    expect((await cycleTest()).state).not.toBe("launching");
  });
});

describe("promotion end date and unknown writes (task 8)", () => {
  const readyTest = async () => (await db()<{ id: string; state: string }[]>`select id, state from discovery_tests where brand_id = ${brand} and idempotency_key = 'co:ready'`)[0];
  const committed = async () => {
    const [auth] = await db()<CycleAuthorization[]>`select * from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    return (await sys(async (tx) => accountSlots(tx, brand, acct, "PHP", auth, await appNow(tx)))).committedMinor;
  };
  const endTimeOnMeta = async (metaId: string) => (await db()<{ end_time: string | null }[]>`select data->>'end_time' as end_time from demo_meta_state where meta_id = ${metaId}`)[0].end_time;
  const reservationOf = async (proposalId: string | null) => (await db()<{ status: string }[]>`select status from budget_reservations where proposal_id = ${proposalId}`)[0]?.status;

  /**
   * The demo adapter, except that `op` times out: with `applies` the call reaches Meta first. The next two reads of the
   * object then fail too, so the outcome stays unknown at the cutoff.
   */
  function timeoutOn(op: string, applies: boolean): { factory: AdapterFactory; writes: string[] } {
    const writes: string[] = [];
    let failReads = 0;
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (typeof prop !== "string" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (prop === "getObject" && failReads > 0) { failReads -= 1; throw new MetaApiError("transient", "Meta is temporarily unavailable"); }
            if (/^set/.test(prop)) writes.push(`${prop}:${String(prop === "setAdSetSchedule" ? args[0] : args[1])}`);
            if (prop === op) {
              if (applies) await v.apply(target, args);
              failReads = 2;
              throw new MetaApiError("ambiguous", `Network failure or timeout on ${prop}: AbortError`);
            }
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    return { factory, writes };
  }

  it("a promotion extends the end date, reads it back, and only then is the test scaling; its slot is freed once", async () => {
    const p = await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const inc = byMove(p.actions, moveOf("budget_increase", READY));
    const [auth] = await db()<{ expires_at: Date }[]>`select expires_at from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    expect(inc.proposed).toMatchObject({ endTime: auth.expires_at.toISOString() });
    const before = await committed();
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).execStatus).toBe("executed");
    expect(await endTimeOnMeta(READY)).toBe(auth.expires_at.toISOString());
    expect((await readyTest()).state).toBe("scaling");
    expect(await committed()).toBe(before - 30000n);
    const n = c.writes.length;
    await cutoff(at(D, "22:30"), c.factory);
    expect(c.writes.length).toBe(n);
    expect((await readyTest()).state).toBe("scaling");
    expect(await committed()).toBe(before - 30000n);
  });

  it("a confirmed increase leaves one typed record tied to its proposal and plan action", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await cutoff(TEN, countingFactory().factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("executed");
    const rows = await db()<{ kind: string; previous_budget_minor: bigint; new_budget_minor: bigint; status: string; proposal_id: string; plan_action_id: string; baseline_days: number;
      effective_at: Date; account_timezone: string; baseline_from: Date | string; test_id: string | null }[]>`select * from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${READY}`;
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r).toMatchObject({ kind: "promotion", status: "unresolved", proposal_id: (a.receipt as { proposal_id: string }).proposal_id, plan_action_id: a.id, baseline_days: 3, account_timezone: "Asia/Manila" });
    expect(BigInt(r.previous_budget_minor)).toBe(30000n);
    expect(BigInt(r.new_budget_minor)).toBe(45000n);
    expect(Math.abs(new Date(r.effective_at).getTime() - TEN.getTime())).toBeLessThan(5 * 60_000);
    expect(r.test_id).toBe((await readyTest()).id);
    await cutoff(at(D, "22:30"));
    expect(await db()`select id from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${READY}`).toHaveLength(1);
  });

  const mirrorBudget = async (metaId: string) => String((await db()<{ daily_budget_minor: bigint }[]>`select daily_budget_minor from meta_objects where meta_id = ${metaId}`)[0].daily_budget_minor);
  const incompleteAlert = async (proposalId: string | null) => (await db()<{ title: string; body: string }[]>`
    select title, body from alerts where brand_id = ${brand} and dedupe_key = ${`promotion_incomplete:${proposalId}`}`)[0];

  it("a promotion whose end date does not read back is not scaling; the raised budget is mirrored and the owner is told", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const h = hookFactory((prop) => { if (prop === "setAdSetSchedule") throw new MetaApiError("invalid", "x"); });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("failed");
    expect((await readyTest()).state).toBe("ready_to_scale");
    // the budget did go up on Meta: the mirror shows it, so the ledger still counts it
    expect(await mirrorBudget(READY)).toBe(String(a.proposed!.dailyBudgetMinor));
    const alert = await incompleteAlert(a.proposalId);
    expect(alert.title).toBe("Promotion of Cutoff ready test did not complete");
    expect(alert.body).toMatch(/^The daily budget of Cutoff ready test went up to PHP 450\.00, but its end date did not move: it still has no end date, not .+\. The promotion did not complete, so it is not scaling\.$/);
  });

  it("a promotion whose end date fails and whose read-back fails too stays unknown, its money held, until a later read settles it", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    let failRead = 0;
    const h = hookFactory((prop) => {
      if (prop === "getObject" && failRead > 0) { failRead -= 1; throw new MetaApiError("transient", "Meta is temporarily unavailable"); }
      if (prop === "setAdSetSchedule") { failRead = 1; throw new MetaApiError("invalid", "x"); }
    });
    await cutoff(TEN, h.factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("ambiguous");
    expect((await db()<{ status: string }[]>`select status from proposals where id = ${a.proposalId}`)[0].status).toBe("ambiguous");
    expect(await reservationOf(a.proposalId)).toBe("held");
    const c = countingFactory();
    expect((await reconcileUnknownWrites(brand, at(NEXT, "00:05"), c.factory)).settled).toEqual([{ proposalId: a.proposalId, outcome: "failed" }]);
    expect(await mirrorBudget(READY)).toBe(String(a.proposed!.dailyBudgetMinor));
    expect(await reservationOf(a.proposalId)).toBe("released");
    expect(await incompleteAlert(a.proposalId)).toBeTruthy();
    expect((await readyTest()).state).toBe("ready_to_scale");
    expect(c.writes).toEqual([]);
  });

  it("an unknown budget write is settled by a later read-back and never sent again", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    // the whole change reaches Meta (budget, then end date), but the answer to its last write is lost
    const t = timeoutOn("setAdSetSchedule", true);
    await cutoff(TEN, t.factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("ambiguous");
    expect(await reservationOf(a.proposalId)).toBe("held");
    expect((await readyTest()).state).toBe("ready_to_scale");
    const c = countingFactory();
    const r = await reconcileUnknownWrites(brand, at(NEXT, "00:05"), c.factory);
    expect(r).toEqual({ settled: [{ proposalId: a.proposalId, outcome: "executed" }], stillUnknown: 0 });
    expect(await reservationOf(a.proposalId)).toBe("committed");
    const after = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(after.execStatus).toBe("executed");
    expect(after.receipt).toMatchObject({ outcome: "reconciled", proposal_id: a.proposalId });
    expect(c.writes).toEqual([]);
    // settled once: a second pass finds nothing, and the cutoff never sends it again
    expect(await reconcileUnknownWrites(brand, at(NEXT, "00:06"), c.factory)).toEqual({ settled: [], stillUnknown: 0 });
    await cutoff(at(D, "22:30"), c.factory);
    expect(c.writes).toEqual([]);
    // the promotion is now verified, so the test scales
    await sys((tx) => reconcileTests(tx, brand, at(NEXT, "00:07")));
    expect((await readyTest()).state).toBe("scaling");
  });

  const unrecorded = async (actionId: string) => (await db()<{ body: string }[]>`
    select body from alerts where brand_id = ${brand} and kind = 'cycle_increase_unrecorded' and dedupe_key = ${`cycle_increase_unrecorded:${actionId}`}`)[0];
  const recordsOf = async (metaId: string) => db()<{ id: string; proposal_id: string }[]>`select id, proposal_id from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${metaId}`;

  it("a settled unknown increase gets its audit row and its increase record exactly once", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await cutoff(TEN, timeoutOn("setAdSetSchedule", true).factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("ambiguous");
    expect(await recordsOf(READY)).toEqual([]);
    const c = countingFactory();
    expect((await reconcileUnknownWrites(brand, at(NEXT, "00:05"), c.factory)).settled).toEqual([{ proposalId: a.proposalId, outcome: "executed" }]);
    const audits = await db()<{ detail: { before: { daily_budget_minor: unknown }; reconciled?: boolean } }[]>`
      select detail from audit_log where proposal_id = ${a.proposalId} and action = 'execution.change_budget' and actor = 'system:reconcile'`;
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toMatchObject({ reconciled: true });
    expect(await recordsOf(READY)).toEqual([{ id: expect.any(String), proposal_id: a.proposalId }]);
    expect(await unrecorded(a.id)).toBeUndefined();
    // a second reconcile adds nothing
    expect(await reconcileUnknownWrites(brand, at(NEXT, "00:06"), c.factory)).toEqual({ settled: [], stillUnknown: 0 });
    expect(await recordsOf(READY)).toHaveLength(1);
    expect(await db()`select id from audit_log where proposal_id = ${a.proposalId} and actor = 'system:reconcile'`).toHaveLength(1);
    expect(c.writes).toEqual([]);
  });

  it("a record that fails after a read-back never undoes the settlement, and the next unknown write is still settled", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await cutoff(TEN, timeoutOn("setAdSetSchedule", true).factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("ambiguous");
    // a second unknown write, after it in the same run: a pause of TEST that never reached Meta
    const [other] = await db()<{ id: string }[]>`
      insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status)
      values (${brand}, 'pause', 'adset', ${TEST}, ${db().json({ ad_account_id: acct })}, 'Pause', 'cycle:pause', 'agent:cycle', 'h-second', ${`second-unknown:${a.id}`}, 'ambiguous')
      returning id`;
    // writing the increase record fails (a database error), for this ad set only
    await db().unsafe(`create or replace function test_fail_increase_record() returns trigger language plpgsql as $$
      begin if new.budget_owner_meta_id = '${READY}' then raise exception 'simulated record failure'; end if; return new; end $$`);
    await db().unsafe(`create trigger test_fail_increase_record before insert on increase_records for each row execute function test_fail_increase_record()`);
    try {
      const r = await reconcileUnknownWrites(brand, at(NEXT, "00:05"), countingFactory().factory);
      expect(r.settled).toEqual([{ proposalId: a.proposalId, outcome: "executed" }, { proposalId: other.id, outcome: "failed" }]);
    } finally {
      await db().unsafe(`drop trigger if exists test_fail_increase_record on increase_records`);
      await db().unsafe(`drop function if exists test_fail_increase_record()`);
    }
    expect((await db()<{ status: string }[]>`select status from proposals where id = ${a.proposalId}`)[0].status).toBe("executed");
    expect(await reservationOf(a.proposalId)).toBe("committed");
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).execStatus).toBe("executed");
    expect(await recordsOf(READY)).toEqual([]);
    expect((await unrecorded(a.id))?.body).toMatch(/simulated record failure/);
  });

  it("an increase whose record is refused at the cutoff stays executed, the owner is told, and the next plan holds it", async () => {
    const p = await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const inc = byMove(p.actions, moveOf("budget_increase", READY));
    // the budget before the change on record disagrees with what was on Meta when it ran (the executor's audit row)
    await db()`update plan_actions set previous = ${db().json({ dailyBudgetMinor: "29000" })} where id = ${inc.id}`;
    await cutoff(TEN, countingFactory().factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("executed");
    expect(await recordsOf(READY)).toEqual([]);
    expect((await unrecorded(a.id))?.body).toMatch(/does not match what was on Meta when it ran/);
    // past the cooldown, the next plan holds the ad set: no verified record
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at("2026-12-15", "12:00")));
    expect(e.allowedMoves.some((m) => m.metaId === READY && (m.kind === "budget_increase" || m.kind === "budget_decrease"))).toBe(false);
    expect(e.holds).toContainEqual(expect.objectContaining({ subject: "Cutoff ready test", reason: "No verified record of the last increase on Cutoff ready test, so it is not raised or reversed automatically." }));
  });

  it("an unknown write that did not apply is released", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const t = timeoutOn("setDailyBudget", false);
    await cutoff(TEN, t.factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("ambiguous");
    expect(await reservationOf(a.proposalId)).toBe("held");
    // the end date was never sent after the unknown budget write
    expect(t.writes.filter((w) => w.startsWith("setAdSetSchedule"))).toEqual([]);
    const c = countingFactory();
    const r = await reconcileUnknownWrites(brand, at(NEXT, "00:05"), c.factory);
    expect(r.settled).toEqual([{ proposalId: a.proposalId, outcome: "failed" }]);
    expect(await reservationOf(a.proposalId)).toBe("released");
    const after = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(after).toMatchObject({ execStatus: "failed", skipReason: "Read back later: the change is not on Meta" });
    expect(c.writes).toEqual([]);
    expect((await readyTest()).state).toBe("ready_to_scale");
  });

  it("I6: an unknown write whose ad set no longer exists on Meta is settled failed, its money released and its alert resolved", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const t = timeoutOn("setDailyBudget", false);
    await cutoff(TEN, t.factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(a.execStatus).toBe("ambiguous");
    expect(await reservationOf(a.proposalId)).toBe("held");
    // the read-back of the ad set (getObject("adset", READY)) answers that it does not exist
    const c = countingFactory({ fail: { adset: () => new MetaApiError("not_found", `Object ${READY} does not exist`, { code: 100 }) } });
    const r = await reconcileUnknownWrites(brand, at(NEXT, "00:05"), c.factory);
    expect(r).toEqual({ settled: [{ proposalId: a.proposalId, outcome: "failed" }], stillUnknown: 0 });
    expect(await reservationOf(a.proposalId)).toBe("released");
    const [p] = await db()<{ status: string; status_reason: string }[]>`select status, status_reason from proposals where id = ${a.proposalId}`;
    expect(p).toEqual({ status: "failed", status_reason: "The object no longer exists on Meta" });
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY))).toMatchObject({ execStatus: "failed", skipReason: "The object no longer exists on Meta" });
    expect(await db()`select 1 from alerts where brand_id = ${brand} and dedupe_key = ${`ambiguous:${a.proposalId}`} and resolved_at is null`).toHaveLength(0);
    expect(c.writes).toEqual([]);
    // settled once: a later call finds nothing to do
    expect(await reconcileUnknownWrites(brand, at(NEXT, "06:05"), countingFactory().factory)).toEqual({ settled: [], stillUnknown: 0 });
  });

  it("an unknown budget write that did apply, end date never sent: unknown while Meta cannot be read, then settled failed with the raised budget mirrored", async () => {
    await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await cutoff(TEN, timeoutOn("setDailyBudget", true).factory);
    const a = byMove(await actionsNow(), moveOf("budget_increase", READY));
    // every ad set read fails (countingFactory keys a read by its first text argument, the level)
    const down = countingFactory({ fail: { adset: () => new MetaApiError("transient", "Meta is temporarily unavailable") } });
    expect(await reconcileUnknownWrites(brand, at(NEXT, "00:05"), down.factory)).toEqual({ settled: [], stillUnknown: 1 });
    expect(await reservationOf(a.proposalId)).toBe("held");
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).execStatus).toBe("ambiguous");
    expect(down.writes).toEqual([]);
    // a later read works: the budget is on Meta but the end date is not, so the promotion did not complete
    const c = countingFactory();
    expect((await reconcileUnknownWrites(brand, at(NEXT, "00:10"), c.factory)).settled).toEqual([{ proposalId: a.proposalId, outcome: "failed" }]);
    expect(await mirrorBudget(READY)).toBe(String(a.proposed!.dailyBudgetMinor));
    expect(await reservationOf(a.proposalId)).toBe("released");
    expect(await incompleteAlert(a.proposalId)).toBeTruthy();
    await sys((tx) => reconcileTests(tx, brand, at(NEXT, "00:11")));
    expect((await readyTest()).state).toBe("ready_to_scale");
    expect(c.writes).toEqual([]);
  });
});
