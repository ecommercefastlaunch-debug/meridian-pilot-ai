import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { audit } from "@/domain/audit";
import { appNow } from "@/lib/clock";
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

  await tx`update cycle_authorizations set revoked_at = ${now} where brand_id = ${brandId} and ad_account_meta_id = ${i.adAccountId} and revoked_at is null`;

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
  return { id: row.id, policyVersionId: accountVersion.id };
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

export async function cycleState(tx: Db, brandId: string, now: Date): Promise<{
  enabled: boolean; live: boolean; accounts: Array<{ id: string; manila: boolean; authorization: CycleAuthorization | null }>;
}> {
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
