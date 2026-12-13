import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { at, baseAuthorization, countingFactory, cycleBrand, cycleSeed, demoAdset, handEdit, measurableStep, records, setNow, stampSync } from "./cycle-helpers";
import { drain } from "./helpers";
import { saveCycleAuthorization } from "@/cycle/authorization";
import { decisionEvidence } from "@/cycle/evidence";
import { currentPlans, publishPlans } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import { applyOutsideEdits } from "@/cycle/outside-edits";
import { syncActivity } from "@/domain/activity";
import { runEmergencyPause, startEmergencyPause } from "@/domain/emergency";
import { approveBatch, createBatch, executeItem, getItems, saveTemplate } from "@/domain/schedule";
import { syncStructure } from "@/domain/sync";
import { optInManagement } from "@/domain/workflow";
import { enqueue } from "@/jobs/queue";
import { makeDemoVideo, uploadDemoVideo } from "@/demo/seed";
import { journalStart, logEntry } from "./activity-helpers";
import type { DemoIds } from "@/demo/seed";
import { refreshData } from "@/cycle/refresh";
import { reviewIncreases } from "@/cycle/increases";
import { submitPlan } from "@/cycle/plans";
import { coverageGap, manualHold, outsideEditReason, SETTLE_MS } from "@/cycle/outside-edits";
import { OUTSIDE_EDIT_ACTION, OUTSIDE_EDIT_BODY } from "@/domain/objects";
import { SNAPSHOTS_ONLY } from "@/domain/activity";
import { LAST_CHANGE_YOU, ownerNumbers } from "@/cycle/numbers";

/**
 * Edits made outside Ads Pilot hold the increase they touch (Part 3, A3: R2-R5, D10, D11, D13), through `refreshData` on the
 * simulated adapter, synthetic data and the fake clock. The twin logs every `humanEdit` in its activity log as someone else's.
 * Fixture: the PHP 500 case. SCALE was raised PHP 1,000 -> PHP 1,200 at 10:00 on Dec 6 (baseline Dec 3-5: PHP 3,000 for 10
 * purchases); its review days Dec 7-9 spent PHP 4,000 for 12 (PHP 500 per extra purchase against the PHP 400 limit).
 */
const PHP = (n: number) => BigInt(Math.round(n * 100));
const SCALE = "a3_scale";
const SCALE_C = "a3_scale_c";
const NAME = "Outside edits winner";
const EFFECTIVE = at("2026-12-06", "10:00");
const DAY_MS = 86_400_000;

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let recordId: string;

const increaseRow = async (id = recordId) =>
  (await db()<{ status: string; status_reason: string | null; assessment: Record<string, unknown> | null; edits_checked: string | null }[]>`
    select status, status_reason, assessment, edits_checked from increase_records where id = ${id}`)[0];
const overrideUntil = async (metaId: string) =>
  (await db()<{ manual_override_until: Date | null }[]>`select manual_override_until from meta_objects where brand_id = ${brand} and meta_id = ${metaId}`)[0]?.manual_override_until ?? null;
const openAlert = async (key: string) =>
  (await db()<{ body: string; title: string; suggested_action: string | null }[]>`select body, title, suggested_action from alerts where brand_id = ${brand} and dedupe_key = ${key} and status <> 'resolved'`)[0] ?? null;
const entries = (metaId: string) => db()<{ match_state: string; kind: string; applied_at: Date | null; event_at: Date }[]>`
  select match_state, kind, applied_at, event_at from meta_activity where brand_id = ${brand} and object_meta_id = ${metaId} order by event_at`;
const hashOf = async (metaId: string) => (await db()<{ state_hash: string }[]>`select state_hash from meta_objects where brand_id = ${brand} and meta_id = ${metaId}`)[0].state_hash;

/** Two instants within a second of each other (the simulated clock runs on from the moment it was set). */
const near = (a: Date | null, b: Date) => a !== null && Math.abs(a.getTime() - b.getTime()) < 1000;

/** A refresh at `when` (simulated clock moved there first), as the external scheduler calls it. */
async function refresh(when: Date) {
  await setNow(when);
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  return refreshData(brand, when, { caller: "test" });
}

beforeAll(async () => {
  ({ brand, acct, ids, owner } = await cycleBrand());
  await measurableStep(brand, owner);
  await db()`update autopilot_settings set conversion_lag_hours = 72, allow_reverse = false where brand_id = ${brand}`;
  await db()`update cycle_settings set enabled_at = ${at("2026-12-01", "09:00")} where brand_id = ${brand}`;
  await setNow(at("2026-12-06", "09:00"));
  await demoAdset(brand, acct, owner, { adset: SCALE, campaign: SCALE_C, name: NAME, budget: PHP(1200) });
  const seed = cycleSeed(brand, acct, ids, at("2026-12-12", "05:00"));
  await seed.discoveryTest({ adset: SCALE, campaign: SCALE_C, state: "scaling", daily: PHP(1200), startedAt: at("2026-11-25", "10:00"), key: "a3:scale" });
  for (const [d, p] of [["2026-12-03", 4], ["2026-12-04", 3], ["2026-12-05", 3]] as const) await seed.insight(SCALE, d, PHP(1000), p);
  await seed.insight(SCALE, "2026-12-06", PHP(1100), 3);
  for (const [k, d] of ["2026-12-07", "2026-12-08", "2026-12-09"].entries()) await seed.insight(SCALE, d, PHP([1334, 1333, 1333][k]), 4);
  ({ recordId } = await seed.increase({ adset: SCALE, previous: PHP(1000), next: PHP(1200), effectiveAt: EFFECTIVE, baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 } }));
}, 180_000);

beforeEach(async () => {
  await DemoAdapter.clearFaults(db());
  await db()`delete from meta_calls`; // each case starts with the account's hourly call budget unused
  await db()`delete from meta_activity where brand_id = ${brand}`;
  await db()`delete from meta_activity_state where brand_id = ${brand}`;
  await db()`delete from meta_write_journal where brand_id = ${brand}`;
  await db()`delete from demo_meta_state where account_meta_id = ${acct} and kind = 'activity'`;
  await db()`delete from alerts where brand_id = ${brand} and kind = 'manual_override'`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from autopilot_decisions where brand_id = ${brand} and key like 'cycle-%'`;
  await db()`update increase_records set status = 'unresolved', status_reason = null, assessment = null, resolved_at = null, edits_checked = null where id = ${recordId}`;
  await setNow(at("2026-12-06", "09:00"));
  await demoAdset(brand, acct, owner, { adset: SCALE, campaign: SCALE_C, name: NAME, budget: PHP(1200) }); // clears every override
  // the journal of our own writes has been recording since well before the increase (before deploy is its own case)
  await journalStart(brand, acct, at("2026-12-01", "00:00"));
});

describe("an unmatched change holds the increase it touches", () => {
  it("a budget raised and set back between two reads holds the increase under review", async () => {
    const before = await hashOf(SCALE);
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { daily_budget: "150000" });
    await handEdit(acct, SCALE, at("2026-12-07", "14:00"), { daily_budget: "120000" });
    await refresh(at("2026-12-07", "18:00"));
    const rec = await increaseRow();
    expect(rec.status).toBe("held");
    expect(rec.status_reason).toBe("Its budget was changed outside Ads Pilot on Dec 7, so this increase is not measured");
    expect(rec.assessment).toBeNull(); // no figures are claimed
    expect(rec.edits_checked).toBe("activity");
    // 7 days from the later entry (the simulated clock stamps entries a few milliseconds after the time it was set to)
    expect(near(await overrideUntil(SCALE), new Date(at("2026-12-07", "14:00").getTime() + 7 * DAY_MS))).toBe(true);
    expect(await openAlert(`manual:${SCALE}`)).toMatchObject({
      title: `Manual edit detected on ${NAME}`,
      body: "This was changed outside Ads Pilot. Ads Pilot leaves it alone for 7 days and does not measure increases made before the change.",
      suggested_action: "Nothing to do if the change was yours.",
    });
    expect(OUTSIDE_EDIT_BODY).not.toMatch(/release/i);
    expect(OUTSIDE_EDIT_ACTION).not.toMatch(/release|Campaigns/i);
    // two unmatched entries, both acted on once; the snapshot saw nothing (the budget is back where it was)
    expect((await entries(SCALE)).map((e) => [e.kind, e.match_state, e.applied_at !== null])).toEqual([["budget", "unmatched", true], ["budget", "unmatched", true]]);
    expect(await hashOf(SCALE)).toBe(before);
    // "Last change" reads the stored entry: by you, the budget it was set back to, when it was made (never a person's name)
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-01", to: "2026-12-06" }, at("2026-12-07", "18:00")));
    expect(n.lastChange).toMatchObject({ by: LAST_CHANGE_YOU, text: "PHP 1,200/day" });
    expect(near(n.lastChange!.at, at("2026-12-07", "14:00"))).toBe(true);
  });

  it("a pause and resume outside Ads Pilot holds with the status sentence", async () => {
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { status: "PAUSED" });
    await handEdit(acct, SCALE, at("2026-12-07", "13:30"), { status: "ACTIVE" });
    await refresh(at("2026-12-07", "18:00"));
    expect(await increaseRow()).toMatchObject({ status: "held", status_reason: "It was paused or turned on outside Ads Pilot on Dec 7, so this increase is not measured", assessment: null });
    expect(outsideEditReason("schedule", "2026-12-07")).toBe("Its schedule was changed outside Ads Pilot on Dec 7, so this increase is not measured");
  });

  it("a change on an unmanaged campaign is counted and ignored", async () => {
    await refresh(at("2026-12-07", "06:00")); // the mirror knows the legacy campaign (monitor only)
    const [legacy] = await db()<{ meta_id: string; management: string }[]>`
      select o.meta_id, c.management from meta_objects o join meta_objects c on c.meta_id = o.campaign_meta_id and c.brand_id = o.brand_id
      where o.brand_id = ${brand} and o.ad_account_meta_id = ${acct} and o.level = 'adset' and c.management <> 'managed' and o.daily_budget_minor is not null limit 1`;
    expect(legacy, "an unmanaged ad set with a budget in the demo account").toBeTruthy();
    await handEdit(acct, legacy.meta_id, at("2026-12-07", "13:00"), { daily_budget: "61000" });
    await refresh(at("2026-12-07", "18:00"));
    expect(await entries(legacy.meta_id)).toEqual([]); // never stored
    expect(await overrideUntil(legacy.meta_id)).toBeNull();
    expect(await openAlert(`manual:${legacy.meta_id}`)).toBeNull();
    expect((await increaseRow()).status).toBe("unresolved");
    expect(await overrideUntil(SCALE)).toBeNull();
  });

  it("a later read never shortens the hold", async () => {
    await handEdit(acct, SCALE, at("2026-12-07", "14:00"), { daily_budget: "150000" });
    await refresh(at("2026-12-07", "18:00"));
    // the budget stayed changed, so the snapshot also saw it at 18:00: the later of the two holds stands
    const first = await overrideUntil(SCALE);
    expect(near(first, new Date(at("2026-12-07", "18:00").getTime() + 7 * DAY_MS))).toBe(true);
    // an earlier entry arrives in a later read (Meta logged it late)
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at("2026-12-07", "12:00"), extra: { old_value: 120000, new_value: 130000 } });
    await refresh(at("2026-12-08", "00:00"));
    expect((await entries(SCALE)).map((e) => [e.match_state, e.applied_at !== null])).toEqual([["unmatched", true], ["unmatched", true]]);
    expect(await overrideUntil(SCALE)).toEqual(first);
  });
});

describe("what may place a hold (ruling 1)", () => {
  it("an entry younger than 30 minutes waits for a later refresh; the review waits for it too", async () => {
    await handEdit(acct, SCALE, at("2026-12-11", "23:50"), { daily_budget: "130000" });
    await handEdit(acct, SCALE, at("2026-12-11", "23:52"), { daily_budget: "120000" });
    // the review is due at 00:00 on Dec 12: the entries are 8 and 10 minutes old, so they have not acted yet and the review waits
    await refresh(at("2026-12-12", "00:00"));
    expect((await entries(SCALE)).every((e) => e.match_state === "unmatched" && e.applied_at === null)).toBe(true);
    expect(await increaseRow()).toMatchObject({ status: "unresolved", assessment: null });
    expect(await overrideUntil(SCALE)).toBeNull();
    expect(SETTLE_MS).toBe(30 * 60_000);
    // older than 30 minutes at the next refresh: the hold, never a verdict
    await refresh(at("2026-12-12", "06:00"));
    expect(await increaseRow()).toMatchObject({ status: "held", status_reason: "Its budget was changed outside Ads Pilot on Dec 11, so this increase is not measured", assessment: null });
  });

  it("an entry from before the journal's start never holds, and the review runs on snapshots", async () => {
    await journalStart(brand, acct, at("2026-12-07", "15:00")); // deployed after the edit was made
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { daily_budget: "150000" });
    await handEdit(acct, SCALE, at("2026-12-07", "13:10"), { daily_budget: "120000" });
    await refresh(at("2026-12-07", "18:00"));
    expect((await entries(SCALE)).map((e) => e.match_state)).toEqual(["before_journal", "before_journal"]);
    expect(await overrideUntil(SCALE)).toBeNull();
    expect(await openAlert(`manual:${SCALE}`)).toBeNull();
    // the increase took effect before the journal started: judged on snapshots, exactly as before, and labelled
    await refresh(at("2026-12-12", "00:00"));
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "snapshots", assessment: expect.objectContaining({ verdict: "hold" }) });
  });
});

describe("coverage (D11)", () => {
  it("complete coverage: judged as today, checked by the activity log", async () => {
    await refresh(at("2026-12-07", "00:00"));
    await refresh(at("2026-12-08", "00:00"));
    await refresh(at("2026-12-10", "00:00"));
    await refresh(at("2026-12-12", "00:00"));
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "activity", assessment: expect.objectContaining({ verdict: "hold", extraPurchases: 2 }) });
  });

  it("incomplete coverage waits, then expires naming the dates", async () => {
    await refresh(at("2026-12-08", "00:00")); // the last good read
    await DemoAdapter.injectFault(db(), "activity_partial", { type: "activity_partial", afterPages: 0, times: 99 });
    const r1 = await refresh(at("2026-12-08", "18:00"));
    await refresh(at("2026-12-09", "18:00"));
    expect(r1.accounts.find((a) => a.id === acct)).toMatchObject({ status: "done" });
    // review due: the log could not be read for Dec 8 and Dec 9, so it waits
    expect(await sys((tx) => reviewIncreases(tx, brand, at("2026-12-12", "00:00")))).toEqual([]);
    expect((await increaseRow()).status).toBe("unresolved");
    const [h] = await db()<{ horizon_ends_at: Date }[]>`select horizon_ends_at from increase_records where id = ${recordId}`;
    const out = await sys((tx) => reviewIncreases(tx, brand, h.horizon_ends_at));
    expect(out).toEqual([{ id: recordId, status: "expired", reason: "Edits outside Ads Pilot could not be checked for Dec 8, Dec 9" }]);
    expect(coverageGap(["2026-12-08", "2026-12-09"])).toBe(out[0].reason);
    expect((await increaseRow()).assessment).toBeNull(); // never figures from a review that could not be checked
  });

  it("an account where the log is not available is reviewed on snapshots and says so", async () => {
    await DemoAdapter.injectFault(db(), "activity_unsupported", { type: "activity_unsupported" });
    await refresh(at("2026-12-08", "00:00"));
    await refresh(at("2026-12-12", "00:00"));
    // as tests/47 gives for PHP 4,000 / 12 after PHP 3,000 / 10: PHP 500 per extra purchase against the PHP 400 limit
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "snapshots", assessment: expect.objectContaining({ verdict: "hold", extraPurchases: 2 }) });
    // the noon hold record of that ad set carries the label beside its stored result
    await stampSync(brand, acct, at("2026-12-12", "11:30"));
    await setNow(at("2026-12-12", "12:00"));
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "A3 snapshots", actions: [] }, at("2026-12-12", "12:00"), "test"));
    const [hold] = await records(brand, `cycle-hold:${acct}:2026-12-12:${SCALE}`);
    expect(hold, "a hold record for SCALE").toBeTruthy();
    expect((hold.evidence.figures as Record<string, unknown>).editsChecked).toBe(SNAPSHOTS_ONLY);
    expect(SNAPSHOTS_ONLY).toBe("Edits checked by snapshots only");
  });

  it("a failed activity read never fails the account's refresh", async () => {
    await DemoAdapter.injectFault(db(), "activity_permission", { type: "activity_permission" });
    const r = await refresh(at("2026-12-08", "00:00"));
    expect(r.accounts.find((a) => a.id === acct)).toEqual({ id: acct, status: "done" });
    const [ins] = await db()<{ last_success_at: Date }[]>`select last_success_at from sync_state where brand_id = ${brand} and ad_account_meta_id = ${acct} and kind = 'insights'`;
    expect(ins.last_success_at).toBeTruthy();
    const [st] = await db()<{ capability: string }[]>`select capability from meta_activity_state where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
    expect(st.capability).toBe("not_available");
  });
});

describe("noon tells the truth (D13)", () => {
  it("noon holds an ad set under the 7-day hold with the owner's wording", async () => {
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { daily_budget: "150000" });
    await handEdit(acct, SCALE, at("2026-12-07", "14:00"), { daily_budget: "120000" });
    await refresh(at("2026-12-07", "18:00"));
    await stampSync(brand, acct, at("2026-12-08", "11:30"));
    await setNow(at("2026-12-08", "12:00"));
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "A3 noon", actions: [] }, at("2026-12-08", "12:00"), "test"));
    const reason = "You changed this ad set yourself on Dec 7. Ads Pilot leaves it alone until Dec 14.";
    expect(manualHold("2026-12-07", "2026-12-14")).toBe(reason);
    const [hold] = await records(brand, `cycle-hold:${acct}:2026-12-08:${SCALE}`);
    expect(hold).toMatchObject({ status: "held", status_reason: reason });
    expect((hold.evidence as Record<string, unknown>).category).toBe("authority");
    const moves = await db()<{ kind: string }[]>`select kind from plan_actions where brand_id = ${brand} and meta_id = ${SCALE}`;
    expect(moves).toEqual([]);
  });
});

describe("never a hold on our own write (ruling 4)", () => {
  const D = "2026-12-12";
  const NEXT = "2026-12-13";
  const LOSER = "a3_lose";
  const READY = "a3_ready";
  const REV = "a3_rev";
  const OURS = [LOSER, READY, REV, "a3_c_lose", "a3_c_ready", "a3_c_rev", SCALE, SCALE_C];
  /** Every budget, status and schedule entry stored for the brand's objects: [object, kind, match state]. */
  const changes = async (brandId = brand) => (await db()<{ object_meta_id: string; kind: string; match_state: string }[]>`
    select object_meta_id, kind, match_state from meta_activity where brand_id = ${brandId} and kind in ('budget', 'status', 'schedule') order by event_at, object_meta_id`)
    .map((r) => [r.object_meta_id, r.kind, r.match_state]);

  it("an increase and a pause by the 10 PM run, a reverse, an emergency pause and a scheduled test switched on: nothing unmatched, no override, nothing held", async () => {
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), dailyBudgetMinor: PHP(10_000) }, owner));
    await db()`update autopilot_settings set allow_reverse = true where brand_id = ${brand}`;
    await setNow(at(D, "09:00"));
    for (const o of [
      { adset: LOSER, campaign: "a3_c_lose", name: "A3 old winner", budget: PHP(3700) },
      { adset: READY, campaign: "a3_c_ready", name: "A3 ready test", budget: PHP(300) },
      { adset: REV, campaign: "a3_c_rev", name: "A3 reverse", budget: PHP(1200) },
    ]) await demoAdset(brand, acct, owner, o);
    await journalStart(brand, acct, at("2026-12-01", "00:00"));
    const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
    await seed.discoveryTest({ adset: LOSER, campaign: "a3_c_lose", state: "scaling", daily: PHP(3700), startedAt: at("2026-11-20", "10:00"), key: "a3:lose" });
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await seed.insight(LOSER, d, PHP(1000), 0);
    await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at("2026-11-28", "22:00"), status: "passed", baseline: { from: "2026-11-24", to: "2026-11-26", spend: PHP(9000), purchases: 30 } });
    await seed.discoveryTest({ adset: READY, campaign: "a3_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "a3:ready" });
    for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(READY, d, PHP(200), 2);
    await seed.discoveryTest({ adset: REV, campaign: "a3_c_rev", state: "scaling", daily: PHP(1200), startedAt: at("2026-11-25", "10:00"), key: "a3:rev" });
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(REV, d, PHP(800), 3);
    const rev = await seed.increase({
      adset: REV, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-06", "10:00"), status: "held", baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 },
      assessment: {
        version: 1, verdict: "reverse", failed: ["marginal_cpp"], extraSpendMinor: PHP(1000), extraPurchases: 1, marginalCpp: { spendMinor: PHP(1000), purchases: 1 },
        marginalCppDisplayMinor: PHP(1000), pooledCppDisplayMinor: PHP(363), extraContributionMinor: PHP(-400), explanation: "The extra PHP 1,000.00 brought 1 extra purchase.",
      },
    });

    // the morning refresh reads the log (SCALE's review falls due and is judged with it complete)
    await refresh(at(D, "06:00"));
    // noon: the plan chooses the loss pause, the promotion's increase and the reverse; 8 PM publishes; 10 PM runs them
    await stampSync(brand, acct, at(D, "11:30"));
    await setNow(at(D, "12:00"));
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "12:00")));
    const chosen = ["pause:" + LOSER, "budget_increase:" + READY].map((id) => ev.allowedMoves.find((m) => m.moveId === id)?.moveId);
    const reverse = ev.allowedMoves.find((m) => m.kind === "budget_decrease" && m.metaId === REV)?.moveId;
    expect([...chosen, reverse], JSON.stringify(ev.holds.map((h) => [h.subject, h.reason]))).not.toContain(undefined);
    const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "A3 ours", actions: [...chosen, reverse].map((m) => ({ move_id: m! })) }, at(D, "12:00"), "test"));
    expect(rejected).toEqual([]);
    await setNow(at(D, "20:00"));
    await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
    await stampSync(brand, acct, at(D, "21:30"));
    await setNow(at(D, "22:00"));
    await runCutoff(brand, at(D, "22:00"), { caller: "test", factory: countingFactory().factory });
    const [plan] = await sys((tx) => currentPlans(tx, brand, D));
    expect(plan.actions.map((a) => [a.moveId, a.execStatus]).sort()).toEqual([...chosen, reverse].map((m) => [m, "executed"]).sort());

    // the midnight refresh reads the log: every one of those writes is ours
    await refresh(at(NEXT, "00:00"));
    const mine = await changes();
    expect(mine.length).toBeGreaterThanOrEqual(4); // a pause, a budget raise and its end date, a reverse
    expect(mine.filter((c) => c[2] !== "ours")).toEqual([]);
    expect(await db()`select meta_id from meta_objects where brand_id = ${brand} and meta_id = any(${OURS}) and manual_override_until is not null`).toEqual([]);
    expect(await db()`select dedupe_key from alerts where brand_id = ${brand} and kind = 'manual_override' and status <> 'resolved'`).toEqual([]);
    expect(await increaseRow(rev.recordId)).toMatchObject({ status: "reversed" });
    const [ready] = await db()<{ status: string }[]>`select status from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${READY}`;
    expect(ready.status).toBe("unresolved");
    // SCALE's own review fell due: judged on its figures, with the log complete, never held for an outside edit
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "activity", assessment: expect.objectContaining({ verdict: "hold" }) });

    // an emergency pause of every managed campaign, then the 6 AM refresh
    await setNow(at(NEXT, "01:00"));
    const run = await sys((tx) => startEmergencyPause(tx, brand, owner.id));
    await runEmergencyPause(run);
    await refresh(at(NEXT, "06:00"));
    const after = await changes();
    expect(after.length).toBeGreaterThan(mine.length);
    expect(after.filter((c) => c[2] !== "ours")).toEqual([]);
    expect(await db()`select meta_id from meta_objects where brand_id = ${brand} and manual_override_until is not null`).toEqual([]);
    expect(await increaseRow()).toMatchObject({ status_reason: expect.not.stringMatching(/outside Ads Pilot/) });
    expect((await db()<{ status: string }[]>`select status from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${READY}`)[0].status).toBe("unresolved");

    // a scheduled test created and switched on by the scheduler (the side-hustle brand on act_demo_ash): the same two calls
    // the refresh makes for an account, the read and acting on it, leave nothing unmatched
    const SH = ids.brands.sidehustle;
    const ASH = "act_demo_ash";
    await setNow(at(NEXT, "06:10"));
    const t = await sys((tx) => saveTemplate(tx, SH, {
      offerId: ids.offers.sidehustle, name: "A3 scheduled", adAccountId: ASH, pageId: "demo_page_ash", destinationUrl: "https://rdmorales.example/ai-side-hustle",
      countries: ["PH"], testDailyBudgetMinor: 40_000n, slotRules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, time: "20:00" })), durationHours: 24, reviewLeadHours: 2, maxSimultaneousTests: 1,
    }, ids.users.owner));
    const bytes = await makeDemoVideo(6, "A", 720, 1280);
    const v = await sys(async (tx) => {
      const id = await uploadDemoVideo(tx, SH, ids.offers.sidehustle, "a3.mp4", Buffer.concat([bytes, Buffer.from("a3")]), [{ start_ms: 0, end_ms: 6000, text: "Join the live workshop." }], ids.users.owner);
      await enqueue(tx, { kind: "process_video", lane: "media", brandId: SH, payload: { videoId: id, offerId: ids.offers.sidehustle, variantCount: 1 }, idempotencyKey: `process:${id}` });
      return id;
    });
    await drain(undefined, 10, ["process_video"]);
    const b = await sys((tx) => createBatch(tx, { brandId: SH, templateId: t.id, videoIds: [v], source: "dashboard", requestedBy: `user:${ids.users.owner}` }));
    await drain(undefined, 10, ["schedule_prepare"]);
    const [bv] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${b.batchId}`;
    await sys((tx) => approveBatch(tx, b.batchId, bv.version, { id: ids.users.approver, role: "approver" }));
    const [it1] = await sys((tx) => getItems(tx, b.batchId));
    expect(await executeItem(it1.id, it1.version)).toMatchObject({ status: "meta_scheduled" });
    const [done] = await db()<{ campaign_meta_id: string }[]>`select campaign_meta_id from schedule_items where id = ${it1.id}`;
    await syncStructure(SH, ASH);
    await sys((tx) => optInManagement(tx, SH, done.campaign_meta_id, { id: ids.users.owner, role: "owner" }));
    await db()`update meta_objects set manual_override_until = null where brand_id = ${SH}`;
    await journalStart(SH, ASH, at("2026-12-01", "00:00"));
    await setNow(at(NEXT, "07:00"));
    await syncActivity(SH, ASH, at(NEXT, "07:00"));
    expect(await sys((tx) => applyOutsideEdits(tx, SH, ASH, at(NEXT, "07:00")))).toEqual({ held: 0, overrides: 0 });
    const sh = await changes(SH);
    expect(sh.length).toBeGreaterThan(0);
    expect(sh.filter((c) => c[2] !== "ours")).toEqual([]);
  }, 240_000);
});
