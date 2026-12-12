import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, setNow } from "./cycle-helpers";
import { decisionEvidence } from "@/cycle/evidence";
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

async function insight(adset: string, date: string, spend: bigint, purchases: number) {
  await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
    values (${brand}, ${acct}, 'adset', ${adset}, ${date}, 'PHP', ${spend}, 1000, 20, ${db().json({ purchase: purchases })}, ${db().json({ purchase: purchases * 60_000 })}, ${at(D, "11:30")})`; // fresh: within the 180-minute data age limit at noon
}

async function adset(metaId: string, campaign: string, name: string, budget: bigint) {
  await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, daily_budget_minor, is_budget_owner)
    values (${brand}, ${acct}, 'adset', ${metaId}, ${campaign}, ${campaign}, ${name}, 'ACTIVE', 'ACTIVE', ${budget}, true)`;
}

async function discoveryTest(o: { adset: string; campaign: string; state: string; daily: bigint; startedAt: Date; key: string }) {
  const [t] = await db()<{ id: string }[]>`
    insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days,
      campaign_meta_id, adset_meta_id, state, started_at, idempotency_key, created_by)
    values (${brand}, ${ids.offers.masterclass}, ${acct}, 'PHP', 'drive', 'video_ev', 'A Drive creative can sell the masterclass at or below the limit', 'test', ${o.daily}, ${PHP(1200)}, 5,
      ${o.campaign}, ${o.adset}, ${o.state}, ${o.startedAt}, ${o.key}, 'test')
    returning id`;
  return t.id;
}

beforeAll(async () => {
  ({ brand, acct, ids } = await cycleBrand());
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
    } finally {
      await db()`update cycle_authorizations set campaign_ids = null where brand_id = ${brand} and revoked_at is null`;
    }
  });

  it("without an authorization the bundle still returns, with holds only", async () => {
    await db()`update cycle_authorizations set revoked_at = now() where brand_id = ${brand} and revoked_at is null`;
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.authorization).toBeNull();
    expect(e.allowedMoves).toEqual([]);
    expect(e.holds.length).toBeGreaterThan(0);
    expect(e.holds[0].reason).toMatch(/no standing authorization/i);
  });
});
