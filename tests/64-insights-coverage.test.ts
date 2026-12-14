import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { LaneDeferred } from "@/meta/lanes";
import type { MetaAdapter } from "@/meta/types";
import type { AdapterFactory } from "@/domain/executor";
import { accountLocalDate } from "@/domain/executor";
import { addDays, claimDates, commitDates, completeSince, dailyReport, datesBetween, GrantGone, missingDates, releaseClaim, reopenDates, toRanges, type Scope } from "@/domain/coverage";
import { fetchDaily } from "@/domain/insights-fetch";
import { REFETCH_DAYS, syncInsights } from "@/domain/sync";
import { purgeConnection } from "@/domain/retention";
import { libraryHistoryChunk } from "@/library/sync";
import { listLibrary } from "@/library/query";
import { brandMetrics } from "@/domain/measurement";
import { loadCampaigns } from "@/ui/campaign-data";
import { homeBlocks } from "@/ui/home-data";
import { advanceSimClock, appNow, resetSimClock } from "@/lib/clock";

/**
 * Meta sync brief, step 1 and acceptance checks 1, 2, 3 and 5: one shared record of which daily results are complete,
 * used by the dashboard import and the Creative Library import alike. Simulated Meta only.
 */
const ACCT = "act_demo_ph";
let ids: DemoIds;
let brand: string;

interface Call { method: "daily" | "reach" | "reach1"; level: string; from?: string; to?: string }

/** The real (simulated) adapter, with every Insights read recorded and an optional hook run before each daily read. */
function recording(calls: Call[], before?: (c: Call) => Promise<void> | void, after?: (c: Call) => Promise<void> | void): AdapterFactory {
  return async (id, p) => {
    const inner = await adapterForConnection(id, p);
    return new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop);
        if (typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          let call: Call | null = null;
          if (prop === "getInsightsDaily") call = { method: "daily", level: String(args[1]), from: String(args[2]), to: String(args[3]) };
          if (prop === "getWindowReachMulti") call = { method: "reach", level: String(args[1]) };
          if (prop === "getWindowReach") call = { method: "reach1", level: String(args[1]) };
          if (call) { calls.push(call); await before?.(call); }
          const out = await v.apply(target, args);
          if (call) await after?.(call);
          return out;
        };
      },
    }) as MetaAdapter;
  };
}

const today = async () => accountLocalDate("Asia/Manila", await sys((tx) => appNow(tx)));
const scopeOf = (level: Scope["level"]): Scope => ({ brandId: brand, adAccountId: ACCT, level, report: dailyReport("PHP") });

/** As if the account had never been imported: no coverage, no freshness, no stored results. */
async function forget() {
  await db()`delete from insights_coverage where ad_account_meta_id = ${ACCT}`;
  await db()`delete from insights_report_stats where ad_account_meta_id = ${ACCT}`;
  await db()`delete from insights_report_runs where ad_account_meta_id = ${ACCT}`;
  await db()`delete from insights_daily where ad_account_meta_id = ${ACCT}`;
  await db()`delete from insights_window where ad_account_meta_id = ${ACCT}`;
  await db()`delete from sync_state where ad_account_meta_id = ${ACCT} and kind in ('insights', 'insights_window', 'insights_history', 'library_history')`;
  await db()`delete from jobs where kind in ('insights_history', 'library_history')`;
  await db()`delete from meta_calls`;
  await db()`delete from lane_state`;
  await DemoAdapter.clearFaults(db());
}

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  await DemoAdapter.seedLibraryFixture(db(), ACCT);
});

describe("the coverage record", () => {
  it("groups days into runs of consecutive days, 30 at most", () => {
    expect(toRanges(["2026-12-03", "2026-12-01", "2026-12-02", "2026-12-05"])).toEqual([["2026-12-01", "2026-12-03"], ["2026-12-05", "2026-12-05"]]);
    const long = toRanges(datesBetween("2026-10-01", "2026-11-14"));
    expect(long).toEqual([["2026-10-01", "2026-10-30"], ["2026-10-31", "2026-11-14"]]);
  });

  it("lets only one of two overlapping fetches claim a day, and hands an expired claim to the next", async () => {
    await forget();
    const s = scopeOf("ad");
    const a = randomUUID(), b = randomUUID();
    // two fetches at the same moment, each in its own transaction
    const [ra, rb] = await Promise.all([
      sys((tx) => claimDates(tx, s, "2026-11-01", "2026-11-20", { claimId: a })),
      sys((tx) => claimDates(tx, s, "2026-11-10", "2026-11-30", { claimId: b })),
    ]);
    const both = ra.claimed.filter((d) => rb.claimed.includes(d));
    expect(both).toEqual([]);
    expect(new Set([...ra.claimed, ...rb.claimed]).size).toBe(30);
    // the overlap is held by one and seen as held by the other
    const overlap = datesBetween("2026-11-10", "2026-11-20");
    expect([...ra.held, ...rb.held].sort()).toEqual(overlap);
    // a third fetch gets nothing while both claims live
    const c = randomUUID();
    const rc = await sys((tx) => claimDates(tx, s, "2026-11-01", "2026-11-30", { claimId: c }));
    expect(rc.claimed).toEqual([]);
    expect(rc.held.length).toBe(30);
    // a crashed fetch's claim expires on its own
    await db()`update insights_coverage set claimed_until = now() - interval '1 second' where claim_id = ${a}`;
    const rd = await sys((tx) => claimDates(tx, s, "2026-11-01", "2026-11-30", { claimId: c }));
    expect(rd.claimed).toEqual(ra.claimed);
    await sys((tx) => releaseClaim(tx, b));
    await sys((tx) => releaseClaim(tx, c));
    expect((await db()`select 1 from insights_coverage where claim_id is not null`).length).toBe(0);
  });

  it("keeps the later result when an older one arrives after it, and tells missing days from days with no activity", async () => {
    await forget();
    const s = scopeOf("campaign");
    const days = datesBetween("2026-11-01", "2026-11-03");
    const first = randomUUID(), second = randomUUID();
    await sys((tx) => claimDates(tx, s, days[0], days[2], { claimId: first }));
    // the first fetch's lease runs out; a second fetch takes the days and finishes first with a newer request
    await db()`update insights_coverage set claimed_until = now() - interval '1 second' where claim_id = ${first}`;
    await sys((tx) => claimDates(tx, s, days[0], days[2], { claimId: second }));
    const newer = new Date();
    const older = new Date(newer.getTime() - 60_000);
    expect(await sys((tx) => commitDates(tx, s, second, days, newer, new Map([[days[0], 2]])))).toEqual(days);
    // the first fetch's answer arrives late: none of its days is accepted, so none of its rows may be stored
    expect(await sys((tx) => commitDates(tx, s, first, days, older, new Map([[days[0], 9]])))).toEqual([]);
    const rows = await db()<{ date: string; row_count: number; status: string }[]>`select date::text, row_count, status from insights_coverage
      where ad_account_meta_id = ${ACCT} and level = 'campaign' order by date`;
    // a complete day with 0 rows is confirmed "no activity"; a day with no complete record is missing
    expect(rows).toEqual([{ date: days[0], row_count: 2, status: "complete" }, { date: days[1], row_count: 0, status: "complete" }, { date: days[2], row_count: 0, status: "complete" }]);
    expect(await sys((tx) => missingDates(tx, s, "2026-10-30", "2026-11-04"))).toEqual(["2026-10-30", "2026-10-31", "2026-11-04"]);
    expect(await sys((tx) => completeSince(tx, s))).toBe(days[0]);
    // an explicit repair reopens chosen days only
    expect(await sys((tx) => reopenDates(tx, brand, ACCT, days[1], days[1], ["campaign"]))).toBe(1);
    expect(await sys((tx) => missingDates(tx, s, days[0], days[2]))).toEqual([days[1]]);
    expect(await sys((tx) => completeSince(tx, s))).toBe(days[2]); // a hole is never papered over
  });
});

describe("dashboard and Creative Library share saved results", () => {
  it("the library reuses the ad-level days the dashboard already stored (the brief's first-import overlap)", async () => {
    await forget();
    const t = await today();
    const calls: Call[] = [];
    await syncInsights(brand, ACCT, {}, recording(calls));
    // first connection: the recent month, all four levels, one report each; reach in one query per level
    expect(calls.filter((c) => c.method === "daily").map((c) => [c.level, c.from, c.to])).toEqual(
      ["account", "campaign", "adset", "ad"].map((l) => [l, addDays(t, -30), t]));
    expect(calls.filter((c) => c.method === "reach").length).toBe(3);
    expect(calls.filter((c) => c.method === "reach1").length).toBe(0);
    // the library's first history window (the last 30 days at ad level, or back to the account's first ad) is already
    // complete: nothing is asked of Meta and its history position still moves
    const lib: Call[] = [];
    const r = await libraryHistoryChunk(brand, ACCT, "run-1", recording(lib));
    expect(r.to).toBe(t);
    expect(r.from! >= addDays(t, -29)).toBe(true);
    expect(lib).toEqual([]);
    const [st] = await db()<{ since: string }[]>`select cursor->>'historySince' as since from sync_state where ad_account_meta_id = ${ACCT} and kind = 'library_history'`;
    expect(st.since).toBe(r.from);
  });

  it("two imports at the same moment ask Meta for each ad-level day once, and both end complete", async () => {
    await forget();
    const t = await today();
    const calls: Call[] = [];
    const factory = recording(calls);
    const [dash, lib] = await Promise.allSettled([syncInsights(brand, ACCT, {}, factory), libraryHistoryChunk(brand, ACCT, "run-2", factory)]);
    expect(dash.status).toBe("fulfilled");
    // the library either finished its window or stepped aside for the dashboard's fetch of the same days
    if (lib.status === "rejected") {
      expect(lib.reason).toBeInstanceOf(LaneDeferred);
      const again = await libraryHistoryChunk(brand, ACCT, "run-2", factory);
      expect(again.to).toBe(t);
    }
    const asked = new Map<string, number>();
    for (const c of calls.filter((x) => x.method === "daily" && x.level === "ad")) for (const d of datesBetween(c.from!, c.to!)) asked.set(d, (asked.get(d) ?? 0) + 1);
    expect([...asked.values()].every((n) => n === 1)).toBe(true);
    expect([...asked.keys()].sort()).toEqual(datesBetween(addDays(t, -30), t));
    expect(await sys((tx) => missingDates(tx, scopeOf("ad"), addDays(t, -30), t))).toEqual([]);
    expect((await db()`select 1 from insights_coverage where claim_id is not null`).length).toBe(0);
    // one stored row per ad and day, whoever fetched it
    const [dup] = await db()<{ n: number }[]>`select count(*)::int as n from (select 1 from insights_daily where ad_account_meta_id = ${ACCT} and level = 'ad'
      group by object_meta_id, date having count(*) > 1) x`;
    expect(dup.n).toBe(0);
  }, 120_000);

  it("an interrupted refresh certifies nothing and leaves no false completion; its retry ends complete with one row per day", async () => {
    await forget();
    const t = await today();
    const calls: Call[] = [];
    let fail = true;
    const flaky = recording(calls, (c) => {
      if (fail && c.method === "daily" && c.level === "ad") throw new MetaApiError("transient", "connection reset");
    });
    await expect(syncInsights(brand, ACCT, {}, flaky)).rejects.toThrow(/connection reset/);
    const [st] = await db()<{ last_success_at: Date | null; last_error: string | null }[]>`select last_success_at, last_error from sync_state where ad_account_meta_id = ${ACCT} and kind = 'insights'`;
    expect(st.last_success_at).toBeNull(); // a partial refresh never advances freshness
    expect(st.last_error).toMatch(/connection reset/);
    expect(await sys((tx) => missingDates(tx, scopeOf("adset"), addDays(t, -30), t))).toEqual([]);
    expect((await sys((tx) => missingDates(tx, scopeOf("ad"), addDays(t, -30), t))).length).toBe(31);
    expect((await db()`select 1 from insights_coverage where claim_id is not null`).length).toBe(0);
    expect((await db()`select 1 from insights_window where ad_account_meta_id = ${ACCT}`).length).toBe(0);
    fail = false;
    calls.length = 0;
    await syncInsights(brand, ACCT, {}, flaky);
    // the recent days are what decisions rest on: the retry reads every level again instead of trusting the failed attempt
    expect(calls.filter((c) => c.method === "daily").map((c) => c.level)).toEqual(["account", "campaign", "adset", "ad"]);
    expect(await sys((tx) => missingDates(tx, scopeOf("ad"), addDays(t, -30), t))).toEqual([]);
    const [dup] = await db()<{ n: number }[]>`select count(*)::int as n from (select 1 from insights_daily where ad_account_meta_id = ${ACCT}
      group by level, object_meta_id, date having count(*) > 1) x`;
    expect(dup.n).toBe(0);
    const [ok] = await db()<{ last_success_at: Date | null; last_error: string | null }[]>`select last_success_at, last_error from sync_state where ad_account_meta_id = ${ACCT} and kind = 'insights'`;
    expect(ok.last_success_at).not.toBeNull();
    expect(ok.last_error).toBeNull();
  });

  it("a reach failure is recorded on its own freshness record and does not hold back the daily results", async () => {
    await forget();
    const calls: Call[] = [];
    const noReach = recording(calls, (c) => {
      if (c.method === "reach") throw new MetaApiError("transient", "reach unavailable");
    });
    const r = await syncInsights(brand, ACCT, {}, noReach);
    expect(r.reach).toBe("failed");
    const st = await db()<{ kind: string; ok: boolean }[]>`select kind, last_success_at is not null as ok from sync_state where ad_account_meta_id = ${ACCT} and kind in ('insights', 'insights_window') order by kind`;
    expect(st).toEqual([{ kind: "insights", ok: true }, { kind: "insights_window", ok: false }]);
    // the bounded read (the cutoff's own refresh) asks for no reach and queues no history
    calls.length = 0;
    await db()`delete from jobs where kind = 'insights_history'`;
    expect((await syncInsights(brand, ACCT, { skipHistory: true }, recording(calls))).reach).toBe("skipped");
    expect(calls.filter((c) => c.method !== "daily")).toEqual([]);
    expect((await db()`select 1 from jobs where kind = 'insights_history'`).length).toBe(0);
  });

  it("a purchase that arrives late updates its own day once; days past the correction window are not read again", async () => {
    await forget();
    await resetSimClock(db());
    // an ad that converts often, so the late arrivals are visible in whole numbers
    await DemoAdapter.setAdProfile(db(), "demo_ad_legacy", { lpvRateBp: 9000, purchaseRateBp: 3000 });
    await syncInsights(brand, ACCT);
    const d0 = await today();
    const purchases = async (date: string) => {
      const [r] = await db()<{ n: string | null; rows: number }[]>`select sum((actions->>'purchase')::numeric)::text as n, count(*)::int as rows
        from insights_daily where ad_account_meta_id = ${ACCT} and level = 'account' and date = ${date}`;
      return { n: Number(r.n ?? 0), rows: r.rows };
    };
    const before = await purchases(d0);
    const old = addDays(d0, -(REFETCH_DAYS - 2)); // inside the window now, outside it two days later
    const [oldRow] = await db()<{ fetched_at: Date }[]>`select fetched_at from insights_daily where ad_account_meta_id = ${ACCT} and level = 'account' and date = ${old}`;
    await advanceSimClock(db(), 2 * 86_400_000);
    try {
      const calls: Call[] = [];
      await syncInsights(brand, ACCT, {}, recording(calls));
      const d2 = await today();
      expect(calls.filter((c) => c.method === "daily").map((c) => [c.from, c.to])).toEqual(Array(4).fill([addDays(d2, -REFETCH_DAYS), d2]));
      const after = await purchases(d0);
      expect(after.rows).toBe(1); // the same day's row, not a second one
      expect(after.n).toBeGreaterThan(before.n); // conversions matured: the earlier day changed
      await advanceSimClock(db(), 8 * 86_400_000);
      calls.length = 0;
      await syncInsights(brand, ACCT, {}, recording(calls));
      const [kept] = await db()<{ fetched_at: Date }[]>`select fetched_at from insights_daily where ad_account_meta_id = ${ACCT} and level = 'account' and date = ${old}`;
      expect(calls.filter((c) => c.method === "daily").every((c) => c.from! > old)).toBe(true);
      expect(kept.fetched_at.getTime()).toBeGreaterThanOrEqual(oldRow.fetched_at.getTime());
    } finally {
      await resetSimClock(db());
    }
  });

  it("opening the same saved range ten times asks Meta nothing and queues nothing", async () => {
    await forget();
    await syncInsights(brand, ACCT);
    await drain(undefined, 20, ["insights_history"]);
    const t = await today();
    const count = async () => {
      const [r] = await db()<{ calls: number; jobs: number }[]>`select (select count(*)::int from meta_calls) as calls, (select count(*)::int from jobs) as jobs`;
      return r;
    };
    const before = await count();
    for (let i = 0; i < 10; i++) {
      await sys(async (tx) => {
        await loadCampaigns(tx, brand, [ACCT], addDays(t, -6), t);
        await homeBlocks(tx, brand, [ACCT], await appNow(tx));
        await brandMetrics(tx, brand, addDays(t, -29), t, { level: "account" });
        await listLibrary(tx, brand, { accountIds: [ACCT], since: addDays(t, -29), until: t, tab: "all", sort: "spend", dir: "desc", page: 1, pageSize: 50 });
      });
    }
    expect(await count()).toEqual(before);
    // and a refresh after history is complete reads recent days only: no older range, no history job
    const calls: Call[] = [];
    await syncInsights(brand, ACCT, {}, recording(calls));
    expect(calls.filter((c) => c.method === "daily").every((c) => c.from === addDays(t, -REFETCH_DAYS) && c.to === t)).toBe(true);
    expect((await db()`select 1 from jobs where kind = 'insights_history' and status = 'queued'`).length).toBe(0);
  });

  it("history asks for a day with no activity once: it is stored as complete with 0 rows, not as missing", async () => {
    const t = await today();
    // the simulated account has no delivery this far back; the days were read once by the history job above
    const quiet = addDays(t, -170);
    const [c] = await db()<{ status: string; row_count: number }[]>`select status, row_count from insights_coverage where ad_account_meta_id = ${ACCT} and level = 'account' and date = ${quiet}`;
    const [rows] = await db()<{ n: number }[]>`select count(*)::int as n from insights_daily where ad_account_meta_id = ${ACCT} and level = 'account' and date = ${quiet}`;
    expect(rows.n === 0 ? c : { status: "complete", row_count: 0 }).toEqual({ status: "complete", row_count: 0 });
    const calls: Call[] = [];
    const r = await fetchDaily({ brandId: brand, adAccountId: ACCT, currency: "PHP", adapter: await recording(calls)(ids.connectionId, "read"), level: "account", from: addDays(t, -179), to: addDays(t, -8) });
    expect(calls).toEqual([]);
    expect(r.covered.length).toBe(172);
  });
});

describe("existing installs", () => {
  it("the migration counts a stored day as complete only when it was downloaded after late purchases had arrived", async () => {
    await forget();
    const t = await today();
    const mature = addDays(t, -40), early = addDays(t, -39);
    const row = (date: string, fetched: string) => db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, fetched_at)
      values (${brand}, ${ACCT}, 'account', ${ACCT}, ${date}, 'PHP', 100, ${`${fetched}T12:00:00+08:00`})`;
    await row(mature, addDays(mature, 9));
    await row(early, addDays(early, 1)); // last downloaded the day after: purchases may still have been arriving
    const sqlText = readFileSync(path.resolve(import.meta.dirname, "..", "migrations", "0018_insights_coverage.sql"), "utf8");
    const backfill = sqlText.match(/insert into insights_coverage[\s\S]*?on conflict do nothing;/)?.[0];
    expect(backfill).toBeTruthy();
    await db().unsafe(backfill!);
    const got = await db()<{ date: string; report: string; status: string; row_count: number }[]>`select date::text, report, status, row_count from insights_coverage where ad_account_meta_id = ${ACCT}`;
    expect(got).toEqual([{ date: mature, report: dailyReport("PHP"), status: "complete", row_count: 1 }]);
    // the uncertain day is read once more by the next history batch; the reliable one is not
    expect(await sys((tx) => missingDates(tx, scopeOf("account"), mature, early))).toEqual([early]);
  });
});

describe("a result that arrives after the account was disconnected", () => {
  it("is discarded where it would be stored, and nothing is marked complete", async () => {
    await forget();
    const calls: Call[] = [];
    // the disconnect commits while Meta is still answering the first report
    const factory = recording(calls, undefined, async (c) => {
      if (c.method === "daily" && c.level === "account") await sys((tx) => purgeConnection(tx, ids.connectionId, "user:test", "Disconnected by user"));
    });
    await expect(syncInsights(brand, ACCT, {}, factory)).rejects.toBeInstanceOf(GrantGone);
    expect((await db()`select 1 from insights_daily where ad_account_meta_id = ${ACCT}`).length).toBe(0);
    expect((await db()`select 1 from insights_coverage where ad_account_meta_id = ${ACCT}`).length).toBe(0);
    expect(calls.filter((c) => c.method === "daily").length).toBe(1); // nothing more was asked after the refusal
  });
});
