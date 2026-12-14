import type { Db } from "@/lib/db";
import { formatMoney, minorUnitDigits } from "@/lib/money";
import { audit } from "@/domain/audit";
import { startEmergencyPause } from "@/domain/emergency";
import { appNow } from "@/lib/clock";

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


export interface AutopilotSettings {
  brandId: string;
  status: "off" | "running" | "paused" | "stopped";
  accountIds: string[];
  campaignIds: string[];
  offerIds: string[];
  creativeSources: string[];
  /**
   * The owner's switch: act on Meta's activity log (holds, overrides, coverage). Off by default; while off the log is read and
   * stored only, and reviews are checked by snapshots.
   */
  useActivityLog: boolean;
  /** When the switch was last turned on (application clock); entries older than this never place a hold. Null while off. */
  useActivityLogSince: Date | null;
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
  use_activity_log?: boolean | null; use_activity_log_since?: Date | null;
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
    useActivityLog: r.use_activity_log === true, useActivityLogSince: r.use_activity_log === true ? r.use_activity_log_since ?? null : null,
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
  "accountIds" | "campaignIds" | "offerIds" | "creativeSources" | "useActivityLog" | "goalEvent" | "currency" | "dailyBudgetMinor" | "reserveMinor" | "testDailyMinor" | "testAllocationMinor" |
  "testMaxDays" | "testMaxSpendMinor" | "minPurchases" | "conversionLagHours" | "reviewHorizonDays" | "scaleStepPct" | "scaleCooldownHours" | "allowReverse" | "markets" | "startAt" | "stopAt">>;

export class SettingsError extends Error {}

/** The creative sources an owner can switch on; "instagram" starts off (task J2). */
export const CREATIVE_SOURCES = ["drive", "posts", "instagram"] as const;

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
  // only known sources are stored; Instagram is never on unless the patch names it (the default stays Drive and posts)
  if (patch.creativeSources) next.creativeSources = [...new Set(patch.creativeSources)].filter((x) => (CREATIVE_SOURCES as readonly string[]).includes(x));
  // the activity log switch is on only when the patch says exactly true; switching it on stamps the moment (entries older than
  // it never place a hold), keeping it on keeps the stamp, switching it off clears it
  next.useActivityLog = next.useActivityLog === true;
  next.useActivityLogSince = next.useActivityLog ? (cur.useActivityLog && cur.useActivityLogSince ? cur.useActivityLogSince : await appNow(db)) : null;
  const touchesAuthority = AUTHORITY_FIELDS.some((f) => f in patch && JSON.stringify(String(patch[f])) !== JSON.stringify(String(cur[f])));
  // when the daily cycle owns the brand (turned on, or an account authorization exists) limits take effect at the next
  // noon plan, so saving them must not mark Autopilot paused while the cycle keeps running (I8)
  const [owned] = await db<{ yes: boolean }[]>`select exists (select 1 from cycle_settings where brand_id = ${brandId} and enabled)
    or exists (select 1 from cycle_authorizations where brand_id = ${brandId} and revoked_at is null) as yes`;
  const pauses = touchesAuthority && !owned.yes;
  await db`
    insert into autopilot_settings (brand_id, account_ids, campaign_ids, offer_ids, creative_sources, use_activity_log, use_activity_log_since, goal_event, currency, daily_budget_minor, reserve_minor, test_daily_minor,
      test_allocation_minor, test_max_days, test_max_spend_minor, min_purchases, conversion_lag_hours, review_horizon_days, scale_step_pct, scale_cooldown_hours, allow_reverse,
      markets, start_at, stop_at, version, updated_by, updated_at)
    values (${brandId}, ${next.accountIds}, ${next.campaignIds}, ${next.offerIds}, ${next.creativeSources}, ${next.useActivityLog}, ${next.useActivityLogSince}, ${next.goalEvent}, ${next.currency}, ${next.dailyBudgetMinor}, ${next.reserveMinor},
      ${next.testDailyMinor}, ${next.testAllocationMinor}, ${next.testMaxDays}, ${next.testMaxSpendMinor}, ${next.minPurchases}, ${next.conversionLagHours}, ${next.reviewHorizonDays},
      ${next.scaleStepPct}, ${next.scaleCooldownHours}, ${next.allowReverse}, ${next.markets}, ${next.startAt}, ${next.stopAt}, 1, ${actor}, now())
    on conflict (brand_id) do update set account_ids = excluded.account_ids, campaign_ids = excluded.campaign_ids, offer_ids = excluded.offer_ids, creative_sources = excluded.creative_sources,
      use_activity_log = excluded.use_activity_log, use_activity_log_since = excluded.use_activity_log_since,
      goal_event = excluded.goal_event, currency = excluded.currency, daily_budget_minor = excluded.daily_budget_minor, reserve_minor = excluded.reserve_minor, test_daily_minor = excluded.test_daily_minor,
      test_allocation_minor = excluded.test_allocation_minor, test_max_days = excluded.test_max_days, test_max_spend_minor = excluded.test_max_spend_minor, min_purchases = excluded.min_purchases,
      conversion_lag_hours = excluded.conversion_lag_hours, review_horizon_days = excluded.review_horizon_days, scale_step_pct = excluded.scale_step_pct,
      scale_cooldown_hours = excluded.scale_cooldown_hours, allow_reverse = excluded.allow_reverse, markets = excluded.markets, start_at = excluded.start_at, stop_at = excluded.stop_at,
      -- outside the daily cycle (legacy), a change to spending limits takes effect only after the owner starts Autopilot again
      status = case when ${pauses} and autopilot_settings.status = 'running' then 'paused' else autopilot_settings.status end,
      version = autopilot_settings.version + 1, updated_by = excluded.updated_by, updated_at = now()`;
  await audit(db, { brandId, actor, action: "autopilot.settings_saved", detail: { fields: Object.keys(patch), touches_authority: touchesAuthority } });
  return getSettings(db, brandId);
}

export async function stopManagedDelivery(db: Db, brandId: string, userId: string): Promise<string> {
  const runId = await startEmergencyPause(db, brandId, userId);
  await db`update autopilot_settings set status = 'stopped' where brand_id = ${brandId}`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "autopilot.stopped", target: runId });
  return runId;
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

/**
 * What saving Limits does to tonight's plan: its amounts stay as made, except that a planned test is removed at the next
 * re-check when "Days per test" changed or "Most one test spends" was lowered below its pause point (revalidate.ts).
 */
export const LIMITS_SAVED = "Limits saved. The next noon plan uses them. Tonight's plan keeps the amounts it was made with, except that a planned test is removed at the next re-check if you changed Days per test or lowered Most one test spends; disapprove anything else you no longer want.";
