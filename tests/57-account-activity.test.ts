import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { at, countingFactory, cycleBrand, demoAdset, setNow, stampSync } from "./cycle-helpers";
import { journal, launchSteps, logEntry, scheduleEvent, scheduleItem } from "./activity-helpers";
import { withBrandScope } from "@/lib/db";
import { createProposal } from "@/domain/proposals";
import { executeProposal } from "@/domain/executor";
import { runEmergencyPause, startEmergencyPause } from "@/domain/emergency";
import { ACTIVITY_FIELDS, activityPath, GraphAdapter } from "@/meta/graph-adapter";
import { MetaApiError, PagingFault } from "@/meta/errors";
import { cutoffSyncFactory, SyncWriteRefused } from "@/cycle/freshness";
import { syncStructure } from "@/domain/sync";
import { adapterForConnection } from "@/meta";
import type { AdapterFactory } from "@/domain/executor";
import type { AccountActivity, MetaAdapter, Page } from "@/meta/types";
import {
  activityLine, activityState, coverage, entryKey, EVENT_KINDS, kindOf, LOG_NOT_READ, LOG_ON, logOff, normalisedValue, parseExtra, REASON_PAGING, REASON_PERMISSION,
  REASON_UNSUPPORTED, syncActivity, unmatchedChanges,
} from "@/domain/activity";

/** The account activity log (Part 3, B1): read only, stored per brand and account, each entry matched to a receipt or not. */
const D = "2026-12-12";
const D2 = "2026-12-13";
const SCALE = "act57_scale_adset";
const SCALE_C = "act57_scale_campaign";
const MIGRATIONS = path.join(process.cwd(), "migrations");
let brand: string;
let acct: string;
let owner: { id: string; role: "owner" };

const rows = (objectId: string) => db()<{ kind: string; match_state: string; matched_proposal_id: string | null; old_value: string | null; new_value: string | null; application_match: boolean | null; object_level: string | null }[]>`
  select kind, match_state, matched_proposal_id, old_value, new_value, application_match, object_level from meta_activity where object_meta_id = ${objectId} order by event_at`;
/** [kind, match state, what it matched: p (a proposal), e (an emergency run), s (a schedule event), c (a creation), or null] */
const matches = async (objectId: string) => (await db()<{ kind: string; match_state: string; matched_write: string | null }[]>`
  select kind, match_state, matched_write from meta_activity where object_meta_id = ${objectId} order by event_at, kind`).map((r) => [r.kind, r.match_state, r.matched_write?.split(":")[0] ?? null]);
const count = async () => (await db()<{ n: number }[]>`select count(*)::int as n from meta_activity`)[0].n;

async function executedProposal(o: { target: string; newBudget: string; executedAt: Date }): Promise<string> {
  const [p] = await db()<{ id: string }[]>`
    insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at)
    values (${brand}, 'change_budget', 'adset', ${o.target}, ${db().json({ new_daily_budget_minor: o.newBudget })}, 'Raise the winner', 'test', 'test', 'h', ${`t57:${o.target}:${o.executedAt.toISOString()}`}, 'executed', ${o.executedAt})
    returning id`;
  return p.id;
}

/** One ad in the managed scale ad set, on the twin and in the mirror. */
async function addAd(id: string, o: { adset?: string; campaign?: string } = {}): Promise<void> {
  const row = { id, account: acct, level: "ad", name: "T57 ad", campaign_id: o.campaign ?? SCALE_C, adset_id: o.adset ?? SCALE, status: "ACTIVE", review: "APPROVED", updated_time: new Date().toISOString() };
  await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, 'ad', ${id}, ${db().json(row as never)})
    on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
  await syncStructure(brand, acct);
  await db()`update meta_objects set manual_override_until = null where brand_id = ${brand}`;
}

async function proposalRow(o: { action: string; target?: string | null; params?: Record<string, unknown>; status?: string; executedAt?: Date | null; launchId?: string }): Promise<string> {
  const [p] = await db()<{ id: string }[]>`
    insert into proposals (brand_id, action, target_level, target_meta_id, launch_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at)
    values (${brand}, ${o.action}, ${o.target ? "adset" : null}, ${o.target ?? null}, ${o.launchId ?? null}, ${db().json((o.params ?? {}) as never)}, 'test', 'test', 'test', 'h',
      ${`t57p:${o.action}:${Math.random()}`}, ${o.status ?? "executed"}, ${o.executedAt === undefined ? null : o.executedAt})
    returning id`;
  return p.id;
}

/** A read that Meta answers with a passing error (the log stays on; the read is incomplete). */
const failing: AdapterFactory = async (id, p) => new Proxy(await adapterForConnection(id, p), {
  get(t, prop, r) {
    return prop === "listAccountActivity" ? async () => { throw new MetaApiError("transient", "Service temporarily unavailable"); } : Reflect.get(t, prop, r);
  },
}) as MetaAdapter;

beforeEach(async () => {
  ({ brand, acct, owner } = await cycleBrand());
  await setNow(at(D, "09:00"));
  await demoAdset(brand, acct, owner, { adset: SCALE, campaign: SCALE_C, name: "Scale (DEMO)", budget: 100_000n });
});
afterEach(async () => {
  await DemoAdapter.clearFaults(db());
});

describe("the read and what it asks for", () => {
  it("asks only for the six fields and never for who made the edit", () => {
    expect(ACTIVITY_FIELDS).toEqual(["event_time", "event_type", "object_id", "object_type", "application_id", "extra_data"]);
    expect(activityPath("act_demo_main", null)).toBe("act_demo_main/activities?fields=event_time,event_type,object_id,object_type,application_id,extra_data");
    expect(activityPath("act_demo_main", "c1")).not.toMatch(/since|until|limit|actor/);
    expect(activityPath("act_demo_main", "c1")).toBe("act_demo_main/activities?fields=event_time,event_type,object_id,object_type,application_id,extra_data&after=c1");
  });

  it("the live adapter sends only the field list (and a cursor it was given), maps the entries and bounds untrusted text", async () => {
    const seen: URL[] = [];
    const g = new GraphAdapter("TOKEN", undefined, async (u) => {
      const url = new URL(String(u));
      seen.push(url);
      return new Response(JSON.stringify({
        data: [
          { event_time: "2026-12-12T05:00:00+0000", event_type: "update_ad_set_budget", object_id: "120200000000001", object_type: "CAMPAIGN", application_id: "999", extra_data: JSON.stringify({ old_value: "100000", new_value: "150000" }), actor_name: "Someone", actor_id: "1" },
          { event_time: "2026-12-12T06:00:00+0000", event_type: "x".repeat(300), object_id: 120200000000002, extra_data: { old_value: 1, new_value: "y".repeat(5000) } },
        ],
        paging: { cursors: { after: "NEXT1" }, next: "https://graph.facebook.com/v27.0/act_1/activities?after=NEXT1" },
      }));
    });
    const r = await g.listAccountActivity("act_123", null);
    expect(seen[0].pathname).toBe("/v27.0/act_123/activities");
    expect(seen[0].searchParams.get("fields")).toBe(ACTIVITY_FIELDS.join(","));
    expect([...seen[0].searchParams.keys()].sort()).toEqual(["access_token", "fields"]);
    expect(r.nextCursor).toBe("NEXT1");
    expect(r.items[0]).toEqual({ eventTime: "2026-12-12T05:00:00.000Z", eventType: "update_ad_set_budget", objectId: "120200000000001", objectType: "CAMPAIGN", applicationId: "999", extraData: '{"old_value":"100000","new_value":"150000"}' });
    expect(r.items[1].eventType).toHaveLength(80);
    expect(r.items[1].objectId).toBe("120200000000002");
    expect(r.items[1].extraData!.length).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(r)).not.toMatch(/Someone|actor/);
    await g.listAccountActivity("act_123", "NEXT1");
    expect(seen[1].searchParams.get("after")).toBe("NEXT1");
    await expect(g.listAccountActivity("act_12'3", null)).rejects.toMatchObject({ errorClass: "invalid" });
  });

  it("a page that says there is more without a cursor is a paging fault, in both twins", async () => {
    const g = new GraphAdapter("TOKEN", undefined, async () => new Response(JSON.stringify({ data: [], paging: { next: "https://graph.facebook.com/v27.0/act_1/activities" } })));
    await expect(g.listAccountActivity("act_123", null)).rejects.toBeInstanceOf(PagingFault);
  });

  it("sorts every event type in the contract note into its kind, and anything else into other", () => {
    expect(kindOf("update_ad_set_budget")).toBe("budget");
    expect(kindOf("update_campaign_budget_scheduling_state")).toBe("budget");
    expect(kindOf("update_ad_run_status_to_be_set_after_review")).toBe("status");
    expect(kindOf("update_campaign_ad_scheduling")).toBe("schedule");
    expect(kindOf("create_ad_set")).toBe("created");
    expect(kindOf("delete_ad")).toBe("other");
    expect(kindOf("'; drop table x; --")).toBe("other");
    expect(Object.keys(EVENT_KINDS).sort()).toEqual([
      "create_ad", "create_ad_set", "create_campaign_group", "create_campaign_legacy",
      "update_ad_run_status", "update_ad_run_status_to_be_set_after_review", "update_ad_set_budget", "update_ad_set_duration", "update_ad_set_run_status", "update_ad_set_spend_cap",
      "update_adgroup_stop_delivery", "update_campaign_ad_scheduling", "update_campaign_budget", "update_campaign_budget_scheduling_state", "update_campaign_budget_split",
      "update_campaign_duration", "update_campaign_group_spend_cap", "update_campaign_run_status", "update_campaign_schedule",
    ]);
  });

  it("reads extra_data defensively", () => {
    expect(parseExtra('{"old_value":"100000","new_value":"150000"}')).toEqual({ oldValue: "100000", newValue: "150000" });
    expect(parseExtra("not json")).toEqual({ oldValue: null, newValue: null });
    expect(parseExtra(JSON.stringify({ new_value: "x".repeat(500) })).newValue).toHaveLength(200);
    expect(parseExtra(null)).toEqual({ oldValue: null, newValue: null });
    expect(parseExtra("[1,2]")).toEqual({ oldValue: null, newValue: null });
    expect(parseExtra('{"old_value":{"a":1},"new_value":15}')).toEqual({ oldValue: null, newValue: "15" });
  });

  it("an entry's identity is a hash of what defines it", () => {
    const e: AccountActivity = { eventTime: "2026-12-12T05:00:00.000Z", eventType: "update_ad_set_budget", objectId: "1", objectType: null, applicationId: "a", extraData: "{}" };
    expect(entryKey(e)).toMatch(/^[0-9a-f]{64}$/);
    expect(entryKey({ ...e, applicationId: "b", objectType: "X" })).toBe(entryKey(e));
    expect(entryKey({ ...e, extraData: '{"new_value":"1"}' })).not.toBe(entryKey(e));
  });

  it("the new method is a read and no refresh path can write through it", async () => {
    const c = countingFactory();
    const [conn] = await db()<{ connection_id: string }[]>`select connection_id from meta_assets where kind = 'ad_account' and meta_id = ${acct}`;
    const a = await cutoffSyncFactory(c.factory, () => false)(conn.connection_id, "read");
    expect((await a.listAccountActivity(acct, null)).items).toBeInstanceOf(Array);
    await expect(a.setDailyBudget("adset", SCALE, 1n)).rejects.toThrow(SyncWriteRefused);
    expect(c.writes).toEqual([]);
  });
});

describe("matching entries to receipts", () => {
  it("our own budget write is stored as ours; a change by someone else is unmatched", async () => {
    await setNow(at(D, "22:00"));
    const proposal = await executedProposal({ target: SCALE, newBudget: "120000", executedAt: at(D, "22:00") });
    await new DemoAdapter().setDailyBudget("adset", SCALE, 120_000n);
    await setNow(at(D, "23:30"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    await setNow(at(D2, "00:00"));
    const r = await syncActivity(brand, acct, at(D2, "00:00"));
    expect(r).toMatchObject({ state: "on", complete: true, stored: 2 });
    expect(await rows(SCALE)).toEqual([
      { kind: "budget", match_state: "ours", matched_proposal_id: proposal, old_value: "100000", new_value: "120000", application_match: true, object_level: "adset" },
      { kind: "budget", match_state: "unmatched", matched_proposal_id: null, old_value: "120000", new_value: "150000", application_match: false, object_level: "adset" },
    ]);
  });

  it("a receipt matches only within its window, with the same kind and the same new value", async () => {
    const proposal = await executedProposal({ target: SCALE, newBudget: "120000", executedAt: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "09:59"), extra: { old_value: "100000", new_value: "120000" } }); // 1 minute early: drift allowed
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:05"), extra: { old_value: "120000", new_value: "130000" } }); // a different value
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "10:06") }); // another kind
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:11"), extra: { old_value: "130000", new_value: "120000" } }); // 11 minutes after
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect((await rows(SCALE)).map((r) => [r.kind, r.match_state, r.matched_proposal_id])).toEqual([
      ["budget", "ours", proposal], ["budget", "unmatched", null], ["status", "unmatched", null], ["budget", "unmatched", null],
    ]);
  });

  it("the plan action's dispatch time is the time we sent it, not the late settlement", async () => {
    const proposal = await executedProposal({ target: SCALE, newBudget: "120000", executedAt: at(D, "23:50") });
    const [plan] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status) values (${brand}, ${acct}, ${D}, 1, 'published') returning id`;
    await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, meta_id, proposal_id, dispatched_at, exec_status) values (${plan.id}, ${brand}, ${acct}, 'increase_budget', ${SCALE}, ${proposal}, ${at(D, "22:01")}, 'executed')`;
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "22:02"), extra: { new_value: "120000" } });
    await setNow(at(D2, "00:00"));
    await syncActivity(brand, acct, at(D2, "00:00"));
    expect((await rows(SCALE)).map((r) => [r.match_state, r.matched_proposal_id])).toEqual([["ours", proposal]]);
  });

  it("only a status change within 30 minutes of a creation by our own launch falls back on time; a person's budget edit 5 minutes after it is not ours", async () => {
    await launchSteps(brand, [["campaign", SCALE_C], ["adset:a", SCALE]]);
    await logEntry(acct, { eventType: "create_ad_set", objectId: SCALE, at: at(D, "10:00"), appId: "demo_app" });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:05"), extra: { old_value: "30000", new_value: "45000" } });
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "10:20") });
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "10:45") });
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(SCALE)).toEqual([["created", "ours", "c"], ["budget", "unmatched", null], ["status", "ours", null], ["status", "unmatched", null]]);
  });

  it("a parent campaign or a joined existing ad set is not created by us, whatever the launch records say", async () => {
    const AD = "act57_new_ad";
    await addAd(AD);
    const launchId = await launchSteps(brand, [["ad:a", AD]]);
    await scheduleItem(brand, { campaign: SCALE_C, adset: SCALE, ad: AD, launchId });
    await db()`insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days, campaign_meta_id, adset_meta_id, state, idempotency_key, created_by)
      select ${brand}, id, ${acct}, 'PHP', 'drive', 'v', 'h', 'test', 30000, 120000, 5, ${SCALE_C}, ${SCALE}, 'testing', 't57-launch', 'test' from offers where brand_id = ${brand} limit 1`;
    await logEntry(acct, { eventType: "create_ad", objectId: AD, at: at(D, "10:00"), appId: "demo_app" });
    await logEntry(acct, { eventType: "update_campaign_run_status", objectId: SCALE_C, at: at(D, "10:05"), extra: { new_value: "PAUSED" } });
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "10:06"), extra: { new_value: "PAUSED" } });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:07"), extra: { new_value: "50000" } });
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(AD)).toEqual([["created", "ours", "c"]]);
    expect(await matches(SCALE_C)).toEqual([["status", "unmatched", null]]);
    expect(await matches(SCALE)).toEqual([["status", "unmatched", null], ["budget", "unmatched", null]]);
  });

  it("a budget raised and set back between two reads leaves two unmatched entries", async () => {
    const hash = async () => (await db()<{ state_hash: string }[]>`select state_hash from meta_objects where meta_id = ${SCALE}`)[0].state_hash;
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "120000" });
    await setNow(at(D, "12:00"));
    await syncStructure(brand, acct);
    const before = await hash();
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    await setNow(at(D, "14:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "120000" });
    await setNow(at(D, "18:00"));
    await syncStructure(brand, acct);
    await syncActivity(brand, acct, at(D, "18:00"));
    const changes = await sys((tx) => unmatchedChanges(tx, brand, acct, at(D, "12:00")));
    expect(changes.map(({ kind, objectId, level, oldValue, newValue }) => ({ kind, objectId, level, oldValue, newValue }))).toEqual([
      { kind: "budget", objectId: SCALE, level: "adset", oldValue: "120000", newValue: "150000" },
      { kind: "budget", objectId: SCALE, level: "adset", oldValue: "150000", newValue: "120000" },
    ]);
    expect(Math.abs(changes[0].at.getTime() - at(D, "13:00").getTime())).toBeLessThan(60_000);
    expect(Math.abs(changes[1].at.getTime() - at(D, "14:00").getTime())).toBeLessThan(60_000);
    expect(changes.every((c) => typeof c.id === "string")).toBe(true);
    expect(await hash()).toBe(before); // the snapshots alone see nothing
  });

  it("activity on an unmanaged campaign is counted and ignored", async () => {
    const [legacy] = await db()<{ management: string }[]>`select management from meta_objects where meta_id = 'demo_campaign_legacy'`;
    expect(legacy.management).toBe("monitor_only");
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), "demo_adset_legacy", { daily_budget: "60000" });
    await setNow(at(D, "18:00"));
    const r = await syncActivity(brand, acct, at(D, "18:00"));
    expect(r.unmanaged).toBe(1);
    expect(await rows("demo_adset_legacy")).toEqual([]);
    expect(await sys((tx) => unmatchedChanges(tx, brand, acct, at(D, "12:00")))).toEqual([]);
  });

  it("reading twice stores each entry once", async () => {
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000", status: "PAUSED" });
    await setNow(at(D, "18:00"));
    const first = await syncActivity(brand, acct, at(D, "18:00"));
    const n = await count();
    expect(n).toBe(2);
    expect(first.stored).toBe(2);
    const second = await syncActivity(brand, acct, at(D, "18:05"));
    expect(second).toMatchObject({ read: first.read, stored: 0, complete: true });
    expect(await count()).toBe(n);
  });
});

describe("coverage", () => {
  it("a read that stops part-way is incomplete, never an empty log", async () => {
    for (let i = 0; i < 30; i++) await logEntry(acct, { eventType: "update_ad_set_name", objectId: SCALE, at: new Date(at(D, "12:00").getTime() + i * 60_000) });
    await DemoAdapter.injectFault(db(), "partial", { type: "activity_partial", afterPages: 1, times: 1 });
    await setNow(at(D, "18:00"));
    const r = await syncActivity(brand, acct, at(D, "18:00"));
    expect(r).toMatchObject({ read: 25, stored: 25, state: "on", complete: false });
    expect(await count()).toBe(25);
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-12"] });
    await setNow(at(D, "19:00"));
    const again = await syncActivity(brand, acct, at(D, "19:00"));
    expect(again).toMatchObject({ read: 30, stored: 5, state: "on", complete: true });
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "18:30"), at(D, "19:00")))).toEqual({ state: "complete" });
    // the complete read covered the same dates within Meta's default window: the partial read's gap is filled
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "19:00")))).toEqual({ state: "complete" });
    // later than the last good read is not covered yet
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "18:30"), at(D2, "01:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-12", "2026-12-13"] });
  });

  it("a throttle keeps the covered-until mark where it was", async () => {
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect((await sys((tx) => activityState(tx, brand, acct))).coveredUntil).toEqual(at(D, "12:00"));
    await DemoAdapter.injectFault(db(), "slow", { type: "throttle", account: acct, path: `${acct}/activities`, times: 1, regainSeconds: 60 });
    await setNow(at(D, "18:00"));
    const r = await syncActivity(brand, acct, at(D, "18:00"));
    expect(r).toMatchObject({ state: "on", complete: false });
    expect(await sys((tx) => activityState(tx, brand, acct))).toEqual({ capability: "on", reason: null, coveredUntil: at(D, "12:00") });
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "11:00"), at(D, "18:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-12"] });
  });

  it("a refusal switches the log off for that account with a reason", async () => {
    await DemoAdapter.injectFault(db(), "perm", { type: "activity_permission" });
    await setNow(at(D, "18:00"));
    const r = await syncActivity(brand, acct, at(D, "18:00"));
    expect(r).toMatchObject({ state: "not_available", complete: false });
    const st = await sys((tx) => activityState(tx, brand, acct));
    expect(st).toMatchObject({ capability: "not_available", reason: "Meta did not give this connection permission to read it." });
    expect(st.reason).toBe(REASON_PERMISSION);
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toEqual({ state: "not_available", reason: REASON_PERMISSION });
    const [raw] = await db()<{ reason: string }[]>`select reason from meta_activity_state where brand_id = ${brand}`;
    expect(raw.reason).not.toMatch(/#200|DEMO|Requires/);
    expect(logOff(st.reason!)).toBe("Activity log: off. Meta did not give this connection permission to read it. Edits are checked by snapshots only.");
    // unsupported is the same, with its own reason
    await DemoAdapter.clearFaults(db());
    await DemoAdapter.injectFault(db(), "unsup", { type: "activity_unsupported" });
    await syncActivity(brand, acct, at(D, "18:10"));
    expect((await sys((tx) => activityState(tx, brand, acct))).reason).toBe(REASON_UNSUPPORTED);
    // a later good read turns it back on
    await DemoAdapter.clearFaults(db());
    await setNow(at(D, "19:00"));
    expect(await syncActivity(brand, acct, at(D, "19:00"))).toMatchObject({ state: "on", complete: true });
    expect(await sys((tx) => activityState(tx, brand, acct))).toEqual({ capability: "on", reason: null, coveredUntil: at(D, "19:00") });
    expect(LOG_ON).toBe("Activity log: on");
  });

  it("a refused cursor is not available; a page without a cursor is incomplete; neither is an empty log", async () => {
    const fake = (second: () => Promise<Page<AccountActivity>>): AdapterFactory => async (id, p) => {
      const inner = await adapterForConnection(id, p);
      return new Proxy(inner, {
        get(t, prop, r) {
          if (prop !== "listAccountActivity") return Reflect.get(t, prop, r);
          return async (_a: string, cursor: string | null) => (cursor === null
            ? { items: [{ eventTime: at(D, "13:00").toISOString(), eventType: "update_ad_set_budget", objectId: SCALE, objectType: null, applicationId: null, extraData: null }], nextCursor: "c2" }
            : second());
        },
      }) as MetaAdapter;
    };
    await setNow(at(D, "18:00"));
    const fault = await syncActivity(brand, acct, at(D, "18:00"), fake(async () => { throw new PagingFault(); }));
    expect(fault).toMatchObject({ state: "on", stored: 1, complete: false });
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-12"] });
    const refused = await syncActivity(brand, acct, at(D, "18:10"), fake(async () => { throw new MetaApiError("invalid", "(#100) Unknown parameter after"); }));
    expect(refused).toMatchObject({ state: "not_available", stored: 0, complete: false });
    expect((await sys((tx) => activityState(tx, brand, acct))).reason).toBe(REASON_PAGING);
    expect(REASON_PAGING).not.toBe(REASON_UNSUPPORTED);
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:10")))).toEqual({ state: "not_available", reason: REASON_PAGING });
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)))).toBe("Activity log: off. Meta serves it, but did not let Ads Pilot page through it for this account. Edits are checked by snapshots only.");
    // the same refusal on the first page (no cursor) is the edge itself: not offered for this account
    const first: AdapterFactory = async (id, p) => new Proxy(await adapterForConnection(id, p), {
      get(t, prop, r) {
        return prop === "listAccountActivity" ? async () => { throw new MetaApiError("invalid", "(#100) Unknown path"); } : Reflect.get(t, prop, r);
      },
    }) as MetaAdapter;
    await syncActivity(brand, acct, at(D, "18:20"), first);
    expect((await sys((tx) => activityState(tx, brand, acct))).reason).toBe(REASON_UNSUPPORTED);
  });

  it("more than seven days between good reads is a gap", async () => {
    await db()`insert into meta_activity_state (brand_id, ad_account_meta_id, capability, covered_from, covered_until, last_good_at, last_attempt_at)
      values (${brand}, ${acct}, 'on', ${at("2026-11-20", "00:00")}, ${at("2026-12-04", "18:00")}, ${at("2026-12-04", "18:00")}, ${at("2026-12-04", "18:00")})`;
    await setNow(at(D, "18:00"));
    expect(await syncActivity(brand, acct, at(D, "18:00"))).toMatchObject({ state: "on", complete: true });
    expect(await sys((tx) => coverage(tx, brand, acct, at("2026-12-04", "00:00"), at(D, "18:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-04", "2026-12-05"] });
    expect(await sys((tx) => coverage(tx, brand, acct, at("2026-12-06", "00:00"), at(D, "18:00")))).toEqual({ state: "complete" });
    // before the first read the log says nothing: that is not available, never complete
    expect(await sys((tx) => coverage(tx, brand, acct, at("2026-11-01", "00:00"), at(D, "18:00")))).toMatchObject({ state: "not_available" });
  });

  it("an account never read is not available, never complete, and Connections says it was not read yet", async () => {
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toMatchObject({ state: "not_available" });
    expect(await sys((tx) => activityState(tx, brand, acct))).toEqual({ capability: "on", reason: null, coveredUntil: null });
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)))).toBe(LOG_NOT_READ);
    expect(LOG_NOT_READ).toBe("Activity log: not read yet");
    // a failed first read is still "not read yet"; the first good read turns it on
    await setNow(at(D, "18:00"));
    expect(await syncActivity(brand, acct, at(D, "18:00"), failing)).toMatchObject({ complete: false });
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)))).toBe(LOG_NOT_READ);
    await setNow(at(D, "18:10"));
    await syncActivity(brand, acct, at(D, "18:10"));
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)))).toBe(LOG_ON);
  });

  it("a first good read long after a failed first read leaves the dates between never read (finding 1)", async () => {
    const T0 = at("2026-12-01", "12:00");
    const day = 86_400_000;
    await setNow(T0);
    expect(await syncActivity(brand, acct, T0, failing)).toMatchObject({ complete: false });
    const later = new Date(T0.getTime() + 10 * day);
    await setNow(later);
    expect(await syncActivity(brand, acct, later)).toMatchObject({ complete: true });
    const cov = await sys((tx) => coverage(tx, brand, acct, new Date(T0.getTime() + day), new Date(T0.getTime() + 2 * day)));
    expect(cov).toEqual({ state: "incomplete", missingDates: ["2026-12-02", "2026-12-03"] });
    // the last 7 days before the good read are covered
    expect(await sys((tx) => coverage(tx, brand, acct, new Date(T0.getTime() + 4 * day), later))).toEqual({ state: "complete" });
  });

  it("a partial read's gap stays when the next complete read comes more than 7 days later", async () => {
    for (let i = 0; i < 30; i++) await logEntry(acct, { eventType: "update_ad_set_name", objectId: SCALE, at: new Date(at(D, "12:00").getTime() + i * 60_000) });
    await DemoAdapter.injectFault(db(), "partial", { type: "activity_partial", afterPages: 1, times: 1 });
    await setNow(at(D, "18:00"));
    expect(await syncActivity(brand, acct, at(D, "18:00"))).toMatchObject({ complete: false });
    await setNow(at("2026-12-21", "12:00"));
    expect(await syncActivity(brand, acct, at("2026-12-21", "12:00"))).toMatchObject({ complete: true });
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-12"] });
  });
});

describe("the simulated twin", () => {
  it("the twin's journal uses the simulated clock", async () => {
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    const last = (await journal(acct)).at(-1)!;
    expect(last).toMatchObject({ event_type: "update_ad_set_budget", object_id: SCALE, application_id: "other_app" });
    expect(Math.abs(new Date(last.event_time).getTime() - at(D, "13:00").getTime())).toBeLessThan(60_000);
    expect(JSON.parse(last.extra_data!)).toEqual({ old_value: "100000", new_value: "150000" });
  });

  it("journals every own write with this app's id, newest first in pages of 25", async () => {
    const a = new DemoAdapter();
    await a.setStatus("adset", SCALE, "PAUSED");
    await a.setAdSetSchedule(SCALE, null, "2026-12-20T00:00:00+08:00");
    const c = await a.createCampaign(acct, { name: "T57", objective: "OUTCOME_SALES", specialAdCategories: [], clientRef: "t57c" });
    const s = await a.createAdSet(acct, { name: "T57", campaignId: c.id, dailyBudgetMinor: 30_000n, optimizationGoal: "OFFSITE_CONVERSIONS", billingEvent: "IMPRESSIONS", promotedObject: {}, targeting: {}, clientRef: "t57s" });
    const types = (await journal(acct)).map((j) => [j.event_type, j.object_id, j.application_id]);
    expect(types).toEqual([
      ["update_ad_set_run_status", SCALE, "demo_app"], ["update_ad_set_duration", SCALE, "demo_app"], ["create_campaign_group", c.id, "demo_app"], ["create_ad_set", s.id, "demo_app"],
    ]);
    for (let i = 0; i < 30; i++) await logEntry(acct, { eventType: "update_ad_set_name", objectId: SCALE, at: new Date(at(D, "08:00").getTime() + i * 1000) });
    const p1 = await a.listAccountActivity(acct, null);
    expect(p1.items).toHaveLength(25);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await a.listAccountActivity(acct, p1.nextCursor);
    expect(p2.items).toHaveLength(9);
    expect(p2.nextCursor).toBeNull();
    const times = [...p1.items, ...p2.items].map((i) => i.eventTime);
    expect(times).toEqual([...times].sort().reverse());
  });

  it("the twin returns only the default week", async () => {
    await logEntry(acct, { eventType: "update_ad_set_name", objectId: SCALE, at: at("2026-12-01", "12:00") });
    await setNow(at(D, "18:00"));
    expect((await new DemoAdapter().listAccountActivity(acct, null)).items).toEqual([]);
  });
});

describe("what is stored of an entry's values", () => {
  it("only normalised budget, status and schedule values; never a name", async () => {
    expect(normalisedValue("budget", " 120000 ")).toBe("120000");
    expect(normalisedValue("budget", "PHP 1,200.00")).toBeNull();
    expect(normalisedValue("status", "paused")).toBe("PAUSED");
    expect(normalisedValue("status", "Holiday sale")).toBeNull();
    expect(normalisedValue("schedule", "2026-12-20T00:00:00+08:00")).toBe("2026-12-19T16:00:00.000Z");
    expect(normalisedValue("schedule", "next week")).toBeNull();
    expect(normalisedValue("other", "100")).toBeNull();
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { name: "Ana's private test" });
    expect((await journal(acct)).at(-1)!.extra_data).toContain("Ana's private test"); // the twin journals names, as Meta does
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "13:05"), extra: { old_value: "PHP 1,000", new_value: "Ana's budget" } });
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "13:06"), extra: { old_value: "active", new_value: "Ana" } });
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    const all = await db()<{ kind: string; old_value: string | null; new_value: string | null }[]>`select kind, old_value, new_value from meta_activity where object_meta_id = ${SCALE} order by event_at`;
    expect(all).toEqual([{ kind: "other", old_value: null, new_value: null }, { kind: "budget", old_value: null, new_value: null }, { kind: "status", old_value: "ACTIVE", new_value: null }]);
    expect(JSON.stringify(await db()`select * from meta_activity`)).not.toMatch(/Ana/);
  });
});

describe("the app's own writes", () => {
  it("the executor's pause, resume, budget and end time are ours, each matched to its proposal", async () => {
    const owner2 = { kind: "user" as const, id: owner.id, role: owner.role };
    await stampSync(brand, acct, at(D, "09:00"));
    const run = async (action: "pause" | "resume" | "change_budget", params: Record<string, unknown>) => {
      const { proposal } = await sys((tx) => createProposal(tx, { brandId: brand, action, targetMetaId: SCALE, adAccountId: acct, params, rationale: "t", evidence: {}, dataWindow: {},
        spendAtRiskMinor: 0n, currency: "PHP", ruleRef: "t", proposedBy: "user:test" }));
      const r = await executeProposal(proposal.id, owner2);
      expect(r).toMatchObject({ status: "executed" });
      return proposal.id;
    };
    await setNow(at(D, "10:00"));
    const pause = await run("pause", {});
    await setNow(at(D, "10:20"));
    const resume = await run("resume", { new_end_time: "2026-12-20T15:59:59.000Z" });
    await setNow(at(D, "10:40"));
    const budget = await run("change_budget", { new_daily_budget_minor: "90000" });
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    const got = await db()<{ kind: string; match_state: string; matched_proposal_id: string | null }[]>`
      select kind, match_state, matched_proposal_id from meta_activity where object_meta_id = ${SCALE} order by event_at, kind`;
    expect(got.map((r) => [r.kind, r.match_state, r.matched_proposal_id])).toEqual([
      ["status", "ours", pause], ["schedule", "ours", resume], ["status", "ours", resume], ["budget", "ours", budget],
    ]);
  });

  it("an emergency pause is ours, matched to its run", async () => {
    await setNow(new Date()); // the run stamps its own rows with the database clock
    const run = await sys((tx) => startEmergencyPause(tx, brand, owner.id));
    await runEmergencyPause(run);
    await syncActivity(brand, acct, new Date(Date.now() + 60_000));
    expect(await matches(SCALE_C)).toEqual([["status", "ours", "e"]]);
  });

  it("a scheduled test switched on in the same run is ours; a person's pause just before it is not", async () => {
    const AD = "act57_sched_ad";
    await addAd(AD);
    const launchId = await launchSteps(brand, [["campaign", SCALE_C], ["adset:a", SCALE], ["ad:a", AD]]);
    const item = await scheduleItem(brand, { campaign: SCALE_C, adset: SCALE, ad: AD, launchId });
    await setNow(at(D, "10:00"));
    await DemoAdapter.humanEdit(db(), AD, { status: "PAUSED" });
    await DemoAdapter.humanEdit(db(), SCALE, { status: "PAUSED" });
    await setNow(at(D, "10:01"));
    const a = new DemoAdapter();
    await a.setStatus("ad", AD, "ACTIVE");
    await a.setStatus("adset", SCALE, "ACTIVE");
    await scheduleEvent(brand, item, "meta_scheduled", at(D, "10:01"));
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(AD)).toEqual([["status", "unmatched", null], ["status", "ours", "s"]]);
    expect(await matches(SCALE)).toEqual([["status", "unmatched", null], ["status", "ours", "s"]]);
  });

  it("a scheduled test switched on on a retry, long after its creation, is ours", async () => {
    const AD = "act57_retry_ad";
    await addAd(AD);
    const launchId = await launchSteps(brand, [["ad:a", AD]]);
    const item = await scheduleItem(brand, { campaign: SCALE_C, adset: SCALE, ad: AD, launchId });
    await logEntry(acct, { eventType: "create_ad", objectId: AD, at: at(D, "10:00"), appId: "demo_app" });
    await DemoAdapter.humanEdit(db(), AD, { status: "PAUSED" }); // a paused draft
    await db()`delete from demo_meta_state where kind = 'activity' and data->>'object_id' = ${AD} and data->>'event_type' <> 'create_ad'`;
    await setNow(at(D, "11:30")); // Meta asked the first attempt to wait; the retry switches it on
    await new DemoAdapter().setStatus("ad", AD, "ACTIVE");
    await scheduleEvent(brand, item, "meta_scheduled", at(D, "11:30"));
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(AD)).toEqual([["created", "ours", "c"], ["status", "ours", "s"]]);
  });

  it("a reschedule of an existing test ad set is ours, matched to its proposal", async () => {
    const p = await proposalRow({ action: "schedule_delivery", executedAt: at(D, "10:00") });
    await scheduleItem(brand, { campaign: SCALE_C, adset: SCALE, proposalId: p });
    await setNow(at(D, "10:00"));
    await new DemoAdapter().setAdSetSchedule(SCALE, "2026-12-14T02:00:00.000Z", "2026-12-17T02:00:00.000Z");
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(SCALE)).toEqual([["schedule", "ours", "p"]]);
  });

  it("a cancel pauses the test's ad and ad set as ours; a person's pause of the parent campaign stays theirs", async () => {
    const AD = "act57_cancel_ad";
    await addAd(AD);
    const launchId = await launchSteps(brand, [["ad:a", AD]]);
    const item = await scheduleItem(brand, { campaign: SCALE_C, adset: SCALE, ad: AD, launchId });
    await setNow(at(D, "15:00"));
    const a = new DemoAdapter();
    await a.setStatus("ad", AD, "PAUSED");
    await a.setStatus("adset", SCALE, "PAUSED");
    await DemoAdapter.humanEdit(db(), SCALE_C, { status: "PAUSED" });
    await scheduleEvent(brand, item, "cancelled", at(D, "15:00"));
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    expect(await matches(AD)).toEqual([["status", "ours", "s"]]);
    expect(await matches(SCALE)).toEqual([["status", "ours", "s"]]);
    expect(await matches(SCALE_C)).toEqual([["status", "unmatched", null]]);
  });

  it("a pause-back after a failed switch-on is ours", async () => {
    const AD = "act57_back_ad";
    await addAd(AD);
    const launchId = await launchSteps(brand, [["ad:a", AD]]);
    const item = await scheduleItem(brand, { campaign: SCALE_C, adset: SCALE, ad: AD, launchId });
    await logEntry(acct, { eventType: "create_ad", objectId: AD, at: at(D, "13:59"), appId: "demo_app" });
    await setNow(at(D, "14:00"));
    const a = new DemoAdapter();
    await a.setStatus("ad", AD, "PAUSED");
    await setNow(at(D, "14:01"));
    await a.setStatus("ad", AD, "ACTIVE");
    await setNow(at(D, "14:02"));
    await a.setStatus("ad", AD, "PAUSED");
    await scheduleEvent(brand, item, "failed", at(D, "14:02"));
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    // the paused draft and the switch-on fall back on the creation; the pause-back is the failed event
    expect(await matches(AD)).toEqual([["created", "ours", "c"], ["status", "ours", null], ["status", "ours", null], ["status", "ours", "s"]]);
  });

  it("a refused proposal never absorbs a person's edit", async () => {
    for (const status of ["failed", "blocked", "rejected"]) await proposalRow({ action: "change_budget", target: SCALE, params: { new_daily_budget_minor: "150000" }, status, executedAt: at(D, "13:00") });
    await setNow(at(D, "13:01"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    expect(await matches(SCALE)).toEqual([["budget", "unmatched", null]]);
  });

  it("one receipt matches the nearest of two candidate entries; a value that cannot be compared needs a single candidate", async () => {
    const p = await executedProposal({ target: SCALE, newBudget: "120000", executedAt: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:04"), extra: { new_value: "120000" } });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:01"), extra: { new_value: "120000" } });
    const q = await executedProposal({ target: SCALE, newBudget: "130000", executedAt: at(D, "11:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "11:01"), extra: { new_value: "PHP 1,300" } });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "11:02"), extra: { new_value: "PHP 1,300" } });
    const r = await executedProposal({ target: SCALE, newBudget: "140000", executedAt: at(D, "12:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "12:01"), extra: { new_value: "PHP 1,400" } });
    await setNow(at(D, "13:00"));
    await syncActivity(brand, acct, at(D, "13:00"));
    const got = await db()<{ match_state: string; matched_proposal_id: string | null }[]>`select match_state, matched_proposal_id from meta_activity where object_meta_id = ${SCALE} order by event_at`;
    expect(got.map((g) => [g.match_state, g.matched_proposal_id])).toEqual([
      ["ours", p], ["unmatched", null], ["unmatched", null], ["unmatched", null], ["ours", r],
    ]);
    expect(q).toBeTruthy();
  });

  it("a receipt already used in an earlier read is not used again", async () => {
    const p = await executedProposal({ target: SCALE, newBudget: "120000", executedAt: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:01"), extra: { new_value: "120000" } });
    await setNow(at(D, "10:02"));
    await syncActivity(brand, acct, at(D, "10:02"));
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:05"), extra: { new_value: "120000" } });
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    const got = await db()<{ match_state: string; matched_proposal_id: string | null }[]>`select match_state, matched_proposal_id from meta_activity where object_meta_id = ${SCALE} order by event_at`;
    expect(got.map((g) => [g.match_state, g.matched_proposal_id])).toEqual([["ours", p], ["unmatched", null]]);
  });
});

describe("objects the mirror does not know yet", () => {
  it("are stored without values and decided on a later read: managed objects are matched, unmanaged ones deleted", async () => {
    const NEW = "act57_person_adset";
    const ELSE = "act57_unmanaged_adset";
    await setNow(at(D, "13:00"));
    for (const id of [NEW, ELSE]) await logEntry(acct, { eventType: "update_ad_set_budget", objectId: id, at: at(D, "13:00"), extra: { old_value: "30000", new_value: "60000" } });
    await setNow(at(D, "13:30"));
    const first = await syncActivity(brand, acct, at(D, "13:30"));
    expect(first).toMatchObject({ stored: 2, unknown: 2, unmanaged: 0 });
    expect(await db()`select object_meta_id, match_state, old_value, new_value, kind from meta_activity order by object_meta_id`).toEqual([
      { object_meta_id: NEW, match_state: "unknown_object", old_value: null, new_value: null, kind: "budget" },
      { object_meta_id: ELSE, match_state: "unknown_object", old_value: null, new_value: null, kind: "budget" },
    ]);
    // still unknown: kept, not stored twice
    expect(await syncActivity(brand, acct, at(D, "13:40"))).toMatchObject({ stored: 0, unknown: 0 });
    expect(await count()).toBe(2);
    // structure sync now knows both: a person's new ad set in a managed campaign, and one in an unmanaged campaign
    for (const [id, campaign] of [[NEW, SCALE_C], [ELSE, "demo_campaign_legacy"]]) {
      const row = { id, account: acct, level: "adset", name: "T57", campaign_id: campaign, status: "ACTIVE", daily_budget: "60000", optimization_goal: "OFFSITE_CONVERSIONS", updated_time: new Date().toISOString() };
      await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, 'adset', ${id}, ${db().json(row as never)})`;
    }
    await syncStructure(brand, acct);
    await setNow(at(D, "14:00"));
    await syncActivity(brand, acct, at(D, "14:00"));
    expect(await db()`select object_meta_id, match_state, object_level, old_value, new_value from meta_activity order by object_meta_id`).toEqual([
      { object_meta_id: NEW, match_state: "unmatched", object_level: "adset", old_value: "30000", new_value: "60000" },
    ]);
    expect((await sys((tx) => unmatchedChanges(tx, brand, acct, at(D, "12:00")))).map((c) => c.objectId)).toEqual([NEW]);
  });
});

describe("brand isolation", () => {
  it("another brand under the app role cannot read or change the rows", async () => {
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    expect(await count()).toBe(1);
    const [other] = await db()<{ id: string }[]>`select id from brands where id <> ${brand} limit 1`;
    const seen = await withBrandScope([other.id], async (tx) => ({
      entries: (await tx`select id from meta_activity`).length,
      state: (await tx`select 1 from meta_activity_state`).length,
      changed: (await tx`update meta_activity set match_state = 'ours' returning id`).length,
      state2: await activityState(tx, brand, acct),
      unmatched: await unmatchedChanges(tx, brand, acct, at(D, "00:00")),
    }));
    expect(seen).toEqual({ entries: 0, state: 0, changed: 0, state2: { capability: "on", reason: null, coveredUntil: null }, unmatched: [] });
    const mine = await withBrandScope([brand], async (tx) => (await tx`select id from meta_activity`).length);
    expect(mine).toBe(1);
  });
});

describe("migration 0017", () => {
  it("the two tables are isolated by brand", async () => {
    const tables = ["meta_activity", "meta_activity_state"];
    const pol = await db()`select tablename from pg_policies where policyname = 'brand_isolation' and tablename = any(${tables}) order by tablename`;
    expect(pol.map((p) => p.tablename)).toEqual(tables);
    const rls = await db()`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname = any(${tables}) order by relname`;
    expect(rls.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
  });

  it("0017 refuses to roll back over entries that already held something", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0017_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    await db()`insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, match_state, applied_at, first_seen_at)
      values (${brand}, ${acct}, 'k', ${at(D, "10:00")}, 'update_ad_set_budget', 'budget', 'unmatched', ${at(D, "12:00")}, ${at(D, "12:00")})`;
    await expect(db().begin((tx) => tx.unsafe(down))).rejects.toThrow("Edits outside Ads Pilot already held increases; this rollback would lose that history. Keep migration 0017.");
    expect(await count()).toBe(1);
  });

  it("0017 refuses to roll back over increase records that say how their edits were checked, or proposals with a send time", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0017_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const inc = await proposalRow({ action: "change_budget", target: SCALE, params: { new_daily_budget_minor: "120000" }, executedAt: at(D, "10:00") });
    await db()`insert into increase_records (brand_id, ad_account_meta_id, budget_owner_meta_id, proposal_id, kind, previous_budget_minor, new_budget_minor, currency, effective_at,
        account_timezone, review_from, review_to, review_due_at, horizon_ends_at, edits_checked)
      values (${brand}, ${acct}, ${SCALE}, ${inc}, 'increase', 100000, 120000, 'PHP', ${at(D, "10:00")}, 'Asia/Manila', ${D2}, '2026-12-15', ${at("2026-12-16", "09:00")}, ${at("2026-12-20", "09:00")}, 'activity')`;
    await expect(db().begin((tx) => tx.unsafe(down))).rejects.toThrow("Increase records say how their edits were checked; this rollback would lose that history. Keep migration 0017.");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from increase_records where edits_checked = 'activity'`)[0].n).toBe(1);
    await db()`update increase_records set edits_checked = null where proposal_id = ${inc}`;
    const p = await proposalRow({ action: "pause", target: SCALE });
    await db()`update proposals set dispatched_at = ${at(D, "10:00")} where id = ${p}`;
    await expect(db().begin((tx) => tx.unsafe(down))).rejects.toThrow("Proposals record when they were sent to Meta; this rollback would lose that history. Keep migration 0017.");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from information_schema.columns where table_name = 'proposals' and column_name = 'dispatched_at'`)[0].n).toBe(1);
  });

  it("0017 rolls back cleanly and can be applied again", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0017_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const up = await readFile(path.join(MIGRATIONS, "0017_account_activity.sql"), "utf8");
    const present = async () => (await db()<{ n: number }[]>`
      select ((select count(*) from pg_class where relname in ('meta_activity', 'meta_activity_state') and relkind = 'r')
        + (select count(*) from information_schema.columns where table_name = 'increase_records' and column_name = 'edits_checked')
        + (select count(*) from information_schema.columns where table_name = 'proposals' and column_name = 'dispatched_at'))::int as n`)[0].n;
    expect(await present()).toBe(4);
    await db().begin((tx) => tx.unsafe(down));
    expect(await present()).toBe(0);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from schema_migrations where name = '0017_account_activity.sql'`)[0].n).toBe(0);
    await db().begin(async (tx) => {
      await tx.unsafe(up);
      await tx`insert into schema_migrations (name) values ('0017_account_activity.sql')`;
    });
    expect(await present()).toBe(4);
    await db().unsafe(up); // idempotent
    expect(await present()).toBe(4);
  });
});
