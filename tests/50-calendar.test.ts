import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db, drain, sys } from "./helpers";
import { sha256Hex } from "@/lib/crypto";
import { makeDemoVideo } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { syncLocalAssets } from "@/library/sync";
import { advanceTests, DiscoveryError, hypothesisFor, OPEN_STATES, reconcileTests, refreshCandidates, testCreative, tryApprove } from "@/autopilot/discovery";
import { withdrawAction } from "@/cycle/expire";
import { appNow } from "@/lib/clock";
import { calendarSentence, maxCommitment, calendarFrom, DAYS_TOO_FEW } from "@/cycle/calendar";
import { START_TOO_EARLY } from "@/cycle/plans";
import { approvedAudience, at, baseAuthorization, countingFactory, cycleBrand, cycleSeed, setNow, stampSync } from "./cycle-helpers";
import { approvedAudiences, AUDIENCE_GONE, audienceName, SECOND_AUDIENCE_OFF } from "@/cycle/audiences";
import { untrustedText } from "@/lib/untrusted";
import { activeAuthorization, CYCLE_ACTIONS, revokeCycleAuthorization, saveCycleAuthorization } from "@/cycle/authorization";
import { revokeAuthorizationAction } from "@/app/b/[brandId]/autopilot/actions";

// the Autopilot page's server action runs with a real session cookie (the role is read live from the database)
const session = vi.hoisted(() => ({ token: "", Redirected: class extends Error { constructor(readonly url: string) { super(`redirect ${url}`); } } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (session.token ? { value: session.token } : undefined) }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new session.Redirected(url); } }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
import type { DemoIds } from "@/demo/seed";
import { decisionEvidence } from "@/cycle/evidence";
import { currentPlans, editAction, moveDisapprovedToday, publishPlans, reviewAction, submitPlan, toAction, type PlanActionRow } from "@/cycle/plans";
import { DAYS_CHANGED, MAX_LOWERED, revalidatePlans } from "@/cycle/revalidate";
import { runCutoff } from "@/cycle/cutoff";
import { getSettings, saveSettings } from "@/autopilot/settings";
import { calendarLine } from "@/ui/cycle/labels";
import type { AdapterFactory } from "@/domain/executor";
import { adapterForConnection } from "@/meta";
import type { MetaAdapter } from "@/meta/types";
import { MetaApiError } from "@/meta/errors";

/**
 * The noon plan sets the calendar (brief step 8; decisions 9 to 12 and 16): each launch move carries its exact Manila start
 * and end, its daily amount, the most it can spend and when its first verdict can be made; the first submitted version stores
 * them, and the review card shows them. Candidates beyond today's open slots are listed as "next up", never as moves.
 * cycleBrand(): PHP 5,000 a day (PHP 1,000 for tests), PHP 300 a test, 5 days, PHP 1,200 a test at most. Demo data only.
 */
const D = "2026-12-12";
const NOON = at(D, "12:00");
const PHP = (n: number) => BigInt(Math.round(n * 100));

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let seed: ReturnType<typeof cycleSeed>;
/** The candidate plannedLaunch() used: its key, its launch move id and its plan action's id. */
let K: string;
let K_MOVE: string;
let K_ID: string;

beforeAll(async () => {
  ({ brand, acct, ids, owner } = await cycleBrand());
  await setNow(NOON);
  seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
  for (const [name, rank] of [["Creative A", 90], ["Creative B", 80], ["Creative C", 70], ["Creative D", 60], ["Creative E", 50]] as const) await seed.candidate(name, rank);
});

/** Submitted at noon and published at 8 PM of `day` (one plan per account and Manila day). */
async function plan(moveIds: string[], day = D, o: { keep?: boolean } = {}) {
  if (!o.keep) await endEarlierTests();
  // one plan per account and Manila day, one cutoff per slot: an earlier case's plan of this day and its run are removed
  await db()`delete from daily_plans where brand_id = ${brand} and ad_account_meta_id = ${acct} and cycle_date = ${day}`;
  await db()`delete from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
  await setNow(at(day, "12:00"));
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Calendar case", actions: moveIds.map((m) => ({ move_id: m })) }, at(day, "12:00"), "test"));
  expect(rejected).toEqual([]);
  await sys((tx) => publishPlans(tx, brand, at(day, "20:00"), "test"));
  const [p] = await sys((tx) => currentPlans(tx, brand, day));
  expect(p.status).toBe("published");
  return p;
}
/** An earlier case's cycle test is over, so its budget leaves room for this day's test. */
async function endEarlierTests() {
  await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and state <> 'cancelled'`;
  await db()`update budget_reservations set status = 'released' where brand_id = ${brand} and status in ('held', 'committed')`;
  // and its ad set no longer spends
  await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED' where brand_id = ${brand} and level = 'adset'
    and meta_id in (select adset_meta_id from discovery_tests where brand_id = ${brand} and created_by = 'agent:cycle' and adset_meta_id is not null)`;
  await db()`update schedule_items set status = 'completed' where brand_id = ${brand} and status in ('meta_scheduled', 'eligible', 'delivering')`;
}
/**
 * Plans the top (or, with `other`, the next) candidate's launch on `day` and returns its action; sets K, K_MOVE and K_ID.
 * With `keep`, earlier cases' tests are left as they are (one already on Meta stays scheduled).
 */
async function plannedLaunch(day = D, o: { other?: boolean; keep?: boolean } = {}): Promise<PlanActionRow> {
  if (!o.keep) await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and state <> 'cancelled'`;
  // an earlier case's plan of this day is replaced (plan() removes it), so its launch does not count as already planned
  await db()`delete from daily_plans where brand_id = ${brand} and ad_account_meta_id = ${acct} and cycle_date = ${day}`;
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(day, "12:00")));
  const m = e.allowedMoves.filter((x) => x.kind === "launch_test")[o.other ? 1 : 0];
  const p = await plan([m.moveId], day, { keep: o.keep });
  const a = p.actions.find((x) => x.kind === "launch_test")!;
  K = m.candidateKey!;
  K_MOVE = m.moveId;
  K_ID = a.id;
  return a;
}
/** The 10 PM cutoff (fresh data stamped half an hour before). */
async function cutoff(now: Date, factory?: AdapterFactory) {
  await stampSync(brand, acct, new Date(now.getTime() - 30 * 60_000));
  await setNow(now);
  return runCutoff(brand, now, { caller: "test", factory });
}
async function actionOf(id: string): Promise<PlanActionRow> {
  const [r] = await db()`select * from plan_actions where id = ${id}`;
  return toAction(r as never);
}

describe("the noon plan sets the calendar", () => {
  it("PHP 5,000 with 20% for tests and PHP 300 a slot: three tests, PHP 100 left, each with its dates and commitment", async () => {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    const s = await sys((tx) => getSettings(tx, brand));
    const launches = e.allowedMoves.filter((m) => m.kind === "launch_test");
    expect(launches).toHaveLength(3);
    for (const m of launches) expect(m.proposed).toMatchObject({ dailyBudgetMinor: "30000", startAt: at(D, "22:30").toISOString(), endAt: at("2026-12-17", "22:30").toISOString(),
      maxCommitmentMinor: "120000", nextCheckAt: new Date(at(D, "22:30").getTime() + s.conversionLagHours * 3_600_000).toISOString(), audienceRef: "broad" });
    expect(e.ledger).toMatchObject({ allocationMinor: "100000", openSlots: 3, unassignedMinor: "10000" });
    expect(e.nextUp.map((n) => n.rank)).toEqual([4, 5]);
    expect(e.nextUp[0].earliestStartAt).toBe(at("2026-12-13", "22:30").toISOString());
    // the reason states the exact times, the planned spend (amount a day times days) and, lower, the pause point (Part 2 final I1)
    expect(launches[0].reason!.endsWith("Starts Dec 12, 10:30 PM, ends Dec 17, 10:30 PM (Manila). PHP 300.00 a day for 5 days is PHP 1,500.00. It is paused once PHP 1,200.00 is spent, checked at the nightly run.")).toBe(true);
    expect(launches[0].reason).not.toMatch(/at most/i);
    expect(launches[0].metrics).toMatchObject({ days: 5, startReason: "Earliest slot: 30 minutes after tonight's 10:00 PM run. Results are daily, so there is no timing evidence yet." });
    // the hypothesis is built from the candidate's own fields: its name, never an internal id, and never a URL
    expect(launches[0].proposed.hypothesis).toBe(`Drive creative "Creative A" with the hook "Creative A" can sell RD Masterclass at or below the cost per purchase limit when run on its own to a broad audience.`.replace("RD Masterclass", String((await db()`select name from offers where id = ${ids.offers.masterclass}`)[0].name)));
  });

  it("the first submitted version stores start, end, commitment, hypothesis and next check; ideas for later store nothing", async () => {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    const ids3 = e.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => ({ move_id: m.moveId }));
    const { plan } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Three tests.", actions: ids3 }, NOON, "test"));
    const rows = await db()`select start_at, end_at, max_commitment_minor::text as max_commitment_minor, next_check_at, hypothesis, audience_ref from plan_actions where plan_id = ${plan.id}`;
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toMatchObject({ start_at: at(D, "22:30"), end_at: at("2026-12-17", "22:30"), max_commitment_minor: "120000", audience_ref: "broad" });
    expect(rows.every((r) => r.hypothesis && r.next_check_at)).toBe(true);
    expect((await db()`select count(*)::int as n from budget_reservations where brand_id = ${brand}`)[0].n).toBe(0);
  });

  it("full capacity: no launch, and the hold says how much is left", async () => {
    for (const k of [1, 2, 3]) await seed.discoveryTest({ adset: `as_full_${k}`, campaign: `c_full_${k}`, state: "testing", daily: PHP(300), startedAt: at("2026-12-11", "10:00"), key: `full:${k}` });
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(e.allowedMoves.some((m) => m.kind === "launch_test")).toBe(false);
    const testing = e.holds.find((h) => h.subject === "Testing");
    expect(testing?.reason).toMatch(/PHP 100\.00 is left, less than one PHP 300\.00 test\.$/);
  });

  it("one existing commitment: two tests, PHP 100 left", async () => {
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and idempotency_key in ('full:2', 'full:3')`;
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(e.allowedMoves.filter((m) => m.kind === "launch_test")).toHaveLength(2);
    expect(e.ledger.unassignedMinor).toBe("10000");
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and idempotency_key = 'full:1'`;
  });

  it("an owner edit re-dates through the same rule, a smaller daily amount lowers the most it can spend, and 6 PM keeps it", async () => {
    const DAY = "2026-12-13";
    const a = await plannedLaunch(DAY);
    expect(a).toMatchObject({ startAt: at(DAY, "22:30"), endAt: at("2026-12-18", "22:30"), maxCommitmentMinor: PHP(1200) });
    // a later start: its end and next check move with it
    const v2 = await sys((tx) => editAction(tx, brand, owner, K_ID, { startAt: at("2026-12-14", "09:00") }, at(DAY, "20:30")));
    const [b] = (await sys((tx) => currentPlans(tx, brand, DAY))).find((p) => p.id === v2.id)!.actions;
    expect(b).toMatchObject({ startAt: at("2026-12-14", "09:00"), endAt: at("2026-12-19", "09:00"), maxCommitmentMinor: PHP(1200), hypothesis: a.hypothesis, audienceRef: "broad" });
    // PHP 200 a day for the same 5 days: PHP 1,000, under the PHP 1,200 maximum
    const v3 = await sys((tx) => editAction(tx, brand, owner, b.id, { dailyBudgetMinor: PHP(200) }, at(DAY, "20:35")));
    const [c] = (await sys((tx) => currentPlans(tx, brand, DAY))).find((p) => p.id === v3.id)!.actions;
    expect(c).toMatchObject({ startAt: at("2026-12-14", "09:00"), endAt: at("2026-12-19", "09:00"), maxCommitmentMinor: PHP(1000) });
    // no start chosen: back to the earliest slot
    const v4 = await sys((tx) => editAction(tx, brand, owner, c.id, { startAt: null }, at(DAY, "20:40")));
    const [d] = (await sys((tx) => currentPlans(tx, brand, DAY))).find((p) => p.id === v4.id)!.actions;
    expect(d).toMatchObject({ startAt: at(DAY, "22:30"), endAt: at("2026-12-18", "22:30"), maxCommitmentMinor: PHP(1000) });
    expect(d.moveId).toBe(K_MOVE);
    expect(K).toBe(d.candidateKey);
    // revalidation re-derives it on its own reviewed start and keeps it
    expect((await sys((tx) => revalidatePlans(tx, brand, at(DAY, "21:00")))).removed).toEqual([]);
    expect((await actionOf(d.id)).reviewStatus).not.toBe("invalidated");
  });

  it("the card line gives exact Manila times, the amount a day for its days and their product, and a lower pause point", () => {
    expect(calendarLine({ kind: "launch_test", startAt: at(D, "22:30"), endAt: at("2026-12-17", "22:30"), proposed: { dailyBudgetMinor: "30000" }, maxCommitmentMinor: 120000n }, "PHP"))
      .toBe("Dec 12, 10:30 PM to Dec 17, 10:30 PM Manila time · PHP 300/day for 5 days (PHP 1,500) · paused once PHP 1,200 is spent");
    // without a lower maximum there is no pause point, and no "at most" anywhere
    expect(calendarLine({ kind: "launch_test", startAt: at(D, "22:30"), endAt: at("2026-12-17", "22:30"), proposed: { dailyBudgetMinor: "20000" }, maxCommitmentMinor: 100000n }, "PHP"))
      .toBe("Dec 12, 10:30 PM to Dec 17, 10:30 PM Manila time · PHP 200/day for 5 days (PHP 1,000)");
    expect(calendarSentence({ startAt: at(D, "22:30"), endAt: at("2026-12-17", "22:30"), dailyMinor: 20000n, maxCommitmentMinor: 100000n }, "PHP"))
      .toBe("Starts Dec 12, 10:30 PM, ends Dec 17, 10:30 PM (Manila). PHP 200.00 a day for 5 days is PHP 1,000.00.");
    // nothing for another kind, or a launch stored before the calendar existed
    expect(calendarLine({ kind: "pause", startAt: null, endAt: null, proposed: {}, maxCommitmentMinor: null }, "PHP")).toBeNull();
    expect(calendarLine({ kind: "launch_test", startAt: null, endAt: null, proposed: { dailyBudgetMinor: "30000" }, maxCommitmentMinor: null }, "PHP")).toBeNull();
  });
});

// ------------------------------------------------------------------ the cutoff sends the stored calendar (A5; decisions 10 and 11)

describe("the cutoff sends the stored calendar and never moves a start", () => {
  const NEXT = "2026-12-13";
  const NEXT2 = "2026-12-14";
  const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";

  beforeAll(async () => {
    // three Drive creatives, imported and prepared (the copy passes the claims check), so a test can really launch; the
    // seeded rows above have no media file behind them and are no longer offered
    await db()`update discovery_candidates set status = 'tested' where brand_id = ${brand} and source = 'drive' and video_id is null`;
    await sys(async (tx) => {
      await FixtureDriveClient.folder(tx, "fld_calendar", "Calendar creatives", null, [IDENTITY]);
      await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
    });
    for (const [i, n] of ["a", "b", "c"].entries()) {
      const clip = await makeDemoVideo(2 + i, n.toUpperCase());
      await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: `cal_file_${n}_0001`, parentId: "fld_calendar", name: `calendar-${n}.mp4`, bytes: clip, owner: IDENTITY, visibleTo: [IDENTITY] }));
    }
    await sys((tx) => createFolderBatch(tx, { brandId: brand, userId: ids.users.owner, offerId: ids.offers.masterclass, links: ["https://drive.google.com/drive/folders/fld_calendar"], paths: [], remember: false }));
    await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
    await db()`update variants set internal_screening = 'passed' where offer_id = ${ids.offers.masterclass} and internal_screening = 'needs_review'`;
    await sys((tx) => syncLocalAssets(tx, brand));
    await sys((tx) => refreshCandidates(tx, brand));
    await db()`update discovery_candidates set status = 'tested' where brand_id = ${brand} and source = 'drive' and video_id is null`;
  }, 180_000);

  it("the ad set starts and ends when the plan said, and its money is reserved on that account day", async () => {
    const a = await plannedLaunch(); // submit at noon, publish at 8 PM
    await cutoff(at(D, "22:00"));
    const done = await actionOf(a.id);
    const r = done.receipt as { adset: string; proposal_id: string; test_id: string; start: string; end: string };
    const [adset] = await db()`select data->>'start_time' as s, data->>'end_time' as e from demo_meta_state where kind = 'adset' and meta_id = ${r.adset}`;
    expect([new Date(adset.s), new Date(adset.e)]).toEqual([at(D, "22:30"), at("2026-12-17", "22:30")]);
    expect([r.start, r.end]).toEqual([at(D, "22:30").toISOString(), at("2026-12-17", "22:30").toISOString()]);
    expect((await db()`select account_date::text as d from budget_reservations where proposal_id = ${r.proposal_id}`)[0].d).toBe(D);
    // the test row holds the reviewed days, most it can spend and hypothesis, byte for byte
    expect(await db()`select max_days, max_spend_minor::text as max_spend_minor, hypothesis from discovery_tests where id = ${r.test_id}`).toEqual([{ max_days: 5, max_spend_minor: "120000", hypothesis: done.hypothesis }]);
  });

  it("a test whose window would outlive the authorization ends on its last day", async () => {
    // the last day as Setup saves it (the day's 24:00 Manila less one second); the test ends at that day's 11:59 PM, a whole
    // minute the account's settings hold exactly
    const setupLast = new Date(at("2026-12-16", "24:00").getTime() - 1000);
    const last = at("2026-12-16", "23:59");
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), expiresAt: setupLast }, owner));
    try {
      const a = await plannedLaunch();
      expect(a).toMatchObject({ endAt: last, maxCommitmentMinor: PHP(1200) });
      await cutoff(at(D, "22:00"));
      const done = await actionOf(a.id);
      expect(done.execStatus).toBe("executed");
      const r = done.receipt as { adset: string; test_id: string; end: string };
      const [row] = await db()`select end_at, max_commitment_minor::text as max_commitment_minor from plan_actions where id = ${a.id}`;
      expect(row).toEqual({ end_at: last, max_commitment_minor: "120000" });
      const [adset] = await db()`select data->>'end_time' as e from demo_meta_state where kind = 'adset' and meta_id = ${r.adset}`;
      expect(new Date(adset.e)).toEqual(last);
      expect(r.end).toBe(last.toISOString());
      expect((await db()`select max_days from discovery_tests where id = ${r.test_id}`)[0].max_days).toBe(5);
    } finally {
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    }
  });

  it("a test capped by the authorization's last day is created with the reviewed days and most it can spend, never today's settings", async () => {
    // 3.9 days to the last day: 4 days; at PHP 200 a day the reviewed most is PHP 800 (the settings' 5 days would give PHP 1,000)
    const last = at("2026-12-16", "20:00");
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), expiresAt: last }, owner));
    try {
      const a = await plannedLaunch();
      const v2 = await sys((tx) => editAction(tx, brand, owner, a.id, { dailyBudgetMinor: PHP(200) }, at(D, "20:30")));
      const [b] = (await sys((tx) => currentPlans(tx, brand, D))).find((p) => p.id === v2.id)!.actions;
      expect(b).toMatchObject({ endAt: last, maxCommitmentMinor: PHP(800) });
      await sys((tx) => reviewAction(tx, brand, owner, b.id, "approve", "app", at(D, "21:00")));
      await cutoff(at(D, "22:00"));
      const done = await actionOf(b.id);
      expect(done.execStatus).toBe("executed");
      const r = done.receipt as { test_id: string };
      expect(await db()`select max_days, max_spend_minor::text as max_spend_minor, daily_budget_minor::text as daily from discovery_tests where id = ${r.test_id}`)
        .toEqual([{ max_days: 4, max_spend_minor: "80000", daily: "20000" }]);
    } finally {
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    }
  });

  it("an action stored before calendars gets its end from its start and today's authorization; with no last day it is not sent", async () => {
    // stored without an end or a most it can spend (and without a start: the earliest slot of its day)
    const DAY = "2026-12-15";
    const a = await plannedLaunch(DAY);
    await db()`update plan_actions set start_at = null, end_at = null, max_commitment_minor = null where id = ${a.id}`;
    await cutoff(at(DAY, "22:00"));
    const done = await actionOf(a.id);
    expect(done.execStatus).toBe("executed");
    const r = done.receipt as { start: string; end: string; test_id: string };
    expect([r.start, r.end]).toEqual([at(DAY, "22:30").toISOString(), at("2026-12-20", "22:30").toISOString()]);
    expect(await db()`select max_days, max_spend_minor::text as max_spend_minor from discovery_tests where id = ${r.test_id}`).toEqual([{ max_days: 5, max_spend_minor: "120000" }]);

    // stored before keys too (the re-check does not judge it), under an authorization without a last day: no window is invented
    const DAY2 = "2026-12-16";
    const b = await plannedLaunch(DAY2);
    await db()`update plan_actions set start_at = null, end_at = null, max_commitment_minor = null, candidate_key = null, source_type = null, source_ref = null, asset_version = null,
      move_id = 'launch_test:' || coalesce(asset_id::text, post_id) where id = ${b.id}`;
    await db()`update cycle_authorizations set expires_at = null where brand_id = ${brand} and revoked_at is null`;
    try {
      const c = countingFactory(); await cutoff(at(DAY2, "22:00"), c.factory);
      expect(await actionOf(b.id)).toMatchObject({ execStatus: "skipped", skipReason: "A new test needs the last day of your authorization, so it ends on time. Set one in Setup" });
      expect(c.writes).toEqual([]);
    } finally {
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    }
  });

  it("a start under 15 minutes away is never moved: the launch is skipped, nothing is created, and tomorrow's plan offers it again", async () => {
    const a = await plannedLaunch(NEXT);
    const c = countingFactory(); await cutoff(at(NEXT, "22:20"), c.factory);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "Its start time passed before it could be sent", startAt: at(NEXT, "22:30") });
    expect(c.writes).toEqual([]);
    expect((await db()`select count(*)::int as n from discovery_tests where idempotency_key = ${a.idempotencyKey}`)[0].n).toBe(0);
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT2, "12:00")));
    expect(e.allowedMoves.map((m) => m.moveId)).toContain(a.moveId);
  });
});

// ------------------------------------------------------------------ revoked authority (brief step 8; decision 15)

describe("revoked authority", () => {
  // days of their own; the Drive creatives the cutoff describe imported can really launch
  const Y = "2026-12-20";
  const Y1 = "2026-12-21";
  const Y2 = "2026-12-22";
  /** The creative's name of the one test still scheduled on Meta (T). */
  const tName = async () => (await db()<{ name: string }[]>`select la.name from discovery_tests t join discovery_candidates c on c.id = t.candidate_id
    join library_assets la on la.id = c.asset_id where t.brand_id = ${brand} and t.state = 'scheduled'`)[0].name;
  const alertsOf = () => db()<{ title: string; body: string; dedupe_key: string }[]>`select title, body, dedupe_key from alerts where brand_id = ${brand} and kind = 'cycle_revoked_scheduled' order by created_at`;
  beforeAll(async () => {
    // the earlier cases' Drive creatives are free to test again (their tests were cancelled by SQL, which leaves the candidate as it was)
    await db()`update discovery_candidates set status = 'eligible' where brand_id = ${brand} and source = 'drive' and video_id is not null and status = 'testing'`;
  });
  afterAll(async () => {
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
  });

  it("revoked authority: nothing new is scheduled, the unsent launch is skipped, and one alert names the test already on Meta", async () => {
    await plannedLaunch(Y);
    await cutoff(at(Y, "22:00"));                                            // yesterday's plan: test T is on Meta, starting 22:30
    const a = await plannedLaunch(Y1, { other: true, keep: true });          // a second candidate planned for tonight (T stays on Meta)
    await db()`update schedule_items set slot_start = ${at(Y1, "23:30")} where id = (select schedule_item_id from discovery_tests where state = 'scheduled' and brand_id = ${brand})`; // T not started yet
    // (earlier cases replaced authorizations while their tests were scheduled, which raised alerts of their own)
    const earlier = (await alertsOf()).length;
    const r = await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, at(Y1, "21:00")));
    expect(r.stillScheduled).toHaveLength(1);
    await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, at(Y1, "21:05")));
    const alerts = (await alertsOf()).slice(earlier);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ title: "Tests still scheduled on Meta", body: expect.stringContaining(r.stillScheduled[0].name) });
    // the alert's words: the test by its creative's name, its start in Manila time and its amount, and the way to stop it
    expect(r.stillScheduled[0]).toMatchObject({ startAt: at(Y1, "23:30"), dailyMinor: PHP(300) });
    expect(r.stillScheduled[0].name).toBe(await tName());
    expect(alerts[0].body).toBe(`You revoked the authorization for this account. 1 test(s) already on Meta will still start on their own: ${r.stillScheduled[0].name} (starts Dec 21, 11:30 PM, PHP 300.00 a day). Ads Pilot no longer changes this account. To stop them, use Stop managed delivery in Setup. Ads already running keep spending, and Ads Pilot no longer pauses losing ad sets. To stop spend, use Stop managed delivery.`);
    expect(alerts[0].dedupe_key).toBe(`cycle_revoked:${r.authorizationId}`);
    expect((await db()`select count(*)::int as n from audit_log where brand_id = ${brand} and action = 'cycle.authorization_revoked'`)[0].n).toBe(1);
    const c = countingFactory(); await cutoff(at(Y1, "22:00"), c.factory);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "This account has no standing authorization" });
    expect(c.writes).toEqual([]);
    // nothing on Meta was changed: T is still scheduled there
    expect((await db()`select state from discovery_tests where brand_id = ${brand} and state = 'scheduled'`).length).toBe(1);
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(Y2, "12:00")));
    expect(e.allowedMoves).toEqual([]);
    expect(e.holds[0]).toMatchObject({ category: "authority", reason: "No standing authorization for this account, so nothing changes. The owner can approve one in Settings." });
    await expect(sys((tx) => revokeCycleAuthorization(tx, brand, acct, { id: ids.users.approver, role: "approver" }, at(Y2, "12:00")))).rejects.toThrow("Only the owner can revoke spending authority");
  });

  it("revoked after the noon plan: the 6 PM re-check removes its spend-adding actions with the cutoff's own reason", async () => {
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    const a = await plannedLaunch(Y2, { keep: true }); // T stays scheduled on Meta
    await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, at(Y2, "17:00")));
    await setNow(at(Y2, "18:00"));
    const { removed } = await sys((tx) => revalidatePlans(tx, brand, at(Y2, "18:00")));
    expect(removed).toContainEqual({ actionId: a.id, reason: "This account has no standing authorization" });
    expect(await actionOf(a.id)).toMatchObject({ reviewStatus: "invalidated", invalidReason: "This account has no standing authorization" });
  });

  it("replacing the authorization with one that does not cover a scheduled test raises the same alert, keyed by the new one", async () => {
    // T (from the first case) is still scheduled on Meta, starting Dec 21 11:30 PM; it is moved later so it has not started
    await db()`update schedule_items set slot_start = ${at("2026-12-23", "23:30")} where id = (select schedule_item_id from discovery_tests where state = 'scheduled' and brand_id = ${brand})`;
    await setNow(at("2026-12-23", "12:00"));
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner)); // no earlier active one: nothing replaced, no alert
    const before = (await alertsOf()).length;
    // a new one without new tests replaces it
    const next = await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), actions: ["pause", "budget_decrease"] }, owner));
    const alerts = await alertsOf();
    expect(alerts).toHaveLength(before + 1);
    expect(alerts.at(-1)).toMatchObject({ dedupe_key: `cycle_revoked:${next.id}`, title: "Tests still scheduled on Meta" });
    expect(alerts.at(-1)!.body).toBe(`You replaced the authorization for this account, and the new one does not cover these tests. 1 test(s) already on Meta will still start on their own: ${await tName()} (starts Dec 23, 11:30 PM, PHP 300.00 a day). Ads Pilot does not change them. To stop them, use Stop managed delivery in Setup.`);
    // one that covers it (new tests allowed, its last day after the test's end) raises nothing
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    expect(await alertsOf()).toHaveLength(before + 1);
  });

  it("End this authorization on the page: owner only, behind END, and a second time changes nothing", async () => {
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    const post = async (userId: string, fields: Record<string, string>) => {
      session.token = randomUUID() + randomUUID();
      await db()`insert into sessions (user_id, token_hash, expires_at) values (${userId}, ${sha256Hex(session.token)}, ${new Date(Date.now() + 3_600_000)})`;
      const fd = new FormData();
      fd.set("brandId", brand);
      fd.set("returnTo", `/b/${brand}/autopilot`);
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      try {
        await revokeAuthorizationAction(fd);
      } catch (e) {
        if (!(e instanceof session.Redirected)) throw e;
        const q = new URL(e.url, "http://x").searchParams;
        return { error: q.get("error"), msg: q.get("msg") };
      }
      throw new Error("the action did not redirect");
    };
    const active = () => sys((tx) => activeAuthorization(tx, brand, acct, at("2026-12-23", "12:00")));
    // an approver (whatever the form says) is refused, and the authorization stays
    expect(await post(ids.users.approver, { adAccountId: acct, confirm: "END", role: "owner" })).toMatchObject({ error: "Only the owner can revoke spending authority" });
    expect(await active()).not.toBeNull();
    // the owner without the confirm word is refused
    expect(await post(ids.users.owner, { adAccountId: acct, confirm: "end" })).toMatchObject({ error: "Type END to confirm ending this authorization" });
    expect(await active()).not.toBeNull();
    const r = await post(ids.users.owner, { adAccountId: acct, confirm: "END" });
    expect(r.error).toBeNull();
    expect(r.msg).toMatch(/^Authorization ended\. Nothing new is sent on this account; 1 test\(s\) already on Meta still start on their own \(see the alert\)\. /);
    // ending it also ends automatic loss-stopping, and the whole message fits the page's notice (300 characters)
    expect(r.msg).toMatch(/\. Ads already running keep spending, and Ads Pilot no longer pauses losing ad sets\. To stop spend, use Stop managed delivery\. To authorize again, use Authorize this account\.$/);
    expect(await active()).toBeNull();
    const alerts = (await alertsOf()).length;
    expect(await post(ids.users.owner, { adAccountId: acct, confirm: "END" })).toMatchObject({ error: null, msg: "This account has no active authorization, so nothing changed." });
    expect(await alertsOf()).toHaveLength(alerts);
  });

  it("every revoke raises the alert: a lost launch answer is listed as may be on Meta, a nameless test by its start, and nothing scheduled still warns", async () => {
    const NOTE = "Ads already running keep spending, and Ads Pilot no longer pauses losing ad sets. To stop spend, use Stop managed delivery.";
    const day = at("2026-12-23", "12:00");
    const [t] = await db()<{ id: string; asset_id: string; adset: string; asset_name: string; adset_name: string }[]>`
      select t.id, la.id as asset_id, o.meta_id as adset, la.name as asset_name, o.name as adset_name from discovery_tests t
      join discovery_candidates c on c.id = t.candidate_id join library_assets la on la.id = c.asset_id
      join meta_objects o on o.brand_id = t.brand_id and o.meta_id = t.adset_meta_id
      where t.brand_id = ${brand} and t.state = 'scheduled'`;
    const authorize = (o: Partial<ReturnType<typeof baseAuthorization>> = {}) => sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), ...o }, owner));
    try {
      // T's launch answer was lost (unknown), and neither its creative nor its ad set has a name
      await db()`update discovery_tests set state = 'unknown' where id = ${t.id}`;
      await db()`update library_assets set name = ' ' where id = ${t.asset_id}`;
      await db()`update meta_objects set name = ' ' where brand_id = ${brand} and meta_id = ${t.adset}`;
      await authorize();
      const r = await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, day));
      expect(r.stillScheduled).toEqual([expect.objectContaining({ testId: t.id, mayBeOnMeta: true, name: "a test starting Dec 23, 11:30 PM", audienceRef: "broad" })]);
      expect((await alertsOf()).at(-1)).toEqual({ title: "Tests still scheduled on Meta", dedupe_key: `cycle_revoked:${r.authorizationId}`,
        body: `You revoked the authorization for this account. 1 test(s) already on Meta will still start on their own: a test starting Dec 23, 11:30 PM (may be on Meta, starts Dec 23, 11:30 PM, PHP 300.00 a day). Ads Pilot no longer changes this account. To stop them, use Stop managed delivery in Setup. ${NOTE}` });
    } finally {
      await db()`update discovery_tests set state = 'scheduled' where id = ${t.id}`;
      await db()`update library_assets set name = ${t.asset_name} where id = ${t.asset_id}`;
      await db()`update meta_objects set name = ${t.adset_name} where brand_id = ${brand} and meta_id = ${t.adset}`;
    }

    // nothing scheduled: the owner is still told that running ads keep spending and nothing pauses them
    await db()`update discovery_tests set state = 'stopped' where id = ${t.id}`;
    try {
      await authorize();
      const r = await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, day));
      expect(r.stillScheduled).toEqual([]);
      expect((await alertsOf()).at(-1)).toEqual({ title: "This account is no longer managed", dedupe_key: `cycle_revoked:${r.authorizationId}`,
        body: `You ended the authorization for this account. ${NOTE}` });
    } finally {
      await db()`update discovery_tests set state = 'scheduled' where id = ${t.id}`;
    }

    // replacing: a test spending more a day than the new test amount, or a second audience's test the new one does not
    // allow, is not covered; the same authorization again covers it
    await authorize(); // nothing active: nothing replaced
    const before = (await alertsOf()).length;
    const lower = await authorize({ testDailyMinor: PHP(200) });
    expect((await alertsOf()).map((a) => a.dedupe_key).slice(before)).toEqual([`cycle_revoked:${lower.id}`]);
    await authorize();
    expect(await alertsOf()).toHaveLength(before + 1);
    await db()`update discovery_tests set audience_ref = 'interest:interest' where id = ${t.id}`;
    try {
      const noAudience = await authorize(); // baseAuthorization leaves the second audience off
      expect((await alertsOf()).map((a) => a.dedupe_key).slice(before + 1)).toEqual([`cycle_revoked:${noAudience.id}`]);
      await authorize({ actions: [...CYCLE_ACTIONS] });
      expect(await alertsOf()).toHaveLength(before + 2);
    } finally {
      await db()`update discovery_tests set audience_ref = 'broad' where id = ${t.id}`;
    }
  });
});

describe("a test whose switch-on answer was lost (M2)", () => {
  it("is listed by the end-of-authorization alert as may be on Meta, found through its batch", async () => {
    const day = "2026-12-25";
    await endEarlierTests();
    await db()`update discovery_candidates set status = 'eligible' where brand_id = ${brand} and source = 'drive' and video_id is not null and status = 'testing'`;
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    const a = await plannedLaunch(day);
    // the switch-on is sent and its answer is lost before it applies: everything stays paused, the test is unknown
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (typeof prop !== "string" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (prop === "setStatus" && args[2] === "ACTIVE") throw new MetaApiError("ambiguous", "Network failure or timeout on setStatus: AbortError");
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    await cutoff(at(day, "22:00"), factory);
    expect((await actionOf(a.id)).execStatus).toBe("ambiguous");
    const [t] = await db()<{ id: string; state: string }[]>`select t.id, t.state from discovery_tests t where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
    expect(t.state).toBe("unknown");
    try {
      const r = await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, at(day, "22:10")));
      expect(r.stillScheduled).toEqual([expect.objectContaining({ testId: t.id, mayBeOnMeta: true, startAt: at(day, "22:30"), dailyMinor: PHP(300) })]);
      const [alert] = await db()<{ body: string }[]>`select body from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_revoked:${r.authorizationId}`}`;
      expect(alert.body).toContain("(may be on Meta, starts Dec 25, 10:30 PM, PHP 300.00 a day)");
    } finally {
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
      await endEarlierTests();
    }
  });
});

// ------------------------------------------------------------------ one calendar on the reviewed card (A4 review)

describe("the reviewed card states one calendar", () => {
  const DAY = "2026-12-28";

  it("after a start edit and after a smaller-budget edit, the reason's times and most it can spend are the stored calendar's", async () => {
    const a = await plannedLaunch(DAY);
    const sentence = (x: PlanActionRow) => calendarSentence({ startAt: x.startAt!, endAt: x.endAt!, dailyMinor: BigInt(String(x.proposed!.dailyBudgetMinor)), maxCommitmentMinor: x.maxCommitmentMinor! }, "PHP");
    expect(a.reason!.endsWith(` ${sentence(a)}`)).toBe(true);
    const v2 = await sys((tx) => editAction(tx, brand, owner, a.id, { startAt: at("2026-12-29", "09:00") }, at(DAY, "20:30")));
    const [b] = (await sys((tx) => currentPlans(tx, brand, DAY))).find((p) => p.id === v2.id)!.actions;
    expect(b.reason).toBe(a.reason!.replace(sentence(a), "Starts Dec 29, 9:00 AM, ends Jan 3, 9:00 AM (Manila). PHP 300.00 a day for 5 days is PHP 1,500.00. It is paused once PHP 1,200.00 is spent, checked at the nightly run."));
    expect(b.reason!.endsWith(` ${sentence(b)}`)).toBe(true);
    const v3 = await sys((tx) => editAction(tx, brand, owner, b.id, { dailyBudgetMinor: PHP(200) }, at(DAY, "20:35")));
    const [c] = (await sys((tx) => currentPlans(tx, brand, DAY))).find((p) => p.id === v3.id)!.actions;
    // PHP 200 a day for 5 days is below the PHP 1,200 maximum: no pause point is stated
    expect(c.reason!.endsWith(" PHP 200.00 a day for 5 days is PHP 1,000.00.")).toBe(true);
    // every amount the reason states is the stored action's: its daily amount and its planned spend, nothing from noon
    expect(c.reason!.match(/PHP [\d,]+\.\d{2}/g)).toEqual(["PHP 200.00", "PHP 200.00", "PHP 1,000.00"]);
    expect([c.proposed?.dailyBudgetMinor, c.maxCommitmentMinor]).toEqual(["20000", PHP(1000)]);
    expect(c.reason!.endsWith(` ${sentence(c)}`)).toBe(true);
    expect(c.reason!.match(/Starts /g)?.length).toBe(1); // the old sentence was replaced, not kept beside the new one
  });

  it("an owner cannot start a test before 10:30 PM of the plan's day, its earliest slot", async () => {
    const a = await plannedLaunch("2026-12-30");
    for (const hhmm of ["22:10", "22:15", "22:29"]) {
      await expect(sys((tx) => editAction(tx, brand, owner, a.id, { startAt: at("2026-12-30", hhmm) }, at("2026-12-30", "20:30")))).rejects.toThrow(START_TOO_EARLY);
    }
    expect(START_TOO_EARLY).toBe("A test cannot start before 10:30 PM, 30 minutes after tonight's 10:00 PM run");
    // 10:30 PM itself is allowed
    await expect(sys((tx) => editAction(tx, brand, owner, a.id, { startAt: at("2026-12-30", "22:30") }, at("2026-12-30", "20:30")))).resolves.toBeTruthy();
  });

  it("an owner's start edit under a last day saved to the second ends on that day's whole minute", async () => {
    const day = "2026-12-30";
    const setupLast = new Date(at("2027-01-03", "24:00").getTime() - 1000);
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), expiresAt: setupLast }, owner));
    try {
      const a = await plannedLaunch(day);
      expect(a.endAt).toEqual(at("2027-01-03", "23:59"));
      const v2 = await sys((tx) => editAction(tx, brand, owner, a.id, { startAt: at(day, "23:00") }, at(day, "20:30")));
      const [b] = (await sys((tx) => currentPlans(tx, brand, day))).find((p) => p.id === v2.id)!.actions;
      expect(b).toMatchObject({ startAt: at(day, "23:00"), endAt: at("2027-01-03", "23:59") });
    } finally {
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    }
  });

  it("a per-test maximum of 0 is not set: the commitment is the days at the daily amount", () => {
    expect(maxCommitment(PHP(300), 5, 0n)).toBe(PHP(1500));
    expect(maxCommitment(PHP(300), 5, null)).toBe(PHP(1500));
    const cal = calendarFrom(at(D, "22:30"), { dailyMinor: PHP(300), testMaxDays: 5, maxSpendCapMinor: 0n, authorizationExpiresAt: at("2027-01-30", "00:00"), conversionLagHours: 72 });
    expect("blocked" in cal ? null : cal.maxCommitmentMinor).toBe(PHP(1500));
  });

  it("a hook's links never reach the hypothesis, with or without a scheme", () => {
    const h = hypothesisFor({ source: "drive", name: "spring-promo.mp4", hook: "Get yours https://a.example/x now www.b.example/y or shop.example.com/buy today", offerName: "Offer", audienceName: "a broad audience" });
    expect(h).toBe(`Drive creative "spring-promo.mp4" with the hook "Get yours now or today" can sell Offer at or below the cost per purchase limit when run on its own to a broad audience.`);
  });

  it("M3/M4: one cleaner for untrusted text: links (scheme, www., bare domain), handles, phone numbers and control characters go; file names, amounts and dates stay", () => {
    expect(untrustedText("Deal at https://a.example/x www.b.example c.example.net/buy @handle +63 917 555 0199 60 seconds\u0000\u202e now", 200)).toBe("Deal at 60 seconds now");
    expect(untrustedText("hook-v1.mp4 costs PHP 1,500.00 on 2026-12-13", 200)).toBe("hook-v1.mp4 costs PHP 1,500.00 on 2026-12-13");
    expect(untrustedText("Call 09175550199 or mail me@x.example", 200)).toBe("Call or mail");
    expect(untrustedText('say "hi" <b>', 200)).toBe("say 'hi' 'b'");
    expect(untrustedText("x".repeat(100), 80)).toBe(`${"x".repeat(79)}…`);
    // every name the cycle shows goes through it: a creative's name in the hypothesis, an audience's name
    expect(hypothesisFor({ source: "post", name: "Promo www.leak.example +63 917 555 0199", hook: "Hook", offerName: "Offer", audienceName: "a broad audience" })).not.toMatch(/leak|917/);
    expect(audienceName("Fans of shop.example.com/buy @brand")).toBe("Fans of");
    expect(audienceName("https://only.example")).toBe("an approved audience");
  });

  it("C3: a bare word with a dot is a link only with a real-looking ending or a path: real words stay", () => {
    for (const kept of ["Dr.Wells Liver Cleanse", "Vol.2", "1.5 kg", "St.Louis"]) expect(untrustedText(kept, 200)).toBe(kept);
    expect(untrustedText("Buy at shop.example.com/buy now", 200)).toBe("Buy at now");
    expect(untrustedText("Short bit.ly/abc link", 200)).toBe("Short link");
    expect(untrustedText("Visit example.ph today", 200)).toBe("Visit today");
    expect(untrustedText("See example.com.ph and sample.co.uk", 200)).toBe("See and");
    expect(untrustedText("Read example.test/buy first", 200)).toBe("Read first");
    expect(untrustedText("Anything at https://Dr.Wells or www.wells", 200)).toBe("Anything at or");
  });

  it("X3: a mixed-case bare word with a dot is kept; a link in one case, with a scheme, www. or a path is removed", () => {
    for (const kept of ["Buy now.Shop today", "Dr.Me", "Mr.Co", "Dr.Wells Liver Cleanse", "Vol.2", "1.5 kg", "St.Louis"]) expect(untrustedText(kept, 200)).toBe(kept);
    for (const removed of ["shop.example.com/buy", "bit.ly/abc", "example.ph", "EXAMPLE.COM", "example.com.ph", "http://x.y", "www.x.y"]) {
      expect(untrustedText(`Go ${removed} now`, 200)).toBe("Go now");
    }
    expect(untrustedText("see example.com.", 200)).toBe("see");
    expect(untrustedText("Shop now (example.com)", 200)).toBe("Shop now");
  });

  it("A1 review 6: the one-case test reads the dotted host part, so a word glued in front of an address does not save it", () => {
    for (const glued of ["Order:example.ph", "Visit-example.ph", "(example.com)", "Buy:EXAMPLE.PH"]) expect(untrustedText(`Go ${glued} now`, 200)).toBe("Go now");
    for (const kept of ["Buy now.Shop today", "Dr.Me", "Mr.Co", "Dr.Wells Liver Cleanse", "St.Louis"]) expect(untrustedText(kept, 200)).toBe(kept);
    // a Title-case address reads as a name and may stay
    expect(untrustedText("Example.com", 200)).toBe("Example.com");
  });

  it("the hypothesis names the creative by its name, never by an internal id; a name is untrusted text", () => {
    const drive = hypothesisFor({ source: "drive", name: null, hook: "Hook", offerName: "Offer", audienceName: "a broad audience" });
    expect(drive).toBe(`A Drive creative with the hook "Hook" can sell Offer at or below the cost per purchase limit when run on its own to a broad audience.`);
    const post = hypothesisFor({ source: "post", name: `Promo "x" https://evil.example/a @handle ${"y".repeat(200)}`, hook: "Hook", offerName: "Offer", audienceName: "a broad audience" });
    expect(post).toMatch(/^Existing post "Promo 'x' y+…" \("Hook"\) can sell Offer/); // cut at 80 characters, the cut shown
    expect(post.match(/"Promo[^"]*"/)![0].length).toBeLessThanOrEqual(82);
  });

  it("P2-R39: a stored Days per test under 3 holds every test with its own reason, never the last day's", async () => {
    expect(calendarFrom(at(D, "22:30"), { dailyMinor: PHP(300), testMaxDays: 2, maxSpendCapMinor: null, authorizationExpiresAt: at("2027-01-30", "00:00"), conversionLagHours: 72 }))
      .toEqual({ blocked: DAYS_TOO_FEW });
    expect(DAYS_TOO_FEW).toBe("Days per test is under 3; set it in Limits");
    await db()`update autopilot_settings set test_max_days = 2 where brand_id = ${brand}`;
    try {
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, at("2027-01-05", "12:00")));
      expect(e.allowedMoves.filter((m) => m.kind === "launch_test")).toEqual([]);
      expect(e.holds).toContainEqual({ subject: "Testing", category: "authority", testing: true, reason: DAYS_TOO_FEW });
      expect(JSON.stringify(e.holds)).not.toContain("Too close to the last day");
    } finally {
      await db()`update autopilot_settings set test_max_days = 5 where brand_id = ${brand}`;
    }
  });

  it("M1: Days per test changed after noon removes the planned launch saying so", async () => {
    const day = "2027-01-06";
    const a = await plannedLaunch(day);
    await sys((tx) => saveSettings(tx, brand, { testMaxDays: 6 }, "test"));
    try {
      const r = await sys((tx) => revalidatePlans(tx, brand, at(day, "18:00")));
      expect(r.removed).toEqual([{ actionId: a.id, reason: expect.stringContaining(DAYS_CHANGED) }]);
      expect(DAYS_CHANGED).toBe("Days per test changed after the plan");
    } finally {
      await sys((tx) => saveSettings(tx, brand, { testMaxDays: 5 }, "test"));
    }
  });

  it("M1: Most one test spends lowered below the stored pause point after noon removes the planned launch; raised, it is kept", async () => {
    const day = "2027-01-07";
    const a = await plannedLaunch(day);
    expect(a.maxCommitmentMinor).toBe(PHP(1200));
    await sys((tx) => saveSettings(tx, brand, { testMaxSpendMinor: PHP(1300) }, "test"));
    try {
      expect((await sys((tx) => revalidatePlans(tx, brand, at(day, "17:00")))).removed).toEqual([]);
      await sys((tx) => saveSettings(tx, brand, { testMaxSpendMinor: PHP(900) }, "test"));
      const r = await sys((tx) => revalidatePlans(tx, brand, at(day, "18:00")));
      expect(r.removed).toEqual([{ actionId: a.id, reason: expect.stringContaining(MAX_LOWERED) }]);
      expect(MAX_LOWERED).toBe("The most one test spends was lowered after the plan");
    } finally {
      await sys((tx) => saveSettings(tx, brand, { testMaxSpendMinor: PHP(1200) }, "test"));
    }
  });

  it("an edited start is removed by the re-check when the authorization's last day moves closer", async () => {
    const day = "2026-12-31";
    const a = await plannedLaunch(day);
    const v2 = await sys((tx) => editAction(tx, brand, owner, a.id, { startAt: at("2027-01-02", "09:00") }, at(day, "20:30")));
    const [b] = (await sys((tx) => currentPlans(tx, brand, day))).find((p) => p.id === v2.id)!.actions;
    // the last day is now two days after the edited start: too close to finish a test
    await db()`update cycle_authorizations set expires_at = ${at("2027-01-04", "09:00")} where brand_id = ${brand} and revoked_at is null`;
    try {
      const r = await sys((tx) => revalidatePlans(tx, brand, at(day, "21:00")));
      expect(r.removed).toEqual([{ actionId: b.id, reason: expect.stringContaining("Too close to the last day of your authorization to finish a test") }]);
    } finally {
      await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
    }
  });
});

// ------------------------------------------------------------------ no duplicate launch, one audience at a time (A6; decisions 13 and 14)

describe("no duplicate launch, and one audience at a time", () => {
  // days of their own, under a last day far enough away that every test here runs its full five days
  const DAY0 = "2027-01-02";
  const DAY1 = "2027-01-03";
  const DAY2 = "2027-01-04";
  const DAY3 = "2027-01-05";
  const DAY4 = "2027-01-06";
  const INTEREST = { key: "interest", strategy: "interest", funnel: "prospecting", name: "Interest: Personal finance",
    targeting: { geo_locations: { countries: ["PH"] }, flexible_spec: [{ interests: [{ id: "demo_int_personal_finance" }] }] } } as const;
  const moveIds = async (day: string, hhmm = "12:00") => (await sys((tx) => decisionEvidence(tx, brand, acct, at(day, hhmm)))).allowedMoves.map((m) => m.moveId);
  const candidateId = async (key: string) => (await db()<{ id: string }[]>`select id from discovery_candidates where brand_id = ${brand} and key = ${key}`)[0].id;
  /** Plans these moves on `day` and runs its 10 PM cutoff, leaving every running test as it is (a second audience needs its broad test open). */
  async function planAndRun(moveId: string, day: string, factory?: AdapterFactory): Promise<PlanActionRow> {
    await db()`delete from daily_plans where brand_id = ${brand} and ad_account_meta_id = ${acct} and cycle_date = ${day}`;
    await db()`delete from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    await setNow(at(day, "12:00"));
    const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Audience case", actions: [{ move_id: moveId }] }, at(day, "12:00"), "test"));
    expect(rejected).toEqual([]);
    await sys((tx) => publishPlans(tx, brand, at(day, "20:00"), "test"));
    const [a] = (await sys((tx) => currentPlans(tx, brand, day)))[0].actions;
    await cutoff(at(day, "22:00"), factory);
    return actionOf(a.id);
  }

  /** The authorization of these cases: far last day, and the second audience switched on (`audiences: false`: off, the default). */
  const authorize = (o: { audiences?: boolean } = {}) => sys((tx) => saveCycleAuthorization(tx, brand,
    { ...baseAuthorization(acct), actions: o.audiences === false ? baseAuthorization(acct).actions : [...CYCLE_ACTIONS], expiresAt: at("2027-02-28", "00:00") }, owner));
  /** The second creative of the veto case (testing broad from DAY2). */
  let K2 = "";

  beforeAll(async () => {
    await authorize();
    // the earlier cases' Drive creatives are free to test again (their tests were cancelled by SQL, which leaves the candidate as it was)
    await db()`update discovery_candidates set status = 'eligible' where brand_id = ${brand} and source = 'drive' and video_id is not null and status = 'testing'`;
  });
  afterAll(async () => {
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
  });

  it("an identical duplicate is not offered again, today or tomorrow", async () => {
    const a = await plannedLaunch(DAY0); // candidate K with the broad audience
    expect(a.audienceRef).toBe("broad");
    expect(await moveIds(DAY0, "12:30")).not.toContain(a.moveId); // planned and not yet run: taken
    await cutoff(at(DAY0, "22:00"));
    expect((await actionOf(a.id)).execStatus).toBe("executed");
    expect(await moveIds(DAY1)).not.toContain(a.moveId); // its broad test exists
    // without an approved audience, a creative already testing is offered nothing else
    expect((await moveIds(DAY1)).some((m) => m.startsWith(K_MOVE))).toBe(false);
  });

  it("the same creative with a new approved audience is a separate one-variable test", async () => {
    await approvedAudience(brand, acct, { ...INTEREST, targeting: { ...INTEREST.targeting } });
    // the other creatives are not competing for today's slots (they rank by their own rank, as K's second audience does)
    const others = await db()<{ id: string }[]>`update discovery_candidates set status = 'tested' where brand_id = ${brand} and status = 'eligible' and key <> ${K} returning id`;
    try {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(DAY1, "12:00")));
    const again = e.allowedMoves.find((m) => m.moveId === `${K_MOVE}@interest:interest`)!;
    expect(again).toBeTruthy();
    expect(again.proposed).toMatchObject({ candidateKey: K, audienceRef: "interest:interest", dailyBudgetMinor: "30000" });
    // one variable: the audience is named in the hypothesis and the reason, as text
    expect(again.proposed.hypothesis).toMatch(/when run on its own to Interest: Personal finance\.$/);
    expect(again.reason).toMatch(/^Test .+ to Interest: Personal finance at PHP 300\.00 a day/);
    const done = await planAndRun(again.moveId, DAY1);
    expect(done).toMatchObject({ execStatus: "executed", audienceRef: "interest:interest" });
    const tests = await db()`select audience_ref, funnel, adset_meta_id, campaign_meta_id, batch_id from discovery_tests where candidate_id = ${await candidateId(K)} and state <> 'cancelled' order by created_at`;
    expect(tests.map((t) => [t.audience_ref, t.funnel])).toEqual([["broad", "prospecting"], ["interest:interest", "prospecting"]]);
    // its own campaign, ad set and ad, to the approved targeting; nothing created on Meta but those
    expect(tests[1].campaign_meta_id).not.toBe(tests[0].campaign_meta_id);
    const [adset] = await db()`select data->'targeting'->'flexible_spec' as spec from demo_meta_state where kind = 'adset' and meta_id = ${tests[1].adset_meta_id}`;
    expect(adset.spec).toEqual([{ interests: [{ id: "demo_int_personal_finance" }] }]);
    expect((await db()`select count(*)::int as n from schedule_items where batch_id = ${tests[1].batch_id}`)[0].n).toBe(1);
    expect((await db()`select count(*)::int as n from created_audiences where brand_id = ${brand}`)[0].n).toBe(0);
    // the copy in the test's batch is the cycle's own, so it is never offered as an approved audience itself
    expect(await db()`select created_by, budget_minor::text as budget from launch_audiences where batch_id = ${tests[1].batch_id}`).toEqual([{ created_by: "agent:cycle", budget: "30000" }]);
    expect((await moveIds(DAY2)).some((m) => m.startsWith(K_MOVE))).toBe(false); // every approved audience is taken
    } finally {
      await db()`update discovery_candidates set status = 'eligible' where id = any(${others.map((o) => o.id)})`;
    }
  });

  it("a second audience's test that fails, stops or ends leaves the creative to its broad test, and is followed to its own end", async () => {
    const kid = await candidateId(K);
    const [broad, second] = await db()<{ id: string; state: string; adset_meta_id: string; campaign_meta_id: string; batch_id: string }[]>`
      select id, state, adset_meta_id, campaign_meta_id, batch_id from discovery_tests where candidate_id = ${kid} and state <> 'cancelled' order by created_at`;
    expect([broad.state, second.state]).toEqual(["scheduled", "scheduled"]);
    const status = async () => (await db()<{ status: string; blocked_reason: string | null }[]>`select status, blocked_reason from discovery_candidates where id = ${kid}`)[0];
    const test = async (id: string) => (await db()<{ state: string; state_reason: string }[]>`select state, state_reason from discovery_tests where id = ${id}`)[0];
    const archive = async (adset: string, campaign: string) => {
      await db()`delete from meta_objects where brand_id = ${brand} and meta_id = ${adset}`;
      await seed.adset(adset, campaign, "Archived test ad set", PHP(300));
      await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where brand_id = ${brand} and meta_id = ${adset}`;
    };
    const reconcile = () => sys((tx) => reconcileTests(tx, brand, at(DAY1, "23:00")));

    // 1. the broad test runs and the second one's launch failed for a reason of its audience: the creative is not blocked
    await db()`update schedule_items set status = 'failed', status_reason = 'The custom audience in its targeting was deleted on Meta' where batch_id = ${second.batch_id}`;
    await reconcile();
    expect(await test(second.id)).toEqual({ state: "failed", state_reason: "The test to Interest: Personal finance: The custom audience in its targeting was deleted on Meta" });
    expect((await test(broad.id)).state).toBe("scheduled");
    expect(await status()).toMatchObject({ status: "testing" });

    // 2. (the second one running again) the broad test ends: the creative follows it; the second test is still followed
    await db()`update schedule_items set status = 'meta_scheduled', status_reason = null where batch_id = ${second.batch_id}`;
    await db()`update discovery_tests set state = 'scheduled' where id = ${second.id}`;
    await archive(broad.adset_meta_id, broad.campaign_meta_id);
    await reconcile();
    expect((await test(broad.id)).state).toBe("stopped");
    expect((await status()).status).toBe("tested");
    expect((await test(second.id)).state).toBe("scheduled");

    // 3. then the second one ends too: its own row says so, naming its audience; the creative keeps its broad test's outcome
    await archive(second.adset_meta_id, second.campaign_meta_id);
    await reconcile();
    expect(await test(second.id)).toEqual({ state: "stopped", state_reason: "The test to Interest: Personal finance: Its ad set was archived on Meta" });
    expect((await status()).status).toBe("tested");
  });

  it("every path that closes a second audience's test names its audience, and frees a creative left testing with nothing open", async () => {
    const kid = await candidateId(K);
    const [broad, second] = await db()<{ id: string; batch_id: string; adset_meta_id: string; idempotency_key: string; proposal_id: string | null; state: string }[]>`
      select id, batch_id, adset_meta_id, idempotency_key, proposal_id, state from discovery_tests where candidate_id = ${kid} and state <> 'cancelled' order by created_at`;
    const [batch] = await db()<{ status: string; launch_id: string | null; template_id: string }[]>`select status, launch_id, template_id from schedule_batches where id = ${second.batch_id}`;
    const [tmpl] = await db()<{ start_at: Date }[]>`select start_at from launch_templates where id = ${batch.template_id}`;
    const [item] = await db()<{ id: string; status: string; status_reason: string | null; variant_id: string }[]>`select id, status, status_reason, variant_id from schedule_items where batch_id = ${second.batch_id}`;
    const [variant] = await db()<{ internal_screening: string }[]>`select internal_screening from variants where id = ${item.variant_id}`;
    // every other open test of the brand is set aside, so advanceTests reads only these two
    const parked = await db()<{ id: string; state: string }[]>`select id, state from discovery_tests where brand_id = ${brand} and state = any(${[...OPEN_STATES]}) and candidate_id is distinct from ${kid}`;
    await db()`update discovery_tests set state = 'cancelled' where id = any(${parked.map((p) => p.id)})`;
    const now = await sys((tx) => appNow(tx));
    const test = async () => (await db()<{ state: string; state_reason: string }[]>`select state, state_reason from discovery_tests where id = ${second.id}`)[0];
    const creative = async () => (await db()<{ status: string }[]>`select status from discovery_candidates where id = ${kid}`)[0].status;
    const NAMED = "The test to Interest: Personal finance: ";
    const evidence = async (spend: bigint, purchases: number) => {
      await db()`delete from insights_daily where object_meta_id = ${second.adset_meta_id}`;
      await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
        values (${brand}, ${acct}, 'adset', ${second.adset_meta_id}, '2026-11-01', 'PHP', ${spend}, 1000, 20, ${db().json({ purchase: purchases })}, ${db().json({ purchase: purchases * 60_000 })}, ${now})`;
    };
    const paths: Array<{ path: string; arrange: () => Promise<void>; act: () => Promise<unknown>; reason: RegExp }> = [
      { path: "withdrawAction (a launch not run by the cutoff)",
        arrange: async () => { await db()`update discovery_tests set state = 'launching' where id = ${second.id}`; await db()`update schedule_batches set status = 'approved', launch_id = null where id = ${second.batch_id}`; },
        act: () => sys((tx) => withdrawAction(tx, { id: randomUUID(), brand_id: brand, kind: "launch_test", idempotency_key: second.idempotency_key, proposal_id: null }, "It was not run by 11:59 PM")),
        reason: /^The test to Interest: Personal finance: It was not run by 11:59 PM$/ },
      { path: "tryApprove's hard failure",
        arrange: async () => {
          await db()`update discovery_tests set state = 'launching' where id = ${second.id}`;
          await db()`update schedule_batches set status = 'awaiting_approval' where id = ${second.batch_id}`;
          await db()`update launch_templates set start_at = ${new Date(now.getTime() + 7 * 86_400_000)} where id = ${batch.template_id}`;
          await db()`update schedule_items set status = 'draft', status_reason = 'The copy failed the claims check: edit it' where id = ${item.id}`;
          await db()`update variants set internal_screening = 'failed' where id = ${item.variant_id}`;
        },
        act: () => sys(async (tx) => tryApprove(tx, await getSettings(tx, brand), second.id, "test")),
        reason: /^The test to Interest: Personal finance: The copy failed the claims check: edit it$/ },
      { path: "advanceTests under Stop all testing",
        arrange: async () => {
          await db()`update discovery_tests set state = 'launching', proposal_id = null where id = ${second.id}`;
          await db()`update autopilot_settings set suppress_tests_until = ${new Date(now.getTime() + 86_400_000)}, suppress_reason = 'Stock check' where brand_id = ${brand}`;
        },
        act: () => sys((tx) => advanceTests(tx, brand)),
        reason: /^The test to Interest: Personal finance: Testing stopped by the owner until .+ \(Stock check\)$/ },
      { path: "advanceTests's verdict",
        arrange: async () => {
          await db()`update discovery_tests set state = 'awaiting_attribution', started_at = ${new Date(now.getTime() - 20 * 86_400_000)}, paused_at = ${new Date(now.getTime() - 10 * 86_400_000)} where id = ${second.id}`;
          await evidence(PHP(900), 0);
        },
        act: () => sys((tx) => advanceTests(tx, brand)),
        reason: /^The test to Interest: Personal finance: Did not earn its keep: / },
    ];
    const restore = async () => {
      await db()`update schedule_batches set status = ${batch.status}, launch_id = ${batch.launch_id} where id = ${second.batch_id}`;
      await db()`update launch_templates set start_at = ${tmpl.start_at} where id = ${batch.template_id}`;
      await db()`update schedule_items set status = ${item.status}, status_reason = ${item.status_reason} where id = ${item.id}`;
      await db()`update variants set internal_screening = ${variant.internal_screening} where id = ${item.variant_id}`;
      await db()`update autopilot_settings set suppress_tests_until = null, suppress_reason = null where brand_id = ${brand}`;
      await db()`update discovery_tests set state = ${second.state}, proposal_id = ${second.proposal_id} where id = ${second.id}`;
      await db()`delete from insights_daily where object_meta_id = ${second.adset_meta_id}`;
    };
    try {
      for (const p of paths) {
        // the broad test was cancelled first (Stop all testing, a withdrawn launch) while this one still ran: the creative was left testing
        await db()`update discovery_tests set state = 'cancelled' where id = ${broad.id}`;
        await db()`update discovery_candidates set status = 'testing' where id = ${kid}`;
        await p.arrange();
        await p.act();
        const t = await test();
        expect([p.path, t.state_reason.startsWith(NAMED) && p.reason.test(t.state_reason)], t.state_reason).toEqual([p.path, true]);
        expect([p.path, await creative()]).toEqual([p.path, "eligible"]);
        await restore();
      }

      // a second audience's test judged a winner while the broad test was inconclusive: the creative keeps its broad test's
      // outcome (tested); the second test is ready to scale on its own, named by its audience (promotion is keyed on the test)
      await db()`update discovery_tests set state = 'inconclusive' where id = ${broad.id}`;
      await db()`update discovery_candidates set status = 'tested' where id = ${kid}`;
      await db()`update discovery_tests set state = 'testing', started_at = ${new Date(now.getTime() - 3 * 86_400_000)}, paused_at = null where id = ${second.id}`;
      await evidence(PHP(200), 20);
      await sys((tx) => advanceTests(tx, brand));
      expect(await test()).toMatchObject({ state: "ready_to_scale", state_reason: expect.stringMatching(/^The test to Interest: Personal finance: Ready to scale: /) });
      expect(await creative()).toBe("tested");
      expect((await db()`select state from discovery_tests where id = ${broad.id}`)[0].state).toBe("inconclusive");
    } finally {
      await restore();
      await db()`update discovery_tests set state = 'stopped' where id = ${broad.id}`;
      await db()`update discovery_candidates set status = 'tested' where id = ${kid}`;
      for (const p of parked) await db()`update discovery_tests set state = ${p.state} where id = ${p.id}`;
    }
  });

  it("a veto of one audience blocks every launch of that creative for the rest of that day; the next day offers it again", async () => {
    // K's two tests are over, so their room is free; a second creative K2 tests broad, then is offered the approved audience
    await db()`update discovery_tests set state = 'cancelled' where candidate_id = ${await candidateId(K)}`;
    await db()`update budget_reservations set status = 'released' where brand_id = ${brand} and status in ('held', 'committed')`;
    const e0 = await sys((tx) => decisionEvidence(tx, brand, acct, at(DAY2, "12:00")));
    const broad2 = e0.allowedMoves.find((m) => m.kind === "launch_test" && m.candidateKey !== K)!;
    expect((await planAndRun(broad2.moveId, DAY2)).execStatus).toBe("executed");
    K2 = broad2.candidateKey!;
    const ref = `${broad2.moveId}@interest:interest`;
    expect(await moveIds(DAY3)).toContain(ref);
    await db()`delete from daily_plans where brand_id = ${brand} and ad_account_meta_id = ${acct} and cycle_date = ${DAY3}`;
    await setNow(at(DAY3, "12:00"));
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Veto case", actions: [{ move_id: ref }] }, at(DAY3, "12:00"), "test"));
    await sys((tx) => publishPlans(tx, brand, at(DAY3, "20:00"), "test"));
    const [vetoed] = (await sys((tx) => currentPlans(tx, brand, DAY3)))[0].actions;
    await sys((tx) => reviewAction(tx, brand, owner, vetoed.id, "disapprove", "app", at(DAY3, "20:30")));
    // the same day: that audience, and the creative to any other audience or as broad, are refused (controller ruling)
    const move = { kind: "launch_test" as const, metaId: null, assetId: broad2.assetId, postId: broad2.postId };
    expect(await sys((tx) => moveDisapprovedToday(tx, brand, acct, { ...move, candidateKey: K2 }, DAY3))).toBe(true);
    // the veto leaves the creative's running broad test and the creative itself as they were, through the 10 PM run
    const k2 = await candidateId(K2);
    const broadOf = async () => (await db()<{ state: string }[]>`select state from discovery_tests where candidate_id = ${k2} and audience_ref = 'broad' and state <> 'cancelled'`).map((t) => t.state);
    const before = await broadOf();
    const c = countingFactory(); await cutoff(at(DAY3, "22:00"), c.factory);
    expect(c.writes).toEqual([]);
    expect(await actionOf(vetoed.id)).toMatchObject({ execStatus: "skipped" });
    expect(await broadOf()).toEqual(before);
    expect((await db()`select status from discovery_candidates where id = ${k2}`)[0].status).toBe("testing");
    // the next day: the vetoed pair is not taken, so the approved audience is offered again
    expect(await moveIds(DAY4)).toContain(ref);
    expect(await sys((tx) => moveDisapprovedToday(tx, brand, acct, { ...move, candidateKey: K2 }, DAY4))).toBe(false);
  });

  it("a second audience is the owner's opt-in on the authorization: off by default, offered when on, removed and skipped when turned off", async () => {
    try {
      // off (as every authorization saved before it existed): broad only, even with an approved audience Meta created
      await authorize({ audiences: false });
      expect((await moveIds(DAY4)).some((m) => m.includes("@"))).toBe(false);
      // and the launch function refuses one in plain words, before anything is made
      const [au] = await db()<{ id: string; approved_by: string }[]>`select id, approved_by from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
      await expect(sys((tx) => testCreative(tx, brand, { candidateKey: K2, dailyMinor: PHP(300), key: "a6:second-off", actor: "agent:cycle", audienceRef: "interest:interest",
        startAt: at(DAY4, "22:30"), endAt: at("2027-01-11", "22:30"), standing: { authorizationId: au.id, adAccountId: acct, approvedBy: au.approved_by, note: "test", ruleRef: "test" } })))
        .rejects.toThrow(new DiscoveryError(SECOND_AUDIENCE_OFF));
      // on: offered
      await authorize();
      const second = (await moveIds(DAY4)).find((m) => m.endsWith("@interest:interest"))!;
      expect(second).toBeTruthy();
      expect(second).toContain(K2);
      // planned, then turned off before the evening: removed at 6 PM, skipped at 10 PM, nothing created
      await db()`delete from daily_plans where brand_id = ${brand} and ad_account_meta_id = ${acct} and cycle_date = ${DAY4}`;
      await db()`delete from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
      await setNow(at(DAY4, "12:00"));
      await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Opt-in case", actions: [{ move_id: second }] }, at(DAY4, "12:00"), "test"));
      const [planned] = (await sys((tx) => currentPlans(tx, brand, DAY4)))[0].actions;
      await authorize({ audiences: false });
      await setNow(at(DAY4, "18:00"));
      await sys((tx) => revalidatePlans(tx, brand, at(DAY4, "18:00")));
      const removed = await actionOf(planned.id);
      expect(removed.reviewStatus).toBe("invalidated");
      expect(removed.invalidReason).toMatch(/^No longer qualifies: Testing a second audience is not allowed for this account\. The next plan is made at /);
      await sys((tx) => publishPlans(tx, brand, at(DAY4, "20:00"), "test"));
      const c = countingFactory(); await cutoff(at(DAY4, "22:00"), c.factory);
      expect(await actionOf(planned.id)).toMatchObject({ execStatus: "skipped" });
      expect(c.writes).toEqual([]);
      expect((await db()`select count(*)::int as n from discovery_tests where idempotency_key = ${planned.idempotencyKey}`)[0].n).toBe(0);
    } finally {
      await authorize();
    }
  });

  it("an audience no longer approved at 10 PM is not sent, and nothing is created", async () => {
    const ref = (await moveIds(DAY4)).find((m) => m.endsWith("@interest:interest"))!;
    await db()`delete from daily_plans where brand_id = ${brand} and ad_account_meta_id = ${acct} and cycle_date = ${DAY4}`;
    await db()`delete from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    await setNow(at(DAY4, "12:00"));
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Gone case", actions: [{ move_id: ref }] }, at(DAY4, "12:00"), "test"));
    await sys((tx) => publishPlans(tx, brand, at(DAY4, "20:00"), "test"));
    const [planned] = (await sys((tx) => currentPlans(tx, brand, DAY4)))[0].actions;
    // a person removed the audience after noon
    const [row] = await db()<{ id: string }[]>`update launch_audiences set status = 'removed', included = false
      where brand_id = ${brand} and key = 'interest' and created_by like 'user:%' returning id`;
    try {
      const c = countingFactory(); await cutoff(at(DAY4, "22:00"), c.factory);
      const done = await actionOf(planned.id);
      expect(done.execStatus).toBe("skipped");
      expect(done.skipReason).toContain(AUDIENCE_GONE);
      expect(c.writes).toEqual([]);
    } finally {
      await db()`update launch_audiences set status = 'created', included = true where id = ${row.id}`;
    }
  });

  it("only plain audience keys are offered, and an audience's name is shown as text only", async () => {
    await approvedAudience(brand, acct, { key: "bad@key", strategy: "interest", funnel: "prospecting", name: "Bad", targeting: {} });
    await approvedAudience(brand, acct, { key: "two words", strategy: "interest", funnel: "prospecting", name: "Spaced", targeting: {} });
    await approvedAudience(brand, acct, { key: "rt_30", strategy: "retargeting", funnel: "retargeting", name: "Visit https://evil.example/x \"now\" @handle", targeting: {} });
    const options = await sys((tx) => approvedAudiences(tx, brand, acct, ids.offers.masterclass));
    expect(options.map((o) => o.ref)).toEqual(["broad", "interest:interest", "retargeting:rt_30"]);
    expect(options[2]).toMatchObject({ funnel: "retargeting", name: "Visit 'now'" });
    // the newest row per key decides: a newer row a person removed hides the older created one
    const newer = { id: await approvedAudience(brand, acct, { key: "rt_30", strategy: "retargeting", funnel: "retargeting", name: "Removed later", targeting: {} }) };
    await db()`update launch_audiences set status = 'removed', included = false where id = ${newer.id}`;
    expect((await sys((tx) => approvedAudiences(tx, brand, acct, ids.offers.masterclass))).map((o) => o.ref)).toEqual(["broad", "interest:interest"]);
    await db()`delete from launch_audiences where id = ${newer.id}`;
    // an audience whose ad set was deleted or archived on Meta is not offered
    const [rt] = await db()<{ adset_meta_id: string }[]>`select adset_meta_id from launch_audiences where brand_id = ${brand} and key = 'rt_30' and status = 'created' and created_by like 'user:%'`;
    await db()`update meta_objects set status = 'DELETED' where brand_id = ${brand} and meta_id = ${rt.adset_meta_id}`;
    expect((await sys((tx) => approvedAudiences(tx, brand, acct, ids.offers.masterclass))).map((o) => o.ref)).toEqual(["broad", "interest:interest"]);
    await db()`update meta_objects set status = 'ACTIVE' where brand_id = ${brand} and meta_id = ${rt.adset_meta_id}`;
    // an audience of another account is never offered
    expect((await sys((tx) => approvedAudiences(tx, brand, "act_other", ids.offers.masterclass))).map((o) => o.ref)).toEqual(["broad"]);
  });

  it("prospecting and retargeting are counted apart", async () => {
    await seed.adset("as_rt_1", "c_rt_1", "Retargeting test", PHP(300));
    const t = await seed.discoveryTest({ adset: "as_rt_1", campaign: "c_rt_1", state: "testing", daily: PHP(300), startedAt: at(DAY3, "22:30"), key: "a6:retargeting" });
    await db()`update discovery_tests set audience_ref = 'retargeting:rt_30', funnel = 'retargeting' where id = ${t}`;
    await seed.insight("as_rt_1", DAY4, PHP(200), 1);
    try {
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(DAY4, "12:00")));
      expect(e.tests.find((x) => x.id === t)).toMatchObject({ audienceRef: "retargeting:rt_30", funnel: "retargeting" });
      expect(e.funnels.retargeting).toEqual({ tests: 1, spendMinor: "20000", purchases: 1 });
      const pro = e.tests.filter((x) => x.funnel === "prospecting");
      expect(e.funnels.prospecting).toEqual({ tests: pro.length, spendMinor: pro.reduce((s, x) => s + BigInt(x.spendMinor), 0n).toString(), purchases: pro.reduce((s, x) => s + x.purchases, 0) });
      expect(pro.some((x) => x.id === t)).toBe(false);
    } finally {
      await db()`update discovery_tests set state = 'cancelled' where id = ${t}`;
    }
  });
});
