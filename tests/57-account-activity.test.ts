import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { at, countingFactory, cycleBrand, demoAdset, setNow } from "./cycle-helpers";
import { journal, logEntry } from "./activity-helpers";
import { ACTIVITY_FIELDS, activityPath, GraphAdapter } from "@/meta/graph-adapter";
import { MetaApiError, PagingFault } from "@/meta/errors";
import { cutoffSyncFactory, SyncWriteRefused } from "@/cycle/freshness";
import { syncStructure } from "@/domain/sync";
import { adapterForConnection } from "@/meta";
import type { AdapterFactory } from "@/domain/executor";
import type { AccountActivity, MetaAdapter, Page } from "@/meta/types";
import {
  activityState, coverage, entryKey, EVENT_KINDS, kindOf, LOG_ON, logOff, parseExtra, REASON_PERMISSION, REASON_UNSUPPORTED, syncActivity, unmatchedChanges,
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
const count = async () => (await db()<{ n: number }[]>`select count(*)::int as n from meta_activity`)[0].n;

async function executedProposal(o: { target: string; newBudget: string; executedAt: Date }): Promise<string> {
  const [p] = await db()<{ id: string }[]>`
    insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at)
    values (${brand}, 'change_budget', 'adset', ${o.target}, ${db().json({ new_daily_budget_minor: o.newBudget })}, 'Raise the winner', 'test', 'test', 'h', ${`t57:${o.target}:${o.executedAt.toISOString()}`}, 'executed', ${o.executedAt})
    returning id`;
  return p.id;
}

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

  it("objects our own launch created are ours for 30 minutes after Meta's created time", async () => {
    await db()`insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days, campaign_meta_id, adset_meta_id, state, idempotency_key, created_by)
      select ${brand}, id, ${acct}, 'PHP', 'drive', 'v', 'h', 'test', 30000, 120000, 5, ${SCALE_C}, ${SCALE}, 'testing', 't57-launch', 'test' from offers where brand_id = ${brand} limit 1`;
    await logEntry(acct, { eventType: "create_ad_set", objectId: SCALE, at: at(D, "10:00") });
    await logEntry(acct, { eventType: "update_ad_set_run_status", objectId: SCALE, at: at(D, "10:20") });
    await logEntry(acct, { eventType: "update_ad_set_budget", objectId: SCALE, at: at(D, "10:45"), extra: { new_value: "1" } });
    await setNow(at(D, "12:00"));
    await syncActivity(brand, acct, at(D, "12:00"));
    expect((await rows(SCALE)).map((r) => [r.kind, r.match_state])).toEqual([["created", "ours"], ["status", "ours"], ["budget", "unmatched"]]);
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
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "19:00")))).toEqual({ state: "incomplete", missingDates: ["2026-12-12"] });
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
    expect((await sys((tx) => activityState(tx, brand, acct))).reason).toBe(REASON_UNSUPPORTED);
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:10")))).toEqual({ state: "not_available", reason: REASON_UNSUPPORTED });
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

  it("an account never read is not available, never complete", async () => {
    expect(await sys((tx) => coverage(tx, brand, acct, at(D, "12:00"), at(D, "18:00")))).toMatchObject({ state: "not_available" });
    expect(await sys((tx) => activityState(tx, brand, acct))).toEqual({ capability: "on", reason: null, coveredUntil: null });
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

  it("0017 rolls back cleanly and can be applied again", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0017_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const up = await readFile(path.join(MIGRATIONS, "0017_account_activity.sql"), "utf8");
    const present = async () => (await db()<{ n: number }[]>`
      select ((select count(*) from pg_class where relname in ('meta_activity', 'meta_activity_state') and relkind = 'r')
        + (select count(*) from information_schema.columns where table_name = 'increase_records' and column_name = 'edits_checked'))::int as n`)[0].n;
    expect(await present()).toBe(3);
    await db().begin((tx) => tx.unsafe(down));
    expect(await present()).toBe(0);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from schema_migrations where name = '0017_account_activity.sql'`)[0].n).toBe(0);
    await db().begin(async (tx) => {
      await tx.unsafe(up);
      await tx`insert into schema_migrations (name) values ('0017_account_activity.sql')`;
    });
    expect(await present()).toBe(3);
    await db().unsafe(up); // idempotent
    expect(await present()).toBe(3);
  });
});
