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
import { journalStart, logEntry, useActivityLog } from "./activity-helpers";
import type { DemoIds } from "@/demo/seed";
import { refreshData } from "@/cycle/refresh";
import { reviewIncreases } from "@/cycle/increases";
import { submitPlan } from "@/cycle/plans";
import { coverageGap, manualHold, outsideEditReason, SETTLE_MS } from "@/cycle/outside-edits";
import { OUTSIDE_EDIT_ACTION, OUTSIDE_EDIT_BODY } from "@/domain/objects";
import {
  connectionsLine, coverage, LOG_READ_NOT_USED, PAGES_PER_READ, REASON_NOT_SWITCHED_ON, REASON_ORDER, REASON_TOO_LONG, REASON_UNPARSED, reasonBeforeSwitch, SNAPSHOTS_ONLY, unmatchedChanges, USE_ACTIVITY_LOG_HELP, USE_ACTIVITY_LOG_LABEL,
} from "@/domain/activity";
import { waitingGap } from "@/cycle/increases";
import { campaignLines } from "@/ui/campaign-decisions";
import { adapterForConnection } from "@/meta";
import type { AdapterFactory } from "@/domain/executor";
import type { MetaAdapter } from "@/meta/types";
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
/** The end of the increase's measurement window: 00:00 after its last review day (Dec 9). */
const WINDOW_END = at("2026-12-10", "00:00");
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
  // the owner switched the log on before the increase (off, and switched on later, are their own cases)
  await useActivityLog(brand, at("2026-12-01", "00:00"));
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
    // inside the increase's measurement window (Dec 6 10:00 to the end of its last review day, Dec 9): F4 waits on those only
    await handEdit(acct, CBO_A, at("2026-12-09", "23:50"), { status: "PAUSED" });
    await handEdit(acct, CBO_A, at("2026-12-09", "23:52"), { status: "ACTIVE" });
    await refresh(at("2026-12-10", "00:00"));
    expect((await entries(CBO_A)).every((e) => e.match_state === "unmatched" && e.applied_at === null)).toBe(true);
    // the review of the campaign's increase sees the ad set's entries as pending (it waits for them to act)
    const pending = await sys((tx) => pendingOutsideEdits(tx, brand, acct, CBO_C, EFFECTIVE, WINDOW_END, at("2026-12-10", "00:00")));
    expect(pending.map((p) => p.kind)).toEqual(["status", "status"]);
    expect((await increaseRow(cboRecord)).status).toBe("unresolved");
    expect(await overrideUntil(CBO_C)).toBeNull();
    // an ad set's own review does not wait for a sibling's entry
    expect(await sys((tx) => pendingOutsideEdits(tx, brand, acct, CBO_B, EFFECTIVE, WINDOW_END, at("2026-12-10", "00:00")))).toEqual([]);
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
      expect(await sys((tx) => pendingOutsideEdits(tx, brand, acct, CBO_C, EFFECTIVE, WINDOW_END, at("2026-12-07", "18:00")))).toEqual([]);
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
  // F7 (P3-R20), by ruling: at its horizon a record waits one more refresh while every pending entry on it is younger than 30
  // minutes; it is held for the edit once one is settled. (This replaces the case that pinned a hold on entries 5 and 6 minutes
  // old.) Since F4 only entries inside the measurement window are pending, and the window ends days before a real horizon, so
  // the record's schedule is moved here to end at its horizon (restored after) to reach the branch at all.
  it("waits one more refresh while the entries are provisional, then is held for that edit (it was read), never expired as unchecked", async () => {
    const [orig] = await db()<{ review_due_at: Date; horizon_ends_at: Date }[]>`select review_due_at, horizon_ends_at from increase_records where id = ${recordId}`;
    await db()`update increase_records set review_due_at = ${WINDOW_END}, horizon_ends_at = ${WINDOW_END} where id = ${recordId}`;
    try {
      // the log read over the increase and its review days (complete coverage), without a review in between
      for (const when of [at("2026-12-08", "00:00")]) { await setNow(when); await syncActivity(brand, acct, when); }
      // raised and set back by hand minutes before the window (and the horizon) ends, and read: younger than 30 minutes
      await handEdit(acct, SCALE, at("2026-12-09", "23:50"), { daily_budget: "130000" });
      await handEdit(acct, SCALE, at("2026-12-09", "23:52"), { daily_budget: "120000" });
      await setNow(WINDOW_END);
      await syncActivity(brand, acct, WINDOW_END);
      expect((await entries(SCALE)).map((e) => [e.match_state, e.applied_at])).toEqual([["unmatched", null], ["unmatched", null]]);
      expect(await sys((tx) => reviewIncreases(tx, brand, WINDOW_END))).toEqual([]);
      expect(await increaseRow()).toMatchObject({ status: "unresolved", status_reason: null });
      // the next refresh, the entries settled: held for the edit, with the activity label
      const later = new Date(WINDOW_END.getTime() + SETTLE_MS + 60_000);
      await setNow(later);
      await sys((tx) => reviewIncreases(tx, brand, later));
      const rec = await increaseRow();
      expect(rec.status).toBe("held");
      expect(rec.status_reason).toBe("Its budget was changed outside Ads Pilot on Dec 9, so this increase is not measured");
      expect(rec.edits_checked).toBe("activity");
    } finally {
      await db()`update increase_records set review_due_at = ${orig.review_due_at}, horizon_ends_at = ${orig.horizon_ends_at} where id = ${recordId}`;
    }
  });
});

describe("what may place a hold (ruling 1)", () => {
  // changed by ruling F4: an edit after the review days (Dec 11; the window ends with Dec 9) no longer holds the clean
  // measurement; it still waits 30 minutes before it acts, and then sets the 7-day override only
  it("an entry younger than 30 minutes waits for a later refresh; an edit after the review days never holds the measurement", async () => {
    await handEdit(acct, SCALE, at("2026-12-11", "23:50"), { daily_budget: "130000" });
    await handEdit(acct, SCALE, at("2026-12-11", "23:52"), { daily_budget: "120000" });
    // the review is due at 00:00 on Dec 12: the entries are 8 and 10 minutes old, so they have not acted yet; they lie after the
    // review days, so the review does not wait for them and judges its figures
    await refresh(at("2026-12-12", "00:00"));
    expect((await entries(SCALE)).every((e) => e.match_state === "unmatched" && e.applied_at === null)).toBe(true);
    expect(await overrideUntil(SCALE)).toBeNull();
    expect(SETTLE_MS).toBe(30 * 60_000);
    const judged = await increaseRow();
    expect(judged).toMatchObject({ status: "held", edits_checked: "activity", assessment: expect.objectContaining({ verdict: "hold", extraPurchases: 2 }) });
    // older than 30 minutes at the next refresh: the 7-day override, and the measurement stays as judged
    await refresh(at("2026-12-12", "06:00"));
    expect(near(await overrideUntil(SCALE), new Date(at("2026-12-11", "23:52").getTime() + 7 * DAY_MS))).toBe(true);
    expect(await increaseRow()).toEqual(judged);
  });

  it("an edit after the review days sets the override but does not hold a measurement still waiting for its review (F4)", async () => {
    await handEdit(acct, SCALE, at("2026-12-10", "13:00"), { status: "PAUSED" });
    await handEdit(acct, SCALE, at("2026-12-10", "13:05"), { status: "ACTIVE" });
    await refresh(at("2026-12-10", "18:00"));
    expect((await entries(SCALE)).map((e) => e.applied_at !== null)).toEqual([true, true]);
    expect(near(await overrideUntil(SCALE), new Date(at("2026-12-10", "13:05").getTime() + 7 * DAY_MS))).toBe(true);
    expect(await increaseRow()).toMatchObject({ status: "unresolved", status_reason: null });
    // the review waits only on entries inside its window: none
    expect(await sys((tx) => pendingOutsideEdits(tx, brand, acct, SCALE, EFFECTIVE, WINDOW_END, at("2026-12-10", "18:00")))).toEqual([]);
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

describe("the owner's switch: acting on the activity log is off until the owner turns it on (F1)", () => {
  it("off: the log is read and stored, an unmatched entry holds nothing and sets no override, and the review runs on snapshots, labelled", async () => {
    await useActivityLog(brand, null);
    expect(USE_ACTIVITY_LOG_LABEL).toBe("Use Meta's activity log to notice changes made outside Ads Pilot");
    expect(USE_ACTIVITY_LOG_HELP).toBe("Off: changes are noticed by comparing snapshots, as before. Switch on only after the live check in the docs.");
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { daily_budget: "150000" });
    await handEdit(acct, SCALE, at("2026-12-07", "14:00"), { daily_budget: "120000" });
    await refresh(at("2026-12-07", "18:00"));
    // read and stored (for the live check), matched, never acted on
    expect((await entries(SCALE)).map((e) => [e.kind, e.match_state, e.applied_at])).toEqual([["budget", "unmatched", null], ["budget", "unmatched", null]]);
    expect(await overrideUntil(SCALE)).toBeNull();
    expect(await openAlert(`manual:${SCALE}`)).toBeNull();
    expect((await increaseRow()).status).toBe("unresolved");
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, WINDOW_END))).toEqual({ state: "not_available", reason: REASON_NOT_SWITCHED_ON });
    expect(REASON_NOT_SWITCHED_ON).toBe("Not switched on yet");
    expect(await sys((tx) => pendingOutsideEdits(tx, brand, acct, SCALE, EFFECTIVE, WINDOW_END, at("2026-12-07", "18:00")))).toEqual([]);
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe(LOG_READ_NOT_USED);
    expect(LOG_READ_NOT_USED).toBe("Activity log: read, not used yet (switch it on in Limits)");
    // Home's last change does not come from the log while it is off (nothing changed on a snapshot either)
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-01", to: "2026-12-06" }, at("2026-12-07", "18:00")));
    expect(n.lastChange?.by).not.toBe(LAST_CHANGE_YOU);
    // the review: judged on its figures exactly as before Part 3, labelled as checked by snapshots
    await refresh(at("2026-12-12", "00:00"));
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "snapshots", assessment: expect.objectContaining({ verdict: "hold", extraPurchases: 2 }) });
    expect((await entries(SCALE)).every((e) => e.applied_at === null)).toBe(true);
  });

  it("switched on: an entry from before the switch-on never holds, and a review that began before it runs on snapshots", async () => {
    await useActivityLog(brand, at("2026-12-07", "15:00")); // switched on after the edit was made
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { daily_budget: "150000" });
    await handEdit(acct, SCALE, at("2026-12-07", "13:10"), { daily_budget: "120000" });
    await refresh(at("2026-12-07", "18:00"));
    expect((await entries(SCALE)).map((e) => [e.match_state, e.applied_at])).toEqual([["unmatched", null], ["unmatched", null]]);
    expect(await overrideUntil(SCALE)).toBeNull();
    expect(await openAlert(`manual:${SCALE}`)).toBeNull();
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, WINDOW_END))).toEqual({ state: "not_available", reason: reasonBeforeSwitch(at("2026-12-07", "15:00")) });
    expect(reasonBeforeSwitch(at("2026-12-07", "15:00"))).toBe("Ads Pilot started using it on Dec 7; edits before that are checked by snapshots.");
    await refresh(at("2026-12-12", "00:00"));
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "snapshots", assessment: expect.objectContaining({ verdict: "hold" }) });
    // an edit after the switch-on acts as before
    await handEdit(acct, SCALE, at("2026-12-12", "09:00"), { status: "PAUSED" });
    await handEdit(acct, SCALE, at("2026-12-12", "09:05"), { status: "ACTIVE" });
    await refresh(at("2026-12-12", "12:00"));
    expect(near(await overrideUntil(SCALE), new Date(at("2026-12-12", "09:05").getTime() + 7 * DAY_MS))).toBe(true);
  });

  it("an entry whose time did not parse is stored but never acted on (guard b)", async () => {
    const odd: AdapterFactory = async (id, p) => new Proxy(await adapterForConnection(id, p), {
      get(t, prop, r) {
        if (prop !== "listAccountActivity") return Reflect.get(t, prop, r);
        return async () => ({ items: [{ eventTime: "yesterday-ish", eventType: "update_ad_set_budget", objectId: SCALE, objectType: null, applicationId: "other_app", extraData: JSON.stringify({ old_value: 120000, new_value: 150000 }) }], nextCursor: null });
      },
    }) as MetaAdapter;
    await setNow(at("2026-12-07", "18:00"));
    await syncActivity(brand, acct, at("2026-12-07", "18:00"), odd);
    const [row] = await db()<{ match_state: string; time_unparsed: boolean }[]>`select match_state, time_unparsed from meta_activity where brand_id = ${brand} and object_meta_id = ${SCALE}`;
    expect(row).toEqual({ match_state: "unmatched", time_unparsed: true });
    // dated at the read; two hours later it would be "settled", and still nothing acts on it
    expect(await sys((tx) => applyOutsideEdits(tx, brand, acct, at("2026-12-07", "20:00")))).toEqual({ held: 0, overrides: 0 });
    expect(await sys((tx) => unmatchedChanges(tx, brand, acct, at("2026-12-01", "00:00")))).toEqual([]);
    expect(await overrideUntil(SCALE)).toBeNull();
    expect((await increaseRow()).status).toBe("unresolved");
  });

  it("while an entry whose time did not parse is stored, coverage of the days it may belong to is not available (C4 guard b)", async () => {
    await refresh(at("2026-12-07", "00:00")); // a good read
    const odd: AdapterFactory = async (id, p) => new Proxy(await adapterForConnection(id, p), {
      get(t, prop, r) {
        if (prop !== "listAccountActivity") return Reflect.get(t, prop, r);
        return async () => ({ items: [{ eventTime: "yesterday-ish", eventType: "update_ad_set_budget", objectId: SCALE, objectType: null, applicationId: "other_app", extraData: null }], nextCursor: null });
      },
    }) as MetaAdapter;
    await setNow(at("2026-12-07", "18:00"));
    await syncActivity(brand, acct, at("2026-12-07", "18:00"), odd);
    // the entry's real time is somewhere in the week before the read: every period that week touches is not available
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, at("2026-12-07", "18:00")))).toEqual({ state: "not_available", reason: REASON_UNPARSED });
    expect(REASON_UNPARSED).toBe("Some entries had a time Ads Pilot could not read");
    // a period entirely after that read is not touched by it
    await refresh(at("2026-12-08", "00:00"));
    expect(await sys((tx) => coverage(tx, brand, acct, at("2026-12-07", "19:00"), at("2026-12-08", "00:00")))).toEqual({ state: "complete" });
  });

  it("U3 (M-4): while entries with an unreadable time move days to snapshots, Connections says so with those days", async () => {
    await refresh(at("2026-12-07", "00:00")); // a good read
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe("Activity log: on");
    const odd: AdapterFactory = async (id, p) => new Proxy(await adapterForConnection(id, p), {
      get(t, prop, r) {
        if (prop !== "listAccountActivity") return Reflect.get(t, prop, r);
        return async () => ({ items: [{ eventTime: "yesterday-ish", eventType: "update_ad_set_budget", objectId: SCALE, objectType: null, applicationId: "other_app", extraData: null }], nextCursor: null });
      },
    }) as MetaAdapter;
    await setNow(at("2026-12-07", "18:00"));
    await syncActivity(brand, acct, at("2026-12-07", "18:00"), odd);
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, at("2026-12-07", "18:00")))).toEqual({ state: "not_available", reason: REASON_UNPARSED });
    // the entry is dated at its read (Dec 7, 6 PM); the week before it is checked by snapshots
    const line = "Activity log: on, but some entries had a time Ads Pilot could not read (Nov 30, Dec 1, Dec 2, Dec 3, Dec 4, Dec 5, Dec 6, Dec 7); those days are checked by snapshots";
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe(line);
    // a good read later the same week does not take it away: the entry still moves those days to snapshots
    await refresh(at("2026-12-08", "00:00"));
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe(line);
    // a week after its read it no longer touches the last week: the line goes back to "on"
    await setNow(at("2026-12-14", "19:00"));
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe("Activity log: on");
  });

  it("a log Meta returns oldest first is not used: not available with its reason, and no day is marked covered from it (C4 guard a)", async () => {
    for (let i = 0; i < 3; i++) await logEntry(acct, { eventType: "update_ad_set_name", objectId: SCALE, at: new Date(at("2026-12-07", "10:00").getTime() + i * 3_600_000) });
    const reversed: AdapterFactory = async (id, p) => {
      const inner = await adapterForConnection(id, p);
      return new Proxy(inner, {
        get(t, prop, r) {
          if (prop !== "listAccountActivity") return Reflect.get(t, prop, r);
          return async (a: string, c: string | null) => { const page = await inner.listAccountActivity(a, c); return { ...page, items: [...page.items].reverse() }; };
        },
      }) as MetaAdapter;
    };
    await setNow(at("2026-12-07", "18:00"));
    const r = await syncActivity(brand, acct, at("2026-12-07", "18:00"), reversed);
    expect(r).toMatchObject({ state: "not_available", complete: false });
    const [st] = await db()<{ capability: string; reason: string | null; covered_until: Date | null }[]>`select capability, reason, covered_until from meta_activity_state where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
    expect(st).toEqual({ capability: "not_available", reason: REASON_ORDER, covered_until: null });
    expect(REASON_ORDER).toBe("Meta returned the log in an order Ads Pilot does not expect.");
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, at("2026-12-07", "18:00")))).toEqual({ state: "not_available", reason: REASON_ORDER });
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe(`Activity log: off. ${REASON_ORDER} Edits are checked by snapshots only.`);
  });

  it("an entry on a campaign that is no longer managed is marked dealt with, so no review waits on it (F5)", async () => {
    await handEdit(acct, SCALE, at("2026-12-07", "13:00"), { status: "PAUSED" });
    await handEdit(acct, SCALE, at("2026-12-07", "13:05"), { status: "ACTIVE" });
    await setNow(at("2026-12-07", "13:10"));
    await syncActivity(brand, acct, at("2026-12-07", "13:10")); // read while the campaign was managed: stored, too young to act
    await db()`update meta_objects set management = 'monitor_only' where brand_id = ${brand} and meta_id = ${SCALE_C}`;
    try {
      expect(await sys((tx) => applyOutsideEdits(tx, brand, acct, at("2026-12-07", "18:00")))).toEqual({ held: 0, overrides: 0 });
      expect((await entries(SCALE)).map((e) => e.applied_at !== null)).toEqual([true, true]);
      expect(await sys((tx) => pendingOutsideEdits(tx, brand, acct, SCALE, EFFECTIVE, WINDOW_END, at("2026-12-07", "18:00")))).toEqual([]);
      expect((await increaseRow()).status).toBe("unresolved");
    } finally {
      await db()`update meta_objects set management = 'managed' where brand_id = ${brand} and meta_id = ${SCALE_C}`;
    }
  });

  it("a long log is read at most a few pages per refresh, after insights, and what it did not reach is checked by snapshots, never a fault (F6, I-2)", async () => {
    // 30 pages of the twin's 25 entries over Dec 6 to Dec 7 (renames: counted, never acted on)
    for (let i = 0; i < 750; i++) await logEntry(acct, { eventType: "update_ad_set_name", objectId: SCALE, at: new Date(at("2026-12-06", "12:00").getTime() + i * 2 * 60_000) });
    const m = countingFactory();
    await setNow(at("2026-12-07", "18:00"));
    await db()`delete from cycle_runs where brand_id = ${brand}`;
    const r = await refreshData(brand, at("2026-12-07", "18:00"), { caller: "test", factory: m.factory });
    expect(r.accounts.find((a) => a.id === acct)).toEqual({ id: acct, status: "done" });
    const activityReads = m.reads.filter((x) => x.startsWith("listAccountActivity:"));
    expect(activityReads.length).toBe(PAGES_PER_READ);
    expect(PAGES_PER_READ).toBe(10);
    // insights first: the log never defers them
    expect(m.reads.findIndex((x) => x.startsWith("listAccountActivity:"))).toBeGreaterThan(m.reads.findIndex((x) => /insights/i.test(x)));
    const [ins] = await db()<{ last_success_at: Date | null }[]>`select last_success_at from sync_state where brand_id = ${brand} and ad_account_meta_id = ${acct} and kind = 'insights'`;
    expect(ins.last_success_at).toBeTruthy();
    const [st] = await db()<{ capability: string; reason: string | null }[]>`select capability, reason from meta_activity_state where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
    expect(st).toEqual({ capability: "on", reason: null });
    // the 250 newest entries reach back to about 4:40 AM on Dec 7: the unread remainder (from the start of the week) is not
    // available, with its reason (ruling I-2: never incomplete, which would wait and expire); what was read is complete
    expect(await sys((tx) => coverage(tx, brand, acct, at("2026-12-07", "12:00"), at("2026-12-07", "18:00")))).toEqual({ state: "complete" });
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, at("2026-12-07", "18:00")))).toEqual({ state: "not_available", reason: REASON_TOO_LONG });
    expect(REASON_TOO_LONG).toBe("That part of the log was too long to read");
  });

  it("after an outage of several days, a busy log's unread days are checked by snapshots: the review is judged and labelled, nothing waits or expires (I-2)", async () => {
    await refresh(at("2026-12-06", "00:00")); // the last good read
    await DemoAdapter.injectFault(db(), "activity_partial", { type: "activity_partial", afterPages: 0, times: 99 });
    for (const d of ["2026-12-06", "2026-12-07", "2026-12-08"]) await refresh(at(d, "18:00")); // the sign-in is out, say: every read fails
    // while only failed reads left the gap, those days wait (incomplete), as before
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, at("2026-12-08", "18:00")))).toMatchObject({ state: "incomplete" });
    await DemoAdapter.clearFaults(db());
    // a busy log: 750 entries over Dec 8 12:00 to Dec 9 13:00 (renames: never acted on); the first good read gets 10 pages
    for (let i = 0; i < 750; i++) await logEntry(acct, { eventType: "update_ad_set_name", objectId: SCALE, at: new Date(at("2026-12-08", "12:00").getTime() + i * 2 * 60_000) });
    await refresh(at("2026-12-10", "00:00"));
    // it reached back to about 4:40 AM on Dec 9: Dec 6 to Dec 9 were left unread by the page budget only
    expect(await sys((tx) => coverage(tx, brand, acct, EFFECTIVE, WINDOW_END))).toEqual({ state: "not_available", reason: REASON_TOO_LONG });
    expect(await sys((tx) => coverage(tx, brand, acct, at("2026-12-09", "12:00"), at("2026-12-10", "00:00")))).toEqual({ state: "complete" });
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe("Activity log: on, but part of it was too long to read (Dec 6, Dec 7, Dec 8, Dec 9); those days are checked by snapshots");
    // due at 00:00 on Dec 12: judged on its figures, labelled snapshots; it neither waits nor expires
    await refresh(at("2026-12-12", "00:00"));
    expect(await increaseRow()).toMatchObject({ status: "held", edits_checked: "snapshots", assessment: expect.objectContaining({ verdict: "hold", extraPurchases: 2 }) });
    expect(await openAlert(`cycle_increase_unchecked:${recordId}`)).toBeNull();
    // a transient failure after that still waits: its dates are incomplete
    await DemoAdapter.injectFault(db(), "activity_partial", { type: "activity_partial", afterPages: 0, times: 99 });
    await refresh(at("2026-12-12", "18:00"));
    expect(await sys((tx) => coverage(tx, brand, acct, at("2026-12-12", "06:00"), at("2026-12-12", "18:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-12"] });
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe("Activity log: on, but the last read failed on Dec 12; increases wait until it is read");
  });
});

describe("while a review waits on incomplete coverage the owner is told (F3)", () => {
  it("Connections says the last read failed; the noon hold and the Campaigns line name the dates; one alert when it expires", async () => {
    await refresh(at("2026-12-08", "00:00")); // the last good read
    await DemoAdapter.injectFault(db(), "activity_partial", { type: "activity_partial", afterPages: 0, times: 99 });
    await refresh(at("2026-12-08", "18:00"));
    await refresh(at("2026-12-09", "18:00"));
    expect(await sys((tx) => connectionsLine(tx, brand, acct))).toBe("Activity log: on, but the last read failed on Dec 9; increases wait until it is read");
    // due at 00:00 on Dec 12: the noon hold says why it waits, never "review due Dec 12"
    await refresh(at("2026-12-12", "00:00"));
    expect((await increaseRow()).status).toBe("unresolved");
    await stampSync(brand, acct, at("2026-12-12", "11:30"));
    await setNow(at("2026-12-12", "12:00"));
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "F3 waiting", actions: [] }, at("2026-12-12", "12:00"), "test"));
    const [hold] = await records(brand, `cycle-hold:${acct}:2026-12-12:${SCALE}`);
    const gap = "Waiting: edits outside Ads Pilot could not be checked for Dec 8, Dec 9";
    expect(waitingGap(["2026-12-08", "2026-12-09"])).toBe(gap);
    expect(hold).toMatchObject({ status: "held", status_reason: gap });
    const line = (await sys((tx) => campaignLines(tx, brand, [acct], at("2026-12-12", "12:00")))).get(SCALE_C);
    expect(line?.text).toContain(gap);
    expect(line?.text).not.toMatch(/Still measuring/);
    // before the review is due it is simply still measuring
    const early = (await sys((tx) => campaignLines(tx, brand, [acct], at("2026-12-11", "12:00")))).get(SCALE_C);
    expect(early?.text).toContain("Still measuring");
    // at the horizon: expired, with one warning alert for this record
    const [h] = await db()<{ horizon_ends_at: Date }[]>`select horizon_ends_at from increase_records where id = ${recordId}`;
    await sys((tx) => reviewIncreases(tx, brand, h.horizon_ends_at));
    await sys((tx) => reviewIncreases(tx, brand, new Date(h.horizon_ends_at.getTime() + DAY_MS)));
    expect((await increaseRow()).status).toBe("expired");
    const alerts = await db()<{ severity: string; title: string; body: string }[]>`select severity, title, body from alerts where brand_id = ${brand} and dedupe_key = ${`cycle_increase_unchecked:${recordId}`}`;
    expect(alerts).toEqual([{ severity: "warning", title: "An increase could not be reviewed: edits outside Ads Pilot could not be checked",
      body: "Edits outside Ads Pilot could not be checked for Dec 8, Dec 9. The increase is not measured, and Ads Pilot will not raise this budget again automatically." }]);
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
    // F8: the snapshot path never takes what the scheduler just created and switched on for a manual edit (nothing is cleared
    // here): a second structure sync of the opted-in objects finds them as the scheduler's own write left them
    await syncStructure(SH, ASH);
    expect(await db()`select meta_id from meta_objects where brand_id = ${SH} and meta_id = any(${made}) and manual_override_until is not null`).toEqual([]);
    await journalStart(SH, ASH, at("2026-12-01", "00:00"));
    await useActivityLog(SH, at("2026-12-01", "00:00"));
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
