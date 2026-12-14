import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { laneHooks } from "@/meta";
import { GraphAdapter } from "@/meta/graph-adapter";
import { MetaApiError, PagingFault, ReportStillRunning } from "@/meta/errors";
import { addDays, dailyReport, datesBetween, missingDates } from "@/domain/coverage";
import { fetchDaily } from "@/domain/insights-fetch";

/**
 * Meta sync brief, step 3: fewer calls to Meta for the same data. The real Graph adapter against a fake Graph server
 * (an injected fetch); no request leaves the machine and no real time is waited.
 */
interface Req { method: string; path: string; q: URLSearchParams; body: URLSearchParams | null }
type Answer = unknown | Response;

function graph(handler: (r: Req) => Answer | Promise<Answer>, hooks?: ConstructorParameters<typeof GraphAdapter>[1], sleep?: (ms: number) => Promise<void>) {
  const seen: Req[] = [];
  const waits: number[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const r: Req = { method: init?.method ?? "GET", path: u.pathname.replace(/^\/v[\d.]+\//, ""), q: u.searchParams, body: init?.body ? new URLSearchParams(String(init.body)) : null };
    seen.push(r);
    const out = await handler(r);
    return out instanceof Response ? out : new Response(JSON.stringify(out));
  }) as typeof fetch;
  const adapter = new GraphAdapter("TOKEN", hooks, fetchImpl, sleep ?? (async (ms) => { waits.push(ms); }));
  return { adapter, seen, waits };
}

const row = (level: string, id: string, date: string, extra: Record<string, unknown> = {}) => ({
  [`${level}_id`]: id, date_start: date, date_stop: date, spend: "10.00", impressions: "100", account_currency: "PHP",
  actions: [{ action_type: "purchase", value: "2" }], action_values: [{ action_type: "purchase", value: "500.00" }], ...extra,
});
const sizeError = () => new Response(JSON.stringify({ error: { code: 1, message: "Please reduce the amount of data you're asking for, then retry your request" } }), { status: 500 });

const ACCT = "act_demo_ph";
let ids: DemoIds;
let brand: string;
beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
});
beforeEach(async () => {
  await db()`delete from meta_calls`;
  await db()`delete from lane_state`;
  await db()`delete from insights_coverage`;
  await db()`delete from insights_report_runs`;
  await db()`delete from insights_report_stats`;
});

describe("daily results: a plain GET for a small result, a report for a large one", () => {
  it("reads a small result with one GET: no report, no wait", async () => {
    const g = graph(() => ({ data: [row("campaign", "c1", "2026-12-01")] }));
    const out = await g.adapter.getInsightsDaily("act_1", "campaign", "2026-12-01", "2026-12-07", { expectedRows: 40 });
    expect(g.seen.map((r) => `${r.method} ${r.path}`)).toEqual(["GET act_1/insights"]);
    expect(g.waits).toEqual([]);
    const q = g.seen[0].q;
    expect({ level: q.get("level"), inc: q.get("time_increment"), basis: q.get("action_report_time"), attr: q.get("use_unified_attribution_setting"), range: q.get("time_range") })
      .toEqual({ level: "campaign", inc: "1", basis: "impression", attr: "true", range: JSON.stringify({ since: "2026-12-01", until: "2026-12-07" }) });
    expect(out.map((r) => [r.objectMetaId, r.date, r.spendMinor, r.actions.purchase])).toEqual([["c1", "2026-12-01", 1000n, 2]]);
  });

  it("submits a report when the size is unknown, and files every poll and page under the ad account's own lane", async () => {
    const g = graph((r) => {
      if (r.method === "POST") return { report_run_id: "9001" };
      if (r.path === "9001") return { async_status: "Job Completed", async_percent_completion: 100 };
      return { data: [row("ad", "a1", "2026-12-01")] };
    }, laneHooks(ids.connectionId, "read", db()));
    const started: string[] = [];
    const settled: string[] = [];
    const out = await g.adapter.getInsightsDaily("act_777", "ad", "2026-12-01", "2026-12-07", {
      onReportStarted: async (id) => { started.push(id); }, onReportSettled: async (id, o) => { settled.push(`${id}:${o}`); },
    });
    expect(out.length).toBe(1);
    expect(g.seen.map((r) => `${r.method} ${r.path}`)).toEqual(["POST act_777/insights", "GET 9001", "GET 9001/insights"]);
    expect(g.waits).toEqual([4000]);
    expect(started).toEqual(["9001"]);
    expect(settled).toEqual(["9001:done"]);
    // the report id's URL has no account in it, yet all three calls count against the account, not the connection
    const lanes = await db()<{ lane: string; n: number }[]>`select lane, count(*)::int as n from meta_calls group by lane`;
    expect(lanes).toEqual([{ lane: "meta:act_777", n: 3 }]);
    const paths = await db()<{ path: string }[]>`select path from meta_calls order by at, id`;
    expect(paths.every((p) => !p.path.includes("?") && !p.path.includes("TOKEN"))).toBe(true);
  });

  it("polls a report that is already running instead of submitting it again, and leaves it pending when time runs out", async () => {
    let done = false;
    const g = graph((r) => {
      if (r.method === "POST") throw new Error("a second report must not be submitted");
      if (r.path === "9002") return { async_status: done ? "Job Completed" : "Job Running", async_percent_completion: done ? 100 : 40 };
      return { data: [] };
    });
    const settled: string[] = [];
    const opts = { pendingRunId: "9002", onReportSettled: async (id: string, o: string) => { settled.push(`${id}:${o}`); } };
    await expect(g.adapter.getInsightsDaily("act_1", "ad", "2026-12-01", "2026-12-07", { ...opts, deadlineMs: Date.now() + 1 })).rejects.toBeInstanceOf(ReportStillRunning);
    expect(settled).toEqual([]); // still running is not a failure: the run stays pending
    done = true;
    expect(await g.adapter.getInsightsDaily("act_1", "ad", "2026-12-01", "2026-12-07", opts)).toEqual([]);
    expect(settled).toEqual(["9002:done"]);
    expect(g.seen.some((r) => r.method === "POST")).toBe(false);
  });

  it("replaces a resumed report Meta no longer has with exactly one new report", async () => {
    const g = graph((r) => {
      if (r.path === "8000") return new Response(JSON.stringify({ error: { code: 100, message: "Unsupported get request. Object with ID '8000' does not exist" } }), { status: 400 });
      if (r.method === "POST") return { report_run_id: "8001" };
      if (r.path === "8001") return { async_status: "Job Completed", async_percent_completion: 100 };
      return { data: [row("ad", "a1", "2026-12-02")] };
    });
    const out = await g.adapter.getInsightsDaily("act_1", "ad", "2026-12-01", "2026-12-07", { pendingRunId: "8000" });
    expect(out.length).toBe(1);
    expect(g.seen.filter((r) => r.method === "POST").length).toBe(1);
  });

  it("asks once as a report when Meta calls the plain GET too large, never both at the same time", async () => {
    const g = graph((r) => {
      if (r.method === "GET" && r.path === "act_1/insights") return sizeError();
      if (r.method === "POST") return { report_run_id: "7001" };
      if (r.path === "7001") return { async_status: "Job Completed", async_percent_completion: 100 };
      return { data: [row("ad", "a1", "2026-12-01")] };
    });
    const out = await g.adapter.getInsightsDaily("act_1", "ad", "2026-12-01", "2026-12-07", { expectedRows: 10 });
    expect(out.length).toBe(1);
    expect(g.seen.map((r) => `${r.method} ${r.path}`)).toEqual(["GET act_1/insights", "POST act_1/insights", "GET 7001", "GET 7001/insights"]);
  });

  it("never takes a cut-short result for a complete one", async () => {
    // a next page with no position to continue from
    const noCursor = graph(() => ({ data: [row("ad", "a1", "2026-12-01")], paging: { next: "https://graph.facebook.com/next" } }));
    await expect(noCursor.adapter.getInsightsDaily("act_1", "ad", "2026-12-01", "2026-12-07", { mode: "sync" })).rejects.toBeInstanceOf(PagingFault);
    // the same position twice
    const loop = graph(() => ({ data: [row("ad", "a1", "2026-12-01")], paging: { next: "x", cursors: { after: "SAME" } } }));
    await expect(loop.adapter.getInsightsDaily("act_1", "ad", "2026-12-01", "2026-12-07", { mode: "sync" })).rejects.toThrow(/repeated a paging position/);
    // more pages than the cap
    let n = 0;
    const endless = graph(() => ({ data: [], paging: { next: "x", cursors: { after: `c${n++}` } } }));
    await expect(endless.adapter.getWindowReach("act_1", "ad", "2026-12-01", "2026-12-07")).rejects.toThrow(/not read to the end/);
  });
});

describe("exact-window reach in one query per level", () => {
  const windows = [{ since: "2026-12-08", until: "2026-12-14" }, { since: "2026-11-15", until: "2026-12-14" }, { since: "2026-12-01", until: "2026-12-07" }];

  it("asks all three windows at once and matches each row to its window", async () => {
    const g = graph((r) => r.q.get("after")
      ? { data: [{ campaign_id: "c2", reach: "50", frequency: "1.5", date_start: "2026-12-01", date_stop: "2026-12-07" }] }
      : { data: [
          { campaign_id: "c1", reach: "700", frequency: "1.25", date_start: "2026-12-08", date_stop: "2026-12-14" },
          { campaign_id: "c1", reach: "2000", frequency: "2.1", date_start: "2026-11-15", date_stop: "2026-12-14" },
        ], paging: { next: "x", cursors: { after: "P2" } } });
    const out = await g.adapter.getWindowReachMulti("act_1", "campaign", windows);
    expect(g.seen.length).toBe(2); // one query, two pages
    expect(JSON.parse(g.seen[0].q.get("time_ranges")!)).toEqual(windows);
    expect(g.seen[0].q.get("time_increment")).toBeNull(); // never built from daily reach
    expect(out).toEqual([
      { objectMetaId: "c1", reach: 700n, frequencyMilli: 1250n, since: "2026-12-08", until: "2026-12-14" },
      { objectMetaId: "c1", reach: 2000n, frequencyMilli: 2100n, since: "2026-11-15", until: "2026-12-14" },
      { objectMetaId: "c2", reach: 50n, frequencyMilli: 1500n, since: "2026-12-01", until: "2026-12-07" },
    ]);
  });

  it("refuses a row for a date range that was not asked for", async () => {
    const g = graph(() => ({ data: [{ campaign_id: "c1", reach: "1", frequency: "1", date_start: "2026-11-15", date_stop: "2026-12-07" }] }));
    await expect(g.adapter.getWindowReachMulti("act_1", "campaign", windows)).rejects.toThrow(/not asked for/);
  });
});

describe("pacing state is kept whoever made the call", () => {
  it("suspends the account's lane for Meta's own recovery estimate on a throttled direct call", async () => {
    const g = graph(() => new Response(JSON.stringify({ error: { code: 80004, error_subcode: 2446079, message: "There have been too many calls to this ad-account." } }), {
      status: 400, headers: { "x-business-use-case-usage": JSON.stringify({ "123": [{ type: "ads_insights", call_count: 100, total_cputime: 20, total_time: 30, estimated_time_to_regain_access: 7 }] }) },
    }), laneHooks(ids.connectionId, "read", db()));
    const before = Date.now();
    await expect(g.adapter.getWindowReach("act_55", "account", "2026-12-01", "2026-12-07")).rejects.toMatchObject({ errorClass: "throttled" });
    const [l] = await db()<{ suspended_until: Date }[]>`select suspended_until from lane_state where lane = 'meta:act_55'`;
    const minutes = (l.suspended_until.getTime() - before) / 60_000;
    expect(minutes).toBeGreaterThan(6.9);
    expect(minutes).toBeLessThan(7.2);
    // the next call does not reach Meta at all
    await expect(g.adapter.getWindowReach("act_55", "account", "2026-12-01", "2026-12-07")).rejects.toThrow(/deferred/);
    expect(g.seen.length).toBe(1);
  });

  it("files two calls running at the same time under their own accounts", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const g = graph(async (r) => {
      if (r.path.startsWith("act_1/")) await gate; // act_1 answers last
      return { data: [] };
    }, laneHooks(ids.connectionId, "read", db()));
    const first = g.adapter.getWindowReach("act_1", "account", "2026-12-01", "2026-12-07");
    await g.adapter.getWindowReach("act_2", "account", "2026-12-01", "2026-12-07");
    release();
    await first;
    const rows = await db()<{ lane: string; path: string }[]>`select lane, path from meta_calls order by lane`;
    expect(rows.map((r) => [r.lane, r.path.includes(r.lane.replace("meta:", ""))])).toEqual([["meta:act_1", true], ["meta:act_2", true]]);
  });
});

describe("fetching through the shared coverage record", () => {
  const input = (adapter: GraphAdapter, level: "account" | "campaign" | "ad", from: string, to: string) => ({ brandId: brand, adAccountId: ACCT, currency: "PHP", adapter, level, from, to });
  const scope = (level: "account" | "campaign" | "ad") => ({ brandId: brand, adAccountId: ACCT, level, report: dailyReport("PHP") });

  it("chooses by what the last read returned: unknown size goes through a report, a small one by plain GET afterwards", async () => {
    const g = graph((r) => {
      if (r.method === "POST") return { report_run_id: "5001" };
      if (r.path === "5001") return { async_status: "Job Completed", async_percent_completion: 100 };
      const level = r.q.get("level") ?? "campaign";
      return { data: level === "account" ? [{ account_id: "demo_ph", date_start: "2026-12-01", date_stop: "2026-12-01", spend: "5.00", impressions: "10", account_currency: "PHP" }] : [row("campaign", "c1", "2026-12-01")] };
    });
    // the account level has one row a day at most: a plain GET from the first read
    await fetchDaily(input(g.adapter, "account", "2026-12-01", "2026-12-07"));
    expect(g.seen.map((r) => r.method)).toEqual(["GET"]);
    g.seen.length = 0;
    await fetchDaily(input(g.adapter, "campaign", "2026-12-01", "2026-12-07"));
    expect(g.seen.map((r) => r.method)).toEqual(["POST", "GET", "GET"]);
    g.seen.length = 0;
    await fetchDaily({ ...input(g.adapter, "campaign", "2026-12-01", "2026-12-07"), reopen: true });
    expect(g.seen.map((r) => `${r.method} ${r.path}`)).toEqual([`GET ${ACCT}/insights`]);
    const [st] = await db()<{ last_mode: string }[]>`select last_mode from insights_report_stats where level = 'campaign'`;
    expect(st.last_mode).toBe("sync");
  });

  it("halves a range Meta calls too large until it fits, and every day still ends complete", async () => {
    // this fake Meta refuses any request, plain or report, that spans more than 8 days
    const served: number[] = [];
    const span = (raw: string | null) => { const t = JSON.parse(raw!) as { since: string; until: string }; return datesBetween(t.since, t.until).length; };
    const g = graph((r) => {
      if (/^\d+$/.test(r.path)) return { async_status: "Job Completed", async_percent_completion: 100 };
      if (/^\d+\/insights$/.test(r.path)) return { data: [] };
      const days = span(r.method === "POST" ? r.body!.get("time_range") : r.q.get("time_range"));
      if (days > 8) return sizeError();
      served.push(days);
      return r.method === "POST" ? { report_run_id: String(6000 + served.length) } : { data: [] };
    });
    const r = await fetchDaily(input(g.adapter, "ad", "2026-11-01", "2026-11-30"));
    expect(r.fetched.every(([a, b]) => datesBetween(a, b).length <= 8)).toBe(true);
    expect(served.reduce((n, d) => n + d, 0)).toBe(30); // every day asked once in a piece that fits
    expect(await sys((tx) => missingDates(tx, scope("ad"), "2026-11-01", "2026-11-30"))).toEqual([]);
    expect((await db()`select 1 from insights_coverage where claim_id is not null`).length).toBe(0);
  });

  it("an interrupted report is picked up by the next attempt: one submission, no day lost or stored twice", async () => {
    let die = true;
    const g = graph((r) => {
      if (r.method === "POST") return { report_run_id: "4001" };
      if (r.path === "4001") return { async_status: "Job Completed", async_percent_completion: 100 };
      return { data: [row("ad", "a1", "2026-11-03"), row("ad", "a1", "2026-11-04")] };
    }, undefined, async () => { if (die) throw new Error("worker stopped"); });
    await expect(fetchDaily(input(g.adapter, "ad", "2026-11-01", "2026-11-07"))).rejects.toThrow(/worker stopped/);
    expect((await sys((tx) => missingDates(tx, scope("ad"), "2026-11-01", "2026-11-07"))).length).toBe(7);
    expect((await db()`select 1 from insights_coverage where claim_id is not null`).length).toBe(0);
    expect((await db()<{ status: string }[]>`select status from insights_report_runs`).map((x) => x.status)).toEqual(["pending"]);
    die = false;
    const r = await fetchDaily(input(g.adapter, "ad", "2026-11-01", "2026-11-07"));
    expect(r.rows).toBe(2);
    expect(g.seen.filter((x) => x.method === "POST").length).toBe(1);
    expect((await db()<{ status: string }[]>`select status from insights_report_runs`).map((x) => x.status)).toEqual(["done"]);
    const cov = await db()<{ date: string; row_count: number }[]>`select date::text, row_count from insights_coverage where level = 'ad' and status = 'complete' order by date`;
    expect(cov.map((c) => c.row_count)).toEqual([0, 0, 1, 1, 0, 0, 0]);
    expect((await db()`select 1 from insights_daily where object_meta_id = 'a1'`).length).toBe(2);
    await db()`delete from insights_daily where object_meta_id = 'a1'`;
  });

  it("refuses a result in another currency or for a day that was not asked for", async () => {
    const usd = graph(() => ({ data: [row("campaign", "c1", "2026-12-01", { account_currency: "USD" })] }));
    await expect(fetchDaily({ ...input(usd.adapter, "account", "2026-12-01", "2026-12-02") })).rejects.toThrow(/currency/);
    const stray = graph(() => ({ data: [{ account_id: "demo_ph", date_start: addDays("2026-12-01", -3), date_stop: addDays("2026-12-01", -3), spend: "1.00", account_currency: "PHP" }] }));
    await expect(fetchDaily({ ...input(stray.adapter, "account", "2026-12-01", "2026-12-02") })).rejects.toThrow(/outside the days asked for/);
    expect((await sys((tx) => missingDates(tx, scope("account"), "2026-12-01", "2026-12-02"))).length).toBe(2);
    expect(MetaApiError).toBeDefined();
  });
});
