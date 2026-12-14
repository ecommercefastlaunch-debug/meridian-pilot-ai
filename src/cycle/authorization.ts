import type { Db } from "@/lib/db";
import { untrustedText } from "@/lib/untrusted";
import { UserError } from "@/lib/errors";
import { audit, raiseAlert } from "@/domain/audit";
import { appNow } from "@/lib/clock";
import { formatMoney } from "@/lib/money";
import { manilaStamp } from "./clock";
import { ownAssetName } from "@/library/names";
import { loadPolicyVersion, savePolicyVersion, type PolicyInput } from "@/domain/policy";

/**
 * What the owner agrees to once per ad account. The 10 PM run executes only inside it. Saving writes an
 * account-scope Autopilot version for the account and a brand-scope version that stays in approval mode
 * (effectivePolicy takes the stricter of the two), so nothing here reopens brand-wide Autopilot. The per-test amount and
 * the reserve belong to the account's authorization; the brand's autopilot_settings are neither read for them nor written.
 */
export const CYCLE_ACTIONS = ["pause", "resume", "budget_decrease", "budget_increase", "launch_test", "schedule_test", "test_audience"] as const;
export type CycleAction = (typeof CYCLE_ACTIONS)[number];

export interface CycleAuthorizationInput {
  adAccountId: string;
  actions: CycleAction[];
  campaignIds: string[] | null;
  dailyBudgetMinor: bigint;
  currency: string;
  testDailyMinor: bigint;
  /** Kept unassigned each day on this account (0 allowed); less than the daily budget. */
  reserveMinor: bigint;
  stopCppMinor: bigint | null;
  stopCppDays: number | null;
  stopRoasBp: number | null;
  /**
   * The most this account may spend in total until the last day: a hard cash ceiling (null: none authorized). Stored as the account
   * policy version's lifetime_envelope_minor; new spend is refused when the worst case would not fit (cashCeiling in domain/budget).
   */
  lifetimeEnvelopeMinor: bigint | null;
  expiresAt: Date;
}

export interface CycleAuthorization {
  id: string;
  brand_id: string;
  ad_account_meta_id: string;
  actions: string[];
  campaign_ids: string[] | null;
  daily_budget_minor: bigint | null;
  currency: string | null;
  /** Null: not confirmed for this account (no new test). */
  test_daily_minor: bigint | null;
  /** Null: not confirmed for this account (no budget increase, promotion or resume). */
  reserve_minor: bigint | null;
  stop_cpp_minor: bigint | null;
  stop_cpp_days: number | null;
  stop_roas_bp: number | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  policy_version_id: string | null;
  approved_by: string | null;
  created_at: Date;
}

type User = { id: string; role: string };

/** The cutoff's reason for every action of an account without an active authorization (revoked, expired or never given). */
export const NO_STANDING_AUTHORIZATION = "This account has no standing authorization";
const MANILA = "Asia/Manila";

const POLICY_KINDS: Record<CycleAction, string[]> = {
  pause: ["pause"],
  resume: ["resume"],
  budget_decrease: ["change_budget"],
  budget_increase: ["change_budget"],
  launch_test: ["launch_test", "schedule_delivery"],
  schedule_test: ["launch_test", "schedule_delivery"],
  // a switch on the launches above (a creative already testing to the broad audience may also run to one audience a person
  // approved and Meta created): no policy kind of its own, and off unless the owner ticks it when saving the authorization
  test_audience: [],
};

function requireOwner(user: User, what: string) {
  if (user.role !== "owner") throw new UserError(`Only the owner can ${what}`);
}

async function accountInfo(db: Db, brandId: string, adAccountId: string) {
  const [a] = await db<{ currency: string | null; timezone_name: string | null }[]>`
    select ma.currency, ma.timezone_name from asset_grants g join meta_assets ma on ma.id = g.asset_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${adAccountId}`;
  if (!a) throw new UserError("That ad account is not connected to this brand");
  return a;
}

export async function saveCycleAuthorization(tx: Db, brandId: string, i: CycleAuthorizationInput, user: User): Promise<{ id: string; policyVersionId: string }> {
  requireOwner(user, "grant spending authority");
  const acct = await accountInfo(tx, brandId, i.adAccountId);
  if (acct.timezone_name !== MANILA) throw new UserError("Daily cycle needs a Manila-time account");
  if (acct.currency && acct.currency !== i.currency) throw new UserError(`Use the account's currency (${acct.currency})`);
  if (i.dailyBudgetMinor <= 0n) throw new UserError("Enter a daily budget above zero");
  if (i.testDailyMinor <= 0n) throw new UserError("Enter a daily amount for each test above zero");
  if (i.reserveMinor < 0n || i.reserveMinor >= i.dailyBudgetMinor) throw new UserError("The reserve must be less than the daily budget");
  if (i.lifetimeEnvelopeMinor !== null && i.lifetimeEnvelopeMinor <= 0n) throw new UserError("Enter a total above zero, or leave it empty for no total limit");
  const [settings] = await tx<{ scale_step_pct: number }[]>`select scale_step_pct from autopilot_settings where brand_id = ${brandId}`;
  if (!settings) throw new UserError("Save your Autopilot limits first");
  const kinds = [...new Set(i.actions.flatMap((a) => POLICY_KINDS[a] ?? []))];
  if (kinds.length === 0) throw new UserError("Choose at least one action to allow");
  const now = await appNow(tx);

  const replaced = await tx<{ id: string }[]>`update cycle_authorizations set revoked_at = ${now} where brand_id = ${brandId} and ad_account_meta_id = ${i.adAccountId} and revoked_at is null returning id`;

  const accountVersion = await savePolicyVersion(tx, brandId, "account", i.adAccountId, {
    mode: "autopilot", autopilotActions: kinds, dailyEnvelopeMinor: i.dailyBudgetMinor, reserveMinor: i.reserveMinor, currency: i.currency, expiresAt: i.expiresAt,
    lifetimeEnvelopeMinor: i.lifetimeEnvelopeMinor,
    notes: "Daily cycle standing authorization",
  }, user.id);

  const [row] = await tx<{ id: string }[]>`
    insert into cycle_authorizations (brand_id, ad_account_meta_id, actions, campaign_ids, daily_budget_minor, currency, test_daily_minor, reserve_minor,
      stop_cpp_minor, stop_cpp_days, stop_roas_bp, expires_at, policy_version_id, approved_by, created_at)
    values (${brandId}, ${i.adAccountId}, ${i.actions}, ${i.campaignIds}, ${i.dailyBudgetMinor}, ${i.currency}, ${i.testDailyMinor}, ${i.reserveMinor},
      ${i.stopCppMinor}, ${i.stopCppDays}, ${i.stopRoasBp}, ${i.expiresAt}, ${accountVersion.id}, ${user.id}, ${now})
    returning id`;

  // the brand envelope and reserve are sums over this brand's active authorizations in this currency (including the new one),
  // so each account's reserve is counted once
  const [{ total, reserve }] = await tx<{ total: bigint; reserve: bigint }[]>`
    select coalesce(sum(daily_budget_minor), 0)::bigint as total, coalesce(sum(reserve_minor), 0)::bigint as reserve from cycle_authorizations
    where brand_id = ${brandId} and currency = ${i.currency} and revoked_at is null and (expires_at is null or expires_at > ${now})`;
  const current = await loadPolicyVersion(tx, brandId, "brand");
  // keep every other brand limit the owner set; only the fields below change
  const brandInput: PolicyInput = {
    mode: "approval", autopilotActions: [], currency: i.currency,
    dailyEnvelopeMinor: total > 0n ? total : null, reserveMinor: BigInt(reserve), experimentAllocationMinor: (total * 20n) / 100n,
    outcomeMetric: current?.outcome_metric ?? null, targetCostMinor: current?.target_cost_minor ?? null, targetRoasBp: current?.target_roas_bp ?? null,
    lifetimeEnvelopeMinor: current?.lifetime_envelope_minor ?? null, maxIncreaseMinor: current?.max_increase_minor ?? null,
    maxIncreasePctBp: current?.max_increase_pct_bp ?? settings.scale_step_pct * 100,
    cooldownHours: current?.cooldown_hours, minSpendMinor: current?.min_spend_minor ?? null, minConversions: current?.min_conversions ?? null,
    attributionMaturityHours: current?.attribution_maturity_hours, maxDataAgeMinutes: current?.max_data_age_minutes,
    allowedOfferIds: current?.allowed_offer_ids, allowedPageIds: current?.allowed_page_ids, allowedIgIds: current?.allowed_ig_ids,
    allowedDestinations: current?.allowed_destinations, expiresAt: current?.expires_at ?? null,
    notes: "Daily cycle: brand envelope from standing authorizations",
  };
  if (current?.mode === "observe") {
    await audit(tx, { brandId, actor: `user:${user.id}`, action: "cycle.brand_mode_raised", target: `brand:${brandId}`, detail: { from: "observe", to: "approval", adAccountId: i.adAccountId } });
  }
  await savePolicyVersion(tx, brandId, "brand", null, brandInput, user.id);

  await audit(tx, { brandId, actor: `user:${user.id}`, action: "cycle.authorization_saved", target: `account:${i.adAccountId}`, detail: {
    authorizationId: row.id, actions: i.actions, dailyBudgetMinor: String(i.dailyBudgetMinor), currency: i.currency, testDailyMinor: String(i.testDailyMinor),
    reserveMinor: String(i.reserveMinor), lifetimeEnvelopeMinor: i.lifetimeEnvelopeMinor === null ? null : String(i.lifetimeEnvelopeMinor), expiresAt: i.expiresAt.toISOString(), policyVersionId: accountVersion.id } });

  // a replaced authorization: tests already on Meta that the new one does not cover (no new tests allowed, or they end after
  // its last day) still start on their own; the owner is told which, once (keyed by the new authorization)
  if (replaced.length) {
    const allowsTests = i.actions.includes("launch_test") || i.actions.includes("schedule_test");
    const audiences = i.actions.includes("test_audience");
    // not covered: no new tests allowed, a test ending after its last day, a second audience's test it no longer allows, or a
    // test spending more a day than its test amount
    const uncovered = (await scheduledCommitments(tx, brandId, i.adAccountId, now)).filter((c) => !allowsTests || c.endAt === null || c.endAt > i.expiresAt
      || (c.audienceRef !== "broad" && !audiences) || c.dailyMinor > i.testDailyMinor);
    if (uncovered.length) await alertStillScheduled(tx, brandId, i.adAccountId, row.id, uncovered, "replaced");
  }
  return { id: row.id, policyVersionId: accountVersion.id };
}

/** A test already created on Meta and scheduled to start later: it starts on its own, whatever Ads Pilot does next. */
export interface ScheduledCommitment {
  testId: string; name: string; adsetMetaId: string | null; startAt: Date; endAt: Date | null; dailyMinor: bigint; currency: string;
  /** The audience it runs to ("broad" or a second audience's ref). */
  audienceRef: string;
  /** Its launch answer was lost (state `unknown`): it may or may not be on Meta. */
  mayBeOnMeta: boolean;
}

/**
 * Said wherever the owner ends an authorization (Setup's hint, the action's message, the alert): with no authorization the
 * cycle changes nothing on the account, pauses and lower budgets included.
 */
export const REVOKE_SPEND_NOTE = "Ads already running keep spending, and Ads Pilot no longer pauses losing ad sets. To stop spend, use Stop managed delivery.";
export const NO_LONGER_MANAGED_TITLE = "This account is no longer managed";

const NAME_MAX = 80;
/** A test's name as text only (a creative or ad set name is untrusted), by the one cleaner; null when nothing is left. */
const shownName = (t: string | null | undefined): string | null => untrustedText(t, NAME_MAX) || null;

/**
 * This account's tests in state `scheduled`, or `unknown` (the launch answer was lost, so it may be on Meta), whose schedule
 * item (found through the test's batch, since an unknown test is not linked to it) starts after `now`, oldest start first. Read from our own tables only. Each is named by its creative (the library
 * asset's name), else its ad set's name, else "a test starting <Manila time>".
 */
export async function scheduledCommitments(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<ScheduledCommitment[]> {
  const rows = await tx<{ id: string; state: string; audience_ref: string; asset_name: string | null; adset_name: string | null; adset_meta_id: string | null; slot_start: Date; slot_end: Date | null; daily_budget_minor: bigint; currency: string }[]>`
    select t.id, t.state, t.audience_ref, la.name as asset_name, o.name as adset_name, coalesce(t.adset_meta_id, i.adset_meta_id) as adset_meta_id, i.slot_start, i.slot_end,
      t.daily_budget_minor, t.currency
    from discovery_tests t
      -- through the test's batch: a test whose launch answer was lost (unknown) is never linked to its item, yet its item
      -- holds the start; its own linked item first, else the batch's first (one item per cycle test's batch)
      join lateral (select x.* from schedule_items x where x.brand_id = t.brand_id and (x.id = t.schedule_item_id or x.batch_id = t.batch_id)
        order by (x.id = t.schedule_item_id) desc nulls last, x.created_at, x.id limit 1) i on true
      left join discovery_candidates c on c.id = t.candidate_id and c.brand_id = t.brand_id
      left join library_assets la on la.id = c.asset_id and la.brand_id = t.brand_id
      left join meta_objects o on o.brand_id = t.brand_id and o.level = 'adset' and o.meta_id = coalesce(t.adset_meta_id, i.adset_meta_id)
    where t.brand_id = ${brandId} and t.ad_account_meta_id = ${adAccountId} and t.state in ('scheduled', 'unknown') and i.slot_start > ${now}
    order by i.slot_start, t.id`;
  return rows.map((r) => ({
    testId: r.id, name: shownName(ownAssetName(r.asset_name)) ?? shownName(r.adset_name) ?? `a test starting ${manilaStamp(new Date(r.slot_start))}`, adsetMetaId: r.adset_meta_id,
    startAt: new Date(r.slot_start), endAt: r.slot_end ? new Date(r.slot_end) : null, dailyMinor: BigInt(r.daily_budget_minor), currency: r.currency,
    audienceRef: r.audience_ref, mayBeOnMeta: r.state === "unknown",
  }));
}

export const STILL_SCHEDULED_TITLE = "Tests still scheduled on Meta";

/**
 * One alert per authorization (its dedupe key). A revoke always raises it: naming the tests that will still start on their
 * own when there are any, else saying the account is no longer managed; both say that running ads keep spending and nothing
 * pauses them now. A replacement raises it only for tests the new authorization does not cover. Never calls Meta.
 */
async function alertStillScheduled(tx: Db, brandId: string, adAccountId: string, authorizationId: string, tests: ScheduledCommitment[], why: "revoked" | "replaced") {
  const list = tests.map((c) => `${c.name} (${c.mayBeOnMeta ? "may be on Meta, " : ""}starts ${manilaStamp(c.startAt)}, ${formatMoney(c.dailyMinor, c.currency)} a day)`).join("; ");
  const n = `${tests.length} test(s) already on Meta will still start on their own: ${list}.`;
  const title = tests.length ? STILL_SCHEDULED_TITLE : NO_LONGER_MANAGED_TITLE;
  const body = why === "replaced"
    ? `You replaced the authorization for this account, and the new one does not cover these tests. ${n} Ads Pilot does not change them. To stop them, use Stop managed delivery in Setup.`
    : tests.length
      ? `You revoked the authorization for this account. ${n} Ads Pilot no longer changes this account. To stop them, use Stop managed delivery in Setup. ${REVOKE_SPEND_NOTE}`
      : `You ended the authorization for this account. ${REVOKE_SPEND_NOTE}`;
  await raiseAlert(tx, {
    brandId, severity: "warning", kind: "cycle_revoked_scheduled", title, body, dedupeKey: `cycle_revoked:${authorizationId}`,
    adAccountMetaId: adAccountId, link: "/autopilot", evidence: { authorizationId, why, tests: tests.map((c) => c.testId) },
  });
}

/**
 * Ends this account's standing authorization. Owner only, checked here. It never calls Meta and changes nothing there: tests
 * already scheduled on Meta start on their own, ads already running keep spending and nothing pauses them any more; one
 * alert says so on every revoke and names the scheduled tests (Stop managed delivery is the owner's separate way to stop them).
 * From then on the account has no authorization: the noon plan offers nothing, the 18:00 re-check removes the
 * plan's spend-adding actions, and the 10 PM run skips what was not sent (NO_STANDING_AUTHORIZATION). The saved limits are
 * not reused: authorizing again is the normal Setup flow. Ending it again changes nothing (no second alert, no audit).
 */
export async function revokeCycleAuthorization(tx: Db, brandId: string, adAccountId: string, user: User, now: Date): Promise<{ authorizationId: string | null; stillScheduled: ScheduledCommitment[] }> {
  requireOwner(user, "revoke spending authority");
  await accountInfo(tx, brandId, adAccountId);
  const [row] = await tx<{ id: string }[]>`update cycle_authorizations set revoked_at = ${now}
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and revoked_at is null returning id`;
  const stillScheduled = await scheduledCommitments(tx, brandId, adAccountId, now);
  if (!row) return { authorizationId: null, stillScheduled };
  await audit(tx, { brandId, actor: `user:${user.id}`, action: "cycle.authorization_revoked", target: `account:${adAccountId}`,
    detail: { authorizationId: row.id, stillScheduled: stillScheduled.map((c) => c.testId) } });
  await alertStillScheduled(tx, brandId, adAccountId, row.id, stillScheduled, "revoked");
  return { authorizationId: row.id, stillScheduled };
}

export async function activeAuthorization(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<CycleAuthorization | null> {
  const [a] = await tx<CycleAuthorization[]>`
    select * from cycle_authorizations where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and revoked_at is null
      and (expires_at is null or expires_at > ${now})`;
  return a ?? null;
}

/** Turns the daily cycle on. Writes no policy and never touches Meta. */
export async function enableCycle(tx: Db, brandId: string, user: User): Promise<void> {
  requireOwner(user, "turn on the daily cycle");
  const now = await appNow(tx);
  await tx`insert into cycle_settings (brand_id, enabled, enabled_at, enabled_by, paused_reason) values (${brandId}, true, ${now}, ${user.id}, null)
    on conflict (brand_id) do update set enabled = true, enabled_at = ${now}, enabled_by = ${user.id}, paused_reason = null, version = cycle_settings.version + 1, updated_at = now()`;
  await tx`update autopilot_settings set status = 'running', updated_at = now() where brand_id = ${brandId}`;
  await audit(tx, { brandId, actor: `user:${user.id}`, action: "cycle.enabled", target: `brand:${brandId}` });
}

export async function pauseCycle(tx: Db, brandId: string, userId: string, reason: string): Promise<void> {
  await tx`insert into cycle_settings (brand_id, enabled, paused_reason) values (${brandId}, false, ${reason})
    on conflict (brand_id) do update set enabled = false, paused_reason = ${reason}, version = cycle_settings.version + 1, updated_at = now()`;
  await tx`update autopilot_settings set status = 'paused', updated_at = now() where brand_id = ${brandId}`;
  await audit(tx, { brandId, actor: `user:${userId}`, action: "cycle.paused", target: `brand:${brandId}`, detail: { reason } });
}

/** The cycle's switch, whether it is live, and each granted account's standing authorization (`cycleState`). */
export interface CycleState { enabled: boolean; live: boolean; accounts: Array<{ id: string; manila: boolean; authorization: CycleAuthorization | null }> }

export async function cycleState(tx: Db, brandId: string, now: Date): Promise<CycleState> {
  const [cs] = await tx<{ enabled: boolean }[]>`select enabled from cycle_settings where brand_id = ${brandId}`;
  const [ap] = await tx<{ status: string }[]>`select status from autopilot_settings where brand_id = ${brandId}`;
  const grants = await tx<{ meta_id: string; timezone_name: string | null }[]>`
    select g.meta_id, ma.timezone_name from asset_grants g join meta_assets ma on ma.id = g.asset_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' order by g.meta_id`;
  const accounts = [];
  for (const g of grants) accounts.push({ id: g.meta_id, manila: g.timezone_name === MANILA, authorization: await activeAuthorization(tx, brandId, g.meta_id, now) });
  const [ctl] = await tx<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`;
  const enabled = !!cs?.enabled;
  return { enabled, live: enabled && ap?.status !== "stopped" && !ctl?.automation_stopped && accounts.some((a) => a.authorization), accounts };
}
