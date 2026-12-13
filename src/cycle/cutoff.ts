import { log } from "@/lib/log";
import { withSystem, type Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { UserError } from "@/lib/errors";
import { jsonSafe } from "@/lib/json";
import { audit, raiseAlert, resolveAlert } from "@/domain/audit";
import { budgetHeadroom } from "@/domain/budget";
import { executeProposal, type AdapterFactory, type ExecOutcome } from "@/domain/executor";
import { accountContext } from "@/domain/guards";
import { applySnapshot, getStoredObject, stateHash } from "@/domain/objects";
import { effectivePolicy, type Action } from "@/domain/policy";
import { ApprovalError, createProposal, decideProposal, getProposal, type ProposalRow } from "@/domain/proposals";
import { localTime } from "@/domain/slots";
import { candidateByKey, DiscoveryError, offeredCandidate, postFingerprint, reconcileTests, testCreative, versionComparable } from "@/autopilot/discovery";
import { recordDecision, type DecisionInput } from "@/autopilot/decisions";
import { getSettings } from "@/autopilot/settings";
import { LaunchError, requireStandingOwner, type StandingApproval } from "@/launch/batch";
import { executeFolderBatch, SIGN_IN_LOST_SWITCH_ON } from "@/launch/publish";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { LaneDeferred } from "@/meta/lanes";
import type { ObjectLevel, OrganicPost, PagePost, PostGone } from "@/meta/types";
import { postSource } from "@/reuse/post";
import { activeAuthorization, cycleState, NO_STANDING_AUTHORIZATION, type CycleAuthorization } from "./authorization";
import { MANILA, manilaAt, nextPlanLabel, slotFor } from "./clock";
import { batchFootprint, expiredReason, FUNDING_DID_NOT_RUN, NOT_RUN_BY_CUTOFF, recoverDispatched, UNCONFIRMED_TITLE, withdrawAction, type ActionRef } from "./expire";
import { finishedOutcome, NOTHING_SENT } from "./outcome";
import { cycleLock } from "./invalidate";
import { currentPlans, toAction, toPlan, type PlanActionRow, type PlanRow } from "./plans";
import { CUTOFF_SYNC_BUDGET_MS, ensureFresh, type Freshness } from "./freshness";
import { recordAfterExecuted } from "./record-after";
import { IG_NOT_CHECKED, igMediaReasons, instagramSource, said } from "@/reuse/instagram";
import { organicFingerprint } from "@/library/organic";
import { POST_GONE, recheckPlans, revalidatePlans, SOURCE_CHANGED, sourceCheck } from "./revalidate";
import { beginRun, finishRun, type Caller } from "./runs";
import { calendarFrom, earliestStart, maxCommitment, MIN_START_LEAD_MINUTES, START_PASSED } from "./calendar";

/** Meta could not be asked about the post (not a throttle): the owner reads this; Meta's own text stays in the receipt. */
export const POST_NOT_CHECKED = "The post could not be checked with Meta, so it was not sent. The next plan can offer it again.";
/** Meta asked to wait, or was briefly unavailable (a throttle or a transient answer): the action is deferred; Meta's text stays in the receipt. */
export const META_WAIT = "Meta asked Ads Pilot to wait, or was briefly unavailable, so this was not sent yet. A later run before 11:59 PM can still send it.";
/** The object a change was planned on could not be read on Meta (not a throttle): nothing is sent; Meta's text stays in the receipt. */
export const NOT_READ = "This could not be read on Meta, so nothing was sent. The next plan can offer it again.";
/** A Meta error ended a claimed action before any write was sent; Meta's text stays in the receipt. */
export const META_REFUSED = "Meta refused a step of this action before anything was changed, so it was not sent. Meta's answer is in the receipt.";
/** A Meta error after a write may have started: the change may have applied; Meta's text stays in the receipt. */
export const META_UNCONFIRMED = "Meta did not confirm this change. It may have applied, so it will not be sent again. Check it in Ads Manager.";
/** Meta's answer kept for the receipt: bounded, control characters removed (said). */
const metaReceipt = (e: unknown, outcome: string, now: Date) => ({ outcome, detail: said(e instanceof Error ? e.message : String(e)), at: now.toISOString() });
/** A wait (throttle, transient answer or our own lane) that defers an action. */
const isWait = (e: unknown) => e instanceof LaneDeferred || (e instanceof MetaApiError && (e.errorClass === "throttled" || e.errorClass === "transient"));
/** Deferred with the fixed sentence when Meta asked to wait (its words in the receipt); our own lane's message is ours and shown as is. */
const deferredBy = (e: unknown, now: Date): Finish => e instanceof MetaApiError
  ? { status: "deferred", reason: META_WAIT, receipt: metaReceipt(e, "deferred", now) }
  : { status: "deferred", reason: (e as Error).message };

export { expireStalePlans } from "./expire";

/**
 * The 10 PM cutoff: the only place the daily cycle writes to Meta. It runs the published plan's approved
 * actions and pending actions without an objection, once, inside the owner's standing authorization.
 *
 * - No model is asked anything. Only the stored, reviewed values run; re-pricing can only skip.
 * - The brand stays in approval mode (Ruling R1): each proposal (and each test launch) gets an approval by
 *   the owner who gave the standing authorization, bound to that exact proposal. Envelopes, guards and the
 *   budget ledger still apply in executeProposal / executeFolderBatch.
 * - An action is claimed with a conditional update before any Meta call, so two overlapping calls can never
 *   both send it, and dispatched, executed, failed or ambiguous actions are never touched again. Each claim
 *   reads the clock again: past the action's 11:59 PM nothing is claimed. A claim interrupted for more than
 *   10 minutes is settled from its proposal or marked unconfirmed, never sent again.
 * - It is the only sender (Ruling R17): no worker job is queued for what it approves, and whatever it prepared
 *   for an action that does not run (a proposal, a test and its batch) is withdrawn.
 * - The per-brand cycle lock is held only for short bookkeeping, never during a Meta call (stopAutomation takes
 *   its rows first and the cycle lock last). The stop state is read again right before each action's first Meta write,
 *   and for a launch once more right before its switch-on (switchOnStop): a stop that lands while a launch is being created
 *   leaves it paused. A stop that lands between two writes of one change, or during the switch-on itself, does not undo them.
 */

export const AUTOMATION_STOPPED = "Automation stopped";
export const CYCLE_PAUSED = "The daily cycle is paused";
export const DISAPPROVED = "You disapproved this";
export const EDITED_NOT_APPROVED = "Edited after publication and not approved";
export const NO_AUTHORIZATION = NO_STANDING_AUTHORIZATION;
export const OUTSIDE_AUTHORIZATION = "Outside your standing authorization";
export const LIMITS_CHANGED = "Your limits changed after this plan was published";
export const TESTS_STOPPED = "New tests are stopped";
export { FUNDING_DID_NOT_RUN };
export const NO_ROOM = "Not enough room in today's budget";
export const CHANGED_ON_META = "Changed on Meta since the plan was made";
export const LEGACY_ACTION = "This plan was made before creatives were tracked one by one; it will be offered again in the next plan";
const AUTH_CHANGED = "This account's standing authorization changed or ended";

const RUNNABLE = ["not_dispatched", "deferred"];
/** Reductions first, then what adds spend (a resume before the increase it enables), then new tests. */
const KIND_ORDER: Record<string, number> = { pause: 0, budget_decrease: 1, resume: 2, budget_increase: 3, launch_test: 4 };
const SPEND_KINDS = ["resume", "budget_increase", "launch_test"];
const SAVING_KINDS = ["pause", "budget_decrease"];
const LEVEL_WORD: Record<string, string> = { campaign: "campaign", adset: "ad set", ad: "ad" };
const gone = (level: string | null) => `This ${LEVEL_WORD[level ?? ""] ?? "object"} no longer exists on Meta`;

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

export interface CutoffReport {
  slot: string;
  plans: Array<{ planId: string; account: string; version: number; result: string; actions: Array<{ id: string; kind: string; exec_status: string; reason: string | null }> }>;
  /** Set when the run stopped claiming actions at its time limit and some are still unsent (the next call resumes). */
  stopped?: string;
}

export interface EligibilityContext {
  authorization: CycleAuthorization | null;
  /** The account's current policy version (the standing authorization's). */
  policyVersionId: string;
  /** The version the plan was made under. */
  planPolicyVersionId: string;
  stopped: boolean;
  discoveryStopped: boolean;
  now: Date;
  /** The daily cycle was turned off (not an emergency stop). */
  cyclePaused?: boolean;
  /** Set when the account's data is too old to add exposure on (and the cutoff's own refresh did not fix it): why. */
  staleReason?: string | null;
}

// ------------------------------------------------------------------------------------------ eligibility (pure)

function covers(auth: CycleAuthorization, a: PlanActionRow): boolean {
  const kinds = a.kind === "launch_test" ? (a.startAt ? ["launch_test", "schedule_test"] : ["launch_test"]) : [a.kind];
  if (!kinds.some((k) => auth.actions.includes(k))) return false;
  // a campaign list limits which existing campaigns may change; a new test makes its own campaign
  if (a.kind !== "launch_test" && auth.campaign_ids !== null && !(a.campaignMetaId && auth.campaign_ids.includes(a.campaignMetaId))) return false;
  return true;
}

function dropReason(a: PlanActionRow, c: EligibilityContext): string | null {
  if (a.reviewStatus === "disapproved") return DISAPPROVED;
  if (a.reviewStatus === "invalidated") return a.invalidReason ?? "No longer applies";
  if (a.reviewStatus === "pending" && a.materialEdit) return EDITED_NOT_APPROVED;
  if (!c.authorization) return NO_AUTHORIZATION;
  if (c.policyVersionId !== c.planPolicyVersionId) return LIMITS_CHANGED;
  if (!covers(c.authorization, a)) return OUTSIDE_AUTHORIZATION;
  if (c.stopped) return AUTOMATION_STOPPED;
  if (c.cyclePaused) return CYCLE_PAUSED;
  if (a.kind === "launch_test" && c.discoveryStopped) return TESTS_STOPPED;
  if (a.expiresAt && c.now > a.expiresAt) return NOT_RUN_BY_CUTOFF;
  return null;
}

/** Drops, until nothing changes, every action whose funding action was dropped or did not run. */
function dropUnfunded(all: PlanActionRow[], run: PlanActionRow[], skipped: Array<{ id: string; reason: string }>): PlanActionRow[] {
  const byId = new Map(all.map((a) => [a.id, a]));
  let keep = run;
  for (let changed = true; changed;) {
    changed = false;
    const kept = new Set(keep.map((a) => a.id));
    const ok = (id: string) => kept.has(id) || ["executed", "dispatched"].includes(byId.get(id)?.execStatus ?? "");
    const next = keep.filter((a) => a.fundedBy.every(ok));
    if (next.length !== keep.length) {
      for (const a of keep) if (!next.includes(a)) skipped.push({ id: a.id, reason: FUNDING_DID_NOT_RUN });
      keep = next;
      changed = true;
    }
  }
  return keep;
}

/**
 * Which of a plan's actions run at the cutoff, and in what order. Only actions not yet dispatched are looked
 * at; the rest are never touched again. With a stale reason, what adds spend (an increase, a resume, a new test) is
 * deferred for a later call that night, and only pauses and decreases run. Pure: no database, no clock.
 */
export function eligibleActions(actions: PlanActionRow[], ctx: EligibilityContext): {
  run: PlanActionRow[]; skipped: Array<{ id: string; reason: string }>; deferred: Array<{ id: string; reason: string }>;
} {
  const skipped: Array<{ id: string; reason: string }> = [];
  const run: PlanActionRow[] = [];
  for (const a of actions.filter((x) => RUNNABLE.includes(x.execStatus))) {
    const reason = dropReason(a, ctx);
    if (reason) skipped.push({ id: a.id, reason });
    else run.push(a);
  }
  let kept = dropUnfunded(actions, run, skipped);
  kept.sort((x, y) => (KIND_ORDER[x.kind] ?? 9) - (KIND_ORDER[y.kind] ?? 9) || x.priority - y.priority || x.id.localeCompare(y.id));
  const deferred: Array<{ id: string; reason: string }> = [];
  if (ctx.staleReason) {
    for (const a of kept) if (SPEND_KINDS.includes(a.kind)) deferred.push({ id: a.id, reason: ctx.staleReason });
    kept = kept.filter((a) => !SPEND_KINDS.includes(a.kind));
  }
  return { run: kept, skipped, deferred };
}

// ------------------------------------------------------------------------------------------ helpers

/** "11:10 PM" (Manila). */
function clockLabel(d: Date): string {
  const [hh, mm] = localTime(MANILA, d).split(":").map(Number);
  return `${hh % 12 === 0 ? 12 : hh % 12}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}`;
}

const minor = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v)) || (typeof v === "number" && Number.isInteger(v)) ? BigInt(v) : null;

/** Skip the lowest-priority spend actions that no longer fit today's ledger. Savings from reductions that run first count. */
async function reprice(tx: Db, brandId: string, plan: PlanRow, all: PlanActionRow[], run: PlanActionRow[], skipped: Array<{ id: string; reason: string }>): Promise<PlanActionRow[]> {
  const spend = run.filter((a) => SPEND_KINDS.includes(a.kind) && a.spendImpactMinor > 0n);
  if (spend.length === 0) return run;
  const drop = (a: PlanActionRow, reason: string) => skipped.push({ id: a.id, reason });
  const ctx = await accountContext(tx, brandId, plan.adAccountMetaId);
  if (!ctx?.currency) {
    for (const a of spend) drop(a, "This ad account's currency is unknown");
    return dropUnfunded(all, run.filter((a) => !spend.includes(a)), skipped);
  }
  const policy = await effectivePolicy(tx, brandId, plan.adAccountMetaId);
  const req = { tenantId: ctx.tenantId, brandId, adAccountId: plan.adAccountMetaId, budgetOwnerMetaId: null, currency: ctx.currency, policy };
  const general = await budgetHeadroom(tx, req);
  const tests = await budgetHeadroom(tx, { ...req, isExperiment: true });
  const savings = run.filter((a) => SAVING_KINDS.includes(a.kind) && a.spendImpactMinor < 0n).reduce((s, a) => s - a.spendImpactMinor, 0n);

  let room = general.ok ? general.checks.reduce((m, c) => (c.limit - c.used < m ? c.limit - c.used : m), BigInt(Number.MAX_SAFE_INTEGER)) + savings : null;
  const alloc = tests.ok ? tests.checks.find((c) => c.scope === "experiment allocation") : undefined;
  let testRoom = alloc ? alloc.limit - alloc.used : null;
  const out = new Set<string>();
  for (const a of spend) {
    const isTest = a.kind === "launch_test";
    if (!general.ok) { drop(a, `${NO_ROOM}: ${general.reason}`); out.add(a.id); continue; }
    if (isTest && !tests.ok) { drop(a, `${NO_ROOM}: ${tests.reason}`); out.add(a.id); continue; }
    if (a.spendImpactMinor > room! || (isTest && testRoom !== null && a.spendImpactMinor > testRoom)) { drop(a, NO_ROOM); out.add(a.id); continue; }
    room = room! - a.spendImpactMinor;
    if (isTest && testRoom !== null) testRoom -= a.spendImpactMinor;
  }
  return dropUnfunded(all, run.filter((a) => !out.has(a.id)), skipped);
}

async function stopReason(brandId: string, account: string, authId: string, now: Date): Promise<string | null> {
  return withSystem(async (tx) => {
    const [ctl] = await tx<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`;
    if (ctl?.automation_stopped) return AUTOMATION_STOPPED;
    const state = await cycleState(tx, brandId, now);
    if (!state.enabled) return CYCLE_PAUSED;
    if (!state.live) return AUTOMATION_STOPPED;
    // read in its own transaction, before the action's Meta write: a revoke that commits between this read and that write
    // still lets that one launch be sent. Accepted as mid-dispatch (the action was already claimed); every later action reads
    // the authorization again here and stops with AUTH_CHANGED.
    const auth = await activeAuthorization(tx, brandId, account, now);
    if (auth?.id !== authId) return AUTH_CHANGED;
    return null;
  });
}

type Finish = { status: "executed" | "failed" | "ambiguous" | "skipped" | "cancelled" | "deferred" | "expired"; reason: string | null; proposalId?: string | null; receipt?: Record<string, unknown> | null; invalidate?: boolean };

/** Final states in which nothing reached Meta: whatever was prepared for the action is withdrawn. */
const NOT_RUN = ["skipped", "cancelled", "expired"];
const REF_COLS = "id, brand_id, kind, idempotency_key, proposal_id";

/**
 * Settles a claimed action. Only an action still dispatched (claimed by this call) is changed. When it ends
 * without running, its proposal (and for a test, the test and its batch) is withdrawn in the same transaction.
 */
async function settle(a: PlanActionRow, f: Finish): Promise<void> {
  await withSystem(async (tx) => {
    const [row] = await tx<ActionRef[]>`update plan_actions set exec_status = ${f.status}, skip_reason = ${f.reason}, proposal_id = coalesce(${f.proposalId ?? null}, proposal_id),
        receipt = coalesce(${f.receipt ? tx.json(jsonSafe(f.receipt) as never) : null}, receipt),
        review_status = case when ${!!f.invalidate} then 'invalidated' else review_status end,
        invalid_reason = case when ${!!f.invalidate} then ${f.reason} else invalid_reason end
      where id = ${a.id} and exec_status = 'dispatched'
      returning ${tx.unsafe(REF_COLS)}`;
    if (row && NOT_RUN.includes(f.status)) await withdrawAction(tx, row, f.reason ?? f.status);
    // a launch that failed before anything reached Meta (an error of ours on a retry, say) is withdrawn the same way, so no
    // later sender can launch its prepared test without a live plan action. Anything on Meta, or unknown: Part 1's rule
    // (the money stays held and the test is followed)
    else if (row && f.status === "failed" && row.kind === "launch_test" && (await nothingSent(tx, row))) await withdrawAction(tx, row, f.reason ?? f.status);
  });
}

/** A cycle test prepared for this action that is still waiting to be sent, with nothing of it on Meta (or no test at all). */
async function nothingSent(tx: Db, a: ActionRef): Promise<boolean> {
  if (!a.idempotency_key) return false;
  const [t] = await tx<{ state: string; batch_id: string | null; batch_status: string | null }[]>`
    select t.state, t.batch_id, b.status as batch_status from discovery_tests t left join schedule_batches b on b.id = t.batch_id
    where t.brand_id = ${a.brand_id} and t.idempotency_key = ${a.idempotency_key} and t.created_by = 'agent:cycle'`;
  if (!t || t.state !== "launching") return false;
  if (!t.batch_id) return true;
  if (!["awaiting_approval", "approved"].includes(t.batch_status ?? "")) return false;
  const made = await batchFootprint(tx, t.batch_id);
  return made.ids.length === 0 && made.unsure.length === 0;
}

/** Records an action that was never claimed as not run (skipped, cancelled or expired), and withdraws what was prepared for it. */
async function closeUnclaimed<R extends ActionRef>(tx: Db, rows: R[], reasonOf: (r: R) => string): Promise<void> {
  for (const r of rows) await withdrawAction(tx, r, reasonOf(r));
}

/** The last moment an action may be claimed: its own expiry, or 23:59:59 Manila on the plan's cycle date. */
const deadlineOf = (plan: PlanRow) => new Date(manilaAt(plan.cycleDate, "24:00").getTime() - 1000);

function fromOutcome(o: ExecOutcome): Pick<Finish, "status" | "reason"> {
  switch (o.status) {
    case "executed": return { status: "executed", reason: null };
    case "ambiguous": return { status: "ambiguous", reason: o.detail };
    case "failed": return { status: "failed", reason: o.detail };
    case "retry": return { status: "deferred", reason: o.detail };
    default: return { status: "skipped", reason: o.detail }; // blocked, expired, needs_approval: nothing was written
  }
}

function proposalShape(a: PlanActionRow): { action: Action; params: Record<string, unknown> } | null {
  // a promotion's completing move also sets the ad set's end date (the authorization's last day, as reviewed)
  const end = typeof (a.proposed ?? {}).endTime === "string" ? { new_end_time: String((a.proposed ?? {}).endTime) } : {};
  if (a.kind === "pause") return { action: "pause", params: {} };
  if (a.kind === "resume") return { action: "resume", params: { ...end } };
  if (a.kind === "budget_increase" || a.kind === "budget_decrease") {
    const next = minor((a.proposed ?? {}).dailyBudgetMinor);
    return next === null || next <= 0n ? null : { action: "change_budget", params: { new_daily_budget_minor: next.toString(), ...end } };
  }
  return null;
}

// ------------------------------------------------------------------------------------------ one action

interface RunCtx { brandId: string; plan: PlanRow; auth: CycleAuthorization; note: string; factory: AdapterFactory; now: Date; caller: Caller }

async function runActionAt(run: RunCtx, a: PlanActionRow): Promise<void> {
  // one clock per action: the run may outlast its start, and nothing is claimed past the action's 11:59 PM
  const now = await withSystem((tx) => appNow(tx));
  const c: RunCtx = { ...run, now };
  const deadline = deadlineOf(c.plan);
  // what pays for this one is still being sent by an overlapping call (dispatched), or Meta asked it to wait and it is
  // tried again before 11:59 PM (deferred): this one is left unclaimed, never skipped and never sent unfunded. The call
  // that sends the funding action reaches it next (or a later call does, once that action is settled).
  if (a.fundedBy.length) {
    const pending = await withSystem((tx) => tx`select 1 from plan_actions where id = any(${a.fundedBy}) and exec_status in ('dispatched', 'deferred') limit 1`);
    if (pending.length) {
      const late = now > deadline || (a.expiresAt !== null && a.expiresAt <= now);
      if (!late) return;
    }
  }
  // the claim: only one caller ever gets a row back, and only then may it call Meta
  const claimed = await withSystem((tx) => tx`
    update plan_actions set exec_status = 'dispatched', dispatched_at = ${now}
    where id = ${a.id} and exec_status in ('not_dispatched', 'deferred') and review_status in ('pending', 'approved') and not (material_edit and review_status = 'pending')
      and coalesce(expires_at, ${deadline}) > ${now} and ${now}::timestamptz <= ${deadline}
    returning *`);
  if (claimed.length === 0) {
    await withSystem(async (tx) => {
      // past its time: it expires, unsent. Its funding is the reason only when a funding action was actually tried and
      // did not run (Meta asked it to wait, it failed, or it was skipped); when that one simply ran out of time too, so
      // did this one, and it says so (I8)
      const [unfunded] = a.fundedBy.length ? await tx`select 1 from plan_actions where id = any(${a.fundedBy})
        and exec_status not in ('executed', 'not_dispatched') and not (exec_status = 'expired' and starts_with(skip_reason, ${NOT_RUN_BY_CUTOFF})) limit 1` : [];
      const why = unfunded ? FUNDING_DID_NOT_RUN : NOT_RUN_BY_CUTOFF;
      const late = await tx<ActionRef[]>`
        update plan_actions set exec_status = 'expired', skip_reason = ${expiredReason(tx, why)}
        where id = ${a.id} and exec_status in ('not_dispatched', 'deferred') and (coalesce(expires_at, ${deadline}) <= ${now} or ${now}::timestamptz > ${deadline})
        returning ${tx.unsafe(REF_COLS)}`;
      await closeUnclaimed(tx, late, () => why);
      // invalidated after the eligibility pass (a manual change or a stop): it does not run, and says why
      const gone = await tx<(ActionRef & { skip_reason: string | null })[]>`
        update plan_actions set exec_status = case when invalid_reason = ${AUTOMATION_STOPPED} then 'cancelled' else 'skipped' end, skip_reason = invalid_reason
        where id = ${a.id} and exec_status in ('not_dispatched', 'deferred') and review_status = 'invalidated'
        returning ${tx.unsafe(REF_COLS)}, skip_reason`;
      await closeUnclaimed(tx, gone, (r) => r.skip_reason ?? "No longer applies");
    });
    return;
  }
  const action = toAction(claimed[0]);
  let sent = false; // true once a Meta write may have started
  try {
    const funders = action.fundedBy.length ? await withSystem((tx) => tx<{ exec_status: string }[]>`select exec_status from plan_actions where id = any(${action.fundedBy})`) : [];
    if (funders.length !== action.fundedBy.length || funders.some((f) => f.exec_status !== "executed")) return await settle(action, { status: "skipped", reason: FUNDING_DID_NOT_RUN });
    const stop = await stopReason(c.brandId, c.plan.adAccountMetaId, c.auth.id, c.now);
    if (stop) return await settle(action, { status: "cancelled", reason: stop });
    if (!c.auth.approved_by) return await settle(action, { status: "skipped", reason: "The standing authorization has no owner on record" });
    try {
      await withSystem((tx) => requireStandingOwner(tx, c.brandId, c.auth.approved_by!));
    } catch (e) {
      if (e instanceof LaunchError) return await settle(action, { status: "skipped", reason: e.message });
      throw e;
    }
    if (action.kind === "launch_test") return await runLaunch(c, action, () => { sent = true; });
    return await runChange(c, action, () => { sent = true; });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof LaneDeferred) return settle(action, { status: "deferred", reason: msg });
    // after a write may have started, the outcome is unknown: never send it again. Meta's own words stay in the receipt; an
    // error of ours is shown as it is (no Meta text in it)
    const meta = e instanceof MetaApiError;
    const f: Finish = sent
      ? { status: "ambiguous", reason: meta ? META_UNCONFIRMED : `Outcome unknown: ${msg}`, ...(meta ? { receipt: metaReceipt(e, "ambiguous", c.now) } : {}) }
      : { status: "failed", reason: meta ? META_REFUSED : msg, ...(meta ? { receipt: metaReceipt(e, "failed", c.now) } : {}) };
    await settle(action, f);
    if (action.kind === "launch_test" && action.idempotencyKey) await follow(c.brandId, c.now, { key: action.idempotencyKey }, f.status);
  }
}

/**
 * After a launch (or a change to a test's ad set) is settled as executed, failed or ambiguous, the test follows the
 * verified result at once. Reads and writes only our own tables. If this fails the receipt is already stored, and the
 * next refresh reconciles the test.
 */
async function follow(brandId: string, now: Date, which: { testId?: string; key?: string; adsetMetaId?: string }, status: Finish["status"]): Promise<void> {
  if (!["executed", "failed", "ambiguous"].includes(status)) return;
  await withSystem(async (tx) => {
    const ids = which.testId ? [which.testId] : (await tx<{ id: string }[]>`
      select id from discovery_tests where brand_id = ${brandId}
        and ${which.key ? tx`idempotency_key = ${which.key} and created_by = 'agent:cycle'` : tx`adset_meta_id = ${which.adsetMetaId ?? ""}`}`).map((r) => r.id);
    for (const testId of ids) await reconcileTests(tx, brandId, now, { testId });
  }).catch((e) => log.warn("cutoff: test not followed after its receipt; the next refresh reconciles it", { brandId, ...which, error: e instanceof Error ? e.message : String(e) }));
}

/** Live check of the object before anything is proposed: it must still exist and match what we know. */
async function liveCheck(c: RunCtx, a: PlanActionRow): Promise<Finish | null> {
  const stored = a.metaId ? await withSystem((tx) => getStoredObject(tx, a.metaId!)) : null;
  if (!stored || stored.brand_id !== c.brandId) return { status: "skipped", reason: gone(a.level), invalidate: true };
  const ctx = await withSystem((tx) => accountContext(tx, c.brandId, c.plan.adAccountMetaId));
  if (!ctx) return { status: "skipped", reason: "This ad account is not mapped to the brand" };
  let live;
  try {
    const adapter = await c.factory(ctx.connectionId, "read");
    live = await adapter.getObject(stored.level as ObjectLevel, stored.meta_id);
  } catch (e) {
    if (e instanceof MetaApiError && e.errorClass === "not_found") return { status: "skipped", reason: gone(a.level), invalidate: true };
    if (isWait(e)) return deferredBy(e, c.now);
    // Meta's own words stay in the receipt's bounded detail, never in the reason the owner reads
    if (e instanceof MetaApiError) return { status: "skipped", reason: NOT_READ, receipt: metaReceipt(e, "skipped", c.now) };
    return { status: "skipped", reason: (e as Error).message };
  }
  if (live.status === "ARCHIVED" || live.status === "DELETED") {
    await withSystem((tx) => applySnapshot(tx, c.brandId, live, { kind: "sync" }));
    return { status: "skipped", reason: gone(a.level), invalidate: true };
  }
  // R8: compared with the state the plan was made against, not only with our mirror (a sync may have caught up since)
  const planned = typeof (a.preconditions ?? {}).stateHash === "string" ? String((a.preconditions ?? {}).stateHash) : stored.state_hash;
  if (stateHash(live) !== planned || stateHash(live) !== stored.state_hash) {
    await withSystem((tx) => applySnapshot(tx, c.brandId, live, { kind: "sync" }));
    return { status: "skipped", reason: CHANGED_ON_META, invalidate: true };
  }
  return null;
}

async function runChange(c: RunCtx, a: PlanActionRow, markSent: () => void): Promise<void> {
  const shape = proposalShape(a);
  if (!shape || !a.metaId) return settle(a, { status: "skipped", reason: "This action has nothing to run" });
  const check = await liveCheck(c, a);
  if (check) return settle(a, check);
  const stop = await stopReason(c.brandId, c.plan.adAccountMetaId, c.auth.id, c.now);
  if (stop) return settle(a, { status: "cancelled", reason: stop });

  // the stored, reviewed values only; the plan key makes the proposal this action version's own
  const made = await withSystem(async (tx) => {
    const { proposal } = await createProposal(tx, {
      brandId: c.brandId, action: shape.action, targetLevel: a.level as "campaign" | "adset" | "ad" | null, targetMetaId: a.metaId, adAccountId: c.plan.adAccountMetaId,
      params: { ...shape.params, plan_action_key: a.idempotencyKey ?? `plan:${a.id}:v${c.plan.version}` },
      rationale: a.reason ?? a.kind, evidence: { plan_id: c.plan.id, plan_action_id: a.id, move_id: a.moveId }, dataWindow: {},
      spendAtRiskMinor: a.spendImpactMinor > 0n ? a.spendImpactMinor : 0n, currency: c.plan.currency, ruleRef: `cycle:${a.id}`, proposedBy: "agent:cycle",
    });
    if (proposal.status === "pending") {
      // R1: the standing authorization is recorded as the owner's approval of this exact proposal version
      await requireStandingOwner(tx, c.brandId, c.auth.approved_by!);
      return { proposal: await decideProposal(tx, proposal.id, { id: c.auth.approved_by!, role: "owner" }, "approve", proposal.input_hash, c.note) };
    }
    return { proposal };
  }).catch((e) => ({ error: e as Error }));
  if ("error" in made) {
    if (made.error instanceof LaunchError || made.error instanceof UserError || made.error instanceof ApprovalError) return settle(a, { status: "skipped", reason: made.error.message });
    throw made.error;
  }
  const p = made.proposal;
  if (p.status === "executed") {
    await settle(a, { status: "executed", reason: null, proposalId: p.id, receipt: receiptOf(c, a, p, "executed", "Already executed") });
    return afterExecuted(c, a, p.id);
  }
  if (p.status !== "approved") return settle(a, { status: "skipped", reason: p.status_reason ?? `The proposal is ${p.status}`, proposalId: p.id });

  const stopAgain = await stopReason(c.brandId, c.plan.adAccountMetaId, c.auth.id, c.now);
  if (stopAgain) return settle(a, { status: "cancelled", reason: stopAgain, proposalId: p.id });
  markSent();
  const outcome = await executeProposal(p.id, { kind: "agent", id: "cycle" }, c.factory);
  const after = (await withSystem((tx) => getProposal(tx, p.id)))!;
  const f = fromOutcome(outcome);
  await settle(a, { ...f, proposalId: p.id, receipt: receiptOf(c, a, after, outcome.status, outcome.detail) });
  if (f.status === "executed") {
    await decide(c, a, p.id, null);
    await afterExecuted(c, a, p.id);
  }
  // a test whose ad set this changed follows the verified receipt too (a pause moves it to awaiting attribution)
  if (a.level === "adset") await follow(c.brandId, c.now, { adsetMetaId: a.metaId }, f.status);
}

function receiptOf(c: RunCtx, a: PlanActionRow, p: ProposalRow, outcome: string, detail: string): Record<string, unknown> {
  return { proposal_id: p.id, outcome, detail, meta_id: a.metaId, level: a.level, readback: p.result ?? null, at: c.now.toISOString() };
}

/**
 * The candidate a launch action runs: its stored key, or for an action stored before keys existed, the key of the only
 * candidate row of its post (a post) or asset (a Drive creative), when that row is offered. Anything else is null: an
 * ambiguous action never picks "a candidate of that asset". Legacy rows carry no offer, so uniqueness is by asset or post alone.
 */
export async function resolveCandidateKey(tx: Db, a: Pick<PlanActionRow, "brandId" | "candidateKey" | "assetId" | "postId" | "proposed">): Promise<string | null> {
  if (a.candidateKey) return a.candidateKey;
  const p = a.proposed ?? {};
  const postId = a.postId ?? (typeof p.postId === "string" ? p.postId : null);
  const assetId = a.assetId ?? (typeof p.assetId === "string" ? p.assetId : null);
  const rows = postId
    ? await tx<{ key: string; status: string }[]>`select key, status from discovery_candidates where brand_id = ${a.brandId} and source = 'post' and post_id = ${postId}`
    : assetId
      ? await tx<{ key: string; status: string }[]>`select key, status from discovery_candidates where brand_id = ${a.brandId} and source = 'drive' and asset_id = ${assetId}`
      : [];
  return rows.length === 1 && offeredCandidate(rows[0]) ? rows[0].key : null;
}

/**
 * The reviewed calendar a launch sends (decisions 10 and 11): its stored start and end and most it can spend. An action stored
 * before calendars has its end derived from its start with today's authorization and settings; blocked, it is not sent.
 */
async function launchCalendar(c: RunCtx, a: PlanActionRow, start: Date, daily: bigint): Promise<{ endAt: Date; maxSpendMinor: bigint } | { blocked: string }> {
  if (a.endAt && a.maxCommitmentMinor !== null) return { endAt: a.endAt, maxSpendMinor: a.maxCommitmentMinor };
  const s = await withSystem((tx) => getSettings(tx, c.brandId));
  const cap = s.currency === c.plan.currency ? s.testMaxSpendMinor : null;
  if (a.endAt) return { endAt: a.endAt, maxSpendMinor: maxCommitment(daily, Math.ceil((a.endAt.getTime() - start.getTime()) / 86_400_000), cap) };
  const cal = calendarFrom(start, { dailyMinor: daily, testMaxDays: s.testMaxDays, maxSpendCapMinor: cap, authorizationExpiresAt: c.auth.expires_at ?? null, conversionLagHours: s.conversionLagHours });
  return "blocked" in cal ? cal : { endAt: cal.endAt, maxSpendMinor: cal.maxCommitmentMinor };
}

async function runLaunch(c: RunCtx, a: PlanActionRow, markSent: () => void): Promise<void> {
  const daily = minor((a.proposed ?? {}).dailyBudgetMinor) ?? a.spendImpactMinor;
  // the reviewed start is never moved: one too close (or passed) is not sent, nothing is made, and the candidate stays
  // offered for the next plan. A prepared test of an earlier, deferred attempt is withdrawn (settle).
  const start = a.startAt ?? earliestStart(c.plan.cycleDate);
  if (start.getTime() < c.now.getTime() + MIN_START_LEAD_MINUTES * 60_000) return settle(a, { status: "skipped", reason: START_PASSED });
  const cal = await launchCalendar(c, a, start, daily);
  if ("blocked" in cal) return settle(a, { status: "skipped", reason: cal.blocked });
  const key = await withSystem((tx) => resolveCandidateKey(tx, a));
  if (!key) return settle(a, { status: "skipped", reason: LEGACY_ACTION });
  const testKey = a.idempotencyKey ?? `plan:${a.id}:v${c.plan.version}`;
  // before anything reaches Meta, the candidate must still be the creative planned (our own tables): a source gone or
  // changed since noon skips the launch (its prepared test, if an earlier attempt was deferred, is withdrawn) and nothing
  // takes its place. Once any part of the test may be on Meta, it is not judged again here.
  const pre = await withSystem(async (tx) => {
    const cand = await candidateByKey(tx, c.brandId, key);
    const [made] = await tx<{ batch_id: string | null; status: string | null }[]>`select t.batch_id, b.status from discovery_tests t left join schedule_batches b on b.id = t.batch_id
      where t.brand_id = ${c.brandId} and t.idempotency_key = ${testKey}`;
    let sent = false;
    let footprint: { ids: string[]; unsure: string[] } | null = null;
    if (made) {
      const f = made.batch_id && ["awaiting_approval", "approved"].includes(made.status ?? "") ? await batchFootprint(tx, made.batch_id) : null;
      sent = !f || f.ids.length > 0 || f.unsure.length > 0;
      footprint = f ?? (made.batch_id ? await batchFootprint(tx, made.batch_id) : null);
    }
    const why = cand && !sent ? await sourceCheck(tx, c.brandId, cand, a.assetVersion) : null;
    return { cand, sent, why, footprint };
  });
  /**
   * Meta refused the 10 PM read (not a throttle). Nothing of the test on Meta: skipped with the fixed sentence. Part of it already
   * on Meta (an earlier attempt): never "skipped"; settled as unconfirmed (the ambiguous outcome), so the test is followed and
   * its money stays held (M11). Meta's own words stay in the receipt.
   */
  const readRefused = async (e: MetaApiError, what: string, fixed: string) => {
    if (!pre.sent) return settle(a, { status: "skipped", reason: fixed, receipt: metaReceipt(e, "skipped", c.now) });
    const named = pre.footprint ? [...pre.footprint.ids, ...pre.footprint.unsure.map((k) => `${k} (unknown)`)].join(", ") : "";
    const reason = `${what} could not be checked with Meta after part of this test was created${named ? ` (${named})` : ""}; it will not be sent again. Check it in Ads Manager.`;
    await settle(a, { status: "ambiguous", reason, receipt: metaReceipt(e, "ambiguous", c.now) });
    await follow(c.brandId, c.now, { key: testKey }, "ambiguous");
    await withSystem((tx) => raiseAlert(tx, {
      brandId: c.brandId, severity: "warning", kind: "cycle_unconfirmed", title: UNCONFIRMED_TITLE,
      body: `Tonight's test launch was not finished: ${what.toLowerCase()} could not be checked with Meta after part of the test was created. Ads Pilot will not send it again or remove it. Check it in Ads Manager.`,
      dedupeKey: `cycle_unconfirmed:${a.id}`, adAccountMetaId: c.plan.adAccountMetaId, link: "/autopilot", evidence: { planId: c.plan.id, actionId: a.id, created: pre.footprint?.ids ?? [], unsure: pre.footprint?.unsure ?? [] },
    }));
  };
  if (pre.why) return settle(a, { status: "skipped", reason: pre.why });
  // a post is read once with Meta before anything is made (a read, never a write), and the test is judged on that answer
  let livePost: PagePost | PostGone | undefined;
  const src = await withSystem(async (tx) => {
    const cand = pre.cand;
    if (cand?.source !== "post" || !cand.asset_id || !cand.post_id) return null;
    const post = await postSource(tx, c.brandId, cand.asset_id, cand.post_id);
    const ctx = await accountContext(tx, c.brandId, c.plan.adAccountMetaId);
    return post && ctx ? { pageId: post.pageId, postId: post.postId, connectionId: ctx.connectionId } : null;
  });
  if (src) {
    try {
      const adapter = await c.factory(src.connectionId, "read");
      livePost = await adapter.getPost(src.pageId, src.postId);
    } catch (e) {
      if (isWait(e)) return settle(a, deferredBy(e, c.now));
      // Meta's own words stay in the receipt's bounded detail, never in the reason the owner reads
      if (e instanceof MetaApiError) return readRefused(e, "The post", POST_NOT_CHECKED);
      throw e; // not Meta's answer: a fault of ours, surfaced as one
    }
    if (!pre.sent) {
      // Meta's own words (for example "no role on this Page") stay in the receipt, never in the reason the owner reads
      if ("missing" in livePost) return settle(a, { status: "skipped", reason: POST_GONE, receipt: { outcome: "skipped", missing: livePost.missing, detail: livePost.detail.slice(0, 300), at: c.now.toISOString() } });
      // the post as Meta shows it now must be the post planned. A post with its own organic record was versioned from it with
      // the same mapping (organicPostVersion), alone on its library row or sharing it. An action stored before versions
      // existed, or planned on a post sharing its row with no organic record (SHARED_POST), has no version to compare:
      // only its existence and fit are judged
      const now = `post:${postFingerprint({ ctaType: livePost.ctaType ?? null, ctaLink: livePost.ctaLink ?? null, mediaType: livePost.mediaType, videoId: livePost.videoId, message: livePost.message })}`;
      if (versionComparable(a.assetVersion) && now !== a.assetVersion) return settle(a, { status: "skipped", reason: SOURCE_CHANGED });
    }
  }
  // an Instagram post is read the same way, once, with its own media read: gone, changed, a story, or not promotable now
  // skips the launch with the reason (nothing is made); a throttled or unavailable read defers it
  let liveMedia: OrganicPost | PostGone | undefined;
  const ig = await withSystem(async (tx) => {
    const cand = pre.cand;
    if (cand?.source !== "instagram" || !cand.post_id) return null;
    const media = await instagramSource(tx, c.brandId, cand.post_id);
    const ctx = await accountContext(tx, c.brandId, c.plan.adAccountMetaId);
    return media && ctx && media.pageId ? { media, connectionId: ctx.connectionId } : null;
  });
  if (pre.cand?.source === "instagram" && !ig && !pre.sent) return settle(a, { status: "skipped", reason: POST_GONE });
  if (ig) {
    try {
      const adapter = await c.factory(ig.connectionId, "read");
      liveMedia = await adapter.getInstagramMedia(ig.media.igUserId, ig.media.pageId, ig.media.mediaId);
    } catch (e) {
      if (isWait(e)) return settle(a, deferredBy(e, c.now));
      if (e instanceof MetaApiError) return readRefused(e, "The Instagram post", IG_NOT_CHECKED);
      throw e;
    }
    if (!pre.sent) {
      if ("missing" in liveMedia) return settle(a, { status: "skipped", reason: POST_GONE, receipt: { outcome: "skipped", missing: liveMedia.missing, detail: liveMedia.detail.slice(0, 300), at: c.now.toISOString() } });
      const now = `instagram:${organicFingerprint(liveMedia)}`;
      if (versionComparable(a.assetVersion) && now !== a.assetVersion) return settle(a, { status: "skipped", reason: SOURCE_CHANGED });
      // the same media checks as the noon check (igMediaReasons), the first that applies
      const [no] = igMediaReasons({ format: liveMedia.format, productType: liveMedia.productType, eligible: liveMedia.eligibleForPromotion, ineligibleReason: liveMedia.ineligibleReason });
      if (no) return settle(a, { status: "skipped", reason: no });
    }
  }
  const standing: StandingApproval = { authorizationId: c.auth.id, adAccountId: c.plan.adAccountMetaId, approvedBy: c.auth.approved_by!, note: c.note, ruleRef: `cycle:${a.id}` };
  let made;
  try {
    made = await withSystem((tx) => testCreative(tx, c.brandId, {
      candidateKey: key, dailyMinor: daily, key: testKey, actor: "agent:cycle", startAt: start, endAt: cal.endAt, maxSpendMinor: cal.maxSpendMinor, hypothesis: a.hypothesis ?? undefined, standing, livePost, liveMedia,
      // the reviewed audience (an action stored before audiences is broad); re-checked there as still approved and not taken
      audienceRef: a.audienceRef ?? "broad",
    }));
  } catch (e) {
    if (e instanceof DiscoveryError || e instanceof UserError) return settle(a, { status: "skipped", reason: e.message });
    throw e;
  }
  const t = made.test;
  const [b] = t.batch_id ? await withSystem((tx) => tx<{ id: string; version: number; status: string; proposal_id: string | null }[]>`select id, version, status, proposal_id from schedule_batches where id = ${t.batch_id}`) : [];
  if (!b) return settle(a, { status: "failed", reason: "The test has no launch batch" });
  const receipt = async (outcome: string, detail: string) => {
    const [it] = await withSystem((tx) => tx<{ campaign_meta_id: string | null; adset_meta_id: string | null; ad_meta_id: string | null; status: string; slot_start: Date | null; slot_end: Date | null }[]>`
      select campaign_meta_id, adset_meta_id, ad_meta_id, status, slot_start, slot_end from schedule_items where batch_id = ${b.id} order by created_at limit 1`);
    return { proposal_id: b.proposal_id, test_id: t.id, batch_id: b.id, campaign: it?.campaign_meta_id ?? null, adset: it?.adset_meta_id ?? null, ad: it?.ad_meta_id ?? null,
      item_status: it?.status ?? null, start: it?.slot_start?.toISOString() ?? null, end: it?.slot_end?.toISOString() ?? null, outcome, detail, at: c.now.toISOString() };
  };
  /** Settles the launch; a verified result (executed, failed or ambiguous) moves the test on at once (reconcileTests). */
  const settleLaunch = async (f: Finish) => {
    await settle(a, f);
    await follow(c.brandId, c.now, { testId: t.id }, f.status);
  };
  if (["scheduled", "partially_failed"].includes(b.status)) return settleLaunch({ status: "executed", reason: null, proposalId: b.proposal_id, receipt: await receipt(b.status, "Already sent") });
  if (!["approved", "scheduling"].includes(b.status)) return settle(a, { status: "skipped", reason: `The launch is ${b.status}`, proposalId: b.proposal_id });

  const stop = await stopReason(c.brandId, c.plan.adAccountMetaId, c.auth.id, c.now);
  if (stop) return settle(a, { status: "cancelled", reason: stop, proposalId: b.proposal_id }); // settle withdraws the test
  markSent();
  /** Part of the test is already on Meta (it may even be active): never sent again, never withdrawn; the owner checks it (C1). */
  const unconfirmed = async (made: { ids: string[]; unsure: string[] }, detail: string, stillOn?: string[], signInLost?: string[]) => {
    const named = [...made.ids, ...made.unsure.map((k) => `${k} (unknown)`)].join(", ");
    // the sign-in ended during the switch-on: said in the alert's own fixed words, never as Meta having stopped answering (X2)
    const reason = signInLost?.length
      ? `${SIGN_IN_LOST_SWITCH_ON}: ${signInLost.join(", ")} may be on, and it will not be sent again. Reconnect Meta in Connections and check it in Ads Manager.`
      : stillOn?.length
      ? `This test was switched on, did not read back as approved, and pausing it again failed for ${stillOn.join(", ")}; it may be live and will not be sent again. Check it in Ads Manager.`
      : `Meta stopped answering after part of this test was created (${named}); it will not be sent again. Check it in Ads Manager.`;
    await settleLaunch({ status: "ambiguous", reason, proposalId: b.proposal_id, receipt: await receipt("ambiguous", detail) });
    await withSystem((tx) => raiseAlert(tx, {
      brandId: c.brandId, severity: "warning", kind: "cycle_unconfirmed", title: UNCONFIRMED_TITLE,
      body: `Tonight's test launch was interrupted after Meta created ${named}. Ads Pilot will not send it again or remove it. Check it in Ads Manager.`,
      dedupeKey: `cycle_unconfirmed:${a.id}`, adAccountMetaId: c.plan.adAccountMetaId, link: "/autopilot", evidence: { planId: c.plan.id, actionId: a.id, batchId: b.id, created: made.ids, unsure: made.unsure },
    }));
  };
  let out;
  try {
    out = await executeFolderBatch(b.id, b.version, c.factory, { authorizationId: c.auth.id });
  } catch (e) {
    if (e instanceof LaneDeferred || (e instanceof MetaApiError && (e.errorClass === "throttled" || e.errorClass === "transient"))) {
      const made = await withSystem((tx) => batchFootprint(tx, b.id));
      if (made.ids.length || made.unsure.length) return unconfirmed(made, (e as Error).message);
      // nothing reached Meta: executeFolderBatch put the batch back to approved. No job sends it: only a later cutoff
      // call, under the same key, before 11:59 PM; at expiry the test and its batch are withdrawn.
      return settle(a, { ...deferredBy(e, c.now), proposalId: b.proposal_id });
    }
    throw e;
  }
  if (out.status === "scheduled" || out.status === "partially_failed") {
    await settleLaunch({ status: "executed", reason: out.status === "partially_failed" ? out.detail : null, proposalId: b.proposal_id, receipt: await receipt(out.status, out.detail) });
    await decide(c, a, b.proposal_id, t.id);
    return;
  }
  if (out.status === "failed" && out.ambiguous) {
    // the last write's answer was lost (a timeout or a 5xx on the switch-on): it may have applied, so the test may be live
    const made = await withSystem((tx) => batchFootprint(tx, b.id));
    if (made.ids.length) return unconfirmed(made, out.detail, out.stillOn, out.signInLost);
  }
  // the owner reads a fixed sentence when the failure carries Meta's own words (out.owner); the full detail is in the receipt
  // a creative Meta refused is marked on the receipt: the next candidate refresh sets that version of it aside (M6)
  if (out.status === "failed") return settleLaunch({ status: "failed", reason: out.owner ?? out.detail, proposalId: b.proposal_id, receipt: { ...(await receipt(out.status, out.detail)), ...(out.creativeRefused ? { creativeRefused: true } : {}) } });
  // held, stale or missed: nothing reached Meta; settle withdraws the test so nothing else sends it later
  return settle(a, { status: "skipped", reason: out.detail, proposalId: b.proposal_id });
}

/** After a budget change ran: its increase record, in its own transaction (record-after.ts). */
const afterExecuted = (c: RunCtx, a: PlanActionRow, proposalId: string) => recordAfterExecuted(c.brandId, a, proposalId, c.now);

const DECISION_KIND: Record<string, DecisionInput["kind"]> = { pause: "pause", resume: "resume", budget_decrease: "reduce", budget_increase: "increase", launch_test: "launch_test" };

/** A promotion's increase is a "promote" decision; learning labels both kinds from the increase record its proposal made. */
const decisionKind = (a: PlanActionRow): DecisionInput["kind"] =>
  a.kind === "budget_increase" && (a.evidence ?? {}).rule === "promote" ? "promote" : DECISION_KIND[a.kind] ?? "no_action";

/**
 * A decision per executed action, looked at again after the conversion lag; queued for Notion by recordDecision.
 * The change already ran: if the record cannot be saved the owner is told, and the action stays executed.
 */
async function decide(c: RunCtx, a: PlanActionRow, proposalId: string | null, testId: string | null) {
  try {
    await recordCycleDecision(c, a, proposalId, testId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await withSystem((tx) => raiseAlert(tx, {
      brandId: c.brandId, severity: "warning", kind: "cycle_decision_missing", title: "A planned change ran, but its decision record was not saved",
      body: `The ${a.kind.replace(/_/g, " ")}${a.metaId ? ` on ${a.metaId}` : ""} ran on Meta. Saving its decision record failed: ${msg.slice(0, 300)}`,
      dedupeKey: `cycle_decision:${a.id}`, adAccountMetaId: c.plan.adAccountMetaId, link: "/autopilot", evidence: { planId: c.plan.id, actionId: a.id, proposalId, testId },
    })).catch(() => undefined);
  }
}

async function recordCycleDecision(c: RunCtx, a: PlanActionRow, proposalId: string | null, testId: string | null) {
  await withSystem(async (tx) => {
    const s = await getSettings(tx, c.brandId);
    await recordDecision(tx, {
      brandId: c.brandId, key: `cycle:${a.id}`, kind: decisionKind(a), adAccountId: c.plan.adAccountMetaId, campaignMetaId: a.campaignMetaId, adsetMetaId: a.adsetMetaId,
      postId: a.postId, testId, rationale: a.reason ?? a.kind, evidence: { ...(a.evidence ?? {}), plan_id: c.plan.id, plan_version: c.plan.version, move_id: a.moveId },
      oldValue: a.previous, newValue: a.proposed, budgetChangeMinor: a.spendImpactMinor, currency: c.plan.currency, ruleRef: `cycle:${a.moveId ?? a.kind}`,
      policyVersion: c.plan.policyVersionId, source: "loop", status: "executed", proposalId, nextEvaluationAt: new Date(c.now.getTime() + s.conversionLagHours * 3_600_000), createdAt: c.now,
    });
  });
}

// ------------------------------------------------------------------------------------------ one plan

const TERMINAL_PLAN = ["done", "expired", "no_authority", "draft", "superseded"];
const PLAN_RESULT: Record<string, string> = { done: "Ran", expired: "Expired", no_authority: NO_AUTHORIZATION, draft: "Not published", superseded: "Replaced by a newer version" };
export { NOTHING_SENT };

/** The result of a plan the cutoff no longer works on (finished, expired, unauthorized, replaced). */
async function terminalResult(tx: Db, plan: { id: string; status: string }): Promise<string> {
  if (plan.status !== "done") return PLAN_RESULT[plan.status] ?? plan.status;
  const rows = await tx<{ exec_status: string }[]>`select exec_status from plan_actions where plan_id = ${plan.id}`;
  return finishedOutcome(rows.map((r) => r.exec_status)).label;
}

/** Why a spend-adding action was held back when the plan could not be revalidated (decision 7). */
const notRechecked = (error: string, now: Date) =>
  `Not sent: the plan could not be rechecked before sending (${error.trim().replace(/\.+$/, "")}). Pauses and decreases still ran. It can still run before 11:59 PM; otherwise the next plan is made at ${nextPlanLabel(now)}.`;

/** Why a spend-adding action was held back when the data was too old and the cutoff's own refresh did not fix it (step 6). */
const staleData = (f: Freshness & { error: string | null }, now: Date) =>
  `Not sent: ${f.missing ?? "the"} data ${f.ageMinutes === null ? "has never been synced" : `is ${f.ageMinutes} minutes old`} (limit ${f.limitMinutes}) and the refresh ${
    f.error ? `failed: ${f.error.trim().replace(/\.+$/, "")}` : "ran out of time"}. Pauses and decreases still ran. It can still run before 11:59 PM if a refresh succeeds; otherwise the next plan is made at ${nextPlanLabel(now)}.`;

/** True when the plan's review has closed and it still has something not yet sent that adds spend: only then is fresh data required. */
async function needsFreshData(brandId: string, planId: string, now: Date): Promise<boolean> {
  return withSystem(async (tx) => {
    const [p] = await tx<{ status: string; review_closes_at: Date | null }[]>`select status, review_closes_at from daily_plans where id = ${planId} and brand_id = ${brandId}`;
    if (!p || !["published", "review_closed", "executing"].includes(p.status)) return false;
    if (p.status === "published" && (!p.review_closes_at || now < p.review_closes_at)) return false;
    const open = await tx`select 1 from plan_actions where plan_id = ${planId} and kind = any(${SPEND_KINDS}) and exec_status = any(${RUNNABLE})
      and review_status in ('pending', 'approved') limit 1`;
    return open.length > 0;
  });
}

/**
 * Short, under the cycle lock, no Meta call: close review, re-check, decide what runs and record what does not. With a
 * stale reason (the cutoff's own refresh failed or ran out of time), only the hash/existence recheck runs: the re-derivation
 * waits for fresh data (revalidated_at stays unset, so a later call tries again), and what adds spend is deferred with that reason.
 */
async function prepare(brandId: string, planId: string, now: Date, staleReason: string | null = null): Promise<{ plan: PlanRow; run: PlanActionRow[]; auth: CycleAuthorization | null; result?: string }> {
  return withSystem(async (tx) => {
    await cycleLock(tx, brandId);
    const [row] = await tx`select * from daily_plans where id = ${planId} and brand_id = ${brandId} for update`;
    const plan = toPlan(row);
    if (!["published", "review_closed", "executing"].includes(plan.status)) return { plan, run: [], auth: null, result: await terminalResult(tx, plan) };
    if (plan.status === "published" && (!plan.reviewClosesAt || now < plan.reviewClosesAt)) {
      return { plan, run: [], auth: null, result: plan.reviewClosesAt ? `Review still open until ${clockLabel(plan.reviewClosesAt)}` : "Review still open" };
    }
    // once, after review closed and before any spend-adding action is sent: objects that changed or vanished, and actions
    // today's evidence no longer supports (decision 7). A failed re-derivation holds back only what adds spend, until a later call.
    let recheckFailed: string | null = null;
    if (!row.revalidated_at) {
      if (staleReason) await recheckPlans(tx, brandId, now);
      else recheckFailed = (await revalidatePlans(tx, brandId, now, { planId: plan.id })).error;
    }
    if (plan.status !== "executing") {
      await tx`update daily_plans set status = 'review_closed' where id = ${plan.id}`;
      await tx`update daily_plans set status = 'executing' where id = ${plan.id}`;
      plan.status = "executing";
    }
    const actions = (await tx`select * from plan_actions where plan_id = ${plan.id} order by priority, created_at, id`).map(toAction);
    const auth = await activeAuthorization(tx, brandId, plan.adAccountMetaId, now);
    const policy = await effectivePolicy(tx, brandId, plan.adAccountMetaId);
    const [ctl] = await tx<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`;
    const s = await getSettings(tx, brandId);
    const state = await cycleState(tx, brandId, now);
    const { run, skipped, deferred } = eligibleActions(actions, {
      authorization: auth, policyVersionId: policy.account?.id ?? "none", planPolicyVersionId: plan.policyVersionId ?? "missing",
      stopped: !!ctl?.automation_stopped || s.status === "stopped", cyclePaused: !state.enabled,
      discoveryStopped: s.discoveryStopped || !!(s.suppressTestsUntil && s.suppressTestsUntil > now), now, staleReason,
    });
    // one reason per action: on stale data the freshness reason is the one given (no re-derivation ran to fail)
    for (const d of deferred) await tx`update plan_actions set exec_status = 'deferred', skip_reason = ${d.reason} where id = ${d.id} and exec_status in ('not_dispatched', 'deferred')`;
    let priced = await reprice(tx, brandId, plan, actions, run, skipped);
    if (recheckFailed !== null) {
      const reason = notRechecked(recheckFailed, now);
      const held = priced.filter((a) => SPEND_KINDS.includes(a.kind));
      for (const a of held) await tx`update plan_actions set exec_status = 'deferred', skip_reason = ${reason} where id = ${a.id} and exec_status in ('not_dispatched', 'deferred')`;
      priced = priced.filter((a) => !held.includes(a));
    }
    for (const sk of skipped) {
      const status = sk.reason === AUTOMATION_STOPPED ? "cancelled" : sk.reason === NOT_RUN_BY_CUTOFF ? "expired" : "skipped";
      const reason = status === "expired" ? expiredReason(tx, sk.reason) : tx`${sk.reason}::text`;
      const rows = await tx<ActionRef[]>`update plan_actions set exec_status = ${status}, skip_reason = ${reason}
        where id = ${sk.id} and exec_status in ('not_dispatched', 'deferred') returning ${tx.unsafe(REF_COLS)}`;
      await closeUnclaimed(tx, rows, () => sk.reason); // a test deferred earlier tonight is withdrawn
    }
    return { plan, run: priced, auth };
  });
}

/** Marks the plan done once nothing is left to send, and says what happened. */
async function close(brandId: string, plan: PlanRow, caller: Caller): Promise<string> {
  return withSystem(async (tx) => {
    await cycleLock(tx, brandId);
    const rows = await tx<{ exec_status: string; n: number }[]>`select exec_status, count(*)::int as n from plan_actions where plan_id = ${plan.id} group by exec_status`;
    const n = (s: string) => rows.find((r) => r.exec_status === s)?.n ?? 0;
    const open = n("not_dispatched") + n("deferred") + n("dispatched");
    const summary = `${n("executed")} ran, ${n("skipped") + n("cancelled")} skipped${n("failed") ? `, ${n("failed")} failed` : ""}${n("ambiguous") ? `, ${n("ambiguous")} unconfirmed` : ""}`;
    if (open > 0) return `Running: ${summary}, ${open} waiting`;
    const outcome = finishedOutcome(rows.filter((r) => r.n > 0).map((r) => r.exec_status));
    const [done] = await tx`update daily_plans set status = 'done' where id = ${plan.id} and status = 'executing' returning id`;
    if (done) {
      await raiseAlert(tx, {
        brandId, severity: n("failed") || n("ambiguous") ? "warning" : "info", kind: "cycle_result", title: outcome.title, body: `${summary}.`,
        dedupeKey: `cycle_result:${plan.id}`, adAccountMetaId: plan.adAccountMetaId, link: "/autopilot", evidence: { planId: plan.id, version: plan.version, counts: Object.fromEntries(rows.map((r) => [r.exec_status, r.n])) },
      });
      await audit(tx, { brandId, actor: `system:cycle:${caller}`, action: "cycle.plan_ran", target: `plan:${plan.id}`, detail: { counts: Object.fromEntries(rows.map((r) => [r.exec_status, r.n])) } });
    }
    return `${outcome.label}: ${summary}`;
  });
}

// ------------------------------------------------------------------------------------------ entry points

/**
 * Duet's 8 PM and 10 PM calls each land some seconds after their slot, so a review published on time can close a few
 * seconds after 10 PM (it always lasts two full hours). A cutoff call that arrives at most this long before a review
 * closes waits for it, instead of leaving an on-time plan for a manual run. Later reviews are left as before.
 */
export const REVIEW_CLOSE_WAIT_MS = 120_000;

/** Waits for reviews that close within REVIEW_CLOSE_WAIT_MS, then returns the clock read again; otherwise returns now. */
async function afterImminentClose(plans: PlanRow[], now: Date): Promise<Date> {
  const soon = plans
    .filter((p) => p.status === "published" && p.reviewClosesAt && p.reviewClosesAt > now && p.reviewClosesAt.getTime() - now.getTime() <= REVIEW_CLOSE_WAIT_MS)
    .map((p) => p.reviewClosesAt!.getTime());
  if (soon.length === 0) return now;
  await new Promise((r) => setTimeout(r, Math.max(...soon) - now.getTime() + 50));
  const later = await withSystem((tx) => appNow(tx));
  return later > now ? later : now;
}

/**
 * The cutoff stops claiming new actions once this long has passed since its request started, on the wall clock (so the
 * wait for a review about to close counts). That leaves room inside the 300 s function limit to settle what was
 * claimed and answer; what was not claimed stays unsent and the next call for the slot picks it up.
 */
export const CUTOFF_DEADLINE_MS = 250_000;

/**
 * The time before the limit the cutoff's own refresh never uses: kept for sending, so a slow read (a long wait for review
 * to close, a second account) cannot leave no time for the pauses and decreases, which run whether or not the data is fresh.
 */
export const CUTOFF_DISPATCH_RESERVE_MS = 60_000;

export interface CutoffOptions {
  caller: Caller;
  factory?: AdapterFactory;
  user?: { id: string };
  /** When the request started, on the wall clock (ms). Defaults to when runCutoff was called. */
  startedAtMs?: number;
  /** The wall clock, for tests. */
  wallNow?: () => number;
  /** The time limit, for tests. Defaults to CUTOFF_DEADLINE_MS. */
  deadlineMs?: number;
  /** How long the cutoff's own refresh of stale data may take, per plan. Defaults to CUTOFF_SYNC_BUDGET_MS. */
  syncBudgetMs?: number;
  /** The time kept for sending, for tests. Defaults to CUTOFF_DISPATCH_RESERVE_MS. */
  dispatchReserveMs?: number;
}

const stoppedText = (n: number) =>
  `Stopped before the time limit; ${n} action${n === 1 ? "" : "s"} not sent yet. Call run_cutoff again or press Run approved actions now before 11:59 PM.`;

/**
 * The 10 PM run (and "Run approved actions now"). A repeat call for the same slot returns the stored result
 * once every plan is finished; until then it resumes: actions still not dispatched or deferred are picked up.
 */
export async function runCutoff(brandId: string, calledAt: Date, opts: CutoffOptions): Promise<CutoffReport> {
  const wallNow = opts.wallNow ?? Date.now;
  const startedAt = opts.startedAtMs ?? wallNow();
  const limit = opts.deadlineMs ?? CUTOFF_DEADLINE_MS;
  const overdue = () => wallNow() - startedAt >= limit;
  let stopped = false;
  let now = calledAt;
  const s = slotFor("cutoff", now);
  if ("refused" in s) throw new UserError(s.refused);
  const factory = opts.factory ?? defaultFactory;
  const begun = await withSystem((tx) => beginRun(tx, brandId, "cutoff", s.slot, opts.caller));
  if (begun.finished && begun.run.result) return begun.run.result as unknown as CutoffReport;

  const report: CutoffReport = { slot: s.slot.toISOString(), plans: [] };
  try {
    // a claim an earlier, interrupted run never settled: settled from what it left, never sent again
    await withSystem(async (tx) => {
      await cycleLock(tx, brandId);
      await recoverDispatched(tx, brandId, now);
    });
    const plans = await withSystem((tx) => currentPlans(tx, brandId, s.cycleDate));
    now = await afterImminentClose(plans, now);
    for (const p of plans) {
      let result: string | null = null;
      if (stopped || overdue()) {
        // past the time limit: a plan still open is left as it is for the next call; a finished one says what it did
        stopped = true;
        result = ["published", "review_closed", "executing"].includes(p.status) ? "Not started before the time limit" : await withSystem((tx) => terminalResult(tx, p));
      } else {
        // once review has closed and something that adds spend is still to send: stale data is refreshed first, read-only and
        // bounded (never past the run's own time limit less the time kept for sending: with less left than that, no refresh
        // starts). What it could not make fresh holds back added exposure (step 6); pauses and decreases still run.
        let staleReason: string | null = null;
        if (await needsFreshData(brandId, p.id, now)) {
          const reserve = opts.dispatchReserveMs ?? CUTOFF_DISPATCH_RESERVE_MS;
          const budget = Math.max(0, Math.min(opts.syncBudgetMs ?? CUTOFF_SYNC_BUDGET_MS, limit - (wallNow() - startedAt) - reserve));
          const f = await ensureFresh(brandId, p.adAccountMetaId, now, { factory, planId: p.id, budgetMs: budget });
          if (!f.fresh) staleReason = staleData(f, now);
        }
        const prep = await prepare(brandId, p.id, now, staleReason);
        result = prep.result ?? null;
        if (!result) {
          if (!prep.auth) result = await close(brandId, prep.plan, opts.caller);
          else {
            const note = `Standing authorization ${prep.auth.id}, plan v${prep.plan.version}, review closed ${clockLabel(prep.plan.reviewClosesAt ?? now)}`;
            const ctx: RunCtx = { brandId, plan: prep.plan, auth: prep.auth, note, factory, now, caller: opts.caller };
            for (const a of prep.run) {
              if (overdue()) { stopped = true; break; } // nothing new is claimed past the limit; this one stays unsent
              await runActionAt(ctx, a);
            }
            result = await close(brandId, prep.plan, opts.caller);
          }
        }
      }
      const rows = (await withSystem((tx) => tx`select * from plan_actions where plan_id = ${p.id} order by priority, created_at, id`)).map(toAction);
      report.plans.push({
        planId: p.id, account: p.adAccountMetaId, version: p.version, result,
        actions: rows.map((r) => ({ id: r.id, kind: r.kind, exec_status: r.execStatus, reason: r.skipReason })),
      });
    }
    const statuses = await withSystem((tx) => tx<{ status: string }[]>`select status from daily_plans where brand_id = ${brandId} and cycle_date = ${s.cycleDate} and status <> 'superseded'`);
    const finished = statuses.every((x) => TERMINAL_PLAN.includes(x.status));
    if (stopped) {
      const [u] = await withSystem((tx) => tx<{ n: number }[]>`
        select count(*)::int as n from plan_actions a join daily_plans p on p.id = a.plan_id
        where p.brand_id = ${brandId} and p.cycle_date = ${s.cycleDate} and p.status in ('published', 'review_closed', 'executing')
          and a.exec_status in ('not_dispatched', 'deferred') and a.review_status in ('pending', 'approved') and not (a.material_edit and a.review_status = 'pending')`);
      if (u.n > 0) {
        report.stopped = stoppedText(u.n);
        // the owner hears it once per run (a later stopped call for the same slot updates the count)
        await withSystem((tx) => raiseAlert(tx, {
          brandId, severity: "warning", kind: "cycle_stopped", title: "The 10 PM run stopped at the time limit",
          body: `${u.n} action${u.n === 1 ? "" : "s"} not sent yet. Press Run approved actions now before 11:59 PM.`,
          dedupeKey: `cycle_stopped:${begun.run.id}`, link: "/autopilot", evidence: { slot: s.slot.toISOString(), unsent: u.n },
        }));
      }
    }
    await withSystem(async (tx) => {
      // a later call finished what an earlier one stopped short of: the "stopped" alert no longer asks anything (I8)
      if (finished) await resolveAlert(tx, brandId, `cycle_stopped:${begun.run.id}`);
      await finishRun(tx, begun.run.id, finished ? "done" : "partial", report as unknown as Record<string, unknown>);
      await audit(tx, { brandId, actor: opts.user ? `user:${opts.user.id}` : `system:cycle:${opts.caller}`, action: "cycle.cutoff", detail: { slot: report.slot, caller: opts.caller, plans: report.plans.map((p) => ({ planId: p.planId, result: p.result })) } });
    });
    return report;
  } catch (e) {
    await withSystem((tx) => finishRun(tx, begun.run.id, "failed", report as unknown as Record<string, unknown>, e instanceof Error ? e.message : String(e)));
    throw e;
  }
}

/** "Run approved actions now": the owner runs the same cutoff, under the same keys, once review has closed and before 11:59 PM. */
export async function runApprovedNow(brandId: string, user: { id: string; role: string }, now: Date, factory?: AdapterFactory, startedAtMs?: number): Promise<CutoffReport> {
  if (user.role !== "owner") throw new UserError("Only the owner can run approved actions now");
  const s = slotFor("cutoff", now);
  if ("refused" in s) throw new UserError("Approved actions can run only after review closes and before 11:59 PM");
  const plans = (await withSystem((tx) => currentPlans(tx, brandId, s.cycleDate))).filter((p) => ["published", "review_closed", "executing"].includes(p.status));
  if (plans.length === 0) throw new UserError("There is no plan to run tonight");
  const open = plans.filter((p) => p.status === "published" && (!p.reviewClosesAt || now < p.reviewClosesAt));
  if (open.length === plans.length) {
    const first = open.map((p) => p.reviewClosesAt).filter((d): d is Date => !!d).sort((x, y) => x.getTime() - y.getTime())[0];
    throw new UserError(first ? `Review is still open until ${clockLabel(first)}` : "Review is still open");
  }
  return runCutoff(brandId, now, { caller: "owner_manual", factory, user, startedAtMs });
}
