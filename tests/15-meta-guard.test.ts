import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { budgetFor, CALL_BUDGETS, checkBudget, ERROR_BRAKE, recordCall, safePath, usageFor } from "@/meta/guard";
import { LaneDeferred, laneForAccount, laneForConnection, minHeadroom } from "@/meta/lanes";
import { REFRESH_COOLDOWN_MS, refreshState, requestRefresh } from "@/domain/refresh";
import { DISCOVERY_COOLDOWN_MS, HISTORY_CHUNK_DAYS, HISTORY_DAYS, historyFrom, startDiscovery } from "@/domain/sync";
import { customRangeProblem, parseRange, presetLabel, QUICK, shortRange, spanDays } from "@/ui/range";
import { sortCampaigns, type CampaignRow } from "@/ui/campaign-data";

let ids: DemoIds;
beforeAll(async () => {
  ids = await freshDemo();
});

const ACCT = "act_demo_ph";
const lane = laneForAccount(ACCT);

async function fill(n: number, opts: { lane?: string; errorClass?: string | null; at?: Date } = {}) {
  await db()`insert into meta_calls (lane, connection_id, at, method, path, http_status, error_class)
    select ${opts.lane ?? lane}, ${ids.connectionId}, ${opts.at ?? new Date()}, 'GET', '/v21.0/act_demo_ph/insights', 200, ${opts.errorClass ?? null}
    from generate_series(1, ${n})`;
}

describe("Meta call budget", () => {
  beforeEach(async () => {
    await db()`delete from meta_calls`;
    await db()`delete from lane_state`;
  });

  it("never stores a query string or token in the call log", async () => {
    expect(safePath("/v21.0/act_1/insights?access_token=SECRET&appsecret_proof=x")).toBe("/v21.0/act_1/insights");
    await recordCall(db(), { lane, connectionId: ids.connectionId, method: "GET", path: "/v21.0/me?access_token=SECRET", httpStatus: 200 });
    const rows = await db()<{ path: string }[]>`select path from meta_calls`;
    expect(rows.map((r) => r.path)).toEqual(["/v21.0/me"]);
    // and the table itself refuses one, as a second line of defence
    await expect(db()`insert into meta_calls (lane, method, path) values (${lane}, 'GET', '/x?access_token=1')`).rejects.toThrow();
  });

  it("uses the strict development numbers unless Meta reports the standard tier", () => {
    expect(budgetFor(null)).toEqual(CALL_BUDGETS.development_access);
    expect(budgetFor("development_access")).toEqual(CALL_BUDGETS.development_access);
    expect(budgetFor("standard_access")).toEqual(CALL_BUDGETS.standard_access);
    expect(minHeadroom("read", "development_access")).toBeGreaterThan(minHeadroom("read", "standard_access"));
    expect(minHeadroom("critical", "development_access")).toBe(2);
  });

  it("makes reads and writes wait once an ad account's hourly budget is used, but never a pause", async () => {
    const cap = CALL_BUDGETS.development_access.account;
    await fill(cap - 1);
    await expect(checkBudget(db(), lane, ids.connectionId, "read")).resolves.toBeUndefined();
    await fill(1);
    const err = await checkBudget(db(), lane, ids.connectionId, "read").catch((e) => e);
    expect(err).toBeInstanceOf(LaneDeferred);
    expect((err as LaneDeferred).reason).toMatch(/hourly call budget for this ad account/);
    expect((err as LaneDeferred).untilMs).toBeGreaterThan(Date.now() + 59 * 60_000 - 5_000);
    await expect(checkBudget(db(), lane, ids.connectionId, "write")).rejects.toBeInstanceOf(LaneDeferred);
    await expect(checkBudget(db(), lane, ids.connectionId, "critical")).resolves.toBeUndefined();
    // another ad account is not affected by this one's budget
    await expect(checkBudget(db(), laneForAccount("act_demo_client"), ids.connectionId, "read")).resolves.toBeUndefined();
  });

  it("only counts the last hour", async () => {
    await fill(CALL_BUDGETS.development_access.account, { at: new Date(Date.now() - 61 * 60_000) });
    await expect(checkBudget(db(), lane, ids.connectionId, "read")).resolves.toBeUndefined();
  });

  it("caps the whole connection, across its ad accounts", async () => {
    await fill(CALL_BUDGETS.development_access.connection, { lane: laneForConnection(ids.connectionId) });
    const err = await checkBudget(db(), laneForAccount("act_demo_client"), ids.connectionId, "read").catch((e) => e);
    expect(err).toBeInstanceOf(LaneDeferred);
    expect((err as LaneDeferred).reason).toMatch(/Meta connection/);
  });

  it("stops asking an ad account whose calls Meta keeps refusing", async () => {
    await fill(ERROR_BRAKE.refusals - 1, { errorClass: "permission" });
    await expect(checkBudget(db(), lane, ids.connectionId, "read")).resolves.toBeUndefined();
    await fill(1, { errorClass: "invalid" });
    const err = await checkBudget(db(), lane, ids.connectionId, "read").catch((e) => e);
    expect(err).toBeInstanceOf(LaneDeferred);
    expect((err as LaneDeferred).reason).toMatch(/refused/);
    expect((err as LaneDeferred).untilMs).toBeGreaterThan(Date.now() + 29 * 60_000);
  });

  it("logs every demo call through the same hooks, and reports usage for Connections", async () => {
    const { syncStructure } = await import("@/domain/sync");
    await syncStructure(ids.brands.masterclass, ACCT);
    const u = await usageFor(db(), ids.connectionId);
    expect(u.lastHour).toBeGreaterThan(0);
    expect(u.budget).toEqual(CALL_BUDGETS.development_access);
    const [row] = await db()<{ lane: string; method: string }[]>`select lane, method from meta_calls order by id limit 1`;
    expect(row.lane).toBe(lane);
  });
});

describe("asset scans", () => {
  beforeEach(async () => {
    await db()`delete from jobs where kind = 'discover_assets'`;
  });

  it("runs one scan at a time and at most one per 10 minutes, unless permissions changed", async () => {
    const now = new Date();
    await sys(async (tx) => {
      const [t] = await tx<{ tenant_id: string }[]>`select tenant_id from meta_connections where id = ${ids.connectionId}`;
      expect(await startDiscovery(tx, ids.connectionId, t.tenant_id, { now })).toBe("started");
      expect(await startDiscovery(tx, ids.connectionId, t.tenant_id, { now })).toBe("running");
      await tx`update jobs set status = 'succeeded' where kind = 'discover_assets'`;
      expect(await startDiscovery(tx, ids.connectionId, t.tenant_id, { now: new Date(now.getTime() + 60_000) })).toBe("recent");
      expect(await startDiscovery(tx, ids.connectionId, t.tenant_id, { now: new Date(now.getTime() + 60_000), permissionsChanged: true })).toBe("started");
      await tx`update jobs set status = 'succeeded' where kind = 'discover_assets'`;
      expect(await startDiscovery(tx, ids.connectionId, t.tenant_id, { now: new Date(now.getTime() + DISCOVERY_COOLDOWN_MS + 120_000) })).toBe("started");
    });
  });

  it("skips Instagram and lead-form lookups the connection has no permission for", async () => {
    const { discoverPage } = await import("@/domain/sync");
    await db()`update meta_connections set scopes = ${["ads_read", "business_management", "pages_show_list", "pages_read_engagement"]} where id = ${ids.connectionId}`;
    try {
      const all = async (run: string) => { let cursor: string | null = null; do { cursor = (await discoverPage(ids.connectionId, "page", cursor, null, undefined, run)).next; } while (cursor); };
      await all("run-no-perm");
      const follow = await db()<{ kind: string }[]>`select payload->>'kind' as kind from jobs where kind = 'discover_assets' and payload->>'run' = 'run-no-perm'`;
      expect(follow.map((f) => f.kind)).not.toContain("ig_account");
      expect(follow.map((f) => f.kind)).not.toContain("lead_form");
      await db()`update meta_connections set scopes = ${["ads_read", "business_management", "pages_show_list", "pages_read_engagement", "instagram_basic", "pages_manage_ads"]} where id = ${ids.connectionId}`;
      await all("run-perm");
      const kinds = (await db()<{ kind: string }[]>`select payload->>'kind' as kind from jobs where kind = 'discover_assets' and payload->>'run' = 'run-perm'`).map((f) => f.kind);
      expect(kinds).toContain("ig_account");
      expect(kinds).toContain("lead_form");
    } finally {
      await db()`update meta_connections set scopes = ${["ads_read", "ads_management", "business_management", "pages_show_list", "pages_read_engagement", "instagram_basic", "pages_manage_ads"]} where id = ${ids.connectionId}`;
    }
  });
});

describe("Refresh now", () => {
  beforeEach(async () => {
    await db()`delete from jobs where kind in ('sync_insights','sync_structure','verify_grant')`;
    await db()`delete from lane_state`;
  });

  it("queues a download once, refuses while it runs, then waits out the 15-minute cooldown", async () => {
    const brand = ids.brands.masterclass;
    const now = new Date();
    const r1 = await sys((tx) => requestRefresh(tx, brand, [ACCT], "user-1", now));
    expect(r1.started).toEqual([ACCT]);
    const jobs = await db()<{ kind: string; reason: string }[]>`select kind, payload->>'reason' as reason from jobs where kind like 'sync_%' order by kind`;
    expect(jobs).toEqual([{ kind: "sync_insights", reason: "manual" }, { kind: "sync_structure", reason: "manual" }]);
    expect((await sys((tx) => refreshState(tx, [ACCT], now))).running).toBe(true);

    const r2 = await sys((tx) => requestRefresh(tx, brand, [ACCT], "user-2", now));
    expect(r2.busy).toEqual([ACCT]);

    await db()`update jobs set status = 'succeeded' where kind like 'sync_%'`;
    const later = new Date(now.getTime() + 5 * 60_000);
    const r3 = await sys((tx) => requestRefresh(tx, brand, [ACCT], "user-1", later));
    expect(r3.cooling[0].account).toBe(ACCT);
    expect(r3.cooling[0].availableAt.getTime()).toBeGreaterThan(later.getTime());
    const st = await sys((tx) => refreshState(tx, [ACCT], later));
    expect(st.running).toBe(false);
    expect(st.availableAt).not.toBeNull();

    const after = new Date(now.getTime() + REFRESH_COOLDOWN_MS + 60_000);
    expect((await sys((tx) => requestRefresh(tx, brand, [ACCT], "user-1", after))).started).toEqual([ACCT]);
  });

  it("waits while Meta has paused calls for the account", async () => {
    await db()`insert into lane_state (lane, suspended_until, suspend_reason) values (${lane}, now() + interval '20 minutes', 'throttled')`;
    const r = await sys((tx) => requestRefresh(tx, ids.brands.masterclass, [ACCT], "user-1"));
    expect(r.started).toEqual([]);
    expect(r.paused[0].account).toBe(ACCT);
  });

  it("only refreshes ad accounts that belong to the brand", async () => {
    await expect(sys((tx) => requestRefresh(tx, ids.brands.masterclass, ["act_demo_client"], "user-1"))).rejects.toThrow(/belong/);
    await expect(sys((tx) => requestRefresh(tx, ids.brands.masterclass, [], "user-1"))).rejects.toThrow(/no ad account/);
  });
});

describe("date ranges", () => {
  const today = "2026-12-11";
  it("reads 1, 3, 7, 14, 30, 90 and Max (400) days and valid custom ranges only", () => {
    expect(parseRange("1", today)).toEqual({ kind: "preset", days: 1 });
    expect(parseRange("30", today)).toEqual({ kind: "preset", days: 30 });
    expect(parseRange("3", today)).toEqual({ kind: "preset", days: 3 });
    expect(parseRange("400", today)).toEqual({ kind: "preset", days: 400 });
    expect(parseRange("5", today)).toBeNull();
    expect(parseRange("2026-12-01_2026-12-10", today)).toEqual({ kind: "custom", since: "2026-12-01", until: "2026-12-10" });
    expect(parseRange("2026-12-10_2026-12-01", today)).toBeNull();
    expect(parseRange("2026-12-01_2026-12-12", today)).toBeNull();
    expect(parseRange("2026-02-30_2026-03-01", today)).toBeNull();
    expect(parseRange("2026-01-01_2026-12-11", today)).toBeNull(); // more than 92 days
    expect(parseRange("x_y", today)).toBeNull();
  });
  it("explains a refused range in plain words", () => {
    expect(customRangeProblem("2026-12-05", "2026-12-01", today)).toMatch(/after the end/);
    expect(customRangeProblem("2026-12-05", "2026-12-20", today)).toMatch(/future/);
    expect(customRangeProblem("2026-12-05", "2026-12-05", today)).toBeNull();
  });
  it("labels one day without a dash", () => {
    expect(shortRange("2026-12-11", "2026-12-11")).toBe("Dec 11");
    expect(spanDays("2026-12-01", "2026-12-10")).toBe(10);
  });
});

describe("campaign sorting", () => {
  const row = (meta_id: string, spend: number | null, purchases: number, status = "ACTIVE", effective = status): CampaignRow => ({
    meta_id, ad_account_meta_id: ACCT, name: meta_id, status, effective_status: effective, objective: "OUTCOME_SALES", daily_budget_minor: null,
    lifetime_budget_minor: null, is_budget_owner: true, management: "monitor", pause_reason: null, currency: "PHP", adset_daily_budget_minor: null,
    spend: spend === null ? null : BigInt(spend), impressions: null, clicks: null, purchases: BigInt(purchases), leads: null, registrations: null, revenue: null,
    days: spend === null ? 0 : 7, reviews: 0,
  });
  const rows = [row("a", 1000, 1), row("b", 5000, 10, "PAUSED"), row("c", 3000, 1), row("d", null, 0), row("e", 2000, 0, "ACTIVE", "DISAPPROVED")];
  const ids = (r: CampaignRow[]) => r.map((x) => x.meta_id);

  it("sorts by spend, results, cost per result and status, rows without data last", () => {
    expect(ids(sortCampaigns(rows, "spend", "desc", "ecommerce"))).toEqual(["b", "c", "e", "a", "d"]);
    expect(ids(sortCampaigns(rows, "spend", "asc", "ecommerce"))).toEqual(["a", "e", "c", "b", "d"]);
    expect(ids(sortCampaigns(rows, "results", "desc", "ecommerce"))).toEqual(["b", "c", "a", "e", "d"]);
    // cost per result: b 500, a 1000, c 3000; e has no result and d no data, so they go last
    expect(ids(sortCampaigns(rows, "cpr", "asc", "ecommerce"))).toEqual(["b", "a", "c", "e", "d"]);
    expect(ids(sortCampaigns(rows, "cpr", "desc", "ecommerce"))).toEqual(["c", "a", "b", "e", "d"]);
    expect(ids(sortCampaigns(rows, "status", "asc", "ecommerce"))).toEqual(["c", "a", "d", "e", "b"]);
  });
});

describe("quick ranges and older history", () => {
  const today = "2026-12-11";
  it("offers 1D, 3D, 7D and Max, and still reads old 14, 30 and 90-day links", () => {
    expect(QUICK.map((q) => q.label)).toEqual(["1D", "3D", "7D", "Max"]);
    expect(presetLabel(400)).toBe("Max");
    expect(shortRange("2025-11-16", "2026-12-20")).toBe("Nov 16, 2025 – Dec 20, 2026");
    expect(shortRange("2026-12-05", "2026-12-11")).toBe("Dec 5 – Dec 11");
    expect(parseRange("90", today)).toEqual({ kind: "preset", days: 90 });
    expect(parseRange("14", today)).toEqual({ kind: "preset", days: 14 });
    expect(presetLabel(1)).toBe("Today");
    expect(presetLabel(90)).toBe("Last 90 days");
  });

  it("reads older days through the low-priority history job, 30 days per job, until six months are complete", async () => {
    const { syncInsights } = await import("@/domain/sync");
    const { accountLocalDate } = await import("@/domain/executor");
    const { appNow } = await import("@/lib/clock");
    const brand = ids.brands.masterclass;
    await db()`delete from sync_state where ad_account_meta_id = ${ACCT} and kind in ('insights', 'insights_history')`;
    await db()`delete from insights_coverage where ad_account_meta_id = ${ACCT}`;
    await db()`delete from jobs where kind = 'insights_history'`;
    await db()`delete from lane_state`;
    await db()`delete from meta_calls`;
    await syncInsights(brand, ACCT);
    // the first run reads the recent month only, and leaves everything older to one queued history job
    const first = await sys((tx) => historyFrom(tx, brand, [ACCT]));
    expect(first).not.toBeNull();
    const queued = await db()<{ priority: number }[]>`select priority from jobs where kind = 'insights_history' and status = 'queued'`;
    expect(queued.map((q) => q.priority)).toEqual([95]);
    await syncInsights(brand, ACCT); // a second refresh queues no second history job
    expect((await db()`select 1 from jobs where kind = 'insights_history' and status = 'queued'`).length).toBe(1);
    await drain(undefined, 1, ["insights_history"]);
    const second = await sys((tx) => historyFrom(tx, brand, [ACCT]));
    expect(second! < first!).toBe(true);
    expect(spanDays(second!, first!) - 1).toBe(HISTORY_CHUNK_DAYS);
    await db()`delete from meta_calls`;
    await drain(undefined, 20, ["insights_history"]);
    const today = accountLocalDate("Asia/Manila", await sys((tx) => appNow(tx)));
    const last = await sys((tx) => historyFrom(tx, brand, [ACCT]));
    expect(spanDays(last!, today)).toBe(HISTORY_DAYS);
    expect((await db()`select 1 from jobs where kind = 'insights_history' and status in ('queued', 'running')`).length).toBe(0);
    // complete history is never read again: another refresh queues nothing and the job has nothing to ask Meta for
    await db()`delete from meta_calls`;
    await syncInsights(brand, ACCT);
    expect((await db()`select 1 from jobs where kind = 'insights_history' and status = 'queued'`).length).toBe(0);
    expect(await sys((tx) => historyFrom(tx, brand, [ACCT, "act_never_synced"]))).toBeNull();
  });
});

describe("choosing ad accounts with checkboxes", () => {
  const accts = [{ metaId: "act_1" }, { metaId: "act_2" }, { metaId: "act_3" }];
  it("keeps only this brand's accounts and falls back to all", async () => {
    const { chosenAccounts, chosenValue } = await import("@/ui/chosen-accounts");
    expect(chosenAccounts(accts, "act_2").map((a) => a.metaId)).toEqual(["act_2"]);
    expect(chosenAccounts(accts, "act_3,act_1").map((a) => a.metaId)).toEqual(["act_1", "act_3"]);
    expect(chosenAccounts(accts, "act_1,act_other").map((a) => a.metaId)).toEqual(["act_1"]);
    expect(chosenAccounts(accts, "act_other")).toHaveLength(3);
    expect(chosenAccounts(accts, "")).toHaveLength(3);
    expect(chosenAccounts(accts, null)).toHaveLength(3);
    expect(chosenValue(["act_1", "act_2", "act_3"], ["act_3", "act_1"])).toBe("act_1,act_3");
    expect(chosenValue(["act_1", "act_2", "act_3"], ["act_1", "act_2", "act_3"])).toBe("");
  });
});
