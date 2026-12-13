import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { at, baseAuthorization, countingFactory, cycleBrand, cycleSeed, demoAdset, handEdit, measurableStep, records, setNow, stampSync } from "./cycle-helpers";
import { drain } from "./helpers";
import { saveCycleAuthorization } from "@/cycle/authorization";
import { decisionEvidence } from "@/cycle/evidence";
import { currentPlans, publishPlans } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import { applyOutsideEdits, pendingOutsideEdits } from "@/cycle/outside-edits";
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

describe("a campaign budget (CBO): an edit inside the campaign touches the campaign's increase", () => {
  const CBO_C = "a3_cbo_c";
  const CBO_A = "a3_cbo_a";
  const CBO_B = "a3_cbo_b"; // a sibling ad set: never given the override
  let cboRecord: string;

  beforeEach(async () => {
    // a campaign that owns the budget (PHP 1,200 a day after an increase from PHP 1,000 at 10:00 on Dec 6), with two ad sets
    const now = new Date().toISOString();
    for (const row of [
      { id: CBO_C, account: acct, level: "campaign", name: "CBO winner campaign", objective: "OUTCOME_SALES", status: "ACTIVE", daily_budget: "120000", special_ad_categories: [], updated_time: now },
      { id: CBO_A, account: acct, level: "adset", name: "CBO set A", campaign_id: CBO_C, status: "ACTIVE", optimization_goal: "OFFSITE_CONVERSIONS", updated_time: now },
      { id: CBO_B, account: acct, level: "adset", name: "CBO set B", campaign_id: CBO_C, status: "ACTIVE", optimization_goal: "OFFSITE_CONVERSIONS", updated_time: now },
    ]) {
      await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, ${row.level}, ${row.id}, ${db().json(row as never)})
        on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
    }
    await syncStructure(brand, acct);
    const [m] = await db()<{ management: string; is_budget_owner: boolean }[]>`select management, is_budget_owner from meta_objects where brand_id = ${brand} and meta_id = ${CBO_C}`;
    expect(m.is_budget_owner, "the campaign owns the budget").toBe(true);
    if (m.management !== "managed") await sys((tx) => optInManagement(tx, brand, CBO_C, owner));
    await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${brand}`;
    await db()`delete from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${CBO_C}`;
    await db()`delete from proposals where brand_id = ${brand} and target_meta_id = ${CBO_C}`;
    const seed = cycleSeed(brand, acct, ids, at("2026-12-12", "05:00"));
    ({ recordId: cboRecord } = await seed.increase({ adset: CBO_C, previous: PHP(1000), next: PHP(1200), effectiveAt: EFFECTIVE, baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 } }));
  });

  // the campaign is taken away again, so the other cases see the account as they always did
  afterEach(async () => {
    await db()`delete from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${CBO_C}`;
    await db()`delete from proposals where brand_id = ${brand} and target_meta_id = ${CBO_C}`;
    await db()`delete from meta_activity where brand_id = ${brand} and object_meta_id = any(${[CBO_A, CBO_B, CBO_C]})`;
    await db()`delete from demo_meta_state where account_meta_id = ${acct} and meta_id = any(${[CBO_A, CBO_B, CBO_C]})`;
    await db()`delete from meta_objects where brand_id = ${brand} and meta_id = any(${[CBO_A, CBO_B, CBO_C]})`;
  });

  it("an ad set paused by hand inside the campaign holds the campaign's increase, with the reason and no figures", async () => {
    await handEdit(acct, CBO_A, at("2026-12-07", "13:00"), { status: "PAUSED" });
    await refresh(at("2026-12-07", "18:00"));
    expect(await increaseRow(cboRecord)).toMatchObject({ status: "held", status_reason: "It was paused or turned on outside Ads Pilot on Dec 7, so this increase is not measured", assessment: null, edits_checked: "activity" });
    // the 7-day hold on the edited ad set and on the campaign being measured, never on the sibling ad set
    expect(await overrideUntil(CBO_A)).not.toBeNull();
    expect(near(await overrideUntil(CBO_C), new Date(at("2026-12-07", "13:00").getTime() + 7 * DAY_MS))).toBe(true);
    expect(await overrideUntil(CBO_B)).toBeNull();
    // an edit inside one campaign holds nothing of another campaign's increase
    expect((await increaseRow()).status).toBe("unresolved");
  });

  it("while the entry is younger than 30 minutes the campaign's review waits for it", async () => {
    await handEdit(acct, CBO_A, at("2026-12-11", "23:50"), { status: "PAUSED" });
    await handEdit(acct, CBO_A, at("2026-12-11", "23:52"), { status: "ACTIVE" });
    await refresh(at("2026-12-12", "00:00"));
    expect((await entries(CBO_A)).every((e) => e.match_state === "unmatched" && e.applied_at === null)).toBe(true);
    // the review of the campaign's increase sees the ad set's entries as pending (it waits for them to act)
    const pending = await sys((tx) => pendingOutsideEdits(tx, brand, acct, CBO_C, EFFECTIVE, at("2026-12-12", "00:00")));
    expect(pending.map((p) => p.kind)).toEqual(["status", "status"]);
    expect((await increaseRow(cboRecord)).status).toBe("unresolved");
    expect(await overrideUntil(CBO_C)).toBeNull();
    // an ad set's own review does not wait for a sibling's entry
    expect(await sys((tx) => pendingOutsideEdits(tx, brand, acct, CBO_B, EFFECTIVE, at("2026-12-12", "00:00")))).toEqual([]);
  });

  it("an edit on an ad set of a different campaign holds nothing of the campaign's increase", async () => {
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { daily_budget: "150000" });
    await handEdit(acct, SCALE, at("2026-12-07", "14:00"), { daily_budget: "120000" });
    await refresh(at("2026-12-07", "18:00"));
    expect((await increaseRow()).status).toBe("held");
    expect((await increaseRow(cboRecord)).status).toBe("unresolved");
    expect(await overrideUntil(CBO_C)).toBeNull();
  });

  it("another brand's entry on the same object never holds or waits", async () => {
    const [other] = await db()<{ id: string }[]>`select id from brands where id <> ${brand} order by created_at limit 1`;
    await db()`insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, object_meta_id, object_level, match_state, first_seen_at)
      values (${other.id}, ${acct}, 'other-brand-63', ${at("2026-12-07", "13:00")}, 'update_ad_set_run_status', 'status', ${CBO_A}, 'adset', 'unmatched', ${at("2026-12-07", "13:05")})`;
    try {
      expect(await sys((tx) => applyOutsideEdits(tx, brand, acct, at("2026-12-07", "18:00")))).toEqual({ held: 0, overrides: 0 });
      expect(await sys((tx) => pendingOutsideEdits(tx, brand, acct, CBO_C, EFFECTIVE, at("2026-12-07", "18:00")))).toEqual([]);
      expect((await increaseRow(cboRecord)).status).toBe("unresolved");
    } finally {
      await db()`delete from meta_activity where entry_key = 'other-brand-63'`;
    }
  });
});

describe("Last change on Home", () => {
  const last = (now: Date) => sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-01", to: "2026-12-06" }, now)).then((n) => n.lastChange);

  it("an entry younger than 30 minutes is not shown as yours yet; a spend cap is a plain amount with its kind", async () => {
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { daily_budget: "130000" });
    await refresh(at("2026-12-07", "18:00"));
    expect(await last(at("2026-12-07", "18:00"))).toMatchObject({ by: LAST_CHANGE_YOU, text: "PHP 1,300/day" });
    // raised and set back minutes before the 6 AM refresh: read, but still provisional at 6:00
    await handEdit(acct, SCALE, at("2026-12-08", "05:50"), { daily_budget: "140000" });
    await handEdit(acct, SCALE, at("2026-12-08", "05:52"), { daily_budget: "130000" });
    await refresh(at("2026-12-08", "06:00"));
    expect((await entries(SCALE)).length).toBe(3);
    // the change shown at 6:00 is still the one settled on Dec 7, not the provisional entries
    const six = await last(at("2026-12-08", "06:00"));
    expect(six).toMatchObject({ by: LAST_CHANGE_YOU, text: "PHP 1,300/day" });
    expect(six!.at < at("2026-12-08", "05:50")).toBe(true);
    // half an hour on it is settled, and shown
    const later = await last(at("2026-12-08", "06:30"));
    expect(later).toMatchObject({ by: LAST_CHANGE_YOU, text: "PHP 1,300/day" });
    expect(near(later!.at, at("2026-12-08", "05:52"))).toBe(true);
    // a spend cap set outside Ads Pilot is never shown as a daily budget
    await logEntry(acct, { eventType: "update_ad_set_spend_cap", objectId: SCALE, at: at("2026-12-08", "07:00"), extra: { old_value: 0, new_value: 500000 } });
    await refresh(at("2026-12-08", "12:00"));
    expect(await last(at("2026-12-08", "12:00"))).toMatchObject({ by: LAST_CHANGE_YOU, text: "Spend cap PHP 5,000" });
  });
});

describe("a review that reaches its horizon with an edit read but not acted on", () => {
  it("is held for that edit (it was read), never expired as unchecked", async () => {
    const [h] = await db()<{ horizon_ends_at: Date }[]>`select horizon_ends_at from increase_records where id = ${recordId}`;
    // the log read over the increase and its review days (complete coverage), without a review in between
    for (const when of [at("2026-12-08", "00:00"), at("2026-12-10", "06:00")]) { await setNow(when); await syncActivity(brand, acct, when); }
    // raised and set back by hand minutes before the horizon, and read: the entries are younger than 30 minutes, so not acted on
    await handEdit(acct, SCALE, new Date(h.horizon_ends_at.getTime() - 6 * 60_000), { daily_budget: "130000" });
    await handEdit(acct, SCALE, new Date(h.horizon_ends_at.getTime() - 5 * 60_000), { daily_budget: "120000" });
    await setNow(h.horizon_ends_at);
    await syncActivity(brand, acct, h.horizon_ends_at);
    expect((await entries(SCALE)).map((e) => [e.match_state, e.applied_at])).toEqual([["unmatched", null], ["unmatched", null]]);
    await sys((tx) => reviewIncreases(tx, brand, h.horizon_ends_at));
    const rec = await increaseRow();
    expect(rec.status).toBe("held");
    expect(rec.status_reason).toMatch(/^Its budget was changed outside Ads Pilot on .+, so this increase is not measured$/);
    expect(rec.status_reason).not.toMatch(/could not be checked/);
    expect(rec.edits_checked).toBe("activity");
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

  it("a hold a snapshot set says when the edit was noticed, never a 'changed on' date it cannot know", async () => {
    // no activity log on this account: only the 6 AM snapshot finds the edit made at 11:50 PM the day before
    await DemoAdapter.injectFault(db(), "activity_unsupported", { type: "activity_unsupported" });
    await handEdit(acct, SCALE, at("2026-12-07", "23:50"), { daily_budget: "150000" });
    await refresh(at("2026-12-08", "06:00"));
    await stampSync(brand, acct, at("2026-12-08", "11:30"));
    await setNow(at("2026-12-08", "12:00"));
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "A3 noon snapshot", actions: [] }, at("2026-12-08", "12:00"), "test"));
    const reason = "You changed this ad set yourself (noticed on Dec 8). Ads Pilot leaves it alone until Dec 15.";
    expect(manualHold("2026-12-08", "2026-12-15", "noticed")).toBe(reason);
    const [hold] = await records(brand, `cycle-hold:${acct}:2026-12-08:${SCALE}`);
    expect(hold).toMatchObject({ status: "held", status_reason: reason });
  });
});

describe("never a hold on our own write (ruling 4)", () => {
  const D = "2026-12-12";
  const NEXT = "2026-12-13";
  const LOSER = "a3_lose";
  const READY = "a3_ready";
  const REV = "a3_rev";
  const OBJECTS = [
    { adset: LOSER, campaign: "a3_c_lose", name: "A3 old winner", budget: PHP(3700) },
    { adset: READY, campaign: "a3_c_ready", name: "A3 ready test", budget: PHP(300) },
    { adset: REV, campaign: "a3_c_rev", name: "A3 reverse", budget: PHP(1200) },
  ];
  /** The stored budget, status and schedule entries on one object: [kind, match state]. */
  const entriesOn = async (metaId: string, brandId = brand) => (await db()<{ kind: string; match_state: string }[]>`
    select kind, match_state from meta_activity where brand_id = ${brandId} and object_meta_id = ${metaId} and kind in ('budget', 'status', 'schedule') order by event_at`)
    .map((r) => [r.kind, r.match_state]);
  const overrideOn = async (metaId: string) => (await db()<{ manual_override_until: Date | null }[]>`select manual_override_until from meta_objects where brand_id = ${brand} and meta_id = ${metaId}`)[0]?.manual_override_until ?? null;
  const manualAlerts = () => db()`select dedupe_key from alerts where brand_id = ${brand} and kind = 'manual_override' and status <> 'resolved'`;
  let revRecord: string;

  /** The three ad sets as each case starts them: the loser, the ready test and a held increase whose review said reverse. */
  beforeEach(async () => {
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), dailyBudgetMinor: PHP(10_000) }, owner));
    await db()`update autopilot_settings set allow_reverse = true where brand_id = ${brand}`;
    const sets = OBJECTS.map((o) => o.adset);
    await db()`delete from budget_reservations where proposal_id in (select id from proposals where brand_id = ${brand} and target_meta_id = any(${sets}))`;
    await db()`delete from increase_records where brand_id = ${brand} and budget_owner_meta_id = any(${sets})`;
    await db()`delete from proposals where brand_id = ${brand} and target_meta_id = any(${sets})`;
    await db()`delete from discovery_tests where brand_id = ${brand} and adset_meta_id = any(${sets})`;
    await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id = any(${sets})`;
    await db()`delete from emergency_runs where brand_id = ${brand}`.catch(() => undefined);
    await db()`update automation_controls set automation_stopped = false, reason = null where brand_id = ${brand}`;
    await setNow(at(D, "09:00"));
    for (const o of OBJECTS) await demoAdset(brand, acct, owner, o);
    // SCALE and every object back as the case expects (demoAdset clears the sync's own marks); the journal recorded throughout
    await demoAdset(brand, acct, owner, { adset: SCALE, campaign: SCALE_C, name: NAME, budget: PHP(1200) });
    // putting an earlier case's objects back is ours too: the alert that reset raised is not this case's
    await db()`delete from alerts where brand_id = ${brand} and kind = 'manual_override'`;
    await journalStart(brand, acct, at("2026-12-01", "00:00"));
    const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
    await seed.discoveryTest({ adset: LOSER, campaign: "a3_c_lose", state: "scaling", daily: PHP(3700), startedAt: at("2026-11-20", "10:00"), key: "a3:lose" });
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await seed.insight(LOSER, d, PHP(1000), 0);
    await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at("2026-11-28", "22:00"), status: "passed", baseline: { from: "2026-11-24", to: "2026-11-26", spend: PHP(9000), purchases: 30 } });
    await seed.discoveryTest({ adset: READY, campaign: "a3_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "a3:ready" });
    for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(READY, d, PHP(200), 2);
    await seed.discoveryTest({ adset: REV, campaign: "a3_c_rev", state: "scaling", daily: PHP(1200), startedAt: at("2026-11-25", "10:00"), key: "a3:rev" });
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(REV, d, PHP(800), 3);
    ({ recordId: revRecord } = await seed.increase({
      adset: REV, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-06", "10:00"), status: "held", baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 },
      assessment: {
        version: 1, verdict: "reverse", failed: ["marginal_cpp"], extraSpendMinor: PHP(1000), extraPurchases: 1, marginalCpp: { spendMinor: PHP(1000), purchases: 1 },
        marginalCppDisplayMinor: PHP(1000), pooledCppDisplayMinor: PHP(363), extraContributionMinor: PHP(-400), explanation: "The extra PHP 1,000.00 brought 1 extra purchase.",
      },
    }));
    // the morning refresh reads the log first (SCALE's review falls due and is judged with it complete)
    await refresh(at(D, "06:00"));
  });

  /** Noon chooses these moves (by kind and ad set), 8 PM publishes, 10 PM runs them, and the midnight refresh reads the log. */
  async function night(picks: Array<[string, string]>) {
    await stampSync(brand, acct, at(D, "11:30"));
    await setNow(at(D, "12:00"));
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "12:00")));
    const chosen = picks.map(([kind, metaId]) => ev.allowedMoves.find((m) => m.kind === kind && m.metaId === metaId)?.moveId);
    expect(chosen, JSON.stringify(ev.holds.map((h) => [h.subject, h.reason]))).not.toContain(undefined);
    const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "A3 ours", actions: chosen.map((m) => ({ move_id: m! })) }, at(D, "12:00"), "test"));
    expect(rejected).toEqual([]);
    await setNow(at(D, "20:00"));
    await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
    await stampSync(brand, acct, at(D, "21:30"));
    await setNow(at(D, "22:00"));
    await runCutoff(brand, at(D, "22:00"), { caller: "test", factory: countingFactory().factory });
    const [plan] = await sys((tx) => currentPlans(tx, brand, D));
    expect(plan.actions.map((a) => [a.moveId, a.execStatus]).sort()).toEqual(chosen.map((m) => [m, "executed"]).sort());
    await refresh(at(NEXT, "00:00"));
  }

  it("the 10 PM run's budget increase is read as ours: no override, no alert, its own increase still measured", async () => {
    await night([["pause", LOSER], ["budget_increase", READY]]);
    expect(await entriesOn(READY)).toContainEqual(["budget", "ours"]);
    expect((await entriesOn(READY)).filter((e) => e[1] !== "ours")).toEqual([]);
    expect(await overrideOn(READY)).toBeNull();
    expect(await manualAlerts()).toEqual([]);
    const [ready] = await db()<{ status: string }[]>`select status from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${READY}`;
    expect(ready.status).toBe("unresolved");
    // SCALE's own review fell due: judged on its figures, with the log complete, never held for an outside edit
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "activity", assessment: expect.objectContaining({ verdict: "hold" }) });
  });

  it("the 10 PM run's pause is read as ours: no override, no alert", async () => {
    await night([["pause", LOSER]]);
    expect(await entriesOn(LOSER)).toEqual([["status", "ours"]]);
    expect(await overrideOn(LOSER)).toBeNull();
    expect(await manualAlerts()).toEqual([]);
  });

  it("a reverse is read as ours: no override, and the increase it undid is marked reversed, not held for an edit", async () => {
    await night([["budget_decrease", REV]]);
    expect(await entriesOn(REV)).toEqual([["budget", "ours"]]);
    expect(await overrideOn(REV)).toBeNull();
    expect(await manualAlerts()).toEqual([]);
    expect(await increaseRow(revRecord)).toMatchObject({ status: "reversed" });
  });

  it("an emergency pause is read as ours: no override on any managed campaign, nothing held for an edit", async () => {
    await setNow(at(NEXT, "01:00"));
    const run = await sys((tx) => startEmergencyPause(tx, brand, owner.id));
    await runEmergencyPause(run);
    await refresh(at(NEXT, "06:00"));
    const managed = (await db()<{ meta_id: string }[]>`select meta_id from meta_objects where brand_id = ${brand} and level = 'campaign' and management = 'managed' and meta_id = any(${OBJECTS.map((o) => o.campaign)})`).map((r) => r.meta_id);
    expect(managed.length).toBe(3);
    for (const c of managed) {
      expect(await entriesOn(c), c).toContainEqual(["status", "ours"]);
      expect((await entriesOn(c)).filter((e) => e[1] !== "ours"), c).toEqual([]);
      expect(await overrideOn(c), c).toBeNull();
    }
    expect(await manualAlerts()).toEqual([]);
    expect(await increaseRow()).toMatchObject({ status_reason: expect.not.stringMatching(/outside Ads Pilot/) });
  });

  it("a scheduled test the scheduler switches on is read as ours, and acting on the log holds nothing", async () => {
    // the side-hustle brand on act_demo_ash: the same two calls the refresh makes for an account, the read and acting on it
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
    const [done] = await db()<{ campaign_meta_id: string; adset_meta_id: string; ad_meta_id: string }[]>`select campaign_meta_id, adset_meta_id, ad_meta_id from schedule_items where id = ${it1.id}`;
    const made = [done.campaign_meta_id, done.adset_meta_id, done.ad_meta_id];
    await syncStructure(SH, ASH);
    await sys((tx) => optInManagement(tx, SH, done.campaign_meta_id, { id: ids.users.owner, role: "owner" }));
    // only the objects this test made: the structure sync above marks a first sight of them, which is not what is checked here
    await db()`update meta_objects set manual_override_until = null where brand_id = ${SH} and meta_id = any(${made})`;
    await journalStart(SH, ASH, at("2026-12-01", "00:00"));
    await setNow(at(NEXT, "07:00"));
    await syncActivity(SH, ASH, at(NEXT, "07:00"));
    expect(await sys((tx) => applyOutsideEdits(tx, SH, ASH, at(NEXT, "07:00")))).toEqual({ held: 0, overrides: 0 });
    // the switch-on of what it made is in the log, and it is ours
    const switched = (await Promise.all(made.map((id) => entriesOn(id, SH)))).flat();
    expect(switched).toContainEqual(["status", "ours"]);
    expect(switched.filter((e) => e[1] !== "ours")).toEqual([]);
    const marks = await db()`select meta_id from meta_objects where brand_id = ${SH} and meta_id = any(${made}) and manual_override_until is not null`;
    expect(marks).toEqual([]);
  }, 240_000);
});
