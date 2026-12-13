import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, setNow } from "./cycle-helpers";
import { decisionEvidence, movesInputFor } from "@/cycle/evidence";
import { recordDecision } from "@/autopilot/decisions";
import type { DemoIds } from "@/demo/seed";

/**
 * The noon evidence bundle for one ad account. Demo data only; nothing here reads or writes Meta.
 * Own file (not tests/32) so this brand is not shared with the refresh tests, which move a grant and mock a module.
 */
const D = "2026-12-12";
const NOW = at(D, "12:00");
const SCALE = "as_ev_scale";
const SCALE_CAMPAIGN = "c_ev_scale";
const TEST = "as_ev_test";
const PHP = (n: number) => BigInt(Math.round(n * 100));
let brand: string;
let acct: string;
let ids: DemoIds;

let seed: ReturnType<typeof cycleSeed>;
const insight = (...a: Parameters<typeof seed.insight>) => seed.insight(...a);
const adset = (...a: Parameters<typeof seed.adset>) => seed.adset(...a);
const discoveryTest = (...a: Parameters<typeof seed.discoveryTest>) => seed.discoveryTest(...a);

beforeAll(async () => {
  ({ brand, acct, ids } = await cycleBrand());
  seed = cycleSeed(brand, acct, ids, at(D, "11:30")); // fresh: within the 180-minute data age limit at noon
  await setNow(NOW);

  // A scaling ad set (a promoted test) whose budget went PHP 1,000 -> PHP 1,200 on Dec 6 (Manila).
  // 72 h conversion lag: matured through Dec 9. Before: Dec 3-5, PHP 3,000 for 10 purchases.
  // After: Dec 7-9, PHP 4,000 for 11 purchases. +PHP 1,000 for +1 purchase: RD's acceptance case.
  await adset(SCALE, SCALE_CAMPAIGN, "Masterclass winner", PHP(1200));
  const scalingTest = await discoveryTest({ adset: SCALE, campaign: SCALE_CAMPAIGN, state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "ev:scale" });
  for (const [d, p] of [["2026-12-03", 4], ["2026-12-04", 3], ["2026-12-05", 3]] as const) await insight(SCALE, d, PHP(1000), p);
  for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 3]] as const) await insight(SCALE, d, PHP(s), p);
  const [prop] = await db()<{ id: string }[]>`
    insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at)
    values (${brand}, 'change_budget', 'adset', ${SCALE}, ${db().json({ new_daily_budget_minor: String(PHP(1200)) })}, 'Promote', 'autopilot.promote', 'agent:autopilot', 'h-ev', 'ev:promote', 'executed', ${at("2026-12-06", "10:00")})
    returning id`;
  await sys((tx) => recordDecision(tx, { brandId: brand, key: "ev:promote", kind: "promote", adAccountId: acct, adsetMetaId: SCALE, testId: scalingTest, rationale: "Promoted to scaling.",
    oldValue: String(PHP(1000)), newValue: String(PHP(1200)), currency: "PHP", ruleRef: "autopilot.promote", status: "executed", proposalId: prop.id }));

  // A test past its approved 5 days: the rules may pause it.
  await adset(TEST, "c_ev_test", "Masterclass test 1", PHP(300));
  await discoveryTest({ adset: TEST, campaign: "c_ev_test", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "ev:test" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await insight(TEST, d, PHP(200), 0);

  // A lesson from an earlier day.
  await sys((tx) => recordDecision(tx, { brandId: brand, key: "ev:lesson", kind: "hold", adAccountId: acct, rationale: "Held the winner: the extra spend did not pay for itself.",
    ruleRef: "autopilot.marginal", status: "held" }));
});

describe("evidence", () => {
  it("evidence lists allowed moves and prior lessons and holds no customer data", async () => {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.allowedMoves.length).toBeGreaterThan(0);
    expect(e.priorLessons.some((l) => l.lesson.includes("did not pay for itself"))).toBe(true);
    expect(JSON.stringify(e)).not.toMatch(/@|phone|email/i);
    // JSON-safe for MCP: no bigint (stringify would throw) and no Date objects (they would not round-trip)
    expect(JSON.parse(JSON.stringify(e))).toEqual(e);
    expect(e.account).toMatchObject({ id: acct, currency: "PHP", timezone: "Asia/Manila" });
    expect(e.cycleDate).toBe(D);
    expect(e.authorization).toMatchObject({ dailyBudgetMinor: String(PHP(5000)), dailyBudget: "PHP 5,000.00" });
    expect(e.economics).toMatchObject({ currency: "PHP", maxCppMinor: String(PHP(400)), maxCpp: "PHP 400.00", basis: "verified" });
    expect(e.skill.version).toBeTruthy();
    expect(e.skill.guidance.length).toBeGreaterThan(0);
    expect(e.skill.guidance.length).toBeLessThanOrEqual(6000);
    for (const l of e.priorLessons) expect(l.lesson.length).toBeLessThanOrEqual(300);
  });

  it("the test past its approved limit gets a pause; windows cover only managed ad sets, each once", async () => {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.allowedMoves.find((m) => m.moveId === `pause:${TEST}`)).toMatchObject({ kind: "pause", spendImpactMinor: String(-PHP(300)) });
    const metaIds = e.windows.map((w) => w.metaId);
    expect([...metaIds].sort()).toEqual([SCALE, TEST].sort());
    const w = e.windows.find((x) => x.metaId === SCALE)!;
    expect(w.sinceChange).toMatchObject({ from: "2026-12-07", to: "2026-12-11" });
    expect(w.last7).toMatchObject({ from: "2026-12-05", to: "2026-12-11" });
    expect(w.yesterday).toMatchObject({ from: "2026-12-11", to: "2026-12-11", matured: false });
    expect(e.tests.map((t) => t.state).sort()).toEqual(["scaling", "testing"]);
    expect(e.tests.find((t) => t.state === "testing")!.verdict).toMatchObject({ state: "stopped", pause: true });
    // a scaling ad set is never also treated as a test
    expect(e.allowedMoves.filter((m) => m.metaId === SCALE).map((m) => m.kind)).not.toContain("pause");
    expect(e.ledger).toMatchObject({ allocationMinor: String(PHP(1000)), committedMinor: String(PHP(300)), openSlots: 2, unassignedMinor: String(PHP(100)) });
  });

  it("RD's acceptance case: +PHP 1,000 for +1 purchase after the last change is held, not scaled", async () => {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.allowedMoves.find((m) => m.metaId === SCALE && m.kind === "budget_increase")).toBeUndefined();
    const hold = e.holds.find((h) => h.subject === "Masterclass winner");
    expect(hold?.reason).toContain("PHP 1,000");
    expect(hold?.reason).toMatch(/incremental cost per purchase PHP 1,000\.00 is above PHP 400\.00/);
  });

  it("is deterministic for the same data and time", async () => {
    const a = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    const b = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(b.allowedMoves).toEqual(a.allowedMoves);
    expect(b).toEqual(a);
  });

  it("an authorization limited to other campaigns leaves the scaling ad set out", async () => {
    await db()`update cycle_authorizations set campaign_ids = ${["c_somewhere_else"]} where brand_id = ${brand} and revoked_at is null`;
    try {
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
      expect(e.allowedMoves.some((m) => m.metaId === SCALE)).toBe(false);
      expect(e.windows.some((w) => w.metaId === SCALE)).toBe(false);
      expect(e.holds.find((h) => h.subject === "Masterclass winner")?.reason).toMatch(/not in the campaigns your standing authorization covers/i);
      // still spending, so it still counts against the scaling envelope
      expect((await sys((tx) => movesInputFor(tx, brand, acct, NOW))).otherScalingCommittedMinor).toBe(PHP(1200));
    } finally {
      await db()`update cycle_authorizations set campaign_ids = null where brand_id = ${brand} and revoked_at is null`;
    }
  });

  describe("fix round 1", () => {
    const cleanup = async () => {
      await db()`delete from discovery_tests where brand_id = ${brand} and idempotency_key like 'fx:%'`;
      await db()`delete from meta_objects where brand_id = ${brand} and meta_id like 'as_fx_%'`;
      await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id like 'as_fx_%'`;
      await db()`update cycle_authorizations set campaign_ids = null where brand_id = ${brand} and revoked_at is null`;
    };

    it("a second account's running tests do not reduce this account's open slots", async () => {
      try {
        await discoveryTest({ adset: "as_fx_other", campaign: "c_fx_other", state: "testing", daily: PHP(300), startedAt: at("2026-12-10", "10:00"), key: "fx:other1", account: "act_demo_us" });
        await discoveryTest({ adset: "as_fx_other2", campaign: "c_fx_other2", state: "testing", daily: PHP(300), startedAt: at("2026-12-10", "10:00"), key: "fx:other2", account: "act_demo_us" });
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.ledger).toMatchObject({ committedMinor: String(PHP(300)), openSlots: 2 });
      } finally { await cleanup(); }
    });

    it("excluded scaling ad sets still count against the envelope; unknown spending holds promotions", async () => {
      try {
        // a winner ready to scale: PHP 800 for 8 purchases since Dec 8
        await adset("as_fx_ready", "c_fx_ready", "Masterclass ready test", PHP(300));
        await discoveryTest({ adset: "as_fx_ready", campaign: "c_fx_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-08", "10:00"), key: "fx:ready" });
        for (const d of ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await insight("as_fx_ready", d, PHP(200), 2);
        const promoted = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(promoted.allowedMoves.find((m) => m.moveId === "budget_increase:as_fx_ready")).toBeTruthy();

        // a PHP 3,000 scaling ad set outside the authorized campaigns: 1,200 + 3,000 > the PHP 3,900 envelope
        await adset("as_fx_big", "c_fx_big", "Big winner elsewhere", PHP(3000));
        await discoveryTest({ adset: "as_fx_big", campaign: "c_fx_big", state: "scaling", daily: PHP(3000), startedAt: at("2026-11-20", "10:00"), key: "fx:big" });
        await db()`update cycle_authorizations set campaign_ids = ${[SCALE_CAMPAIGN]} where brand_id = ${brand} and revoked_at is null`;
        const input = await sys((tx) => movesInputFor(tx, brand, acct, NOW));
        expect(input.otherScalingCommittedMinor).toBe(PHP(3000));
        expect(input.scalingExposureUnknown).toBe(false);
        const full = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(full.allowedMoves.filter((m) => m.metaId === "as_fx_ready" && (m.kind === "budget_increase" || m.kind === "resume"))).toEqual([]);
        expect(full.holds.find((h) => h.subject === "Masterclass ready test")?.reason).toMatch(/^Ready to scale, but the ad sets on the scaling budget already use PHP 4,200\.00/);

        // a campaign-budget scaling ad set whose campaign is not synced: what it spends is unknown
        await db()`update cycle_authorizations set campaign_ids = null where brand_id = ${brand} and revoked_at is null`;
        await db()`delete from discovery_tests where brand_id = ${brand} and idempotency_key = 'fx:big'`;
        await adset("as_fx_cbo", "c_fx_cbo", "Campaign budget winner", null, { campaign: false }); // its campaign is not synced
        await discoveryTest({ adset: "as_fx_cbo", campaign: "c_fx_cbo", state: "scaling", daily: PHP(500), startedAt: at("2026-11-20", "10:00"), key: "fx:cbo" });
        const unknown = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect((await sys((tx) => movesInputFor(tx, brand, acct, NOW))).scalingExposureUnknown).toBe(true);
        expect(unknown.allowedMoves.filter((m) => m.kind === "budget_increase" || m.kind === "resume")).toEqual([]);
        expect(unknown.holds.find((h) => h.subject === "Masterclass ready test")?.reason).toMatch(/^Spending on some managed ad sets is unknown; sync first\./);
        expect(unknown.allowedMoves.find((m) => m.moveId === `pause:${TEST}`)).toBeTruthy(); // protective pauses still offered
      } finally { await cleanup(); }
    });

    it("a scaling ad set of another offer is held, and its budget still counts", async () => {
      try {
        await adset("as_fx_shop", "c_fx_shop", "Shop winner", PHP(500));
        await discoveryTest({ adset: "as_fx_shop", campaign: "c_fx_shop", state: "scaling", daily: PHP(500), startedAt: at("2026-11-20", "10:00"), key: "fx:shop", offer: ids.offers.shop });
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.holds.find((h) => h.subject === "Shop winner")?.reason).toBe("Economics for this offer differ from the plan's offer; set them per offer first.");
        expect(e.allowedMoves.some((m) => m.metaId === "as_fx_shop")).toBe(false);
        expect((await sys((tx) => movesInputFor(tx, brand, acct, NOW))).otherScalingCommittedMinor).toBe(PHP(500));
      } finally { await cleanup(); }
    });

    it("a ready test of another offer is not promoted, but is still paused at its limit", async () => {
      const MSG = "Economics for this offer differ from the plan's offer; set them per offer first.";
      try {
        // 8 purchases for PHP 800 since Dec 8: ready to scale under the shop offer's rules, not under the plan's
        await adset("as_fx_shopready", "c_fx_shopready", "Shop ready test", PHP(300));
        await discoveryTest({ adset: "as_fx_shopready", campaign: "c_fx_shopready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-08", "10:00"), key: "fx:shopready", offer: ids.offers.shop });
        for (const d of ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await insight("as_fx_shopready", d, PHP(200), 2);
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.allowedMoves.filter((m) => m.metaId === "as_fx_shopready")).toEqual([]);
        expect(e.holds.find((h) => h.subject === "Shop ready test")?.reason).toBe(MSG);

        // past its approved 5 days: the pause is still offered
        await db()`update discovery_tests set started_at = ${at("2026-12-06", "10:00")} where brand_id = ${brand} and idempotency_key = 'fx:shopready'`;
        const limit = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(limit.allowedMoves.filter((m) => m.metaId === "as_fx_shopready").map((m) => m.moveId)).toEqual(["pause:as_fx_shopready"]);
        expect(limit.holds.find((h) => h.subject === "Shop ready test")?.reason).toBe(MSG);
      } finally { await cleanup(); }
    });

    it("an account without a known currency or time zone must be synced first", async () => {
      const restore = () => db()`update meta_assets set currency = 'PHP', timezone_name = 'Asia/Manila' where kind = 'ad_account' and meta_id = ${acct}`;
      try {
        await db()`update meta_assets set timezone_name = null where kind = 'ad_account' and meta_id = ${acct}`;
        await expect(sys((tx) => decisionEvidence(tx, brand, acct, NOW))).rejects.toThrow("Sync this ad account first");
        await restore();
        await db()`update meta_assets set currency = null where kind = 'ad_account' and meta_id = ${acct}`;
        await expect(sys((tx) => decisionEvidence(tx, brand, acct, NOW))).rejects.toThrow("Sync this ad account first");
      } finally { await restore(); }
    });
  });

  it.fails("a structured previous budget written by the cycle is read back", async () => {
    // the cycle itself raised the scaling ad set PHP 1,000 -> PHP 1,200 on Dec 10 and recorded the budgets as { dailyBudgetMinor }
    const [prop] = await db()<{ id: string }[]>`
      insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at)
      values (${brand}, 'change_budget', 'adset', ${SCALE}, ${db().json({ new_daily_budget_minor: String(PHP(1200)) })}, 'Raise the winner', 'cycle:budget_increase', 'agent:cycle', 'h-ev-x', 'ev:cycle-x', 'executed', ${at("2026-12-10", "22:00")})
      returning id`;
    try {
      await sys((tx) => recordDecision(tx, { brandId: brand, key: "cycle:x", kind: "increase", adAccountId: acct, adsetMetaId: SCALE, rationale: "Raise the winner",
        oldValue: { dailyBudgetMinor: "100000" }, newValue: { dailyBudgetMinor: "120000" }, currency: "PHP", ruleRef: "cycle:budget_increase", status: "executed", proposalId: prop.id }));
      const input = await sys((tx) => movesInputFor(tx, brand, acct, NOW));
      expect(input.scaling.map((l) => l.adsetMetaId)).toEqual([SCALE]);
      expect(input.scaling[0].previousBudgetMinor).toBe(100000n); // fails until Task 10 reads the structured { dailyBudgetMinor } shape
    } finally {
      await db()`delete from autopilot_decisions where brand_id = ${brand} and key = 'cycle:x'`;
      await db()`delete from proposals where id = ${prop.id}`;
    }
  });

  it("without an authorization the bundle still returns, with holds only", async () => {
    await db()`update cycle_authorizations set revoked_at = now() where brand_id = ${brand} and revoked_at is null`;
    await seed.candidate("Untested hook", 5); // a candidate waits, yet the missing authorization is the only reason nothing runs
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.authorization).toBeNull();
    expect(e.allowedMoves).toEqual([]);
    expect(e.holds.length).toBeGreaterThan(0);
    expect(e.holds[0].reason).toMatch(/no standing authorization/i);
    expect(e.holds.map((h) => h.reason)).not.toContain("Confirm the test amount for this account");
  });
});
