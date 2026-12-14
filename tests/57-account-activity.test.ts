import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, DemoAdapter, drain, sys } from "./helpers";
import { at, countingFactory, cycleBrand, demoAdset, setNow, stampSync } from "./cycle-helpers";
import { journal, journalRow, journalStart, logEntry, useActivityLog } from "./activity-helpers";
import { makePausedLaunch } from "./flows";
import { enqueue } from "@/jobs/queue";
import { makeDemoVideo, uploadDemoVideo } from "@/demo/seed";
import { approveBatch, createBatch, executeItem, getItems, saveTemplate } from "@/domain/schedule";
import { decideAndQueue, optInManagement, requestLaunchActivation } from "@/domain/workflow";
import { checkPost, JOURNAL_NOT_INSTALLED, JOURNAL_NOT_SENT, journalSeam, JournalUnavailable, onlyStopsSpend, READ_POSTS, UnjournaledWrite, WRITE_JOURNAL } from "@/meta/journal";
import { ADAPTER_METHODS, WRITE_METHODS } from "@/meta/methods";
import { GraphClient } from "@/meta/graph-client";
import { withBrandScope } from "@/lib/db";
import { log } from "@/lib/log";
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
  ACTIVITY_LOCK, activityLine, activityState, coverage, reasonBeforeJournal, entryKey, EVENT_KINDS, kindOf, LOG_NOT_READ, LOG_ON, logOff, normalisedValue, parseExtra, REASON_PAGING, REASON_PERMISSION,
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
let ids: Awaited<ReturnType<typeof cycleBrand>>["ids"];

const rows = (objectId: string) => db()<{ kind: string; match_state: string; method: string | null; old_value: string | null; new_value: string | null; application_match: boolean | null; object_level: string | null }[]>`
  select a.kind, a.match_state, j.method, a.old_value, a.new_value, a.application_match, a.object_level
  from meta_activity a left join meta_write_journal j on j.id = a.matched_journal_id where a.object_meta_id = ${objectId} order by a.event_at, a.kind`;
/** [kind, match state, the journaled method it matched (or null)] */
const matches = async (objectId: string) => (await rows(objectId)).map((r) => [r.kind, r.match_state, r.method]);
/** The journal of our own writes for an object: [method, kind, value, outcome], in send order. */
const journaled = async (objectId: string) => (await db()<{ method: string; kind: string; new_value: string | null; outcome: string }[]>`
  select method, kind, new_value, outcome from meta_write_journal where object_meta_id = ${objectId} order by sent_at, id`).map((r) => [r.method, r.kind, r.new_value, r.outcome]);
/** The demo connection's adapter as every write path gets it (journaled). */
const writer = async () => {
  const [c] = await db()<{ connection_id: string }[]>`select connection_id from meta_assets where kind = 'ad_account' and meta_id = ${acct}`;
  return adapterForConnection(c.connection_id, "write");
};
const count = async () => (await db()<{ n: number }[]>`select count(*)::int as n from meta_activity`)[0].n;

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
  ({ brand, acct, owner, ids } = await cycleBrand());
  await setNow(at(D, "09:00"));
  await demoAdset(brand, acct, owner, { adset: SCALE, campaign: SCALE_C, name: "Scale (DEMO)", budget: 100_000n });
  await journalStart(brand, acct, at("2026-11-01", "00:00")); // the journal has been recording well before these cases
  await useActivityLog(brand, at("2026-11-01", "00:00")); // the owner switched the log on well before these cases (off is its own case)
});
afterEach(async () => {
  journalSeam.beforeInsert = null;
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

describe("matching entries to the journal of our own writes", () => {
  it("our own budget write is stored as ours; a change by someone else is unmatched", async () => {
    await setNow(at(D, "22:00"));
    await (await writer()).setDailyBudget("adset", SCALE, 120_000n);
    await setNow(at(D, "23:30"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    await setNow(at(D2, "00:00"));
    const r = await syncActivity(brand, acct, at(D2, "00:00"));
    expect(r).toMatchObject({ state: "on", complete: true, stored: 2 });
    expect(await rows(SCALE)).toEqual([
      { kind: "budget", match_state: "ours", method: "setDailyBudget", old_value: "100000", new_value: "120000", application_match: true, object_level: "adset" },
      { kind: "budget", match_state: "unmatched", method: null, old_value: "120000", new_value: "150000", application_match: false, object_level: "adset" },
    ]);
    expect(await journaled(SCALE)).toEqual([["setDailyBudget", "budget", "120000", "accepted"]]);
  });

  it("a journal row matches only within its window, with the same kind and the same new value; a refused row never matches", async () => {
    await journalRow(brand, acct, { objectId: SCALE, kind: "budget", value: "120000", sentAt: at(D, "10:00") });
    await journalRow(brand, acct, { objectId: SCALE, kind: "status", value: "PAUSED", sentAt: at(D, "10:30"), outcome: "refused" });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "09:59"), extra: { old_value: "100000", new_value: "120000" } }); // 1 minute early: drift allowed
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:05"), extra: { old_value: "120000", new_value: "130000" } }); // a different value
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "10:06") }); // another kind
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:11"), extra: { old_value: "130000", new_value: "120000" } }); // 11 minutes after
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "10:31"), extra: { new_value: "PAUSED" } }); // a refused write's twin
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect((await matches(SCALE)).map(([k, st, m]) => [k, st, m === null ? null : "j"])).toEqual([
      ["budget", "ours", "j"], ["budget", "unmatched", null], ["status", "unmatched", null], ["budget", "unmatched", null], ["status", "unmatched", null],
    ]);
  });

  // F1 guard (a), by ruling: a change entry within the window of the object's own journaled creation is ours (creating an ad
  // set with a budget may log a budget entry too); a person's edit after that window is not
  it("our own creations are ours, with change entries inside the creation's window; a person's budget edit 15 minutes after a launch is not", async () => {
    const w = await writer();
    await setNow(at(D, "10:00"));
    const c = await w.createCampaign(acct, { name: "T57 launch", objective: "OUTCOME_SALES", specialAdCategories: [], dailyBudgetMinor: null, clientRef: "t57-c" });
    const s2 = await w.createAdSet(acct, { name: "T57 launch", campaignId: c.id, dailyBudgetMinor: 30_000n, optimizationGoal: "OFFSITE_CONVERSIONS", billingEvent: "IMPRESSIONS", promotedObject: {}, targeting: {}, clientRef: "t57-s" });
    await syncStructure(brand, acct);
    await sys((tx) => optInManagement(tx, brand, c.id, owner));
    await setNow(at(D, "10:05"));
    await DemoAdapter.humanEdit(db(), s2.id, { daily_budget: "45000" }); // inside the creation's 10-minute window: read as ours
    await setNow(at(D, "10:15"));
    await DemoAdapter.humanEdit(db(), s2.id, { daily_budget: "50000" }); // after it: someone else's
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(c.id)).toEqual([["created", "ours", "createCampaign"]]);
    expect(await matches(s2.id)).toEqual([["created", "ours", "createAdSet"], ["budget", "ours", null], ["budget", "unmatched", null]]);
    expect(await journaled(s2.id)).toEqual([["createAdSet", "created", null, "accepted"]]);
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

  // F2, by ruling: a paging fault (a next page without a cursor, a cursor that repeats) is "not available" with the paging
  // reason, exactly like a refused cursor; it is never "incomplete"
  it("a refused cursor and a paging fault are not available with the paging reason; neither is an empty log", async () => {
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
    expect(fault).toMatchObject({ state: "not_available", stored: 1, complete: false });
    expect((await sys((tx) => activityState(tx, brand, acct))).reason).toBe(REASON_PAGING);
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toEqual({ state: "not_available", reason: REASON_PAGING });
    // a cursor that repeats is the same fault
    await DemoAdapter.clearFaults(db());
    await setNow(at(D, "18:05"));
    expect(await syncActivity(brand, acct, at(D, "18:05"))).toMatchObject({ state: "on", complete: true });
    const repeat = await syncActivity(brand, acct, at(D, "18:06"), fake(async () => ({ items: [], nextCursor: "c2" })));
    expect(repeat).toMatchObject({ state: "not_available", complete: false });
    expect((await sys((tx) => activityState(tx, brand, acct))).reason).toBe(REASON_PAGING);
    const refused = await syncActivity(brand, acct, at(D, "18:10"), fake(async () => { throw new MetaApiError("invalid", "(#100) Unknown parameter after"); }));
    expect(refused).toMatchObject({ state: "not_available", stored: 0, complete: false });
    expect((await sys((tx) => activityState(tx, brand, acct))).reason).toBe(REASON_PAGING);
    expect(REASON_PAGING).not.toBe(REASON_UNSUPPORTED);
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:10")))).toEqual({ state: "not_available", reason: REASON_PAGING });
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)), true)).toBe("Activity log: off. Meta serves it, but did not let Ads Pilot page through it for this account. Edits are checked by snapshots only.");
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
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)), true)).toBe(LOG_NOT_READ);
    expect(LOG_NOT_READ).toBe("Activity log: not read yet");
    // a failed first read is still "not read yet"; the first good read turns it on
    await setNow(at(D, "18:00"));
    expect(await syncActivity(brand, acct, at(D, "18:00"), failing)).toMatchObject({ complete: false });
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)), true)).toBe(LOG_NOT_READ);
    await setNow(at(D, "18:10"));
    await syncActivity(brand, acct, at(D, "18:10"));
    expect(activityLine(await sys((tx) => activityState(tx, brand, acct)), true)).toBe(LOG_ON);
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

describe("the app's own writes, through the real write paths", () => {
  const ownerActor = () => ({ kind: "user" as const, id: owner.id, role: owner.role });
  const propose = async (action: "pause" | "resume" | "change_budget", params: Record<string, unknown>) => (await sys((tx) => createProposal(tx, {
    brandId: brand, action, targetMetaId: SCALE, adAccountId: acct, params, rationale: "t", evidence: {}, dataWindow: {}, spendAtRiskMinor: 0n, currency: "PHP", ruleRef: "t", proposedBy: "user:test" }))).proposal.id;

  it("the executor's pause, resume, budget change and end-time change are ours", async () => {
    await stampSync(brand, acct, at(D, "09:00"));
    await setNow(at(D, "10:00"));
    expect(await executeProposal(await propose("pause", {}), ownerActor())).toMatchObject({ status: "executed" });
    await setNow(at(D, "10:20"));
    expect(await executeProposal(await propose("resume", {}), ownerActor())).toMatchObject({ status: "executed" });
    await setNow(at(D, "10:40"));
    expect(await executeProposal(await propose("change_budget", { new_daily_budget_minor: "90000", new_end_time: "2026-12-20T15:59:59.000Z" }), ownerActor())).toMatchObject({ status: "executed" });
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(SCALE)).toEqual([
      ["status", "ours", "setStatus"], ["status", "ours", "setStatus"], ["budget", "ours", "setDailyBudget"], ["schedule", "ours", "setAdSetSchedule"],
    ]);
    expect(await journaled(SCALE)).toEqual([
      ["setStatus", "status", "PAUSED", "accepted"], ["setStatus", "status", "ACTIVE", "accepted"],
      ["setDailyBudget", "budget", "90000", "accepted"], ["setAdSetSchedule", "schedule", "2026-12-20T15:59:59.000Z", "accepted"],
    ]);
  });

  it("M1 / F15: a change the journal refused is never worded as Meta's refusal, and no database text reaches its reason", async () => {
    await stampSync(brand, acct, at(D, "09:00"));
    await setNow(at(D, "10:00"));
    journalSeam.beforeInsert = async () => { throw new Error("database unavailable: password authentication failed for user mab"); };
    const id = await propose("change_budget", { new_daily_budget_minor: "90000" });
    expect(await executeProposal(id, ownerActor())).toMatchObject({ status: "failed", detail: JOURNAL_NOT_SENT });
    const [pr] = await db()<{ status_reason: string }[]>`select status_reason from proposals where id = ${id}`;
    expect(pr.status_reason).toBe("Not sent: Ads Pilot could not record the change first.");
    expect(JSON.stringify(await db()`select status_reason from proposals where brand_id = ${brand}`)).not.toMatch(/database unavailable|password|Meta refused/);
    expect((await db()<{ data: { daily_budget: string } }[]>`select data from demo_meta_state where meta_id = ${SCALE}`)[0].data.daily_budget).toBe("100000");
    // the table missing: the operator's sentence
    journalSeam.beforeInsert = async () => { throw new Error('relation "meta_write_journal" does not exist'); };
    const id2 = await propose("change_budget", { new_daily_budget_minor: "91000" });
    expect(await executeProposal(id2, ownerActor())).toMatchObject({ status: "failed", detail: JOURNAL_NOT_INSTALLED });
    expect(JOURNAL_NOT_INSTALLED).toBe("Not sent: the own-writes journal is not installed: apply migration 0017.");
  });

  it("an emergency pause of two campaigns is ours", async () => {
    const OTHER_C = "act57_other_campaign";
    await demoAdset(brand, acct, owner, { adset: "act57_other_adset", campaign: OTHER_C, name: "Other (DEMO)", budget: 50_000n });
    await setNow(at(D, "15:00"));
    const run = await sys((tx) => startEmergencyPause(tx, brand, owner.id));
    await runEmergencyPause(run);
    await setNow(at(D, "16:00"));
    await syncActivity(brand, acct, at(D, "16:00"));
    expect(await matches(SCALE_C)).toEqual([["status", "ours", "setStatus"]]);
    expect(await matches(OTHER_C)).toEqual([["status", "ours", "setStatus"]]);
  });

  it("a launch created and switched on is ours", async () => {
    const launch = await makePausedLaunch(ids);
    const [camp] = await db()<{ meta_id: string }[]>`select meta_id from launch_steps where launch_id = ${launch.launchId} and step_key = 'campaign'`;
    await syncStructure(brand, acct);
    await sys((tx) => optInManagement(tx, brand, camp.meta_id, owner));
    const ads = (await db()<{ meta_id: string }[]>`select meta_id from launch_steps where launch_id = ${launch.launchId} and step_key like 'ad:%' order by step_key`).map((r) => r.meta_id);
    const fresh = await sys((tx) => requestLaunchActivation(tx, launch.launchId));
    await sys((tx) => decideAndQueue(tx, fresh.id, { id: ids.users.approver, role: "approver" }, "approve", fresh.input_hash));
    await drain(undefined, 10, ["activate_launch"]);
    expect((await db()<{ status: string }[]>`select status from proposals where id = ${fresh.id}`)[0].status).toBe("executed");
    // F8: the snapshot path never takes the launch's own switch-on for a manual edit
    await syncStructure(brand, acct);
    const madeIds = (await db()<{ meta_id: string }[]>`select meta_id from launch_steps where launch_id = ${launch.launchId} and meta_id is not null`).map((r) => r.meta_id);
    expect(madeIds.length).toBeGreaterThan(2);
    expect(await db()`select meta_id from meta_objects where brand_id = ${brand} and meta_id = any(${madeIds}) and manual_override_until is not null`).toEqual([]);
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(camp.meta_id)).toEqual([["created", "ours", "createCampaign"], ["status", "ours", "setStatus"]]);
    expect(ads.length).toBeGreaterThan(0);
    for (const ad of ads) expect(await matches(ad)).toEqual([["created", "ours", "createAd"], ["status", "ours", "setStatus"]]);
  });

  it("M1 / F15: a scheduled test whose journal cannot be written is not sent, and never reads as Meta's refusal", async () => {
    const SH = ids.brands.sidehustle;
    const ASH = "act_demo_ash";
    const t = await sys((tx) => saveTemplate(tx, SH, {
      offerId: ids.offers.sidehustle, name: "T57 not sent", adAccountId: ASH, pageId: "demo_page_ash", destinationUrl: "https://rdmorales.example/ai-side-hustle",
      countries: ["PH"], testDailyBudgetMinor: 40_000n, slotRules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, time: "20:00" })), durationHours: 24, reviewLeadHours: 2, maxSimultaneousTests: 1,
    }, ids.users.owner));
    const bytes = await makeDemoVideo(6, "A", 720, 1280);
    const v = await sys(async (tx) => {
      const id = await uploadDemoVideo(tx, SH, ids.offers.sidehustle, "t57n.mp4", Buffer.concat([bytes, Buffer.from("t57n")]), [{ start_ms: 0, end_ms: 6000, text: "Join the live workshop." }], ids.users.owner);
      await enqueue(tx, { kind: "process_video", lane: "media", brandId: SH, payload: { videoId: id, offerId: ids.offers.sidehustle, variantCount: 1 }, idempotencyKey: `process:${id}` });
      return id;
    });
    await drain(undefined, 10, ["process_video"]);
    const b = await sys((tx) => createBatch(tx, { brandId: SH, templateId: t.id, videoIds: [v], source: "dashboard", requestedBy: `user:${ids.users.owner}` }));
    await drain(undefined, 10, ["schedule_prepare"]);
    const [bv] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${b.batchId}`;
    await sys((tx) => approveBatch(tx, b.batchId, bv.version, { id: ids.users.approver, role: "approver" }));
    const [it1] = await sys((tx) => getItems(tx, b.batchId));
    journalSeam.beforeInsert = async () => { throw new Error("database unavailable: deadlock detected"); };
    expect(await executeItem(it1.id, it1.version)).toMatchObject({ status: "failed", detail: JOURNAL_NOT_SENT });
    journalSeam.beforeInsert = null;
    const [item] = await db()<{ status: string; status_reason: string; campaign_meta_id: string | null }[]>`select status, status_reason, campaign_meta_id from schedule_items where id = ${it1.id}`;
    expect(item.status).toBe("failed");
    expect(item.status_reason).toBe("Not sent: Ads Pilot could not record the change first. The draft is kept; correct it and approve again.");
    expect(item.campaign_meta_id).toBeNull(); // nothing was created
    const [alert] = await db()<{ title: string; body: string }[]>`select title, body from alerts where brand_id = ${SH} and kind = 'schedule_failed' order by created_at desc limit 1`;
    expect(alert.title).toBe("A scheduled test was not sent");
    expect(JSON.stringify(alert)).not.toMatch(/database|deadlock|Meta did not accept/);
  });

  it("a scheduled test created and switched on by the scheduler is ours", async () => {
    const SH = ids.brands.sidehustle;
    const ASH = "act_demo_ash";
    const t = await sys((tx) => saveTemplate(tx, SH, {
      offerId: ids.offers.sidehustle, name: "T57 scheduled", adAccountId: ASH, pageId: "demo_page_ash", destinationUrl: "https://rdmorales.example/ai-side-hustle",
      countries: ["PH"], testDailyBudgetMinor: 40_000n, slotRules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, time: "20:00" })), durationHours: 24, reviewLeadHours: 2, maxSimultaneousTests: 1,
    }, ids.users.owner));
    const bytes = await makeDemoVideo(6, "A", 720, 1280);
    const v = await sys(async (tx) => {
      const id = await uploadDemoVideo(tx, SH, ids.offers.sidehustle, "t57.mp4", Buffer.concat([bytes, Buffer.from("t57")]), [{ start_ms: 0, end_ms: 6000, text: "Join the live workshop." }], ids.users.owner);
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
    await syncStructure(SH, ASH);
    await sys((tx) => optInManagement(tx, SH, done.campaign_meta_id, { id: ids.users.owner, role: "owner" }));
    await journalStart(SH, ASH, at("2026-11-01", "00:00"));
    await setNow(at(D, "12:00"));
    await syncActivity(SH, ASH, at(D, "12:00"));
    expect(await matches(done.campaign_meta_id)).toEqual([["created", "ours", "createCampaign"], ["status", "ours", "setStatus"]]);
    expect(await matches(done.adset_meta_id)).toEqual([["created", "ours", "createAdSet"], ["status", "ours", "setStatus"]]);
    expect(await matches(done.ad_meta_id)).toEqual([["created", "ours", "createAd"], ["status", "ours", "setStatus"]]);
  });

  it("a switch-on whose answer was lost is ours", async () => {
    await stampSync(brand, acct, at(D, "09:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { status: "PAUSED" });
    await syncStructure(brand, acct);
    await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${brand}`;
    await stampSync(brand, acct, at(D, "09:30"));
    await setNow(at(D, "10:00"));
    await DemoAdapter.injectFault(db(), "lost", { type: "write_timeout_after_apply", op: "setStatus:ACTIVE", times: 1 });
    const r = await executeProposal(await propose("resume", {}), ownerActor());
    expect(["executed", "ambiguous"]).toContain(r.status); // the executor's read-back may settle it; the answer itself was lost
    expect(await journaled(SCALE)).toEqual([["setStatus", "status", "ACTIVE", "unknown"]]);
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(SCALE)).toEqual([["status", "unmatched", null], ["status", "ours", "setStatus"]]);
  });

  it("a budget raised whose end-date write then fails: the raise is ours", async () => {
    await stampSync(brand, acct, at(D, "09:00"));
    await DemoAdapter.injectFault(db(), "end", { type: "write_invalid", op: "setAdSetSchedule", times: 1, message: "Invalid end time" });
    await setNow(at(D, "11:00"));
    const r = await executeProposal(await propose("change_budget", { new_daily_budget_minor: "90000", new_end_time: "2026-12-20T15:59:59.000Z" }), ownerActor());
    expect(r.status).not.toBe("executed");
    expect(await journaled(SCALE)).toEqual([["setDailyBudget", "budget", "90000", "accepted"], ["setAdSetSchedule", "schedule", "2026-12-20T15:59:59.000Z", "refused"]]);
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(SCALE)).toEqual([["budget", "ours", "setDailyBudget"]]);
  });

  it("a write Meta refuses is not ours: a person's identical edit within the window is unmatched", async () => {
    await stampSync(brand, acct, at(D, "09:00"));
    await DemoAdapter.injectFault(db(), "no", { type: "write_invalid", op: "setDailyBudget", times: 1, message: "Budget too low" });
    await setNow(at(D, "11:00"));
    const r = await executeProposal(await propose("change_budget", { new_daily_budget_minor: "90000" }), ownerActor());
    expect(r.status).not.toBe("executed");
    expect(await journaled(SCALE)).toEqual([["setDailyBudget", "budget", "90000", "refused"]]);
    await setNow(at(D, "11:02"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "90000" });
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect(await matches(SCALE)).toEqual([["budget", "unmatched", null]]);
  });

  it("a cycle action claimed and then cancelled before any write leaves no journal row: a person's edit is unmatched", async () => {
    // the cutoff's claim and its cancel touch only our own tables (no adapter call): nothing is journaled
    const [plan] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status) values (${brand}, ${acct}, ${D}, 1, 'published') returning id`;
    await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, meta_id, proposed, dispatched_at, exec_status, skip_reason)
      values (${plan.id}, ${brand}, ${acct}, 'budget_increase', ${SCALE}, ${db().json({ dailyBudgetMinor: "120000" })}, ${at(D, "22:00")}, 'cancelled', 'Automation is stopped')`;
    await setNow(at(D, "22:01"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "120000" });
    await setNow(at(D, "23:00"));
    await syncActivity(brand, acct, at(D, "23:00"));
    expect(await journaled(SCALE)).toEqual([]);
    expect(await matches(SCALE)).toEqual([["budget", "unmatched", null]]);
  });

  it("a person's identical edit 1 minute before ours, read before our entry arrived, ends unmatched and ours ends ours (matched again)", async () => {
    await setNow(at(D, "13:59"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "120000" });
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "100000" }); // set back, so our write changes it again
    await setNow(at(D, "14:00"));
    await (await writer()).setDailyBudget("adset", SCALE, 120_000n);
    // Meta has not logged our own entry yet when the first read happens
    const ours = (await journal(acct)).filter((j) => j.application_id === "demo_app" && j.object_id === SCALE);
    await db()`delete from demo_meta_state where kind = 'activity' and data->>'application_id' = 'demo_app' and data->>'object_id' = ${SCALE}`;
    await setNow(at(D, "14:01"));
    await syncActivity(brand, acct, at(D, "14:01"));
    const first = await db()<{ match_state: string }[]>`select match_state from meta_activity where object_meta_id = ${SCALE} and kind = 'budget' and application_match = false and new_value = '120000' order by event_at limit 1`; // the set-back entry can share its second
    expect(first[0].match_state).toBe("ours"); // the only candidate so far
    await logEntry(acct, { eventType: ours[0].event_type, objectId: SCALE, at: new Date(ours[0].event_time), extra: JSON.parse(ours[0].extra_data!), appId: "demo_app" });
    await setNow(at(D, "14:30"));
    await syncActivity(brand, acct, at(D, "14:30"));
    const all = await db()<{ application_match: boolean; match_state: string; new_value: string }[]>`
      select application_match, match_state, new_value from meta_activity where object_meta_id = ${SCALE} and kind = 'budget' and new_value = '120000' order by event_at`;
    expect(all).toEqual([{ application_match: false, match_state: "unmatched", new_value: "120000" }, { application_match: true, match_state: "ours", new_value: "120000" }]);
  });

  it("one journal row matches the nearest of two candidate entries; a value that cannot be compared needs a single candidate", async () => {
    await journalRow(brand, acct, { objectId: SCALE, kind: "budget", value: "120000", sentAt: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:04"), extra: { new_value: "120000" } });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:01"), extra: { new_value: "120000" } });
    await journalRow(brand, acct, { objectId: SCALE, kind: "budget", value: "130000", sentAt: at(D, "11:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "11:01"), extra: { new_value: "PHP 1,300" } });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "11:02"), extra: { new_value: "PHP 1,300" } });
    await journalRow(brand, acct, { objectId: SCALE, kind: "budget", value: "140000", sentAt: at(D, "12:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "12:01"), extra: { new_value: "PHP 1,400" } });
    await setNow(at(D, "13:00"));
    await syncActivity(brand, acct, at(D, "13:00"));
    expect((await matches(SCALE)).map(([, st]) => st)).toEqual(["ours", "unmatched", "unmatched", "unmatched", "ours"]);
  });

  it("a journal row already used by an older entry is not used again", async () => {
    await journalRow(brand, acct, { objectId: SCALE, kind: "budget", value: "120000", sentAt: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:01"), extra: { new_value: "120000" } });
    await setNow(at(D, "10:02"));
    await syncActivity(brand, acct, at(D, "10:02"));
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:05"), extra: { new_value: "120000" } });
    await setNow(at(D2, "12:00")); // the first entry is now older than the 24 hours matched again
    await syncActivity(brand, acct, at(D2, "12:00"));
    expect((await matches(SCALE)).map(([, st]) => st)).toEqual(["ours", "unmatched"]);
  });
});

describe("the journal itself", () => {
  it("every method classified as a write has a journal kind, and nothing else does", () => {
    expect([...WRITE_METHODS].sort()).toEqual(Object.keys(WRITE_JOURNAL).sort());
    expect(WRITE_METHODS.length).toBe(11);
  });

  it("a write method with no journal kind is refused before it is sent", async () => {
    const w = await writer();
    const saved = WRITE_JOURNAL.setDailyBudget;
    delete WRITE_JOURNAL.setDailyBudget;
    try {
      await expect(w.setDailyBudget("adset", SCALE, 1n)).rejects.toBeInstanceOf(JournalUnavailable);
    } finally {
      WRITE_JOURNAL.setDailyBudget = saved;
    }
    expect((await db()<{ data: { daily_budget: string } }[]>`select data from demo_meta_state where meta_id = ${SCALE}`)[0].data.daily_budget).toBe("100000");
  });

  it("m-5: the log line of a write not sent, or a pause sent without its row, carries a fixed cause word and no raw text", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const causes = () => warn.mock.calls.filter(([m]) => /^journal: a (write is not sent|pause is sent) without its journal row$/.test(m)).map(([, f]) => f as Record<string, unknown>);
    const w = await writer();
    const saved = WRITE_JOURNAL.setDailyBudget;
    try {
      // a write method with no journal kind
      delete WRITE_JOURNAL.setDailyBudget;
      await expect(w.setDailyBudget("adset", SCALE, 1n)).rejects.toBeInstanceOf(JournalUnavailable);
      WRITE_JOURNAL.setDailyBudget = saved;
      // the database refuses the row (its own words never reach the log)
      journalSeam.beforeInsert = async () => { throw new Error("database unavailable: password authentication failed for user mab"); };
      await expect(w.setDailyBudget("adset", SCALE, 150_000n)).rejects.toBeInstanceOf(JournalUnavailable);
      await w.setStatus("adset", SCALE, "PAUSED"); // a pause is sent anyway
      journalSeam.beforeInsert = null;
      // an object neither the mirror nor the journal knows, and Meta cannot place either
      await expect(w.setDailyBudget("adset", "act57_nowhere_adset", 150_000n)).rejects.toBeInstanceOf(JournalUnavailable);
      expect(causes().map((f) => f.cause)).toEqual(["no-kind", "database", "database", "unplaced"]);
      for (const f of causes()) expect(Object.keys(f)).not.toContain("error");
      expect(JSON.stringify(causes())).not.toMatch(/password|mab|unavailable/);
    } finally {
      WRITE_JOURNAL.setDailyBudget = saved;
      journalSeam.beforeInsert = null;
      warn.mockRestore();
    }
  });

  it("a journal row survives a rolled-back caller transaction", async () => {
    await setNow(at(D, "10:00"));
    await expect(sys(async (tx) => {
      await tx`update meta_objects set name = 'rolled back' where meta_id = ${SCALE}`;
      await (await writer()).setStatus("adset", SCALE, "PAUSED");
      throw new Error("the caller fails after the write");
    })).rejects.toThrow("the caller fails");
    expect(await journaled(SCALE)).toEqual([["setStatus", "status", "PAUSED", "accepted"]]);
    const [j] = await db()<{ sent_at: Date }[]>`select sent_at from meta_write_journal where object_meta_id = ${SCALE}`;
    expect(Math.abs(j.sent_at.getTime() - at(D, "10:00").getTime())).toBeLessThan(60_000); // the application clock
  });

  it("a write whose journal row cannot be written is not sent", async () => {
    journalSeam.beforeInsert = async () => { throw new Error("database unavailable"); };
    // F15 (changed by ruling: the message was "Not sent to Meta: … (<the database's own error>)"): the fixed sentence only
    await expect((await writer()).setDailyBudget("adset", SCALE, 150_000n)).rejects.toThrow(new JournalUnavailable("setDailyBudget", false).message);
    await expect((await writer()).setDailyBudget("adset", SCALE, 150_000n)).rejects.not.toThrow(/database unavailable/);
    journalSeam.beforeInsert = null;
    expect((await db()<{ data: { daily_budget: string } }[]>`select data from demo_meta_state where meta_id = ${SCALE}`)[0].data.daily_budget).toBe("100000");
    expect((await journal(acct)).filter((j) => j.object_id === SCALE)).toEqual([]);
  });

  it("reads are never journaled, and the journal holds no names, bodies or error text", async () => {
    const w = await writer();
    await w.getObject("adset", SCALE);
    await w.listObjects(acct, "adset", null);
    expect(await db()`select 1 from meta_write_journal`).toEqual([]);
    await DemoAdapter.injectFault(db(), "no", { type: "write_invalid", op: "createCampaign", times: 1, message: "Secret reason" });
    await expect(w.createCampaign(acct, { name: "Ana's campaign", objective: "OUTCOME_SALES", specialAdCategories: [], dailyBudgetMinor: null, clientRef: "t57-x" })).rejects.toThrow();
    const all = JSON.stringify(await db()`select * from meta_write_journal`);
    expect(all).toContain("refused");
    expect(all).not.toMatch(/Ana|Secret|t57-x|OUTCOME_SALES/);
  });

  it("entries older than the journal's start are before_journal, and coverage says so", async () => {
    await journalStart(brand, acct, at(D, "12:00"));
    await setNow(at(D, "11:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "160000" });
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    expect(await matches(SCALE)).toEqual([["budget", "before_journal", null], ["budget", "unmatched", null]]);
    expect((await sys((tx) => unmatchedChanges(tx, brand, acct, at(D, "00:00")))).length).toBe(1);
    const reason = reasonBeforeJournal(at(D, "12:00"));
    expect(reason).toBe("Ads Pilot started recording its own changes on 2026-12-12; edits before that cannot be told apart.");
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "10:00"), at(D, "18:00")))).toEqual({ state: "not_available", reason });
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toEqual({ state: "complete" });
  });

  it("an account's journal starts at its first journaled write or its first read, whichever is first", async () => {
    await db()`delete from meta_journal_start`;
    await setNow(at(D, "10:00"));
    await (await writer()).setStatus("adset", SCALE, "PAUSED");
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    const [s1] = await db()<{ started_at: Date }[]>`select started_at from meta_journal_start where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
    expect(Math.abs(s1.started_at.getTime() - at(D, "10:00").getTime())).toBeLessThan(60_000);
  });
});

describe("when the journal cannot be written (fix round 3)", () => {
  const GHOST = "act57_ghost_adset";
  const twinStatus = async (id: string) => (await db()<{ data: { status: string } }[]>`select data from demo_meta_state where meta_id = ${id} and kind <> 'fault'`)[0].data.status;
  const missingTable = async () => { throw new Error('relation "meta_write_journal" does not exist'); };
  /** An ad set Meta has and neither the mirror nor the journal knows (created with a lost answer, found by its client reference). */
  const ghost = async (account: string, status: string) => {
    const [row] = await db()<{ data: Record<string, unknown> }[]>`select data from demo_meta_state where meta_id = ${SCALE} and kind = 'adset'`;
    const data = { ...row.data, id: GHOST, account, status };
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${account}, 'adset', ${GHOST}, ${db().json(data as never)})`;
  };
  const reads = async (id: string) => (await db()<{ n: number }[]>`select count(*)::int as n from meta_calls where method = 'GET' and path like ${`%${id}%`}`)[0].n;

  it("only setStatus(…, PAUSED) takes the fail-open path", () => {
    expect(onlyStopsSpend("setStatus", ["campaign", "x", "PAUSED"])).toBe(true);
    expect(onlyStopsSpend("setStatus", ["ad", "x", "PAUSED"])).toBe(true);
    expect(onlyStopsSpend("setStatus", ["adset", "x", "ACTIVE"])).toBe(false);
    expect(onlyStopsSpend("setStatus", ["adset", "x", "paused"])).toBe(false);
    for (const m of WRITE_METHODS.filter((w) => w !== "setStatus")) expect(onlyStopsSpend(m, ["adset", "x", "PAUSED"])).toBe(false);
  });

  it("a pause whose journal insert fails is sent, and journaled after the call when it can be", async () => {
    await setNow(at(D, "10:00"));
    let fails = 1;
    journalSeam.beforeInsert = async () => { if (fails-- > 0) throw new Error("connection pool exhausted"); };
    await (await writer()).setStatus("adset", SCALE, "PAUSED");
    expect(await twinStatus(SCALE)).toBe("PAUSED");
    expect(await journaled(SCALE)).toEqual([["setStatus", "status", "PAUSED", "accepted"]]);
  });

  it("a pause is sent when the journal table does not exist; any other write is refused with the cause named", async () => {
    journalSeam.beforeInsert = missingTable;
    const w = await writer();
    await w.setStatus("adset", SCALE, "PAUSED");
    expect(await twinStatus(SCALE)).toBe("PAUSED");
    const refused = w.setStatus("adset", SCALE, "ACTIVE");
    await expect(refused).rejects.toBeInstanceOf(JournalUnavailable);
    await expect(w.setStatus("adset", SCALE, "ACTIVE")).rejects.toThrow("the own-writes journal is not installed: apply migration 0017");
    await expect(w.setDailyBudget("adset", SCALE, 150_000n)).rejects.toThrow("the own-writes journal is not installed: apply migration 0017");
    expect(await twinStatus(SCALE)).toBe("PAUSED");
    expect((await db()<{ data: { daily_budget: string } }[]>`select data from demo_meta_state where meta_id = ${SCALE}`)[0].data.daily_budget).toBe("100000");
  });

  it("an activation whose journal insert fails is not sent", async () => {
    await (await writer()).setStatus("adset", SCALE, "PAUSED");
    journalSeam.beforeInsert = async () => { throw new Error("database unavailable"); };
    await expect((await writer()).setStatus("adset", SCALE, "ACTIVE")).rejects.toThrow(JOURNAL_NOT_SENT); // F15, by ruling
    expect(await twinStatus(SCALE)).toBe("PAUSED");
  });

  it("a pause of an object unknown to the mirror and the journal is sent", async () => {
    await ghost(acct, "ACTIVE");
    await (await writer()).setStatus("adset", GHOST, "PAUSED");
    expect(await twinStatus(GHOST)).toBe("PAUSED");
  });

  it("an activation of an object known only to Meta is placed by one read and journaled", async () => {
    await ghost(acct, "PAUSED");
    await (await writer()).setStatus("adset", GHOST, "ACTIVE");
    expect(await twinStatus(GHOST)).toBe("ACTIVE");
    expect(await reads(GHOST)).toBe(1);
    const [j] = await db()<{ brand_id: string; ad_account_meta_id: string; outcome: string }[]>`select brand_id, ad_account_meta_id, outcome from meta_write_journal where object_meta_id = ${GHOST}`;
    expect(j).toEqual({ brand_id: brand, ad_account_meta_id: acct, outcome: "accepted" });
  });

  it("a write on an object the one read cannot place is refused, not sent", async () => {
    await ghost("act57_not_granted", "PAUSED");
    await expect((await writer()).setStatus("adset", GHOST, "ACTIVE")).rejects.toThrow(JOURNAL_NOT_SENT); // F15, by ruling (was the cause in the message)
    expect(await twinStatus(GHOST)).toBe("PAUSED");
    expect(await reads(GHOST)).toBe(1);
  });

  it("the emergency pause with a failing journal still pauses every campaign and reports them paused", async () => {
    const OTHER_C = "act57_other_campaign";
    await demoAdset(brand, acct, owner, { adset: "act57_other_adset", campaign: OTHER_C, name: "Other (DEMO)", budget: 50_000n });
    journalSeam.beforeInsert = missingTable;
    const run = await sys((tx) => startEmergencyPause(tx, brand, owner.id));
    const out = await runEmergencyPause(run);
    expect(out.status).toBe("confirmed");
    expect(out.results.length).toBeGreaterThanOrEqual(2);
    expect(out.results.every((r) => r.confirmed)).toBe(true);
    expect(await twinStatus(SCALE_C)).toBe("PAUSED");
    expect(await twinStatus(OTHER_C)).toBe("PAUSED");
    const [er] = await db()<{ status: string }[]>`select status from emergency_runs where id = ${run}`;
    expect(er.status).toBe("confirmed");
  });

  it("a POST outside a journaled write call is refused before it leaves; the reads Meta takes over POST are allowed", async () => {
    const methods = ADAPTER_METHODS as Record<string, string>;
    methods.setDailyBudget = "read"; // a write method classified as a read by mistake
    try {
      await expect((await writer()).setDailyBudget("adset", SCALE, 150_000n)).rejects.toBeInstanceOf(UnjournaledWrite);
    } finally {
      methods.setDailyBudget = "write";
    }
    expect((await db()<{ data: { daily_budget: string } }[]>`select data from demo_meta_state where meta_id = ${SCALE}`)[0].data.daily_budget).toBe("100000");
    const client = new GraphClient({ accessToken: "t", baseUrl: "https://graph.facebook.com" });
    const p = (x: string) => new URL(client.url(x)).pathname;
    const idle = { depth: 0 };
    expect(() => checkPost(idle, "POST", p("act_123/insights"))).not.toThrow();
    expect(() => checkPost(idle, "POST", new URL("https://graph.facebook.com/").pathname)).not.toThrow(); // the batch of GETs
    expect(() => checkPost(idle, "GET", p("123"))).not.toThrow();
    expect(() => checkPost(idle, "POST", p("123"))).toThrow(UnjournaledWrite);
    expect(() => checkPost(idle, "POST", p("act_123/campaigns"))).toThrow(UnjournaledWrite);
    expect(() => checkPost(idle, "POST", p("act_123/insights/extra"))).toThrow(UnjournaledWrite);
    expect(() => checkPost({ depth: 1 }, "POST", p("act_123/campaigns"))).not.toThrow();
    expect(READ_POSTS.length).toBe(2);
  });
});

describe("matching runs once at a time and never flips an entry already acted on (fix round 3)", () => {
  it("storing and matching takes the account's advisory lock", async () => {
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:01"), extra: { new_value: "120000" } });
    await setNow(at(D, "10:02"));
    const held = await db().reserve();
    try {
      await held`select pg_advisory_lock(${ACTIVITY_LOCK}, hashtext(${`${brand}:${acct}`}))`;
      let done = false;
      const run = syncActivity(brand, acct, at(D, "10:02")).then(() => { done = true; });
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false);
      await held`select pg_advisory_unlock(${ACTIVITY_LOCK}, hashtext(${`${brand}:${acct}`}))`;
      await run;
      expect(done).toBe(true);
    } finally {
      held.release();
    }
    expect(await count()).toBe(1);
  });

  it("two concurrent reads match one journal row to one entry", async () => {
    await journalRow(brand, acct, { objectId: SCALE, kind: "budget", value: "120000", sentAt: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:01"), extra: { new_value: "120000" } });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:03"), extra: { new_value: "120000" } });
    await setNow(at(D, "10:05"));
    await Promise.all([syncActivity(brand, acct, at(D, "10:05")), syncActivity(brand, acct, at(D, "10:05"))]);
    expect((await matches(SCALE)).map(([, st]) => st)).toEqual(["ours", "unmatched"]);
  });

  it("an entry a later task already acted on is not matched again", async () => {
    await journalRow(brand, acct, { objectId: SCALE, kind: "budget", value: "120000", sentAt: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:05"), extra: { new_value: "120000" } });
    await setNow(at(D, "10:06"));
    await syncActivity(brand, acct, at(D, "10:06"));
    expect((await matches(SCALE)).map(([, st]) => st)).toEqual(["ours"]);
    await db()`update meta_activity set applied_at = ${at(D, "10:30")} where object_meta_id = ${SCALE}`;
    // a nearer entry arrives late: without the rule the journal row would move to it and the acted-on entry would flip
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:01"), extra: { new_value: "120000" } });
    await setNow(at(D, "11:00"));
    await syncActivity(brand, acct, at(D, "11:00"));
    const got = await db()<{ event_at: Date; match_state: string }[]>`select event_at, match_state from meta_activity where object_meta_id = ${SCALE} order by event_at`;
    expect(got.map((g) => g.match_state)).toEqual(["unmatched", "ours"]);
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

describe("unknown objects that stay unknown", () => {
  it("are deleted after 30 days", async () => {
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: "act57_never_known", at: at(D, "13:00") });
    await setNow(at(D, "13:30"));
    expect(await syncActivity(brand, acct, at(D, "13:30"))).toMatchObject({ unknown: 1 });
    await setNow(at("2027-01-10", "13:00"));
    await syncActivity(brand, acct, at("2027-01-10", "13:00"));
    expect(await count()).toBe(1);
    await setNow(at("2027-01-12", "13:00"));
    await syncActivity(brand, acct, at("2027-01-12", "13:00"));
    expect(await count()).toBe(0);
  });
});

describe("brand isolation", () => {
  it("another brand under the app role cannot read or change the rows", async () => {
    await setNow(at(D, "13:00"));
    await DemoAdapter.humanEdit(db(), SCALE, { daily_budget: "150000" });
    await (await writer()).setStatus("adset", SCALE, "PAUSED");
    await setNow(at(D, "18:00"));
    await syncActivity(brand, acct, at(D, "18:00"));
    expect(await count()).toBe(2);
    const [other] = await db()<{ id: string }[]>`select id from brands where id <> ${brand} limit 1`;
    const seen = await withBrandScope([other.id], async (tx) => ({
      entries: (await tx`select id from meta_activity`).length,
      state: (await tx`select 1 from meta_activity_state`).length + (await tx`select 1 from meta_write_journal`).length + (await tx`select 1 from meta_journal_start`).length,
      changed: (await tx`update meta_activity set match_state = 'ours' returning id`).length,
      state2: await activityState(tx, brand, acct),
      unmatched: await unmatchedChanges(tx, brand, acct, at(D, "00:00")),
    }));
    expect(seen).toEqual({ entries: 0, state: 0, changed: 0, state2: { capability: "on", reason: null, coveredUntil: null }, unmatched: [] });
    const mine = await withBrandScope([brand], async (tx) => (await tx`select id from meta_activity`).length + (await tx`select id from meta_write_journal`).length);
    expect(mine).toBe(3);
  });
});

describe("migration 0017", () => {
  it("the four tables are isolated by brand, and proposals gain no column", async () => {
    const tables = ["meta_activity", "meta_activity_state", "meta_journal_start", "meta_write_journal"];
    expect(await db()`select 1 from information_schema.columns where table_name = 'proposals' and column_name = 'dispatched_at'`).toEqual([]);
    const pol = await db()`select tablename from pg_policies where policyname = 'brand_isolation' and tablename = any(${tables}) order by tablename`;
    expect(pol.map((p) => p.tablename)).toEqual(tables);
    const rls = await db()`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname = any(${tables}) order by relname`;
    expect(rls.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
  });

  it("indexes the journal's lookups by object and the mirror's lookup by object id", async () => {
    const idx = await db()<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef from pg_indexes where indexname in ('meta_write_journal_object_only', 'meta_objects_meta_id') order by indexname`;
    expect(idx.map((i) => i.indexname)).toEqual(["meta_objects_meta_id", "meta_write_journal_object_only"]);
    expect(idx[1].indexdef).toMatch(/\(object_meta_id, sent_at\)/);
    expect(await readFile(path.join(MIGRATIONS, "0017_account_activity.sql"), "utf8")).toMatch(/Retention: .*pruning them is not done in this part/);
  });

  it("0017 refuses to roll back over entries that already held something", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0017_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    await db()`insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, match_state, applied_at, first_seen_at)
      values (${brand}, ${acct}, 'k', ${at(D, "10:00")}, 'update_ad_set_budget', 'budget', 'unmatched', ${at(D, "12:00")}, ${at(D, "12:00")})`;
    await expect(db().begin((tx) => tx.unsafe(down))).rejects.toThrow("Edits outside Ads Pilot already held increases; this rollback would lose that history. Keep migration 0017.");
    expect(await count()).toBe(1);
  });

  it("0017 refuses to roll back over increase records that say how their edits were checked", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0017_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const inc = await proposalRow({ action: "change_budget", target: SCALE, params: { new_daily_budget_minor: "120000" }, executedAt: at(D, "10:00") });
    await db()`insert into increase_records (brand_id, ad_account_meta_id, budget_owner_meta_id, proposal_id, kind, previous_budget_minor, new_budget_minor, currency, effective_at,
        account_timezone, review_from, review_to, review_due_at, horizon_ends_at, edits_checked)
      values (${brand}, ${acct}, ${SCALE}, ${inc}, 'increase', 100000, 120000, 'PHP', ${at(D, "10:00")}, 'Asia/Manila', ${D2}, '2026-12-15', ${at("2026-12-16", "09:00")}, ${at("2026-12-20", "09:00")}, 'activity')`;
    await expect(db().begin((tx) => tx.unsafe(down))).rejects.toThrow("Increase records say how their edits were checked; this rollback would lose that history. Keep migration 0017.");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from increase_records where edits_checked = 'activity'`)[0].n).toBe(1);
    await db()`update increase_records set edits_checked = null where proposal_id = ${inc}`;
  });

  it("0017 rolls back cleanly and can be applied again", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0017_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const up = await readFile(path.join(MIGRATIONS, "0017_account_activity.sql"), "utf8");
    const present = async () => (await db()<{ n: number }[]>`
      select ((select count(*) from pg_class where relname in ('meta_activity', 'meta_activity_state', 'meta_write_journal', 'meta_journal_start') and relkind = 'r')
        + (select count(*) from information_schema.columns where table_name = 'increase_records' and column_name = 'edits_checked'))::int as n`)[0].n;
    expect(await present()).toBe(5);
    await db().begin((tx) => tx.unsafe(down));
    expect(await present()).toBe(0);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from schema_migrations where name = '0017_account_activity.sql'`)[0].n).toBe(0);
    await db().begin(async (tx) => {
      await tx.unsafe(up);
      await tx`insert into schema_migrations (name) values ('0017_account_activity.sql')`;
    });
    expect(await present()).toBe(5);
    await db().unsafe(up); // idempotent
    expect(await present()).toBe(5);
  });
});
