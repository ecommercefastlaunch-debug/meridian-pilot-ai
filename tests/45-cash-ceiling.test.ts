import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, measurableStep, setNow, stampSync } from "./cycle-helpers";
import { budgetHeadroom, cashCeiling, overdelivered, remainingDays, reserveBudget, testWindowDays, worstCaseLiability } from "@/domain/budget";
import { createProposal } from "@/domain/proposals";
import { executeProposal } from "@/domain/executor";
import { effectivePolicy } from "@/domain/policy";
import { movesInputFor } from "@/cycle/evidence";
import { allowedMoves } from "@/cycle/moves";
import { loadCycle } from "@/ui/autopilot-data";
import { revokeCycleAuthorization } from "@/cycle/authorization";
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
  let owner: { id: string; role: "owner" };

  beforeAll(async () => {
    ({ brand, acct, ids, owner } = await cycleBrand());
    // the authorization began two days before `now`, so its period covers the insight below
    await db()`update cycle_authorizations set created_at = ${at("2026-12-10", "09:00")} where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
    const seed = cycleSeed(brand, acct, ids, at("2026-12-12", "06:00"));
    await seed.adset("cc_adset", "cc_campaign", "Cash ceiling ad set", 100_000n);
    await seed.insight("cc_adset", "2026-12-11", 80_000n, 1);
  }, 120_000);

  /** The active authorization's policy version, where the ceiling lives. */
  const version = async () => (await db()<{ version: string }[]>`select policy_version_id as version from cycle_authorizations where brand_id = ${brand} and revoked_at is null`)[0].version;
  const setCeiling = async (v: bigint | null) => { await db()`update policy_versions set lifetime_envelope_minor = ${v} where id = ${await version()}`; };

  it("delayed spend: spend reported later raises the liability by exactly that amount", async () => {
    await setCeiling(100_000_000n); // liability is only measured when a ceiling is set
    try {
      const before = await sys((tx) => cashCeiling(tx, brand, acct, now));
      await db()`update insights_daily set spend_minor = spend_minor + 50000 where object_meta_id = 'cc_adset' and date = '2026-12-11'`;
      const after = await sys((tx) => cashCeiling(tx, brand, acct, now));
      expect(after.liabilityMinor - before.liabilityMinor).toBe(50_000n);
    } finally { await setCeiling(null); }
  });

  it("another brand's managed ad set, spend and held reservation on the same ad account do not change this brand's result", async () => {
    await setCeiling(100_000_000n);
    const other = ids.brands.shop;
    try {
      const before = await sys((tx) => cashCeiling(tx, brand, acct, now));
      expect(before.spentMinor).toBeGreaterThan(0n);
      await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, daily_budget_minor, is_budget_owner, management)
        values (${other}, ${acct}, 'campaign', 'cc_other_c', null, 'cc_other_c', 'Other brand campaign', 'ACTIVE', 'ACTIVE', null, false, 'managed'),
               (${other}, ${acct}, 'adset', 'cc_other', 'cc_other_c', 'cc_other_c', 'Other brand ad set', 'ACTIVE', 'ACTIVE', 700000, true, 'managed')`;
      await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
        values (${other}, ${acct}, 'adset', 'cc_other', '2026-12-11', 'PHP', 900000, 1000, 20, '{}', '{}', ${now})`;
      const [prop] = await db()<{ id: string }[]>`
        insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status)
        values (${other}, 'change_budget', 'adset', 'cc_other', '{}', 'Other brand', 'test', 'test', 'h-cc', 'cc:other', 'executing') returning id`;
      await db()`insert into budget_reservations (brand_id, tenant_id, proposal_id, ad_account_meta_id, budget_owner_meta_id, currency, daily_delta_minor, account_date)
        values (${other}, ${ids.tenantId}, ${prop.id}, ${acct}, 'cc_other', 'PHP', 500000, '2026-12-12')`;
      try {
        expect(await sys((tx) => cashCeiling(tx, brand, acct, now))).toEqual(before);
      } finally {
        await db()`delete from proposals where id = ${prop.id}`;
        await db()`delete from insights_daily where object_meta_id = 'cc_other'`;
        await db()`delete from meta_objects where meta_id in ('cc_other', 'cc_other_c')`;
      }
    } finally { await setCeiling(null); }
  });

  it("the authorization form reads spent so far and the ceiling only when a ceiling is active", async () => {
    const view = async () => (await sys((tx) => loadCycle(tx, brand, now))).accounts.find((a) => a.id === acct)!;
    expect(await view()).toMatchObject({ cashCeilingMinor: null, cashSpentMinor: null });
    await setCeiling(5_000_000n);
    try {
      const cc = await sys((tx) => cashCeiling(tx, brand, acct, now));
      expect(cc.spentMinor).toBeGreaterThan(0n);
      expect(await view()).toMatchObject({ cashCeilingMinor: 5_000_000n, cashSpentMinor: cc.spentMinor });
    } finally { await setCeiling(null); }
  });

  it("after the owner ends the authorization, the form still shows spent so far, so a new save's fresh total is no surprise", async () => {
    const view = async () => (await sys((tx) => loadCycle(tx, brand, now))).accounts.find((a) => a.id === acct)!;
    const id = (await db()<{ id: string }[]>`select id from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`)[0].id;
    await setCeiling(5_000_000n);
    try {
      expect(await view()).toMatchObject({ cashCeilingMinor: 5_000_000n, cashEnded: false });
      const cc = await sys((tx) => cashCeiling(tx, brand, acct, now));
      await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, now));
      expect(await view()).toMatchObject({ authorization: null, cashCeilingMinor: 5_000_000n, cashSpentMinor: cc.spentMinor, cashEnded: true });
      // spend after the day it ended is not "under" it: two days later the figure is the same
      await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
        values (${brand}, ${acct}, 'adset', 'cc_adset', '2026-12-14', 'PHP', 70000, 1000, 20, '{}', '{}', ${now})`;
      const later = new Date(now.getTime() + 2 * 86_400_000);
      expect((await sys((tx) => loadCycle(tx, brand, later))).accounts.find((a) => a.id === acct)).toMatchObject({ cashSpentMinor: cc.spentMinor, cashEnded: true });
    } finally {
      await db()`delete from insights_daily where object_meta_id = 'cc_adset' and date = '2026-12-14'`;
      await db()`update cycle_authorizations set revoked_at = null where id = ${id}`;
      await setCeiling(null);
    }
  });

  it("a null ceiling is not a block", async () => {
    expect(await sys((tx) => cashCeiling(tx, brand, acct, now))).toMatchObject({ ceilingMinor: null, roomMinor: null, blocked: null });
  });

  it("a test that exactly fits at noon is accepted by the cutoff's reservation for its window; one centavo less room holds it at noon", async () => {
    const TEN = at("2026-12-12", "22:00");
    const TEST_DAILY = 30_000n; // cycleBrand's PHP 300 per test, 5 days per test
    // the cycle test's schedule window: from its start to the same time 5 days later, so it touches 6 account days
    const window = { start: at("2026-12-12", "22:30"), end: at("2026-12-17", "22:30") };
    await setCeiling(100_000_000n); // measured only under a ceiling; the liability does not depend on its amount
    const cc = await sys((tx) => cashCeiling(tx, brand, acct, now));
    const days = testWindowDays(5, cc.daysToExpiry!);
    expect(days).toBe(6);
    expect(remainingDays({ startTime: window.start, endTime: window.end }, TEN, cc.expiresAt, tz)).toBe(days);
    const need = overdelivered(TEST_DAILY, days);
    const noon = async () => {
      const input = await sys((tx) => movesInputFor(tx, brand, acct, now));
      return allowedMoves({ ...input, committedTestMinor: 0n, candidates: [{ key: "k1", sourceType: "drive", sourceRef: "v1", assetVersion: "asset:1", offerId: null, assetId: "cc_asset", postId: null, name: "Cash test", rank: 1, why: "Approved", hypothesis: "h", audienceRef: "broad", audienceName: "a broad audience", funnel: "prospecting", route: "ranked", organic: null }] });
    };
    const reserve = (proposalId: string) => sys(async (tx) => reserveBudget(tx, {
      tenantId: ids.tenantId, brandId: brand, proposalId, adAccountId: acct, budgetOwnerMetaId: null, currency: "PHP", dailyDeltaMinor: TEST_DAILY,
      accountDate: "2026-12-12", policy: await effectivePolicy(tx, brand, acct, null, TEN), isExperiment: true, window,
    }, TEN)).catch((e: { code?: string }) => {
      if (e.code === "23503") return { ok: true as const }; // every check passed and the insert ran; the made-up proposal id is all it refused
      throw e;
    });
    try {
      await setCeiling(cc.liabilityMinor + need);
      const fits = await noon();
      expect(fits.moves.filter((m) => m.kind === "launch_test").map((m) => m.assetId)).toEqual(["cc_asset"]);
      expect(await reserve("00000000-0000-0000-0000-000000000001")).toMatchObject({ ok: true });

      await setCeiling(cc.liabilityMinor + need - 1n);
      const held = await noon();
      expect(held.moves.some((m) => m.kind === "launch_test")).toBe(false);
      expect(held.holds.find((h) => h.subject === "Cash test")?.reason).toMatch(/^Cash ceiling:/);
      const refused = await reserve("00000000-0000-0000-0000-000000000002");
      expect(refused.ok).toBe(false);
      expect((refused as { reason: string }).reason).toMatch(/^Cash ceiling:/);
    } finally {
      await setCeiling(null);
    }
  });

  describe("a promotion that also moves the end date (final wave I4)", () => {
    const actor = () => ({ kind: "user" as const, id: ids.users.owner, role: "owner" as const });
    /** A budget change that moves the ad set's end date to the authorization's last day, as a promotion does. */
    const promotion = async (adset: string, next: bigint, end: Date) => (await sys((tx) => createProposal(tx, {
      brandId: brand, action: "change_budget", targetMetaId: adset, adAccountId: acct,
      params: { new_daily_budget_minor: next.toString(), new_end_time: end.toISOString() }, rationale: "promotion", evidence: {}, dataWindow: {},
      spendAtRiskMinor: next, currency: "PHP", ruleRef: "t", proposedBy: `user:${ids.users.owner}`,
    }))).proposal;

    beforeAll(async () => {
      await measurableStep(brand, { id: ids.users.owner }, 50); // a 50% raise is within the per-change limit
      const seed = cycleSeed(brand, acct, ids, at("2026-12-12", "06:00"));
      // a running test that ends in two days, and one whose end has already passed (Meta no longer delivers it)
      await seed.adset("cc_promo", "cc_promo_c", "Promoted test", 30_000n);
      await db()`update meta_objects set end_time = ${at("2026-12-14", "12:00")} where meta_id = 'cc_promo'`;
      await seed.adset("cc_ended", "cc_ended_c", "Ended test", 30_000n);
      await db()`update meta_objects set end_time = ${at("2026-12-11", "12:00")} where meta_id = 'cc_ended'`;
      await setNow(now);
      await stampSync(brand, acct, now);
    });

    it("the executor charges the cash ceiling for the longer run, not only the increment", async () => {
      await setCeiling(100_000_000n);
      const cc = await sys((tx) => cashCeiling(tx, brand, acct, now));
      const end = cc.expiresAt!;
      const increment = overdelivered(15_000n, cc.daysToExpiry!);
      const longer = overdelivered(45_000n, remainingDays({ startTime: null, endTime: end }, now, end, tz)!)
        - overdelivered(30_000n, remainingDays({ startTime: null, endTime: at("2026-12-14", "12:00") }, now, end, tz)!);
      expect(longer).toBeGreaterThan(increment);
      try {
        // room for the increment to the last day, but not for the PHP 450 budget it will run at until then
        await setCeiling(cc.liabilityMinor + increment);
        const p = await promotion("cc_promo", 45_000n, end);
        const r = await executeProposal(p.id, actor());
        expect(r.status).toBe("blocked");
        expect(r.detail).toMatch(/^Cash ceiling:/);
        expect((await db()<{ n: number }[]>`select count(*)::int as n from budget_reservations where proposal_id = ${p.id}`)[0].n).toBe(0);
      } finally {
        await setCeiling(null);
      }
    });

    it("a resume raises no budget, so the per-change limit passes it; its whole budget must still fit the daily limits and the cash ceiling", async () => {
      await cycleSeed(brand, acct, ids, at("2026-12-12", "06:00")).adset("cc_paused", "cc_paused_c", "Paused winner", 30_000n);
      await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED', pause_reason = 'agent' where meta_id = 'cc_paused'`;
      const [{ expires }] = await db()<{ expires: Date }[]>`select expires_at as expires from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
      const resume = async (n: number) => (await sys((tx) => createProposal(tx, {
        brandId: brand, action: "resume", targetMetaId: "cc_paused", adAccountId: acct, params: { new_end_time: expires.toISOString(), n }, rationale: "promotion",
        evidence: {}, dataWindow: {}, spendAtRiskMinor: 30_000n, currency: "PHP", ruleRef: "t", proposedBy: `user:${ids.users.owner}`,
      }))).proposal;
      const [{ limit }] = await db()<{ limit: bigint }[]>`select daily_limit_minor as limit from portfolio_limits where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
      const used = await sys(async (tx) => {
        const h = await budgetHeadroom(tx, { tenantId: ids.tenantId, brandId: brand, adAccountId: acct, budgetOwnerMetaId: "cc_paused", currency: "PHP", policy: await effectivePolicy(tx, brand, acct, null, now) }, now);
        if (!h.ok) throw new Error(h.reason);
        return h.checks.find((c) => c.scope === "portfolio")!.used;
      });
      try {
        // the whole PHP 300 is more than the 50% per-change limit of a PHP 300 budget, yet the limit is not what stops it
        const fits = await executeProposal((await resume(1)).id, actor());
        expect(fits.detail).not.toMatch(/per-change limit/);
        expect(fits.status).toBe("failed"); // past every check: the write is attempted (this mirror-only ad set is not on Meta)
        // room for PHP 200 a day: the PHP 300 it adds when switched on does not fit
        await db()`update portfolio_limits set daily_limit_minor = ${used + 20_000n} where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
        const envelope = await executeProposal((await resume(2)).id, actor());
        expect(envelope).toMatchObject({ status: "blocked" });
        expect(envelope.detail).toMatch(/^portfolio limit: .* \+ PHP 300\.00 new/);
        await db()`update portfolio_limits set daily_limit_minor = ${limit} where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
        // the cash ceiling: room for less than its whole budget to the new end date
        await setCeiling(100_000_000n);
        const cc = await sys((tx) => cashCeiling(tx, brand, acct, now));
        const need = overdelivered(30_000n, remainingDays({ startTime: null, endTime: expires }, now, expires, tz)!);
        await setCeiling(cc.liabilityMinor + need - 1n);
        const cash = await executeProposal((await resume(3)).id, actor());
        expect(cash).toMatchObject({ status: "blocked" });
        expect(cash.detail).toMatch(/^Cash ceiling:/);
      } finally {
        await db()`update portfolio_limits set daily_limit_minor = ${limit} where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
        await setCeiling(null);
      }
    });

    it("an ad set past its end is revived at its whole new budget against the daily limits", async () => {
      const [{ limit }] = await db()<{ limit: bigint }[]>`select daily_limit_minor as limit from portfolio_limits where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
      const used = await sys(async (tx) => {
        const h = await budgetHeadroom(tx, { tenantId: ids.tenantId, brandId: brand, adAccountId: acct, budgetOwnerMetaId: "cc_ended", currency: "PHP", policy: await effectivePolicy(tx, brand, acct, null, now) }, now);
        if (!h.ok) throw new Error(h.reason);
        return h.checks.find((c) => c.scope === "portfolio")!.used;
      });
      try {
        // the portfolio has room for the PHP 150 increment, not for the PHP 450 a day the ad set spends again once its end moves
        await db()`update portfolio_limits set daily_limit_minor = ${used + 20_000n} where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
        const [{ expires }] = await db()<{ expires: Date }[]>`select expires_at as expires from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
        const p = await promotion("cc_ended", 45_000n, expires);
        const r = await executeProposal(p.id, actor());
        expect(r.status).toBe("blocked");
        expect(r.detail).toMatch(/^portfolio limit: .* \+ PHP 450\.00 new/);
      } finally {
        await db()`update portfolio_limits set daily_limit_minor = ${limit} where tenant_id = ${ids.tenantId} and currency = 'PHP'`;
      }
    });
  });
});
