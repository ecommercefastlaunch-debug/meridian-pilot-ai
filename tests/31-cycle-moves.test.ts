import { describe, expect, it } from "vitest";
import { assessIncrease, thresholds, type Economics, type IncreaseAssessment, type Thresholds } from "@/autopilot/economics";
import { allowedMoves, CONFIRM_RESERVE, launchMoveId, NEEDS_BASELINE, type BaselineWindow, type CandidateLine, type MovesInput, type ScalingLine, type TestLine } from "@/cycle/moves";
import type { IncreaseStatus } from "@/cycle/increases";
import type { CycleAction } from "@/cycle/authorization";
import { endDateLine } from "@/ui/cycle/labels";
import { calendarFrom, earliestStart } from "@/cycle/calendar";
import { manilaDate } from "@/cycle/clock";

/** Major units (PHP, USD) to minor units. */
const m = (n: number) => BigInt(n) * 100n;
const NOW = new Date("2026-12-12T04:00:00Z"); // noon Manila
/** The earliest start of a test planned today: 30 minutes after tonight's 10 PM run. */
const START = earliestStart(manilaDate(NOW));
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 24 * 3_600_000);
const ALL: CycleAction[] = ["pause", "resume", "budget_decrease", "budget_increase", "launch_test", "schedule_test"];

const econ = (currency: string, revenue: number, desired: number): Economics => ({
  offerId: "o1", version: 1, currency, revenueMinor: m(revenue), refundBp: 0, cogsMinor: 0n, paymentFeeMinor: 0n, fulfillmentMinor: 0n,
  desiredContributionMinor: m(desired), costsKnown: true, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "test", effectiveDate: "2026-12-11",
});

interface W { spend: number; purchases: number; days?: number; matured?: boolean }
const win = (w: W, revenue: number) => ({ spendMinor: m(w.spend), purchases: w.purchases, valueMinor: m(revenue) * BigInt(w.purchases), days: w.days ?? 3, matured: w.matured ?? true });
/** Three full, matured, covered days (Dec 7-9) at the current budget. */
const baseline = (w: W, revenue = 600): BaselineWindow => ({ from: "2026-12-07", to: "2026-12-09", ...win(w, revenue), covered: true });
/** The stored review of an increase: the frozen baseline `before` against the review window `after`. */
const assess = (before: W, after: W, o: { allowReverse?: boolean; revenue?: number } = {}): IncreaseAssessment => assessIncrease({
  baseline: { ...win(before, o.revenue ?? 600), covered: true }, after: { ...win(after, o.revenue ?? 600), covered: true }, thresholds: thresholds(econ("PHP", o.revenue ?? 600, 200), "PHP"),
  currency: "PHP", minPurchases: 3, allowReverse: o.allowReverse ?? false,
});

interface Rec { status: IncreaseStatus; assessment?: IncreaseAssessment | null; previous?: number; next?: number; reason?: string }

/**
 * A scaling line. By default its last increase passed review and the last 3 full days at its budget (`baseline`) were
 * PHP 4,000 for 15 purchases. `previous` is the verified budget before that increase; `record: null` means no record.
 */
/** The offer economics a line is judged on: PHP 600 before ads, PHP 200 wanted (max CPP PHP 400) unless given. */
const th600 = (revenue = 600, desired = 200, currency = "PHP"): Thresholds => thresholds(econ(currency, revenue, desired), currency);

function line(o: { id?: string; budget?: number; recent?: W; previous?: number; lastChange?: Date | null; revenue?: number; record?: Rec | null; baseline?: W | null; neverRaised?: boolean; thresholds?: Thresholds } = {}): ScalingLine {
  const revenue = o.revenue ?? 600;
  const id = o.id ?? "as_win";
  const budget = m(o.budget ?? 1200);
  const rec = o.record === undefined ? { status: "passed" as const } : o.record;
  const lastChange = o.lastChange === undefined ? daysAgo(5) : o.lastChange;
  return {
    adsetMetaId: id, campaignMetaId: "c_win", name: `Ad set ${id}`, dailyBudgetMinor: budget, neverRaised: o.neverRaised ?? false,
    record: rec === null ? null : {
      id: `rec_${id}`, status: rec.status, previousBudgetMinor: m(rec.previous ?? o.previous ?? 1000), newBudgetMinor: rec.next !== undefined ? m(rec.next) : budget,
      effectiveAt: lastChange ?? daysAgo(5), reviewDueAt: new Date("2026-12-11T16:00:00Z"), timezone: "Asia/Manila", statusReason: rec.reason ?? null, assessment: rec.assessment ?? null,
    },
    baseline: o.baseline === null ? null : baseline(o.baseline ?? { spend: 4000, purchases: 15 }, revenue),
    lastChangeAt: lastChange, recent: win(o.recent ?? o.baseline ?? { spend: 4000, purchases: 15 }, revenue), thresholds: o.thresholds ?? th600(revenue),
  };
}

/** The line an increase from `before` to `after` leaves: still being measured until matured, then passed or held by its review. */
function reviewed(o: { before?: W; after?: W; matured?: boolean; revenue?: number; allowReverse?: boolean; thresholds?: Thresholds }): ScalingLine {
  const before = o.before ?? { spend: 3000, purchases: 10 };
  const after = o.after ?? { spend: 4000, purchases: 15 };
  if (o.matured === false) return line({ record: { status: "unresolved" }, baseline: null, revenue: o.revenue, thresholds: o.thresholds });
  const a = assess(before, after, { allowReverse: o.allowReverse, revenue: o.revenue });
  return line({ record: { status: a.verdict === "increase_allowed" ? "passed" : "held", assessment: a }, baseline: after, revenue: o.revenue, thresholds: o.thresholds });
}

function input(o: {
  currency?: string; revenue?: number; desired?: number; before?: W; after?: W; matured?: boolean; scaling?: ScalingLine[]; tests?: TestLine[]; candidates?: CandidateLine[];
  authorized?: CycleAction[]; dailyBudget?: number; reserve?: number | null; testDaily?: number | null; committed?: number; allowReverse?: boolean; minPurchases?: number;
  otherScaling?: number; exposureUnknown?: boolean; cash?: MovesInput["cash"]; authorizationExpiresAt?: Date | null; step?: number;
  maxIncreasePctBp?: number | null; maxIncreaseMinor?: bigint | null; policyCooldown?: number | null;
} = {}): MovesInput {
  const currency = o.currency ?? "PHP";
  const revenue = o.revenue ?? 600;
  return {
    currency, authorized: o.authorized ?? ALL, dailyBudgetMinor: m(o.dailyBudget ?? 5000), reserveMinor: o.reserve === null ? null : m(o.reserve ?? 0),
    testDailyMinor: o.testDaily === null ? null : m(o.testDaily ?? 300),
    scaling: o.scaling ?? (o.before || o.after || o.matured !== undefined
      ? [reviewed({ before: o.before, after: o.after, matured: o.matured, revenue, allowReverse: o.allowReverse, thresholds: th600(revenue, o.desired ?? 200, currency) })] : []),
    tests: o.tests ?? [], candidates: o.candidates ?? [], committedTestMinor: m(o.committed ?? 0), otherScalingCommittedMinor: m(o.otherScaling ?? 0), scalingExposureUnknown: o.exposureUnknown ?? false, scaleStepPct: o.step ?? 20, scaleCooldownHours: 48,
    policyCooldownHours: o.policyCooldown === undefined ? 24 : o.policyCooldown,
    maxIncreasePctBp: o.maxIncreasePctBp === undefined ? (o.step ?? 20) * 100 : o.maxIncreasePctBp, maxIncreaseMinor: o.maxIncreaseMinor ?? null,
    allowReverse: o.allowReverse ?? false, minPurchases: o.minPurchases ?? 3, now: NOW, cash: o.cash ?? null,
    authorizationExpiresAt: o.authorizationExpiresAt === undefined ? new Date("2027-01-12T15:59:59Z") : o.authorizationExpiresAt,
    testMaxDays: 5, conversionLagHours: 72, testMaxSpendCapMinor: m(1200),
  };
}

/** The hold that explains scaling room left over (shown whenever some of the scaling budget is unused). */
const UNUSED = expect.objectContaining({ subject: "Scaling budget", category: "capacity" });

const cands = (n: number): CandidateLine[] => Array.from({ length: n }, (_, k) => ({ key: `k${k + 1}`, sourceType: "drive", sourceRef: `v${k + 1}`, assetVersion: "asset:1", offerId: null, assetId: `asset_${k + 1}`, postId: null, name: `Creative ${k + 1}`, rank: k + 1, why: "Approved Drive creative, not tested yet", hypothesis: "h", audienceRef: "broad", audienceName: "a broad audience", funnel: "prospecting", route: "ranked", organic: null }));

function test(o: Partial<TestLine> = {}): TestLine {
  return {
    testId: "t1", adsetMetaId: "as_test", campaignMetaId: "c_test", name: "Test 1", state: "testing", startedAt: daysAgo(1), pausedAt: null, spendMinor: m(250), dailyBudgetMinor: m(300),
    maxSpendMinor: m(900), maxDays: 3, evidence: { spendMinor: m(250), purchases: 0, valueMinor: 0n, impressions: 2000, linkClicks: 30, days: 1, lastDate: "2026-12-11", fetchedAt: NOW },
    verdict: null, thresholds: th600(), adsetStatus: "ACTIVE", endTime: null, baseline: baseline({ spend: 600, purchases: 6 }), ...o,
  };
}

describe("allowed moves and the profit rule", () => {
  it("RD's acceptance case holds scaling: PHP 600 before ads, PHP 200 wanted, +PHP 1,000 for 1 purchase", () => {
    const r = allowedMoves(input({ revenue: 600, desired: 200, before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 11 } }));
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(r.holds[0].reason).toMatch(/marginal cost per purchase PHP 1,000\.00 against a PHP 400\.00 limit/);
  });

  it("offers a profitable expansion within the step and envelope", () => {
    const r = allowedMoves(input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 } }));
    const inc = r.moves.filter((x) => x.kind === "budget_increase");
    expect(inc).toHaveLength(1);
    const prev = BigInt(inc[0].previous.dailyBudgetMinor as string);
    const next = BigInt(inc[0].proposed.dailyBudgetMinor as string);
    expect(prev).toBe(m(1200));
    expect(next).toBeGreaterThan(prev);
    expect(next * 100n).toBeLessThanOrEqual(prev * 120n);
    expect(inc[0].spendImpactMinor).toBe(next - prev);
    expect(inc[0]).toMatchObject({ moveId: "budget_increase:as_win", level: "adset", metaId: "as_win", fundedBy: [], priority: 30 });
    // judged on the last 3 full days at this budget, which the increase records as its frozen baseline
    expect(inc[0].metrics).toMatchObject({ rule: "increase", increaseKind: "increase", lastIncreaseRecordId: "rec_as_win", baseline: { from: "2026-12-07", to: "2026-12-09", days: 3, spendMinor: "400000", purchases: 15, valueMinor: "900000" } });
    // the rest of the scaling budget is explained, never left silent
    expect(r.holds).toEqual([{ subject: "Scaling budget", category: "capacity", reason: "PHP 2,560.00 of the scaling budget is unused: every ad set that passed took its one step today; the next step waits for its review." }]);
  });

  it("insufficient evidence holds", () => {
    const r = allowedMoves(input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 }, matured: false }));
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(r.holds[0].reason).toBe("The last increase on Ad set as_win is still being measured; review due 2026-12-12.");
  });

  it("funds exactly three PHP 300 tests at PHP 5,000/day and leaves PHP 100", () => {
    const r = allowedMoves(input({ dailyBudget: 5000, committed: 0, candidates: cands(5) }));
    const launches = r.moves.filter((x) => x.kind === "launch_test");
    expect(launches).toHaveLength(3);
    expect(launches.map((x) => x.assetId)).toEqual(["asset_1", "asset_2", "asset_3"]);
    expect(launches.map((x) => x.moveId)).toEqual(["launch_test:k1", "launch_test:k2", "launch_test:k3"]);
    expect(launches.map((x) => x.priority)).toEqual([41, 42, 43]);
    expect(launches.every((x) => x.spendImpactMinor === m(300))).toBe(true);
    expect(BigInt(launches[0].metrics.unassignedMinor as string)).toBe(10000n);
    expect(BigInt(launches[0].metrics.allocationMinor as string)).toBe(m(1000));
  });

  it("a test ends on the authorization's last day; too close to it, or with no last day, none is offered", () => {
    const ok = allowedMoves(input({ candidates: cands(1), authorizationExpiresAt: new Date(START.getTime() + 4 * 86_400_000) }));
    expect(ok.moves[0].proposed).toMatchObject({ endAt: new Date(START.getTime() + 4 * 86_400_000).toISOString(), maxCommitmentMinor: "120000" });
    const close = allowedMoves(input({ candidates: cands(1), authorizationExpiresAt: new Date(START.getTime() + 2 * 86_400_000) }));
    expect(close.moves).toEqual([]);
    expect(close.holds).toContainEqual({ subject: "Testing", category: "authority", testing: true, reason: "Too close to the last day of your authorization to finish a test" });
    const none = allowedMoves(input({ candidates: cands(1), authorizationExpiresAt: null }));
    expect(none.holds).toContainEqual({ subject: "Testing", category: "authority", testing: true, reason: "A new test needs the last day of your authorization, so it ends on time. Set one in Setup" });
    // no launch, nothing listed for tomorrow (the same block applies), and no hold says a test is offered
    const many = allowedMoves(input({ candidates: cands(5), authorizationExpiresAt: null }));
    for (const r of [none, many]) {
      expect(r.moves).toEqual([]);
      expect(r.nextUp).toEqual([]);
      expect(r.holds.some((h) => /new test\(s\) are offered/.test(h.reason))).toBe(false);
    }
  });

  it("a last day saved to the second (as Setup saves 11:59:59 PM) caps the end at that whole minute, inside the authorization", () => {
    const last = new Date(START.getTime() + 4 * 86_400_000 + 89 * 60_000 + 59_000);
    const floored = new Date(START.getTime() + 4 * 86_400_000 + 89 * 60_000);
    const cal = calendarFrom(START, { dailyMinor: m(300), testMaxDays: 5, maxSpendCapMinor: m(1200), authorizationExpiresAt: last, conversionLagHours: 72 });
    expect("blocked" in cal ? null : [cal.endAt, cal.days]).toEqual([floored, 5]);
    const r = allowedMoves(input({ candidates: cands(1), authorizationExpiresAt: last }));
    expect(r.moves[0].proposed.endAt).toBe(floored.toISOString());
    // an end the test's own days give is left as it is
    const full = calendarFrom(START, { dailyMinor: m(300), testMaxDays: 5, maxSpendCapMinor: null, authorizationExpiresAt: new Date(START.getTime() + 30 * 86_400_000 + 1_000), conversionLagHours: 72 });
    expect("blocked" in full ? null : full.endAt).toEqual(new Date(START.getTime() + 5 * 86_400_000));
  });

  it("with no slot open today, a blocked calendar still lists nothing for tomorrow and says why", () => {
    for (const exp of [null, new Date(START.getTime() + 2 * 86_400_000)]) {
      const r = allowedMoves(input({ candidates: cands(3), committed: 1000, authorizationExpiresAt: exp }));
      expect(r.moves).toEqual([]);
      expect(r.nextUp).toEqual([]);
      expect(r.holds.some((h) => h.subject === "Testing" && h.category === "authority")).toBe(true);
    }
    // the same with a last day far enough away lists them
    expect(allowedMoves(input({ candidates: cands(3), committed: 1000 })).nextUp.map((n) => n.rank)).toEqual([1, 2, 3]);
  });

  it("an approved audience is its own launch move; a pair whose id is not plain or too long is held, never cut", () => {
    const aud = (k: Partial<CandidateLine>): CandidateLine => ({ ...cands(1)[0], audienceRef: "interest:interest_ab12", audienceName: "Interest: Finance", funnel: "prospecting", ...k });
    const r = allowedMoves(input({ candidates: [aud({})] }));
    expect(r.moves.map((x) => x.moveId)).toEqual(["launch_test:k1@interest:interest_ab12"]);
    expect(launchMoveId("k1")).toBe("launch_test:k1");
    expect(r.moves[0].proposed).toMatchObject({ audienceRef: "interest:interest_ab12", audienceName: "Interest: Finance", funnel: "prospecting" });
    expect(r.moves[0].reason).toMatch(/^Test Creative 1 to Interest: Finance at PHP 300\.00 a day/);
    // only the broad lines are listed for tomorrow
    expect(allowedMoves(input({ candidates: [aud({})], committed: 1000 })).nextUp).toEqual([]);
    for (const bad of [aud({ key: "k@1" }), aud({ audienceRef: "interest:a@b" }), aud({ audienceRef: "interest:a b" }), aud({ key: "k".repeat(230) })]) {
      const h = allowedMoves(input({ candidates: [bad] }));
      expect(h.moves).toEqual([]);
      expect(h.holds).toContainEqual(expect.objectContaining({ subject: "Creative 1", category: "authority", reason: expect.stringContaining("its identifier cannot be used safely") }));
    }
  });

  it("with three slots, two go to ranked candidates and one to an unseen post", () => {
    const lines = [...cands(3), { ...cands(4)[3], key: "post:new:o1", route: "explore" as const, rank: 9 }];
    expect(allowedMoves(input({ candidates: lines })).moves.map((m) => m.moveId)).toEqual(["launch_test:k1", "launch_test:k2", "launch_test:post:new:o1"]);
  });

  it("exploration never takes more than one slot in three; a slot either route cannot fill goes to the other, at the test amount", () => {
    const explore = (n: number): CandidateLine[] => cands(n).map((c, k) => ({ ...c, key: `post:e${k + 1}:o1`, route: "explore" as const, rank: 10 + k,
      organic: { score: null, reach: null, summary: "Organic: no numbers yet, so it is tried on the exploration route" } }));
    const ids = (c: CandidateLine[], o: Parameters<typeof input>[0] = {}) => allowedMoves(input({ candidates: c, ...o })).moves.map((m) => m.moveId);
    // two slots: none kept for exploration, so the ranked lines take both
    expect(ids([...cands(3), ...explore(2)], { testDaily: 500 })).toEqual(["launch_test:k1", "launch_test:k2"]);
    // only explore lines: they fill every slot; only ranked lines: the same
    expect(ids(explore(4))).toEqual(["launch_test:post:e1:o1", "launch_test:post:e2:o1", "launch_test:post:e3:o1"]);
    expect(ids(cands(4))).toEqual(["launch_test:k1", "launch_test:k2", "launch_test:k3"]);
    // one ranked line: the other two slots go to explore lines
    expect(ids([...cands(1), ...explore(3)])).toEqual(["launch_test:k1", "launch_test:post:e1:o1", "launch_test:post:e2:o1"]);
    // the move carries the route and the organic line; its amount is the account's test amount whatever the route
    const r = allowedMoves(input({ candidates: [...cands(2), ...explore(1)] }));
    expect(r.moves.map((m) => [m.metrics.route, m.proposed.dailyBudgetMinor])).toEqual([["ranked", "30000"], ["ranked", "30000"], ["explore", "30000"]]);
    expect(r.moves[2].metrics.organic).toEqual({ score: null, reach: null, summary: "Organic: no numbers yet, so it is tried on the exploration route" });
    // the explore line left out today is listed next up, never a move
    expect(allowedMoves(input({ candidates: [...cands(3), ...explore(2)] })).nextUp.map((n) => n.candidateKey)).toEqual(["k3", "post:e2:o1"]);
  });

  it("organic numbers never reach scaling, promotion or an increase", () => {
    // the same scaling and test lines with and without a strongly ranked organic candidate: every non-launch move is identical
    const base = { tests: [test({ state: "ready_to_scale", verdict: null })] };
    const strong: CandidateLine = { ...cands(1)[0], key: "post:p1:o1", sourceType: "post", assetId: null, postId: "p1", route: "ranked", organic: { score: 100, reach: "4200", summary: "Organic: ahead of 100% of 3 videos from the last 30 days (reach 4,200, 3.1% clicked)" } };
    const without = allowedMoves(input({ ...base, candidates: [] })).moves;
    const withIt = allowedMoves(input({ ...base, candidates: [strong] })).moves.filter((m) => m.kind !== "launch_test");
    expect(withIt).toEqual(without);
    for (const m of withIt) expect(JSON.stringify(m)).not.toMatch(/organic|Organic/);
  });

  it("wrong currency gives no tests", () => {
    const r = allowedMoves(input({ currency: "USD", testDaily: null, candidates: cands(3) }));
    expect(r.moves.find((x) => x.kind === "launch_test")).toBeUndefined();
    expect(r.holds.map((h) => h.reason)).toContain("Confirm the test amount for this account");
  });

  it("a pause that funds an increase is linked", () => {
    // PHP 5,000 a day - PHP 1,000 testing = PHP 4,000 scaling, all committed to the two ad sets
    const loser = line({ id: "as_lose", budget: 2000, recent: { spend: 3000, purchases: 0 } });
    const winner = line({ id: "as_win", budget: 2000, previous: 1700 });
    const r = allowedMoves(input({ scaling: [loser, winner] }));
    const pause = r.moves.find((x) => x.kind === "pause");
    const inc = r.moves.find((x) => x.kind === "budget_increase");
    expect(pause?.moveId).toBe("pause:as_lose");
    expect(pause?.priority).toBe(10);
    expect(inc?.fundedBy).toEqual([pause!.moveId]);
    expect(BigInt(inc!.proposed.dailyBudgetMinor as string)).toBe(m(2400));
    // previous/proposed/metrics are jsonb-safe (bigints as strings)
    expect(() => JSON.stringify(r.moves.map(({ spendImpactMinor: _s, ...rest }) => rest))).not.toThrow();
  });

  it("unauthorized kinds become holds", () => {
    const r = allowedMoves(input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 }, authorized: ["pause", "budget_decrease", "launch_test"] }));
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(r.holds.some((h) => /Not in your standing authorization/.test(h.reason))).toBe(true);
  });

  it("a test at its approved exposure limit is paused; zero purchases early is not a reason", () => {
    const atDays = test({ testId: "t_days", adsetMetaId: "as_days", startedAt: daysAgo(3.1) });
    const atSpend = test({ testId: "t_spend", adsetMetaId: "as_spend", spendMinor: m(900), evidence: { ...test().evidence, spendMinor: m(900) } });
    const early = test({ testId: "t_early", adsetMetaId: "as_early", startedAt: new Date(NOW.getTime() - 3 * 3_600_000), spendMinor: m(40), evidence: { ...test().evidence, spendMinor: m(40) } });
    const r = allowedMoves(input({ tests: [atDays, atSpend, early] }));
    const pauses = r.moves.filter((x) => x.kind === "pause");
    expect(pauses.map((x) => x.moveId).sort()).toEqual(["pause:as_days", "pause:as_spend"]);
    expect(pauses.every((x) => /Reached its approved test limit/.test(x.reason))).toBe(true);
    expect(pauses[0]).toMatchObject({ level: "adset", priority: 10, previous: { status: "ACTIVE" }, proposed: { status: "PAUSED" } });
    expect(pauses[0].spendImpactMinor).toBe(-m(300));
  });

  it("holds when each extra purchase costs more than the limit, even if contribution is still positive", () => {
    // +PHP 1,000 for 2 purchases: incremental CPP PHP 500 > PHP 400 limit, contribution +PHP 200 (marginal alone says expand)
    const r = allowedMoves(input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 12 } }));
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(r.holds[0].reason).toMatch(/marginal cost per purchase PHP 500\.00 against a PHP 400\.00 limit/);
  });

  it("reverses a losing increase only when reversing is allowed", () => {
    // the review held it with a "reverse" verdict; the plan reverses it only while reversing is allowed
    const held = line({ record: { status: "held", assessment: assess({ spend: 3000, purchases: 10 }, { spend: 4000, purchases: 11 }, { allowReverse: true }) } });
    const r = allowedMoves(input({ scaling: [held], allowReverse: true }));
    const dec = r.moves.find((x) => x.kind === "budget_decrease");
    expect(dec).toMatchObject({ moveId: "budget_decrease:as_win", priority: 20, previous: { dailyBudgetMinor: "120000" }, proposed: { dailyBudgetMinor: "100000" }, metrics: { increaseRecordId: "rec_as_win" } });
    expect(dec!.spendImpactMinor).toBe(-m(200));
    expect(allowedMoves(input({ scaling: [held] })).moves.find((x) => x.kind === "budget_decrease")).toBeUndefined();
  });

  it("an increase that would exceed the scaling envelope is held", () => {
    // PHP 4,000 scaling envelope already fully used by this ad set: a 20% step has nowhere to come from
    const r = allowedMoves(input({ scaling: [line({ budget: 4000, previous: 3400 })] }));
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(r.holds[0].reason).toMatch(/scaling budget has PHP 0\.00 free/);
  });
});

describe("fix round 1: paused winners, purchase volume, over-committed scaling", () => {
  const winnerVerdict = { state: "ready_to_scale", reason: "Ready to scale after attribution: PHP 900.00 spent, 4 purchase(s), CPP PHP 225.00.", pause: false };
  const pausedWinner = (o: Partial<TestLine> = {}) => test({
    testId: "t_win", adsetMetaId: "as_tw", name: "Winner test", state: "awaiting_attribution", startedAt: daysAgo(4), pausedAt: daysAgo(1), adsetStatus: "PAUSED", spendMinor: m(900),
    evidence: { ...test().evidence, spendMinor: m(900), purchases: 4, valueMinor: m(2400) }, verdict: winnerVerdict, ...o,
  });
  // PHP 4,000 scaling envelope; an ad set in cooldown holds PHP 3,640, leaving exactly PHP 360 = PHP 300 + 20%
  const full = (budget: number) => line({ id: "as_full", budget, lastChange: daysAgo(1) });

  it("with no standing authorization (revoked, expired or never given) nothing is offered: no launch, increase, promotion, resume or pause (A7)", () => {
    // each world offers its move with every action authorized, and nothing with none: missing authority is zero new exposure,
    // and the plan offers no pause or decrease either (the owner's own Stop managed delivery is the way to stop spend)
    const breach = { cppMinor: m(400), cppDays: 2, roasBp: null, days: [{ date: "2026-12-08", spendMinor: m(900), purchases: 2 }, { date: "2026-12-09", spendMinor: m(500), purchases: 0 }], window: null };
    const worlds: Array<[string, MovesInput]> = [
      ["resume", input({ scaling: [full(3640)], tests: [pausedWinner()] })],
      ["budget_increase", input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 } })],
      ["launch_test", input({ candidates: cands(2) })],
      ["pause", { ...input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 20 }, tests: [test({ testId: "t_run", adsetMetaId: "as_run", name: "Running test" })] }), stop: breach }],
    ];
    for (const [kind, w] of worlds) {
      expect(allowedMoves(w).moves.some((x) => x.kind === kind)).toBe(true);
      expect(allowedMoves({ ...w, authorized: [] }).moves).toEqual([]);
    }
  });

  it("a paused winner with room is only resumed that night, at its test budget with its end date; the envelope is charged once (C2)", () => {
    const r = allowedMoves(input({ scaling: [full(3640)], tests: [pausedWinner()] }));
    const resume = r.moves.find((x) => x.kind === "resume");
    // no increase the same night: it would always meet the cooldown its own resume starts
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(resume).toMatchObject({ moveId: "resume:as_tw", level: "adset", priority: 25, previous: { status: "PAUSED", dailyBudgetMinor: "30000", endTime: null },
      proposed: { status: "ACTIVE", endTime: "2027-01-12T15:59:59.000Z" }, fundedBy: [] });
    expect(resume!.spendImpactMinor).toBe(m(300));
    expect(resume!.metrics).toMatchObject({ rule: "promote", testId: "t_win", envelopeChargeMinor: "30000" });
    expect(resume!.reason).toMatch(/Its end date moves to 2027-01-12, the last day of your authorization\.$/);
    expect(r.moves.find((x) => x.kind === "pause")).toBeUndefined();
  });

  it("resuming a paused winner needs resume in the standing authorization", () => {
    const r = allowedMoves(input({ scaling: [full(3000)], tests: [pausedWinner()], authorized: ["pause", "budget_increase"] }));
    expect(r.moves.filter((x) => x.metaId === "as_tw")).toEqual([]);
    expect(r.holds.some((h) => h.subject === "Winner test" && /Not in your standing authorization: resume/.test(h.reason))).toBe(true);
  });

  it("an unconfirmed reserve holds every increase, promotion and resume; the protective pause is still offered", () => {
    const loser = line({ id: "as_lose", budget: 1000, recent: { spend: 3000, purchases: 0 } });
    const winner = line({ id: "as_win", budget: 1000, previous: 800 });
    const r = allowedMoves(input({ reserve: null, scaling: [loser, winner], tests: [pausedWinner()] }));
    expect(r.moves.filter((x) => x.kind === "budget_increase" || x.kind === "resume")).toEqual([]);
    expect(r.moves.map((x) => x.moveId)).toContain("pause:as_lose");
    expect(r.holds).toContainEqual(expect.objectContaining({ subject: winner.name, reason: CONFIRM_RESERVE }));
    expect(r.holds).toContainEqual(expect.objectContaining({ subject: "Winner test", reason: CONFIRM_RESERVE }));
  });

  it("a paused winner without room gets a hold, never a pause", () => {
    const r = allowedMoves(input({ scaling: [full(4000)], tests: [pausedWinner()] }));
    expect(r.moves.filter((x) => x.metaId === "as_tw")).toEqual([]);
    const hold = r.holds.find((h) => h.subject === "Winner test");
    expect(hold?.reason).toMatch(/Ready to scale, but the scaling budget has PHP 0\.00 free.*stays paused until there is room/);
  });

  it("a running winner at its limit without room: the pause is offered and the hold says it waits, not that it is paused (I8)", () => {
    const r = allowedMoves(input({ step: 50, scaling: [full(4000)], tests: [pausedWinner({ state: "ready_to_scale", pausedAt: null, adsetStatus: "ACTIVE" })] }));
    expect(r.moves.filter((x) => x.metaId === "as_tw").map((x) => x.kind)).toEqual(["pause"]);
    const hold = r.holds.find((h) => h.subject === "Winner test");
    expect(hold?.reason).toMatch(/It reached its approved test limit, so it waits until there is room\.$/);
  });

  it("an already-paused test at its limit is not paused again", () => {
    const r = allowedMoves(input({ tests: [test({ state: "testing", startedAt: daysAgo(4), pausedAt: daysAgo(0.5), adsetStatus: "PAUSED" })] }));
    expect(r.moves.find((x) => x.kind === "pause")).toBeUndefined();
  });

  it("scaling needs enough purchases since the last change", () => {
    const r = allowedMoves(input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 }, minPurchases: 20 }));
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(r.holds[0].reason).toBe("Holding Ad set as_win at PHP 1,200.00 a day: from 2026-12-07 to 2026-12-09 it spent PHP 4,000.00 for 15 purchase(s), so fewer than 20 purchases.");
  });

  it("over-committed scaling: a pause first pays down the overage and does not fund an increase", () => {
    // envelope PHP 4,000; committed PHP 6,000 (loser 1,000 + winner 5,000)
    const loser = line({ id: "as_lose", budget: 1000, recent: { spend: 3000, purchases: 0 } });
    const winner = line({ id: "as_win", budget: 5000, previous: 4200 });
    const r = allowedMoves(input({ scaling: [loser, winner] }));
    expect(r.moves.map((x) => x.moveId)).toEqual(["pause:as_lose"]);
    const hold = r.holds.find((h) => h.subject === "Ad set as_win");
    expect(hold?.reason).toMatch(/already use PHP 6,000\.00 of its PHP 4,000\.00, even counting the pauses offered today, so there is no room for the 20% step of PHP 1,000\.00/);
  });
});

describe("task 7 fix round 1: scaling money outside the lines", () => {
  const winner = test({
    testId: "t_ready", adsetMetaId: "as_ready", name: "Ready test", state: "ready_to_scale", startedAt: daysAgo(4), spendMinor: m(900), maxSpendMinor: m(1500), maxDays: 7,
    evidence: { ...test().evidence, spendMinor: m(900), purchases: 4, valueMinor: m(2400) }, verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false },
  });

  it("budgets of managed ad sets outside the lines count against the scaling envelope", () => {
    // envelope PHP 4,000: the line holds PHP 1,200, an excluded active ad set PHP 2,800, so nothing is free
    const ok = allowedMoves(input({ step: 50, before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 }, tests: [winner] }));
    expect(ok.moves.map((x) => x.moveId).sort()).toEqual(["budget_increase:as_ready", "budget_increase:as_win"]);
    const r = allowedMoves(input({ step: 50, before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 }, tests: [winner], otherScaling: 2800 }));
    expect(r.moves.filter((x) => x.kind === "budget_increase" || x.kind === "resume")).toEqual([]);
    expect(r.holds.find((h) => h.subject === "Ad set as_win")?.reason).toMatch(/PHP 0\.00 free \(PHP 4,000\.00 of PHP 4,000\.00 committed\)/);
    expect(r.holds.find((h) => h.subject === "Ready test")?.reason).toMatch(/^Ready to scale, but/);
  });

  it("a second audience's winner is promoted naming its audience, so it is never read as the creative's broad test", () => {
    const r = allowedMoves(input({ step: 50, before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 }, tests: [{ ...winner, audienceName: "Interest: Personal finance" }] }));
    const m = r.moves.find((x) => x.moveId === "budget_increase:as_ready")!;
    expect(m.reason).toMatch(/^Promote Ready test \(its test to Interest: Personal finance\) to scaling and raise it from /);
    const broad = allowedMoves(input({ step: 50, before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 15 }, tests: [winner] }));
    expect(broad.moves.find((x) => x.moveId === "budget_increase:as_ready")!.reason).toMatch(/^Promote Ready test to scaling/);
  });

  it("unknown spending on a managed ad set holds every increase and promotion, but not protective pauses", () => {
    const loser = line({ id: "as_lose", budget: 500, recent: { spend: 3000, purchases: 0 } });
    const r = allowedMoves(input({ scaling: [loser, line()], tests: [winner], exposureUnknown: true }));
    expect(r.moves.map((x) => x.moveId)).toEqual(["pause:as_lose"]);
    expect(r.holds.find((h) => h.subject === "Ad set as_win")?.reason).toMatch(/^Spending on some managed ad sets is unknown; sync first\./);
    expect(r.holds.find((h) => h.subject === "Ready test")?.reason).toMatch(/^Spending on some managed ad sets is unknown; sync first\./);
  });
});

describe("task 7 fix round 2: ready tests of another offer", () => {
  // the shop offer: its own economics (PHP 1,000 before ads, PHP 200 wanted: max CPP PHP 800), or none at all
  const shop = th600(1000, 200);
  const none = thresholds(null, "PHP");
  const ready = (o: Partial<TestLine> = {}) => test({
    testId: "t_shop", adsetMetaId: "as_shop", name: "Shop test", state: "ready_to_scale", startedAt: daysAgo(4), spendMinor: m(900), maxSpendMinor: m(1500), maxDays: 7,
    evidence: { ...test().evidence, spendMinor: m(900), purchases: 4, valueMinor: m(2400) }, verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false }, thresholds: shop, ...o,
  });

  it("with its own saved economics it is judged on its own limit", () => {
    // its PHP 800 limit needs a step that adds at least that over the 3 review days: 50% of PHP 600
    const r = allowedMoves(input({ step: 50, tests: [ready({ dailyBudgetMinor: m(600) })] }));
    const inc = r.moves.find((x) => x.moveId === "budget_increase:as_shop");
    expect(inc?.metrics).toMatchObject({ rule: "promote", maxCppMinor: "80000" });
  });

  it("without economics it is never promoted: Profit unverified", () => {
    const r = allowedMoves(input({ tests: [ready({ thresholds: none })] }));
    expect(r.moves.filter((x) => x.metaId === "as_shop")).toEqual([]);
    expect(r.holds.find((h) => h.subject === "Shop test")).toMatchObject({ category: "economics", reason: expect.stringMatching(/^Profit unverified/) });
  });

  it("without economics it is still paused at its approved exposure limit", () => {
    const r = allowedMoves(input({ tests: [ready({ maxDays: 3, thresholds: none })] }));
    expect(r.moves.filter((x) => x.metaId === "as_shop").map((x) => x.moveId)).toEqual(["pause:as_shop"]);
    expect(r.holds.find((h) => h.subject === "Shop test")?.reason).toMatch(/^Profit unverified/);
  });
});

describe("the standing authorization's stop conditions (I5)", () => {
  const day = (date: string, spend: number, purchases: number) => ({ date, spendMinor: m(spend), purchases });
  // a winner that would otherwise be raised, a running test, a paused test and two candidates for launch
  const world = (stop: MovesInput["stop"]) => ({
    ...input({ before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 20 }, tests: [test({ testId: "t_run", adsetMetaId: "as_run", name: "Running test" }), test({ testId: "t_off", adsetMetaId: "as_off", name: "Paused test", pausedAt: daysAgo(1), adsetStatus: "PAUSED" })], candidates: cands(2) }),
    stop,
  });
  const kinds = (r: ReturnType<typeof allowedMoves>) => r.moves.map((x) => x.moveId).sort();

  it("without a breach the account plans as usual", () => {
    const r = allowedMoves(world({ cppMinor: m(400), cppDays: 2, roasBp: null, days: [day("2026-12-08", 800, 4), day("2026-12-09", 900, 1)], window: null }));
    expect(kinds(r)).toEqual(["budget_increase:as_win", "launch_test:k1", "launch_test:k2"]);
  });

  it("cost per purchase above the stop for the set number of days: pauses only, and the reason says why", () => {
    const r = allowedMoves(world({ cppMinor: m(400), cppDays: 2, roasBp: null, days: [day("2026-12-08", 900, 2), day("2026-12-09", 500, 0)], window: null }));
    expect(kinds(r)).toEqual(["pause:as_run", "pause:as_win"]);
    expect(r.moves.every((x) => x.reason.startsWith("Stopped: cost per purchase above PHP 400.00 for 2 days."))).toBe(true);
    expect(r.moves.every((x) => x.metrics.rule === "stop_condition")).toBe(true);
    expect(r.holds[0]).toEqual({ subject: "Stopped", category: "authority", reason: "Stopped: cost per purchase above PHP 400.00 for 2 days. No budget increase, resume or new test is offered for this account until results recover or you change the authorization." });
  });

  it("one good day inside the window is not a breach", () => {
    const r = allowedMoves(world({ cppMinor: m(400), cppDays: 2, roasBp: null, days: [day("2026-12-08", 900, 2), day("2026-12-09", 800, 2)], window: null }));
    expect(r.moves.some((x) => x.kind === "budget_increase")).toBe(true);
  });

  it("a day with no spend is not a breach (nothing ran)", () => {
    const r = allowedMoves(world({ cppMinor: m(400), cppDays: 2, roasBp: null, days: [day("2026-12-08", 900, 0), day("2026-12-09", 0, 0)], window: null }));
    expect(r.moves.some((x) => x.kind === "launch_test")).toBe(true);
  });

  it("ROAS below the stop over the authorization window: pauses only", () => {
    const r = allowedMoves(world({ cppMinor: null, cppDays: 1, roasBp: 15_000, days: [], window: { from: "2026-12-05", to: "2026-12-09", spendMinor: m(10_000), valueMinor: m(12_000) } }));
    expect(kinds(r)).toEqual(["pause:as_run", "pause:as_win"]);
    expect(r.moves[0].reason).toMatch(/^Stopped: ROAS 1\.2 since 2026-12-05 is below 1\.5\./);
  });

  it("ROAS at the stop is not a breach, and a window with no spend is not judged", () => {
    expect(allowedMoves(world({ cppMinor: null, cppDays: 1, roasBp: 15_000, days: [], window: { from: "2026-12-05", to: "2026-12-09", spendMinor: m(10_000), valueMinor: m(15_000) } })).moves.some((x) => x.kind === "budget_increase")).toBe(true);
    expect(allowedMoves(world({ cppMinor: null, cppDays: 1, roasBp: 15_000, days: [], window: { from: "2026-12-05", to: "2026-12-09", spendMinor: 0n, valueMinor: 0n } })).moves.some((x) => x.kind === "budget_increase")).toBe(true);
  });

  it("a stop breach also pauses a scheduled test", () => {
    // created on Meta with a start time still ahead: switched off before it can spend; one with no ad set id yet has nothing to pause
    const scheduled = test({ testId: "t_sch", adsetMetaId: "as_sch", name: "Scheduled test", state: "scheduled", startedAt: null });
    const unlinked = test({ testId: "t_new", adsetMetaId: null, name: "Unlinked test", state: "scheduled", startedAt: null });
    const r = allowedMoves({ ...input({ tests: [scheduled, unlinked] }), stop: { cppMinor: m(400), cppDays: 1, roasBp: null, days: [day("2026-12-09", 900, 1)], window: null } });
    expect(kinds(r)).toEqual(["pause:as_sch"]);
    expect(r.moves.find((x) => x.metaId === "as_sch")?.reason).toBe("Stopped: cost per purchase above PHP 400.00 for 1 day. Pause Scheduled test.");
  });

  it("a breach never offers a resume of a paused winner", () => {
    const winner = test({ testId: "t_win", adsetMetaId: "as_ready", name: "Paused winner", state: "ready_to_scale", pausedAt: daysAgo(1), adsetStatus: "PAUSED", verdict: { state: "ready_to_scale", reason: "Ready.", pause: false } as never });
    const r = allowedMoves({ ...input({ tests: [winner] }), stop: { cppMinor: m(400), cppDays: 1, roasBp: null, days: [day("2026-12-09", 900, 1)], window: null } });
    expect(r.moves).toEqual([]);
  });
});

describe("the cash ceiling", () => {
  it("exact equality fits; one centavo more is held with the reason", () => {
    // the +PHP 240 raise on PHP 1,200 can spend up to 175% for 2 days: 24,000 x 1.75 x 2 = 84,000 minor units
    const after = { spend: 4000, purchases: 15 };
    const fits = allowedMoves(input({ cash: { roomMinor: 84_000n, daysToExpiry: 2 }, after }));
    expect(fits.moves.find((x) => x.kind === "budget_increase")?.spendImpactMinor).toBe(m(240));
    const held = allowedMoves(input({ cash: { roomMinor: 83_999n, daysToExpiry: 2 }, after }));
    expect(held.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(held.holds.find((h) => h.subject === "Ad set as_win")?.reason).toMatch(/^Cash ceiling:/);
  });
});

describe("promotion end date (task 8)", () => {
  it("a promotion states the end date it sets", () => {
    const exp = new Date("2027-01-12T15:59:59Z");
    const r = allowedMoves(input({ step: 50, tests: [test({ state: "ready_to_scale", verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false }, endTime: new Date("2026-12-17T02:00:00Z") })], authorizationExpiresAt: exp }));
    const m = r.moves.find((x) => x.kind === "budget_increase")!;
    expect(m.previous.endTime).toBe("2026-12-17T02:00:00.000Z");
    expect(m.proposed.endTime).toBe(exp.toISOString());
    expect(m.reason).toMatch(/Its end date moves to 2027-01-12, the last day of your authorization\.$/);
  });

  it("without a last day on the authorization, promotion is not offered", () => {
    const r = allowedMoves(input({ tests: [test({ state: "ready_to_scale", verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false } })], authorizationExpiresAt: null }));
    expect(r.moves.find((x) => x.kind === "budget_increase" || x.kind === "resume")).toBeUndefined();
    expect(r.holds).toContainEqual(expect.objectContaining({ subject: "Test 1", reason: "Promotion needs the last day of your authorization, to set the ad set's end date" }));
  });

  it("a paused winner whose step is too small to raise: the resume completes the promotion and carries the end date", () => {
    const exp = new Date("2027-01-12T15:59:59Z");
    const winner = test({ state: "ready_to_scale", dailyBudgetMinor: 4n, adsetStatus: "PAUSED", pausedAt: daysAgo(1), verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false } });
    const r = allowedMoves(input({ tests: [winner], authorizationExpiresAt: exp }));
    const resume = r.moves.find((x) => x.kind === "resume")!;
    expect(r.moves.find((x) => x.kind === "budget_increase")).toBeUndefined();
    expect(resume.previous.endTime).toBeNull();
    expect(resume.proposed.endTime).toBe(exp.toISOString());
    expect(resume.reason).toMatch(/Its end date moves to 2027-01-12, the last day of your authorization\.$/);
  });

  it("paused means the ad set is paused on Meta, not a stored pause time", () => {
    // a pause time is recorded but the ad set is running again: it is paused at its limit like any running test
    const r = allowedMoves(input({ tests: [test({ state: "testing", startedAt: daysAgo(4), pausedAt: daysAgo(0.5), adsetStatus: "ACTIVE" })] }));
    expect(r.moves.map((x) => x.kind)).toEqual(["pause"]);
  });

  it("the review card states the end date in Manila dates", () => {
    expect(endDateLine({ endTime: null }, { endTime: "2027-01-12T15:59:59.000Z" })).toBe("End date: none → Jan 12");
    expect(endDateLine({ endTime: "2026-12-17T02:00:00.000Z" }, { endTime: "2027-01-12T15:59:59.000Z" })).toBe("End date: Dec 17 → Jan 12");
    expect(endDateLine({ dailyBudgetMinor: "30000" }, { dailyBudgetMinor: "36000" })).toBeNull();
  });
});

describe("the increase record (task 10)", () => {
  it("a winner promoted by a resume alone still gets its first increase", () => {
    const r = allowedMoves(input({ scaling: [line({ record: null, neverRaised: true, baseline: { spend: 4000, purchases: 15 } })] }));
    const inc = r.moves.filter((x) => x.kind === "budget_increase");
    expect(inc).toHaveLength(1);
    expect(inc[0]).toMatchObject({ moveId: "budget_increase:as_win", proposed: { dailyBudgetMinor: "144000" }, metrics: { increaseKind: "promotion", lastIncreaseRecordId: null } });
    const raised = allowedMoves(input({ scaling: [line({ record: null, neverRaised: false })] }));
    expect(raised.moves).toEqual([]);
    expect(raised.holds).toEqual([expect.objectContaining({ subject: "Ad set as_win", category: "evidence", reason: "No verified record of the last increase on Ad set as_win, so it is not raised or reversed automatically." }), UNUSED]);
  });

  it("held, reversed or expired ends automatic scaling, with the stored explanation", () => {
    for (const status of ["held", "reversed", "expired"] as const) {
      const a = assess({ spend: 3000, purchases: 10 }, { spend: 4000, purchases: 12 });
      const r = allowedMoves(input({ scaling: [line({ record: { status, assessment: a } })], allowReverse: true }));
      expect(r.moves).toEqual([]);
      expect(r.holds).toEqual([expect.objectContaining({ subject: "Ad set as_win", reason: a.explanation, category: status === "expired" ? "evidence" : "economics" }), UNUSED]);
    }
  });

  it("an old rollback never overwrites a human change", () => {
    const a = assess({ spend: 3000, purchases: 10 }, { spend: 4000, purchases: 11 }, { allowReverse: true });
    const r = allowedMoves(input({ scaling: [line({ budget: 1300, record: { status: "held", assessment: a, next: 1200 } })], allowReverse: true }));
    expect(r.moves).toEqual([]);
    expect(r.holds).toEqual([expect.objectContaining({ subject: "Ad set as_win", reason: "Its budget is no longer what the increase set, so the old amount is not restored." }), UNUSED]);
  });

  it("a passed increase needs 3 full matured days at the current budget before the next one", () => {
    const r = allowedMoves(input({ scaling: [line({ baseline: null })] }));
    expect(r.moves).toEqual([]);
    expect(r.holds).toEqual([
      expect.objectContaining({ subject: "Ad set as_win", category: "evidence", reason: NEEDS_BASELINE }),
      { subject: "Scaling budget", category: "capacity", reason: "PHP 2,800.00 of the scaling budget is unused: no ad set passed the profit rule today." },
    ]);
  });

  it("a promotion that raises needs its baseline, and carries it", () => {
    const ready = { state: "ready_to_scale", verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false } } as const;
    const ok = allowedMoves(input({ step: 50, tests: [test(ready)] })).moves.find((x) => x.kind === "budget_increase")!;
    expect(ok.metrics).toMatchObject({ rule: "promote", increaseKind: "promotion", baseline: { from: "2026-12-07", to: "2026-12-09", days: 3, spendMinor: "60000", purchases: 6 } });
    const r = allowedMoves(input({ step: 50, tests: [test({ ...ready, baseline: null })] }));
    expect(r.moves.filter((x) => x.kind === "budget_increase" || x.kind === "resume")).toEqual([]);
    expect(r.holds.find((h) => h.subject === "Test 1")?.reason).toMatch(/^Needs 3 full matured days at the current budget before an increase\./);
  });
});

describe("a promotion inside the executor's cooldown (A1 review 8)", () => {
  const ready = { state: "ready_to_scale", verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false } } as const;
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

  it("is held at noon with the two-settings cooldown sentence, so 10 PM never refuses it for cooldown", () => {
    // its ad set's budget was changed (or it was resumed) 10 h ago: the executor's guard refuses a raise or resume for 48 h
    const r = allowedMoves(input({ step: 50, tests: [test({ ...ready, lastSpendChangeAt: hoursAgo(10) })] }));
    expect(r.moves.filter((x) => x.kind === "budget_increase" || x.kind === "resume")).toEqual([]);
    expect(r.holds.find((h) => h.subject === "Test 1")).toMatchObject({ category: "capacity",
      reason: "Its budget changed 10 h ago; the next change waits for the 48-hour cooldown (Between increases: 48 h; Cooldown between changes: 24 h). It keeps running at PHP 300.00 as a test." });
    // a paused winner resumed by a person 5 h ago is not resumed again tonight either
    const p = allowedMoves(input({ step: 50, tests: [test({ ...ready, adsetStatus: "PAUSED", lastSpendChangeAt: hoursAgo(5) })] }));
    expect(p.moves.filter((x) => x.kind === "resume" || x.kind === "budget_increase")).toEqual([]);
  });

  it("is offered once the cooldown has passed, and a launch (no budget change) starts no cooldown", () => {
    const after = allowedMoves(input({ step: 50, tests: [test({ ...ready, lastSpendChangeAt: hoursAgo(49) })] }));
    expect(after.moves.some((x) => x.kind === "budget_increase")).toBe(true);
    const none = allowedMoves(input({ step: 50, tests: [test({ ...ready, lastSpendChangeAt: null })] }));
    expect(none.moves.some((x) => x.kind === "budget_increase")).toBe(true);
  });
});

describe("a step too small to be measured (final wave I2)", () => {
  const ready = { state: "ready_to_scale", verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false } } as const;

  it("a 20% promotion of a PHP 300 test is held: PHP 180 over the 3 review days is less than the PHP 400 needed", () => {
    const r = allowedMoves(input({ tests: [test(ready)] }));
    expect(r.moves.filter((x) => x.kind === "budget_increase" || x.kind === "resume")).toEqual([]);
    expect(r.holds.find((h) => h.subject === "Test 1")).toEqual({ subject: "Test 1", category: "capacity", metaId: "as_test", testId: "t1",
      reason: "A 20% step on PHP 300.00 adds PHP 180.00 over the 3 review days, less than the PHP 400.00 needed to judge it. Raise Increase per step and Largest single increase in Settings, Automation together, or use a larger test amount." });
    // the owner's 50% step can be measured (PHP 450), and is offered
    expect(allowedMoves(input({ step: 50, tests: [test(ready)] })).moves.map((x) => x.kind)).toEqual(["budget_increase"]);
  });

  it("a scaling ad set whose step cannot be measured is held the same way; a paused winner's resume is not a step", () => {
    const small = line({ budget: 600 });
    const r = allowedMoves(input({ scaling: [small] }));
    expect(r.moves).toEqual([]);
    expect(r.holds.find((h) => h.subject === "Ad set as_win")).toMatchObject({ category: "capacity",
      reason: "A 20% step on PHP 600.00 adds PHP 360.00 over the 3 review days, less than the PHP 400.00 needed to judge it. Raise Increase per step and Largest single increase in Settings, Automation together, or use a larger test amount." });
    const winner = test({ ...ready, adsetStatus: "PAUSED", pausedAt: daysAgo(1) });
    expect(allowedMoves(input({ tests: [winner] })).moves.map((x) => x.kind)).toEqual(["resume"]);
  });

  it("the step is never more than the executor allows, and a hold names both settings", () => {
    const capped = allowedMoves(input({ step: 50, maxIncreasePctBp: 2000, scaling: [line({ budget: 1200 })] }));
    expect(capped.moves[0]).toMatchObject({ kind: "budget_increase", proposed: { dailyBudgetMinor: "144000" }, spendImpactMinor: 24000n, metrics: { stepMinor: "24000", cappedBy: "policy_pct" } });
    expect(capped.moves[0].reason).toContain("Increase per step is 50%, but Largest single increase in Settings, Automation is 20%");
    const small = allowedMoves(input({ step: 50, maxIncreasePctBp: 2000, scaling: [line({ budget: 300, baseline: { spend: 900, purchases: 9 } })] }));
    expect(small.moves).toEqual([]);
    expect(small.holds.find((h) => h.subject === "Ad set as_win")!.reason).toBe("Increase per step is 50%, but Largest single increase in Settings, Automation is 20%, so the step on PHP 300.00 adds PHP 180.00 over the 3 review days, less than the PHP 400.00 needed to judge it. Raise both, or use a larger test amount.");
    const none = allowedMoves(input({ step: 50, maxIncreasePctBp: null, scaling: [line({ budget: 1200 })] }));
    expect(none.holds.find((h) => h.subject === "Ad set as_win")).toMatchObject({ category: "authority", reason: "No Largest single increase is set in Settings, Automation, so no increase can be sent" });
  });

  it("the unused scaling room says when steps were too small to measure (after waiting, before every step taken or none passed)", () => {
    const unused = (r: ReturnType<typeof allowedMoves>) => r.holds.find((h) => h.subject === "Scaling budget")?.reason;
    const small = (id: string) => line({ id, budget: 600 });
    expect(unused(allowedMoves(input({ scaling: [small("as_a"), small("as_b")] })))).toMatch(/ of the scaling budget is unused: the step on 2 ad set\(s\) is too small to measure\.$/);
    // a line waiting for its cooldown comes first
    const waiting = line({ id: "as_w", lastChange: daysAgo(1) });
    expect(unused(allowedMoves(input({ scaling: [small("as_a"), waiting] })))).toMatch(/: the rest is waiting for room or cooldown\.$/);
  });
});

describe("one verdict, ranked steps and explained room (task 11)", () => {
  const passedLine = (id: string, after: W, revenue = 600) => {
    const a = assess({ spend: 3000, purchases: 10 }, after, { revenue });
    expect(a.verdict).toBe("increase_allowed");
    return line({ id, budget: 1000, revenue, record: { status: "passed", assessment: a }, previous: 800 });
  };

  it("ranks by lowest marginal CPP, then extra contribution, then id", () => {
    // marginal PHP 1,000 / 5 at PHP 600 (contribution PHP 2,000); the same marginal at PHP 700 (PHP 2,500); PHP 1,500 / 5 (PHP 300 each).
    // Ids sort against the expected order, so only the marginal CPP and the contribution can put them there.
    const cheap = passedLine("as_b", { spend: 4000, purchases: 15 });
    const richer = passedLine("as_c", { spend: 4000, purchases: 15 }, 700);
    const dearer = passedLine("as_a", { spend: 4500, purchases: 15 });
    // PHP 4,250 a day: PHP 3,400 scaling, PHP 3,000 committed, room for two PHP 200 steps
    const r = allowedMoves(input({ dailyBudget: 4250, scaling: [dearer, cheap, richer] }));
    expect(r.moves.filter((x) => x.kind === "budget_increase").map((x) => x.metaId)).toEqual(["as_c", "as_b"]);
    expect(r.holds.find((h) => h.subject === "Ad set as_a")).toMatchObject({ category: "capacity", reason: expect.stringMatching(/^It would scale/) });
    // the move carries the one stored verdict and its figures
    expect(r.moves[0].metrics).toMatchObject({
      verdict: "increase_allowed", assessmentVersion: 1, failed: [], extraSpendMinor: "100000", extraPurchases: 5, incrementalCppMinor: "20000",
      incrementalContributionMinor: "250000", maxCppMinor: "50000", increaseRecordId: "rec_as_c",
    });
  });

  it("an exact tie on marginal CPP and contribution goes by ad set id", () => {
    const y = passedLine("as_y", { spend: 4000, purchases: 15 });
    const x = passedLine("as_x", { spend: 4000, purchases: 15 });
    // PHP 2,750 a day: PHP 2,200 scaling, PHP 2,000 committed, room for one PHP 200 step
    const r = allowedMoves(input({ dailyBudget: 2750, scaling: [y, x] }));
    expect(r.moves.map((m) => m.moveId)).toEqual(["budget_increase:as_x"]);
    expect(r.holds.find((h) => h.subject === "Ad set as_y")).toMatchObject({ category: "capacity" });
  });

  it("unused room says what happened: nothing passed, waiting for room or cooldown, or every step taken", () => {
    const unused = (r: ReturnType<typeof allowedMoves>) => r.holds.find((h) => h.subject === "Scaling budget")?.reason;
    expect(unused(allowedMoves(input({ scaling: [line({ baseline: null })] })))).toBe("PHP 2,800.00 of the scaling budget is unused: no ad set passed the profit rule today.");
    expect(unused(allowedMoves(input({ scaling: [line({ lastChange: daysAgo(1) })] })))).toBe("PHP 2,800.00 of the scaling budget is unused: the rest is waiting for room or cooldown.");
    expect(unused(allowedMoves(input({ scaling: [line()] })))).toBe("PHP 2,560.00 of the scaling budget is unused: every ad set that passed took its one step today; the next step waits for its review.");
  });

  it("a line in its cooldown counts as waiting only if it could be raised afterwards (final wave, wording)", () => {
    const unused = (r: ReturnType<typeof allowedMoves>) => r.holds.find((h) => h.subject === "Scaling budget")?.reason;
    const held = { status: "held" as const, assessment: assess({ spend: 3000, purchases: 10 }, { spend: 4000, purchases: 11 }) };
    // its last increase was held, or it was raised without a record: it is never raised again, so it is not waiting
    for (const o of [{ record: held }, { record: null, neverRaised: false }]) {
      expect(unused(allowedMoves(input({ scaling: [line({ lastChange: daysAgo(1), ...o })] })))).toBe("PHP 2,800.00 of the scaling budget is unused: no ad set passed the profit rule today.");
    }
    // never raised, or its last increase passed: it waits for the cooldown
    for (const o of [{ record: null, neverRaised: true }, {}]) {
      expect(unused(allowedMoves(input({ scaling: [line({ lastChange: daysAgo(1), ...o })] })))).toBe("PHP 2,800.00 of the scaling budget is unused: the rest is waiting for room or cooldown.");
    }
  });

  it("no unused-room hold when nothing is authorized or what some ad set spends is unknown", () => {
    for (const o of [{ authorized: [] as CycleAction[] }, { authorized: ["pause", "launch_test"] as CycleAction[] }, { exposureUnknown: true }]) {
      const r = allowedMoves(input({ scaling: [line()], ...o }));
      expect(r.holds.some((h) => h.subject === "Scaling budget")).toBe(false);
    }
  });

  it("an offer whose costs were removed after the review still gets the reverse its review called for, and no increase", () => {
    const a = assess({ spend: 3000, purchases: 10 }, { spend: 4000, purchases: 11 }, { allowReverse: true });
    expect(a.verdict).toBe("reverse");
    for (const th of [thresholds(null, "PHP"), thresholds({ ...econ("PHP", 600, 200), costsKnown: false, targetCppMinor: m(350) }, "PHP")]) {
      const r = allowedMoves(input({ scaling: [line({ record: { status: "held", assessment: a }, thresholds: th })], allowReverse: true }));
      expect(r.moves.map((x) => x.moveId)).toEqual(["budget_decrease:as_win"]);
      expect(r.moves[0]).toMatchObject({ proposed: { dailyBudgetMinor: "100000" }, metrics: { rule: "reverse", verdict: "reverse", increaseRecordId: "rec_as_win" } });
      // without reversing allowed it is the Profit unverified hold, and still no increase
      const held = allowedMoves(input({ scaling: [line({ record: { status: "held", assessment: a }, thresholds: th })] }));
      expect(held.moves).toEqual([]);
      expect(held.holds[0].reason).toMatch(/^Profit unverified/);
    }
  });

  it("separates rejected economics from profitable moves waiting for room, and explains unused room", () => {
    const winner = passedLine("as_win", { spend: 4000, purchases: 15 });
    const held = assess({ spend: 3000, purchases: 10 }, { spend: 4000, purchases: 12 });
    const loser = line({ id: "as_held", budget: 1000, record: { status: "held", assessment: held, reason: held.explanation } });
    // PHP 2,625 a day: PHP 2,100 scaling, PHP 2,000 committed, PHP 100 free: less than the PHP 200 step
    const r = allowedMoves(input({ dailyBudget: 2625, scaling: [loser, winner] }));
    expect(r.moves).toEqual([]);
    expect(r.holds.find((h) => h.subject === "Ad set as_held")).toMatchObject({
      category: "economics", metrics: { verdict: "hold", failed: ["marginal_cpp"], incrementalCppMinor: "50000", incrementalContributionMinor: "20000", increaseRecordId: "rec_as_held" },
    });
    expect(r.holds.find((h) => h.subject === "Ad set as_win")).toMatchObject({ category: "capacity", metrics: { verdict: "increase_allowed" } });
    expect(r.holds.find((h) => h.subject === "Scaling budget")).toEqual({
      subject: "Scaling budget", category: "capacity", reason: "PHP 100.00 of the scaling budget is unused: the rest is waiting for room or cooldown.",
    });
  });

  it("an unresolved or expired record shows no verdict figures", () => {
    const a = assess({ spend: 3000, purchases: 10 }, { spend: 4000, purchases: 15 });
    for (const status of ["unresolved", "expired"] as const) {
      const r = allowedMoves(input({ scaling: [line({ record: { status, assessment: a, reason: status === "expired" ? "The review horizon ended without enough evidence." : undefined } })] }));
      expect(r.holds.find((h) => h.subject === "Ad set as_win")).toMatchObject({ category: "evidence", metrics: { verdict: null, increaseRecordId: "rec_as_win", incrementalContributionMinor: null } });
      expect(r.holds.find((h) => h.subject === "Ad set as_win")!.metrics).not.toHaveProperty("incrementalCppMinor");
    }
  });

  it("an offer with targets but no verified costs is never scaled: Profit unverified", () => {
    const targets = thresholds({ ...econ("PHP", 600, 200), costsKnown: false, targetCppMinor: m(350) }, "PHP");
    const r = allowedMoves(input({ scaling: [line({ thresholds: targets })] }));
    expect(r.moves).toEqual([]);
    expect(r.holds[0]).toMatchObject({ subject: "Ad set as_win", category: "economics", reason: expect.stringMatching(/^Profit unverified/) });
  });
});

describe("cooldown: the longer of the two settings", () => {
  it("noon waits for the longer cooldown and the hold names both", () => {
    const l = line({ id: "as_cool", lastChange: daysAgo(2.5) }); // 60 h ago
    const r = allowedMoves(input({ scaling: [l], policyCooldown: 72 })); // Between increases 48 h, Cooldown between changes 72 h
    expect(r.moves.some((mv) => mv.kind === "budget_increase" && mv.metaId === "as_cool")).toBe(false);
    expect(r.holds).toContainEqual(expect.objectContaining({
      subject: expect.any(String), category: "capacity",
      reason: "Its budget changed 60 h ago; the next change waits for the 72-hour cooldown (Between increases: 48 h; Cooldown between changes: 72 h).",
    }));
  });
  it("a missing policy falls back to Between increases alone", () => {
    const l = line({ id: "as_cool", lastChange: daysAgo(1.5) }); // 36 h ago
    const r = allowedMoves(input({ scaling: [l], policyCooldown: null }));
    expect(r.holds).toContainEqual(expect.objectContaining({ reason: "Its budget changed 36 h ago; the next change waits for the 48-hour cooldown (Between increases: 48 h)." }));
  });
});
