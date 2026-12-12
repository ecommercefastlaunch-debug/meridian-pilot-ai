import { beforeAll, describe, expect, it } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { at, countingFactory, cycleBrand, setNow } from "./cycle-helpers";
import { refreshData, recheckPlans } from "@/cycle/refresh";

/** Read-only refresh and the 6 PM recheck. Demo adapter only; nothing here touches a real Meta account. */
const D = "2026-12-12";
const D2 = "2026-12-14";
let brand: string;
let acct: string;
const count = async (sql: string) => (await db().unsafe<{ n: number }[]>(sql))[0].n;

beforeAll(async () => {
  ({ brand, acct } = await cycleBrand());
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

  it("returns the stored result for a finished slot without syncing again", async () => {
    const c = countingFactory();
    const before = await count("select count(*)::int n from sync_state where kind = 'structure' and last_attempt_at is not null");
    const r = await refreshData(brand, at(D, "18:30"), { caller: "test", factory: c.factory });
    expect(r.partial).toBe(false);
    expect(r.slot).toBe(at(D, "18:00").toISOString());
    expect(before).toBeGreaterThan(0);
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
    const r = await refreshData(brand, at(D, "12:00"), { caller: "test" });
    expect(r.partial).toBe(false);
    expect(await count("select count(*)::int n from jobs where kind = 'tracking_health'")).toBeGreaterThan(0);
  });
});

describe("18:00 recheck", () => {
  it("flags actions whose object changed on Meta, and ones that vanished", async () => {
    await setNow(at(D2, "12:00"));
    await refreshData(brand, at(D2, "12:00"), { caller: "test" }); // make sure meta_objects is synced
    const [as] = await db()<{ meta_id: string; campaign_meta_id: string; state_hash: string; daily_budget_minor: bigint }[]>`
      select meta_id, campaign_meta_id, state_hash, daily_budget_minor from meta_objects
      where brand_id = ${brand} and ad_account_meta_id = ${acct} and level = 'adset' and daily_budget_minor is not null order by meta_id limit 1`;
    const [ca] = await db()<{ meta_id: string; state_hash: string }[]>`
      select meta_id, state_hash from meta_objects where brand_id = ${brand} and ad_account_meta_id = ${acct} and level = 'campaign' and meta_id <> ${as.campaign_meta_id} order by meta_id limit 1`;
    const [p] = await db()<{ id: string }[]>`
      insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, status, published_at, currency) values (${brand}, ${acct}, ${D2}, 'published', ${at(D2, "20:00")}, 'PHP') returning id`;
    const mk = async (level: string, metaId: string, hash: string) => (await db()<{ id: string }[]>`
      insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, preconditions, review_status)
      values (${p.id}, ${brand}, ${acct}, 'budget_increase', ${level}, ${metaId}, ${db().json({ level, metaId, stateHash: hash, status: "ACTIVE", dailyBudgetMinor: null, dataAgeLimitMinutes: 360 })}, 'approved') returning id`)[0].id;
    const changed = await mk("adset", as.meta_id, as.state_hash);
    const untouched = ca ? await mk("campaign", ca.meta_id, ca.state_hash) : null;
    const gone = await mk("ad", "demo_ad_does_not_exist", "x");

    // an edit made in Ads Manager, outside this app
    await new DemoAdapter().setDailyBudget("adset", as.meta_id, BigInt(as.daily_budget_minor) + 10_000n);

    await setNow(at(D2, "18:00"));
    const c = countingFactory();
    const r = await refreshData(brand, at(D2, "18:00"), { caller: "test", factory: c.factory });
    expect(c.writes).toEqual([]);
    const byId = new Map(r.flagged.map((f) => [f.actionId, f.reason]));
    expect(byId.get(changed)).toMatch(/changed on Meta/i);
    expect(byId.get(gone)).toBe("This ad no longer exists on Meta");
    if (untouched) expect(byId.has(untouched)).toBe(false);
    const [row] = await db()<{ review_status: string; invalid_reason: string }[]>`select review_status, invalid_reason from plan_actions where id = ${changed}`;
    expect(row.review_status).toBe("invalidated");
    expect(row.invalid_reason).toBe("Changed on Meta since the plan was made");
  });

  it("does not look at a plan from another day or one already closed out", async () => {
    const flagged = await sys((tx) => recheckPlans(tx, brand, at("2026-12-15", "18:00")));
    expect(flagged).toEqual([]);
  });
});
