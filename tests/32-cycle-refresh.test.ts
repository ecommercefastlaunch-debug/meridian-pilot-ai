import { beforeAll, describe, expect, it, vi } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, demoAdset, setNow } from "./cycle-helpers";
import { currentPlans, publishPlans, submitPlan } from "@/cycle/plans";
import { syncStructure } from "@/domain/sync";
import { optInManagement } from "@/domain/workflow";
import { chip } from "@/ui/cycle/labels";
import type { DemoIds } from "@/demo/seed";
import { refreshData, recheckPlans } from "@/cycle/refresh";
import { LaneDeferred } from "@/meta/lanes";
import * as schedule from "@/domain/schedule";

vi.mock("@/domain/schedule", async (orig) => {
  const real = await orig<typeof import("@/domain/schedule")>();
  return { ...real, monitorSchedules: vi.fn(real.monitorSchedules) };
});

/** Read-only refresh and the 6 PM recheck. Demo adapter only; nothing here touches a real Meta account. */
const D = "2026-12-12";
const D2 = "2026-12-14";
let brand: string;
let acct: string;
let owner: { id: string; role: "owner" };
let ids: DemoIds;
const count = async (sql: string) => (await db().unsafe<{ n: number }[]>(sql))[0].n;

beforeAll(async () => {
  ({ brand, acct, owner, ids } = await cycleBrand());
});

describe("refresh", () => {
  it("never writes to Meta, even at 18:00", async () => {
    await setNow(at(D, "18:00"));
    const c = countingFactory();
    const r = await refreshData(brand, at(D, "18:00"), { caller: "test", factory: c.factory });
    expect(c.writes).toEqual([]);
    expect(r.partial).toBe(false);
    expect(r.accounts).toEqual([{ id: acct, status: "done" }]);
    expect(await count("select count(*)::int n from meta_objects")).toBeGreaterThan(0);
  });

  it("returns the stored result for a finished slot without reading Meta again", async () => {
    const c = countingFactory();
    const r = await refreshData(brand, at(D, "18:30"), { caller: "test", factory: c.factory });
    expect(r.partial).toBe(false);
    expect(r.slot).toBe(at(D, "18:00").toISOString());
    expect(c.reads).toEqual([]);
    expect(c.writes).toEqual([]);
  });

  it("a cut-short refresh reports partial and the next call resumes", async () => {
    await setNow(at(D, "06:00"));
    const r1 = await refreshData(brand, at(D, "06:00"), { caller: "test", budgetMs: 0 });
    expect(r1.partial).toBe(true);
    expect(r1.accounts[0].status).toBe("partial");
    const r2 = await refreshData(brand, at(D, "06:20"), { caller: "test" });
    expect(r2.partial).toBe(false);
    expect(await count(`select count(*)::int n from cycle_runs where routine = 'refresh' and slot = '${at(D, "06:00").toISOString()}'`)).toBe(1);
  });

  it("runs the housekeeping tick and the schedule monitor inline", async () => {
    await setNow(at(D, "12:00"));
    const jobs = () => count("select count(*)::int n from jobs where kind = 'tracking_health'");
    const before = await jobs();
    const calls = vi.mocked(schedule.monitorSchedules).mock.calls.length;
    const r = await refreshData(brand, at(D, "12:00"), { caller: "test" });
    expect(r.partial).toBe(false);
    expect(await jobs()).toBeGreaterThan(before);
    expect(vi.mocked(schedule.monitorSchedules).mock.calls.length).toBe(calls + 1);
    expect(vi.mocked(schedule.monitorSchedules).mock.calls.at(-1)![0]).toBe(brand);
  });
});

describe("one account failing", () => {
  const D3 = "2026-12-16";
  beforeAll(async () => {
    // a second granted account on the same connection, so one can fail while the other syncs
    await db()`update asset_grants set brand_id = ${brand}, is_default = false where kind = 'ad_account' and meta_id = 'act_demo_us'`;
  });
  const housekeeping = async (slotTime: string, fail: Record<string, () => Error>) => {
    await setNow(at(D3, slotTime));
    const jobs = () => count("select count(*)::int n from jobs where kind = 'tracking_health'");
    const before = await jobs();
    const calls = vi.mocked(schedule.monitorSchedules).mock.calls.length;
    const c = countingFactory({ fail });
    const r = await refreshData(brand, at(D3, slotTime), { caller: "test", factory: c.factory });
    expect(c.writes).toEqual([]);
    expect(await jobs()).toBeGreaterThan(before);
    expect(vi.mocked(schedule.monitorSchedules).mock.calls.length).toBe(calls + 1);
    return { r, c };
  };

  it("marks a deferred account, still syncs the other, and still runs housekeeping", async () => {
    const { r, c } = await housekeeping("00:00", { [acct]: () => new LaneDeferred(`acct:${acct}`, Date.now() + 60_000, "rate limited") });
    expect(r.partial).toBe(true);
    expect(r.accounts.find((a) => a.id === acct)!.status).toBe("deferred");
    expect(r.accounts.find((a) => a.id === "act_demo_us")!.status).toBe("done");
    expect(c.reads.some((x) => x.endsWith(":act_demo_us"))).toBe(true);
  });

  it("marks a failing account with its message, still syncs the other, and still runs housekeeping", async () => {
    const { r } = await housekeeping("06:00", { [acct]: () => new Error("Boom from upstream") });
    expect(r.partial).toBe(true);
    expect(r.accounts.find((a) => a.id === acct)).toEqual({ id: acct, status: "failed", error: "Boom from upstream" });
    expect(r.accounts.find((a) => a.id === "act_demo_us")!.status).toBe("done");
    expect(await count(`select count(*)::int n from cycle_runs where routine = 'refresh' and status = 'partial'`)).toBeGreaterThan(0);
  });
});

describe("18:00 recheck", () => {
  // I4: at 18:00 tonight's plan is still a draft (it is published at 20:00). This runs the real day: the noon plan
  // is submitted, an ad set is changed and another archived in Ads Manager, the 6 PM refresh flags both, and the
  // 8 PM review shows them as Skipped with the reason.
  const CHANGED = "demo_rc_changed";
  const GONE = "demo_rc_gone";
  const KEPT = "demo_rc_kept";
  it("flags draft-plan actions whose object changed on Meta or vanished, and the published plan shows them Skipped", async () => {
    await setNow(at(D2, "11:00"));
    const seed = cycleSeed(brand, acct, ids, at(D2, "10:30"));
    for (const [adset, name] of [[CHANGED, "Recheck changed"], [GONE, "Recheck gone"], [KEPT, "Recheck kept"]] as const) {
      const campaign = `${adset}_c`;
      for (const row of [
        { id: campaign, account: acct, level: "campaign", name: `${name} campaign`, objective: "OUTCOME_SALES", status: "ACTIVE", special_ad_categories: [], updated_time: new Date().toISOString() },
        { id: adset, account: acct, level: "adset", name, campaign_id: campaign, status: "ACTIVE", daily_budget: "370000", optimization_goal: "OFFSITE_CONVERSIONS", updated_time: new Date().toISOString() },
      ]) {
        await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, ${row.level}, ${row.id}, ${db().json(row as never)})
          on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
      }
    }
    await syncStructure(brand, acct);
    for (const adset of [CHANGED, GONE, KEPT]) {
      await sys((tx) => optInManagement(tx, brand, `${adset}_c`, owner));
      // a losing scaling ad set: three matured days of PHP 1,000 with no purchase, so the rules offer a pause
      await seed.discoveryTest({ adset, campaign: `${adset}_c`, state: "scaling", daily: 370_000n, startedAt: at("2026-11-20", "10:00"), key: `rc:${adset}` });
      for (const d of ["2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(adset, d, 100_000n, 0);
    }
    await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${brand}`;

    await setNow(at(D2, "12:00"));
    await refreshData(brand, at(D2, "12:00"), { caller: "test" });
    const { plan, rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Pause what lost money.", actions: [CHANGED, GONE, KEPT].map((x) => ({ move_id: `pause:${x}` })) }, at(D2, "12:00"), "test"));
    expect(rejected).toEqual([]);
    expect(plan.status).toBe("draft");
    const ids3 = new Map((await db()<{ id: string; meta_id: string }[]>`select id, meta_id from plan_actions where plan_id = ${plan.id}`).map((r) => [r.meta_id, r.id]));

    // edits made in Ads Manager, outside this app, in the afternoon
    await setNow(at(D2, "15:00"));
    const changedRow = (await db()<{ data: { daily_budget: string } }[]>`select data from demo_meta_state where meta_id = ${CHANGED}`)[0];
    await new DemoAdapter().setDailyBudget("adset", CHANGED, BigInt(changedRow.data.daily_budget) + 10_000n);
    await db()`update demo_meta_state set data = data || '{"status":"ARCHIVED"}'::jsonb where meta_id = ${GONE}`;

    await setNow(at(D2, "18:00"));
    const c = countingFactory();
    const r = await refreshData(brand, at(D2, "18:00"), { caller: "test", factory: c.factory });
    expect(c.writes).toEqual([]);
    const byId = new Map(r.flagged.map((f) => [f.actionId, f.reason]));
    expect(byId.get(ids3.get(CHANGED)!)).toBe("Changed on Meta since the plan was made");
    expect(byId.get(ids3.get(GONE)!)).toBe("This ad set no longer exists on Meta");
    expect(byId.has(ids3.get(KEPT)!)).toBe(false);

    await setNow(at(D2, "20:00"));
    await sys((tx) => publishPlans(tx, brand, at(D2, "20:00"), "test"));
    const [shown] = await sys((tx) => currentPlans(tx, brand, D2));
    expect(shown.status).toBe("published");
    const row = (metaId: string) => shown.actions.find((x) => x.metaId === metaId)!;
    expect(chip(row(CHANGED), "review")).toEqual({ label: "Skipped", tone: "neutral" });
    expect(row(CHANGED).invalidReason).toBe("Changed on Meta since the plan was made");
    expect(chip(row(GONE), "review").label).toBe("Skipped");
    expect(row(GONE).invalidReason).toBe("This ad set no longer exists on Meta");
    expect(chip(row(KEPT), "review").label).toBe("Pending review");
  });

  it("the 18:00 refresh removes an increase that stopped qualifying, with the reason", async () => {
    const D4 = "2026-12-18";
    const UP = "demo_rc_up";
    // only this case's scaling ad set is in play: the ad sets above stop counting (put back at the end)
    const earlier = (await db()<{ id: string; state: string }[]>`select id, state from discovery_tests where brand_id = ${brand} and idempotency_key like 'rc:%'`);
    await db()`update discovery_tests set state = 'stopped' where brand_id = ${brand} and idempotency_key like 'rc:%'`;
    try {
      await setNow(at(D4, "06:00"));
      await demoAdset(brand, acct, owner, { adset: UP, campaign: `${UP}_c`, name: "Recheck winner", budget: 100_000n });
      const seed = cycleSeed(brand, acct, ids, at(D4, "05:30"));
      // never raised since it became a scaling ad set; Dec 13-15 (matured on Dec 18) are its baseline: 6 purchases for PHP 600
      await seed.discoveryTest({ adset: UP, campaign: `${UP}_c`, state: "scaling", daily: 100_000n, startedAt: at("2026-12-10", "10:00"), key: "rc:up" });
      for (const d of ["2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"]) await seed.insight(UP, d, 20_000n, 2);

      const early = await refreshData(brand, at(D4, "06:00"), { caller: "test" });
      expect(early.flagged).toEqual([]);
      await setNow(at(D4, "12:00"));
      const { plan, rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Raise the winner.", actions: [{ move_id: `budget_increase:${UP}` }] }, at(D4, "12:00"), "test"));
      expect(rejected).toEqual([]);
      const [inc] = await db()<{ id: string }[]>`select id from plan_actions where plan_id = ${plan.id}`;
      // after noon its baseline days lose every purchase; the ad set itself is unchanged on Meta
      await db()`update insights_daily set actions = '{"purchase":0}', action_values = '{"purchase":0}' where object_meta_id = ${UP}`;
      const noon = await refreshData(brand, at(D4, "12:05"), { caller: "test" });
      expect(noon.flagged).toEqual([]);

      await setNow(at(D4, "18:00"));
      const c = countingFactory();
      const r = await refreshData(brand, at(D4, "18:00"), { caller: "test", factory: c.factory });
      expect(c.writes).toEqual([]);
      expect(r.flagged.map((f) => f.actionId)).toEqual([inc.id]);
      expect(r.flagged[0].reason).toMatch(/^No longer qualifies: Holding Recheck winner at .* The next plan is made at 12:00 PM on 2026-12-19\.$/);
      const [row] = await db()<{ review_status: string; invalid_reason: string }[]>`select review_status, invalid_reason from plan_actions where id = ${inc.id}`;
      expect(row).toEqual({ review_status: "invalidated", invalid_reason: r.flagged[0].reason });
    } finally {
      for (const t of earlier) await db()`update discovery_tests set state = ${t.state} where id = ${t.id}`;
      await db()`update discovery_tests set state = 'stopped' where brand_id = ${brand} and idempotency_key = 'rc:up'`;
      await db()`update insights_daily set actions = '{"purchase":2}', action_values = '{"purchase":120000}' where object_meta_id = ${UP}`;
    }
  });

  it("does not look at a plan from another day or one already closed out", async () => {
    const flagged = await sys((tx) => recheckPlans(tx, brand, at("2026-12-15", "18:00")));
    expect(flagged).toEqual([]);
  });
});
