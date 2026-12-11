import type { Db } from "@/lib/db";
import { formatMoney, minorUnitDigits } from "@/lib/money";
import { audit } from "@/domain/audit";
import { savePolicyVersion, type PolicyVersion } from "@/domain/policy";
import { resumeAutomation, startEmergencyPause, stopAutomation } from "@/domain/emergency";

/**
 * Autopilot settings and its four controls.
 *
 *   Start        RD (owner) authorises the listed actions within the displayed scope and limits. This
 *                saves a new policy version (mode autopilot); spend authority lives only there.
 *   Pause        no new automatic changes; ads keep running as they are (existing "Stop automation").
 *   Stop         also asks Meta to pause Ads Pilot's managed campaigns and reads each one back.
 *   Resume       automatic changes continue under the same policy version.
 *
 * Nothing here is ever changed by the agent or by learning: only a person's action moves these limits.
 */

export const AUTOPILOT_ACTIONS = ["launch_test", "schedule_delivery", "create_paused", "activate", "pause", "resume", "change_budget"];

export interface AutopilotSettings {
  brandId: string;
  status: "off" | "running" | "paused" | "stopped";
  accountIds: string[];
  campaignIds: string[];
  offerIds: string[];
  creativeSources: string[];
  goalEvent: string;
  currency: string | null;
  dailyBudgetMinor: bigint | null;
  reserveMinor: bigint;
  testDailyMinor: bigint | null;
  testAllocationMinor: bigint | null;
  testMaxDays: number;
  testMaxSpendMinor: bigint | null;
  minPurchases: number;
  conversionLagHours: number;
  reviewHorizonDays: number;
  scaleStepPct: number;
  scaleCooldownHours: number;
  allowReverse: boolean;
  markets: string[];
  startAt: Date | null;
  stopAt: Date | null;
  suppressTestsUntil: Date | null;
  suppressReason: string | null;
  /** "Stop looking for new tests": no new launches or queued replacements; running tests keep delivering. */
  discoveryStopped: boolean;
  discoveryStoppedReason: string | null;
  policyVersionId: string | null;
  startedAt: Date | null;
  lastPlanAt: Date | null;
  nextReviewAt: Date | null;
  version: number;
}

interface Row {
  brand_id: string; status: AutopilotSettings["status"]; account_ids: string[]; campaign_ids: string[]; offer_ids: string[]; creative_sources: string[]; goal_event: string;
  currency: string | null; daily_budget_minor: bigint | null; reserve_minor: bigint; test_daily_minor: bigint | null; test_allocation_minor: bigint | null; test_max_days: number;
  test_max_spend_minor: bigint | null; min_purchases: number; conversion_lag_hours: number; review_horizon_days: number; scale_step_pct: number; scale_cooldown_hours: number;
  allow_reverse: boolean; markets: string[]; start_at: Date | null; stop_at: Date | null; suppress_tests_until: Date | null; suppress_reason: string | null;
  discovery_stopped: boolean; discovery_stopped_reason: string | null;
  policy_version_id: string | null; started_at: Date | null; last_plan_at: Date | null; next_review_at: Date | null; version: number;
}

const big = (v: bigint | null) => (v === null ? null : BigInt(v));

function fromRow(r: Row): AutopilotSettings {
  return {
    brandId: r.brand_id, status: r.status, accountIds: r.account_ids, campaignIds: r.campaign_ids, offerIds: r.offer_ids, creativeSources: r.creative_sources, goalEvent: r.goal_event,
    currency: r.currency, dailyBudgetMinor: big(r.daily_budget_minor), reserveMinor: BigInt(r.reserve_minor), testDailyMinor: big(r.test_daily_minor), testAllocationMinor: big(r.test_allocation_minor),
    testMaxDays: r.test_max_days, testMaxSpendMinor: big(r.test_max_spend_minor), minPurchases: r.min_purchases, conversionLagHours: r.conversion_lag_hours, reviewHorizonDays: r.review_horizon_days,
    scaleStepPct: r.scale_step_pct, scaleCooldownHours: r.scale_cooldown_hours, allowReverse: r.allow_reverse, markets: r.markets, startAt: r.start_at, stopAt: r.stop_at,
    suppressTestsUntil: r.suppress_tests_until, suppressReason: r.suppress_reason, discoveryStopped: !!r.discovery_stopped, discoveryStoppedReason: r.discovery_stopped_reason ?? null, policyVersionId: r.policy_version_id, startedAt: r.started_at, lastPlanAt: r.last_plan_at,
    nextReviewAt: r.next_review_at, version: r.version,
  };
}

export async function getSettings(db: Db, brandId: string): Promise<AutopilotSettings> {
  const [r] = await db<Row[]>`select * from autopilot_settings where brand_id = ${brandId}`;
  if (r) return fromRow(r);
  return fromRow({
    brand_id: brandId, status: "off", account_ids: [], campaign_ids: [], offer_ids: [], creative_sources: ["drive", "posts"], goal_event: "PURCHASE", currency: null, daily_budget_minor: null,
    reserve_minor: 0n, test_daily_minor: null, test_allocation_minor: null, test_max_days: 7, test_max_spend_minor: null, min_purchases: 3, conversion_lag_hours: 72, review_horizon_days: 7,
    scale_step_pct: 20, scale_cooldown_hours: 48, allow_reverse: false, markets: [], start_at: null, stop_at: null, suppress_tests_until: null, suppress_reason: null, discovery_stopped: false, discovery_stopped_reason: null, policy_version_id: null,
    started_at: null, last_plan_at: null, next_review_at: null, version: 0,
  });
}

export type SettingsPatch = Partial<Pick<AutopilotSettings,
  "accountIds" | "campaignIds" | "offerIds" | "creativeSources" | "goalEvent" | "currency" | "dailyBudgetMinor" | "reserveMinor" | "testDailyMinor" | "testAllocationMinor" |
  "testMaxDays" | "testMaxSpendMinor" | "minPurchases" | "conversionLagHours" | "reviewHorizonDays" | "scaleStepPct" | "scaleCooldownHours" | "allowReverse" | "markets" | "startAt" | "stopAt">>;

export class SettingsError extends Error {}

/** Which patch fields change spending authority (they need the owner's confirmation and a new policy version). */
export const AUTHORITY_FIELDS: Array<keyof SettingsPatch> = ["accountIds", "campaignIds", "offerIds", "currency", "dailyBudgetMinor", "reserveMinor", "testDailyMinor", "testAllocationMinor", "testMaxSpendMinor", "testMaxDays", "scaleStepPct", "allowReverse", "markets", "stopAt"];

export function validate(s: AutopilotSettings): string[] {
  const p: string[] = [];
  if (!s.accountIds.length) p.push("Choose at least one ad account Autopilot may manage");
  if (!s.offerIds.length) p.push("Choose the offer(s) it may advertise");
  if (!s.currency) p.push("Set the currency of the budget");
  else {
    try { minorUnitDigits(s.currency); } catch { p.push(`Unknown currency ${s.currency}`); }
  }
  if (!s.dailyBudgetMinor) p.push("Agree the total daily budget");
  if (s.dailyBudgetMinor && s.reserveMinor >= s.dailyBudgetMinor) p.push("The reserve must be less than the daily budget");
  if (s.testAllocationMinor !== null && s.dailyBudgetMinor && s.testAllocationMinor + s.reserveMinor > s.dailyBudgetMinor) p.push("Testing plus reserve is more than the daily budget");
  if (s.testAllocationMinor && !s.testDailyMinor) p.push("Set the daily budget of one test");
  if (s.testAllocationMinor && s.testDailyMinor && s.testDailyMinor > s.testAllocationMinor) p.push("One test costs more than the whole testing allocation");
  if (s.testDailyMinor && !s.testMaxSpendMinor) p.push("Set the most one test may spend in total (a daily budget alone never allows unlimited days)");
  if (s.stopAt && s.startAt && s.stopAt <= s.startAt) p.push("The stop date must be after the start date");
  return p;
}

export async function saveSettings(db: Db, brandId: string, patch: SettingsPatch, actor: string): Promise<AutopilotSettings> {
  const cur = await getSettings(db, brandId);
  const next = { ...cur, ...patch };
  const touchesAuthority = AUTHORITY_FIELDS.some((f) => f in patch && JSON.stringify(String(patch[f])) !== JSON.stringify(String(cur[f])));
  await db`
    insert into autopilot_settings (brand_id, account_ids, campaign_ids, offer_ids, creative_sources, goal_event, currency, daily_budget_minor, reserve_minor, test_daily_minor,
      test_allocation_minor, test_max_days, test_max_spend_minor, min_purchases, conversion_lag_hours, review_horizon_days, scale_step_pct, scale_cooldown_hours, allow_reverse,
      markets, start_at, stop_at, version, updated_by, updated_at)
    values (${brandId}, ${next.accountIds}, ${next.campaignIds}, ${next.offerIds}, ${next.creativeSources}, ${next.goalEvent}, ${next.currency}, ${next.dailyBudgetMinor}, ${next.reserveMinor},
      ${next.testDailyMinor}, ${next.testAllocationMinor}, ${next.testMaxDays}, ${next.testMaxSpendMinor}, ${next.minPurchases}, ${next.conversionLagHours}, ${next.reviewHorizonDays},
      ${next.scaleStepPct}, ${next.scaleCooldownHours}, ${next.allowReverse}, ${next.markets}, ${next.startAt}, ${next.stopAt}, 1, ${actor}, now())
    on conflict (brand_id) do update set account_ids = excluded.account_ids, campaign_ids = excluded.campaign_ids, offer_ids = excluded.offer_ids, creative_sources = excluded.creative_sources,
      goal_event = excluded.goal_event, currency = excluded.currency, daily_budget_minor = excluded.daily_budget_minor, reserve_minor = excluded.reserve_minor, test_daily_minor = excluded.test_daily_minor,
      test_allocation_minor = excluded.test_allocation_minor, test_max_days = excluded.test_max_days, test_max_spend_minor = excluded.test_max_spend_minor, min_purchases = excluded.min_purchases,
      conversion_lag_hours = excluded.conversion_lag_hours, review_horizon_days = excluded.review_horizon_days, scale_step_pct = excluded.scale_step_pct,
      scale_cooldown_hours = excluded.scale_cooldown_hours, allow_reverse = excluded.allow_reverse, markets = excluded.markets, start_at = excluded.start_at, stop_at = excluded.stop_at,
      -- a change to spending limits takes effect only after the owner starts Autopilot again
      status = case when ${touchesAuthority} and autopilot_settings.status = 'running' then 'paused' else autopilot_settings.status end,
      version = autopilot_settings.version + 1, updated_by = excluded.updated_by, updated_at = now()`;
  await audit(db, { brandId, actor, action: "autopilot.settings_saved", detail: { fields: Object.keys(patch), touches_authority: touchesAuthority } });
  return getSettings(db, brandId);
}

export interface StartResult {
  policy: PolicyVersion;
  summary: string[];
}

/** Owner only. Saves the policy version that grants exactly what the panel shows, then runs. */
export async function startAutopilot(db: Db, brandId: string, user: { id: string; role: string }): Promise<StartResult> {
  if (user.role !== "owner") throw new SettingsError("Only the owner can start Autopilot");
  const s = await getSettings(db, brandId);
  const problems = validate(s);
  if (problems.length) throw new SettingsError(problems.join(". "));
  const [portfolio] = await db<{ daily_limit_minor: bigint }[]>`
    select pl.daily_limit_minor from portfolio_limits pl join brands b on b.tenant_id = pl.tenant_id where b.id = ${brandId} and pl.currency = ${s.currency}`;
  if (!portfolio) throw new SettingsError(`There is no overall ${s.currency} daily limit for your workspace yet. Set it in Settings first; Autopilot never creates or raises it.`);
  if (BigInt(portfolio.daily_limit_minor) < s.dailyBudgetMinor!) throw new SettingsError(`Your workspace's ${s.currency} daily limit (${formatMoney(portfolio.daily_limit_minor, s.currency)}) is below the Autopilot budget (${formatMoney(s.dailyBudgetMinor, s.currency)}).`);
  const policy = await savePolicyVersion(db, brandId, "brand", null, {
    mode: "autopilot",
    autopilotActions: AUTOPILOT_ACTIONS,
    outcomeMetric: s.goalEvent.toLowerCase(),
    currency: s.currency,
    dailyEnvelopeMinor: s.dailyBudgetMinor,
    reserveMinor: s.reserveMinor,
    experimentAllocationMinor: s.testAllocationMinor,
    maxIncreasePctBp: s.scaleStepPct * 100,
    cooldownHours: s.scaleCooldownHours,
    minConversions: s.minPurchases,
    attributionMaturityHours: s.conversionLagHours,
    allowedOfferIds: s.offerIds,
    expiresAt: s.stopAt,
    notes: `Started from the Autopilot panel (settings version ${s.version})`,
  }, user.id);
  await resumeAutomation(db, brandId, user.id);
  await db`update autopilot_settings set status = 'running', policy_version_id = ${policy.id}, started_by = ${user.id}, started_at = now(), next_review_at = now() where brand_id = ${brandId}`;
  const c = s.currency!;
  const summary = [
    `Total daily budget ${formatMoney(s.dailyBudgetMinor, c)} across managed campaigns (Meta daily budgets; a single day can deliver more or less, the week evens out)`,
    s.testAllocationMinor ? `Testing ${formatMoney(s.testAllocationMinor, c)}/day in tests of ${formatMoney(s.testDailyMinor, c)}/day, each stopping at ${formatMoney(s.testMaxSpendMinor, c)} or ${s.testMaxDays} days` : "No discovery tests",
    `Reserve ${formatMoney(s.reserveMinor, c)} never assigned`,
    `Scaling steps of at most ${s.scaleStepPct}% with ${s.scaleCooldownHours} h between steps${s.allowReverse ? "; unprofitable increases may be reversed" : ""}`,
    `Accounts: ${s.accountIds.join(", ")}`,
  ];
  await audit(db, { brandId, actor: `user:${user.id}`, action: "autopilot.started", detail: { policy_version: policy.version, summary } });
  return { policy, summary };
}

export async function pauseAutopilot(db: Db, brandId: string, userId: string, reason = "Paused from Autopilot"): Promise<void> {
  await stopAutomation(db, brandId, userId, reason);
  await db`update autopilot_settings set status = 'paused' where brand_id = ${brandId}`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "autopilot.paused", detail: { reason } });
}

export async function stopManagedDelivery(db: Db, brandId: string, userId: string): Promise<string> {
  const runId = await startEmergencyPause(db, brandId, userId);
  await db`update autopilot_settings set status = 'stopped' where brand_id = ${brandId}`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "autopilot.stopped", target: runId });
  return runId;
}

export async function resumeAutopilot(db: Db, brandId: string, user: { id: string; role: string }): Promise<void> {
  if (!["owner", "approver"].includes(user.role)) throw new SettingsError("Only the owner or an approver can resume Autopilot");
  const s = await getSettings(db, brandId);
  if (!s.policyVersionId) throw new SettingsError("Autopilot was never started. Use Start Autopilot.");
  const [current] = await db<{ current_version_id: string | null }[]>`select current_version_id from policies where brand_id = ${brandId} and scope = 'brand'`;
  if (current?.current_version_id !== s.policyVersionId) throw new SettingsError("The spending policy changed since Autopilot started. Review the panel and use Start Autopilot again.");
  await resumeAutomation(db, brandId, user.id);
  await db`update autopilot_settings set status = 'running', next_review_at = now() where brand_id = ${brandId}`;
  await audit(db, { brandId, actor: `user:${user.id}`, action: "autopilot.resumed" });
}

/** "Stop all testing until Monday 8:00": tests in flight are paused by the loop; no replacements before then. */
export async function suppressTests(db: Db, brandId: string, until: Date, reason: string, actor: string): Promise<void> {
  await db`update autopilot_settings set suppress_tests_until = ${until}, suppress_reason = ${reason} where brand_id = ${brandId}`;
  await audit(db, { brandId, actor, action: "autopilot.tests_suppressed", detail: { until: until.toISOString(), reason } });
}

export async function liftTestSuppression(db: Db, brandId: string, actor: string): Promise<void> {
  await db`update autopilot_settings set suppress_tests_until = null, suppress_reason = null where brand_id = ${brandId}`;
  await audit(db, { brandId, actor, action: "autopilot.tests_resumed" });
}

/**
 * "Stop looking for new tests. Keep my current ads running." No new test launches, no queued test
 * funded and no find-a-test routine runs; tests already delivering keep running and are still judged.
 * Returns how many queued tests and routines it stopped.
 */
export async function stopDiscovery(db: Db, brandId: string, reason: string, actor: string): Promise<{ queuedCancelled: number; routinesStopped: number }> {
  await db`insert into autopilot_settings (brand_id, discovery_stopped, discovery_stopped_reason, updated_by) values (${brandId}, true, ${reason}, ${actor})
    on conflict (brand_id) do update set discovery_stopped = true, discovery_stopped_reason = excluded.discovery_stopped_reason, updated_at = now()`;
  const q = await db<{ id: string; candidate_id: string | null }[]>`update discovery_tests set state = 'cancelled', state_reason = ${`Not started: new tests were stopped (${reason})`}, updated_at = now()
    where brand_id = ${brandId} and state = 'queued' returning id, candidate_id`;
  for (const t of q) if (t.candidate_id) await db`update discovery_candidates set status = 'eligible' where id = ${t.candidate_id} and status = 'testing'`;
  const r = await db<{ id: string }[]>`update assistant_routines set status = 'stopped', status_reason = 'New tests were stopped', stopped_by = ${actor}, next_run_at = null, updated_at = now()
    where brand_id = ${brandId} and kind = 'find_test' and status = 'active' returning id`;
  await audit(db, { brandId, actor, action: "autopilot.discovery_stopped", detail: { reason, queued_cancelled: q.length, routines_stopped: r.length } });
  return { queuedCancelled: q.length, routinesStopped: r.length };
}

export async function resumeDiscovery(db: Db, brandId: string, actor: string): Promise<void> {
  await db`update autopilot_settings set discovery_stopped = false, discovery_stopped_reason = null, updated_at = now() where brand_id = ${brandId}`;
  await audit(db, { brandId, actor, action: "autopilot.discovery_resumed" });
}
