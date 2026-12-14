import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, setNow } from "./cycle-helpers";
import { syncInsights, syncStructure } from "@/domain/sync";
import { accountContext, preflight } from "@/domain/guards";
import { effectivePolicy } from "@/domain/policy";
import { resetSimClock } from "@/lib/clock";

/**
 * One time source: sync stamps and the freshness check read the same application clock (simulated in demo),
 * so data synced at a simulated 6 PM is four hours old at a simulated 10 PM. Demo adapter only; nothing reaches Meta.
 */

let brand: string;
let acct: string;

beforeAll(async () => {
  ({ brand, acct } = await cycleBrand());
});
afterAll(async () => {
  await resetSimClock(db());
});

describe("one time source", () => {
  it("sync stamps follow the application clock", async () => {
    const six = at("2026-12-20", "18:00"); await setNow(six);
    await syncStructure(brand, acct); await syncInsights(brand, acct);
    const rows = await db()<{ kind: string; last_attempt_at: Date; last_success_at: Date }[]>`select kind, last_attempt_at, last_success_at from sync_state where brand_id = ${brand} and ad_account_meta_id = ${acct} order by kind`;
    // structure, the daily results, and exact-window reach, which has a stamp of its own
    expect(rows.map((r) => r.kind)).toEqual(["insights", "insights_window", "structure"]);
    for (const r of rows) for (const t of [r.last_attempt_at, r.last_success_at]) expect(Math.abs(t.getTime() - six.getTime())).toBeLessThan(60_000);
    const [i] = await db()<{ f: Date }[]>`select max(fetched_at) as f from insights_daily where ad_account_meta_id = ${acct}`;
    expect(Math.abs(i.f.getTime() - six.getTime())).toBeLessThan(60_000);
  });
  it("data synced at 18:00 is 240 minutes old at 22:00 and blocks a spend action", async () => {
    await setNow(at("2026-12-20", "22:00"));
    const reasons = await sys(async (tx) => preflight(tx, { ctx: await accountContext(tx, brand, acct), action: "change_budget", actor: { kind: "agent", id: "cycle" }, policy: await effectivePolicy(tx, brand, acct), target: null }));
    expect(reasons).toContain("Stale structure data (last good sync 240 min ago, limit 180 min)");
    expect(reasons).toContain("Stale insights data (last good sync 240 min ago, limit 180 min)");
  });
});
