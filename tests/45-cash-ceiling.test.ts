import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed } from "./cycle-helpers";
import { cashCeiling, remainingDays, worstCaseLiability } from "@/domain/budget";
import type { DemoIds } from "@/demo/seed";

/**
 * The authorization's hard cash ceiling (finish-core decision 2): worst-case remaining liability is the spend already
 * delivered in the period plus 175% of each managed budget owner's daily budget for every remaining account-local day.
 * The allowedMoves case lives in tests/31; the cutoff case in tests/34.
 */
const now = at("2026-12-12", "12:00");
const tz = "Asia/Manila";
const end = (d: string) => at(d, "23:59");

describe("worst-case liability (pure)", () => {
  it("overdelivery: each owner once, at 175% of its daily budget for every remaining account day", () => {
    const o = { metaId: "a", dailyBudgetMinor: 100_000n, startTime: null, endTime: end("2026-12-13") };
    expect(worstCaseLiability({ spentMinor: 0n, owners: [o, { ...o }], heldDailyMinor: 0n, now, expiresAt: end("2026-12-31"), tz })).toEqual({ ok: true, liabilityMinor: 350_000n });
  });

  it("an owner without an end date is bounded by the authorization's last day", () => {
    expect(worstCaseLiability({ spentMinor: 0n, owners: [{ metaId: "a", dailyBudgetMinor: 100_000n, startTime: null, endTime: null }], heldDailyMinor: 0n, now, expiresAt: end("2026-12-14"), tz })).toEqual({ ok: true, liabilityMinor: 525_000n });
  });

  it("no end date and no last day cannot be guaranteed", () => {
    expect(worstCaseLiability({ spentMinor: 0n, owners: [{ metaId: "a", dailyBudgetMinor: 100_000n, startTime: null, endTime: null }], heldDailyMinor: 0n, now, expiresAt: null, tz }))
      .toEqual({ ok: false, reason: "The cash ceiling cannot be guaranteed: a has no end date and the authorization has no last day" });
  });

  it("midnight: 23:50 still counts today, 00:10 does not", () => {
    expect(remainingDays({ startTime: null, endTime: end("2026-12-13") }, at("2026-12-12", "23:50"), null, tz)).toBe(2);
    expect(remainingDays({ startTime: null, endTime: end("2026-12-13") }, at("2026-12-13", "00:10"), null, tz)).toBe(1);
  });
});

describe("cashCeiling (database)", () => {
  let brand: string;
  let acct: string;
  let ids: DemoIds;

  beforeAll(async () => {
    ({ brand, acct, ids } = await cycleBrand());
    // the authorization began two days before `now`, so its period covers the insight below
    await db()`update cycle_authorizations set created_at = ${at("2026-12-10", "09:00")} where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
    const seed = cycleSeed(brand, acct, ids, at("2026-12-12", "06:00"));
    await seed.adset("cc_adset", "cc_campaign", "Cash ceiling ad set", 100_000n);
    await seed.insight("cc_adset", "2026-12-11", 80_000n, 1);
  }, 120_000);

  it("delayed spend: spend reported later raises the liability by exactly that amount", async () => {
    const before = await sys((tx) => cashCeiling(tx, brand, acct, now));
    await db()`update insights_daily set spend_minor = spend_minor + 50000 where object_meta_id = 'cc_adset' and date = '2026-12-11'`;
    const after = await sys((tx) => cashCeiling(tx, brand, acct, now));
    expect(after.liabilityMinor - before.liabilityMinor).toBe(50_000n);
  });

  it("a null ceiling is not a block", async () => {
    expect(await sys((tx) => cashCeiling(tx, brand, acct, now))).toMatchObject({ ceilingMinor: null, roomMinor: null, blocked: null });
  });
});
