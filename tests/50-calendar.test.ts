import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, launchMoveId, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { decisionEvidence } from "@/cycle/evidence";
import { currentPlans, editAction, publishPlans, submitPlan, toAction, type PlanActionRow } from "@/cycle/plans";
import { revalidatePlans } from "@/cycle/revalidate";
import { runCutoff } from "@/cycle/cutoff";
import { getSettings } from "@/autopilot/settings";
import { calendarLine } from "@/ui/cycle/labels";
import type { AdapterFactory } from "@/domain/executor";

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
async function plan(moveIds: string[], day = D) {
  // an earlier case's cycle test is over, so its budget leaves room for this day's test
  await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and state <> 'cancelled'`;
  await setNow(at(day, "12:00"));
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Calendar case", actions: moveIds.map((m) => ({ move_id: m })) }, at(day, "12:00"), "test"));
  expect(rejected).toEqual([]);
  await sys((tx) => publishPlans(tx, brand, at(day, "20:00"), "test"));
  const [p] = await sys((tx) => currentPlans(tx, brand, day));
  expect(p.status).toBe("published");
  return p;
}
/** Plans the top (or, with `other`, the next) candidate's launch on `day` and returns its action; sets K, K_MOVE and K_ID. */
async function plannedLaunch(day = D, o: { other?: boolean } = {}): Promise<PlanActionRow> {
  await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and state <> 'cancelled'`;
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(day, "12:00")));
  const m = e.allowedMoves.filter((x) => x.kind === "launch_test")[o.other ? 1 : 0];
  const p = await plan([m.moveId], day);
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
/** Plans `moveId` on `day` and runs that day's 10 PM cutoff. */
async function planAndRun(moveId: string, day: string, factory?: AdapterFactory) {
  const p = await plan([moveId], day);
  return { plan: p, report: await cutoff(at(day, "22:00"), factory) };
}
async function actionOf(id: string): Promise<PlanActionRow> {
  const [r] = await db()`select * from plan_actions where id = ${id}`;
  return toAction(r as never);
}
void [plannedLaunch, planAndRun, actionOf, launchMoveId, PHP, () => [K, K_MOVE, K_ID]];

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
    // the reason states the exact times, the most it can spend and that there is no timing evidence yet
    expect(launches[0].reason).toMatch(/Starts Dec 12, 10:30 PM, ends Dec 17, 10:30 PM \(Manila\)\. At most PHP 1,200\.00\.$/);
    expect(launches[0].metrics).toMatchObject({ days: 5, startReason: "Earliest slot: 30 minutes after tonight's 10:00 PM run. Results are daily, so there is no timing evidence yet." });
    // the hypothesis is built from the candidate's own fields, never a URL
    expect(launches[0].proposed.hypothesis).toBe(`Drive creative ${launches[0].assetId} with the hook "Creative A" can sell RD Masterclass at or below the cost per purchase limit when run on its own to a broad audience.`.replace("RD Masterclass", String((await db()`select name from offers where id = ${ids.offers.masterclass}`)[0].name)));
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
    // PHP 200 a day for the same 5 days: at most PHP 1,000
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

  it("the card line gives exact Manila times, the amount a day and the most it can spend", () => {
    expect(calendarLine({ kind: "launch_test", startAt: at(D, "22:30"), endAt: at("2026-12-17", "22:30"), proposed: { dailyBudgetMinor: "30000" }, maxCommitmentMinor: 120000n }, "PHP"))
      .toBe("Dec 12, 10:30 PM to Dec 17, 10:30 PM Manila time · PHP 300/day · at most PHP 1,200");
    // nothing for another kind, or a launch stored before the calendar existed
    expect(calendarLine({ kind: "pause", startAt: null, endAt: null, proposed: {}, maxCommitmentMinor: null }, "PHP")).toBeNull();
    expect(calendarLine({ kind: "launch_test", startAt: null, endAt: null, proposed: { dailyBudgetMinor: "30000" }, maxCommitmentMinor: null }, "PHP")).toBeNull();
  });
});
