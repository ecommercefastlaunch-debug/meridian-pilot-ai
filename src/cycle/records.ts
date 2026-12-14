import { createHash } from "node:crypto";
import type { Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { log } from "@/lib/log";
import { untrustedText } from "@/lib/untrusted";
import { raiseAlert } from "@/domain/audit";
import { budgetHeadroom } from "@/domain/budget";
import { accountContext } from "@/domain/guards";
import { effectivePolicy } from "@/domain/policy";
import { recordDecision, type DecisionInput } from "@/autopilot/decisions";
import { getSettings } from "@/autopilot/settings";
import { manilaAt, manilaDate } from "./clock";
import { cycleState, type CycleState } from "./authorization";
import type { DecisionEvidence } from "./evidence";
import type { Hold, HoldCategory } from "./moves";
import { toAction, toPlan, type PlanActionRow, type PlanRow } from "./plans";

/**
 * A record for every decision, run or not (D1-D8), in `autopilot_decisions` under stable keys:
 *
 *   cycle:<action id>                                   a change that ran (or that a later read-back settled as run)
 *   cycle-not:<action id>                               an action that did not run: vetoed, removed, skipped, cancelled, expired, failed
 *   cycle-hold:<account>:<date>:<target>                held at noon (target: the ad set, test or candidate, else a hash of the subject)
 *   cycle-omit:<account>:<date>:<move id>               an allowed move the plan did not choose (or chose, then refused)
 *   cycle-omit:<account>:<date>:refused:<hash>          a submitted id that was not an allowed move (never the raw text)
 *   cycle-test:<test id>:<judged|retired>               a test judged, or retired (paused on Meta and its creative marked tested)
 *   cycle-day:<account>:<date>                          a day on which no plan was made
 *
 * A record is never an action. Nothing reads a record to decide what runs: a hold, an omitted or a refused move can never be
 * submitted, approved, dispatched or reserve money. Records are written only inside the routines the scheduler already calls
 * (noon, 6 PM, any refresh, 10 PM, 11 PM, 8 AM), each through `safely`: a record that fails to write raises an alert and the
 * routine carries on with the same result. Record-only rows are not queued for Notion one by one. Every free-text part goes
 * through the one cleaner (lib/untrusted.ts) and is bounded; keys are built from server ids and hashes only.
 */

export const OBSERVED_LABEL = "Observed before and after";
export const NO_PLAN = "No plan was made: the noon call did not arrive";
/** The day automation was switched on after noon: no plan was due, so none is missing. */
export const SWITCHED_ON_LATE = "Automation was switched on after noon, so no plan was due";

/**
 * Why a Manila date has no plan, judged by when the daily cycle was switched on: on before that day's noon -> NO_PLAN; switched on
 * later that day -> SWITCHED_ON_LATE; off, or switched on after the day -> null (nothing was due, nothing to say).
 */
export function noPlanReason(cs: { enabled: boolean; enabled_at: Date | null } | undefined, date: string): string | null {
  if (!cs?.enabled || !cs.enabled_at) return null;
  if (cs.enabled_at <= manilaAt(date, "12:00")) return NO_PLAN;
  if (cs.enabled_at < manilaAt(date, "24:00")) return SWITCHED_ON_LATE;
  return null;
}
export const LATER_VERSION = "Chosen in a later version of the plan";
/** Every record key below except `cycle:` (a change that ran) starts with it; readers of lessons leave them out. */
export const RECORD_ONLY_PREFIX = "cycle-";

export type Disposition = "ran" | "vetoed" | "removed" | "skipped" | "cancelled" | "expired" | "failed"
  | "held" | "omitted" | "refused" | "judged" | "retired" | "no_plan";

export interface RecordLinks {
  planId?: string; planVersion?: number; actionId?: string; moveId?: string; candidateKey?: string;
  authorizationId?: string; policyVersion?: number; skillVersion?: string; economicsVersion?: number;
  increaseRecordId?: string; proposalId?: string; fundingActionIds?: string[];
  review?: { choice: "approve" | "disapprove" | "none"; via: "app" | "chat" | "silence"; at: string | null };
  /** Key of the record this one corrects (a reverse names its increase's record). */
  corrects?: string;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The target of a hold in its key: an id the server owns, never raw text. */
const holdTarget = (h: Pick<Hold, "metaId" | "testId" | "candidateKey" | "subject">) => h.metaId ?? h.testId ?? h.candidateKey ?? `s:${sha(h.subject)}`;

export const keys = {
  ran: (actionId: string) => `cycle:${actionId}`,
  notRun: (actionId: string) => `cycle-not:${actionId}`,
  hold: (accountId: string, date: string, h: Pick<Hold, "metaId" | "testId" | "candidateKey" | "subject">) => `cycle-hold:${accountId}:${date}:${holdTarget(h)}`,
  omit: (accountId: string, date: string, moveId: string) => `cycle-omit:${accountId}:${date}:${moveId}`,
  refused: (accountId: string, date: string, raw: string) => `cycle-omit:${accountId}:${date}:refused:${sha(raw)}`,
  test: (testId: string, state: "judged" | "retired") => `cycle-test:${testId}:${state}`,
  day: (accountId: string, date: string) => `cycle-day:${accountId}:${date}`,
};

// ------------------------------------------------------------------------------------------ mapping

const RECORD_KIND: Record<string, DecisionInput["kind"]> = { pause: "pause", resume: "resume", budget_decrease: "reduce", budget_increase: "increase", launch_test: "launch_test" };

/** A plan action's record kind: a promotion's increase is "promote"; learning labels both from the increase record. */
export const kindOf = (a: Pick<PlanActionRow, "kind" | "evidence">): DecisionInput["kind"] =>
  a.kind === "budget_increase" && (a.evidence ?? {}).rule === "promote" ? "promote" : RECORD_KIND[a.kind] ?? "no_action";

/** The status a record of each disposition carries (one table for every writer). */
export function statusOf(d: Disposition): NonNullable<DecisionInput["status"]> {
  switch (d) {
    case "ran": case "retired": return "executed";
    case "vetoed": case "removed": case "cancelled": case "expired": case "refused": return "rejected";
    case "failed": return "failed";
    default: return "held"; // skipped, held, omitted, judged, no_plan
  }
}

const text = (t: string | null | undefined, max = 500) => untrustedText(t, max);
/** Only the plain values of a move's or hold's metrics (amounts as strings, counts, labels); nested parts are left out. */
function figuresOf(m: Record<string, unknown> | null | undefined): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(m ?? {})) {
    if (v === null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "bigint") out[k] = v.toString();
    else if (typeof v === "string") out[k] = text(v, 200);
  }
  return out;
}

// ------------------------------------------------------------------------------------------ safely

export const RECORD_MISSING_TITLE = "A decision record was not saved";
const RECORD_MISSING_BODY = "Ads Pilot could not save the record of a decision. What runs is not affected; the next routine writes it again where it can.";

/**
 * Runs fn in a savepoint of the caller's transaction (or a new transaction on the pool), so its failure rolls back only itself.
 * The one helper for this (records.ts, revalidate.ts): fn must run every statement on the handle it is given.
 */
export function savepoint<T>(db: Db, fn: (sp: Db) => Promise<T>): Promise<T> {
  return ("begin" in db ? db.begin((t) => fn(t as unknown as Db)) : (db as unknown as { savepoint: (f: (sp: Db) => Promise<T>) => Promise<T> }).savepoint(fn)) as Promise<T>;
}

/**
 * Runs a record write in a savepoint (the write gets the savepoint's handle and must use it); on failure raises alert kind
 * `cycle_record_missing` (dedupe `record:${key}`) and returns false. Never throws: the routine's real work goes on with the same result. Nothing sensitive is logged (the key and the
 * error's code only).
 */
export async function safely(tx: Db, brandId: string, key: string, write: (sp: Db) => Promise<void>): Promise<boolean> {
  try {
    // every statement of the record goes through `sp`: a failed statement on the caller's own handle would fail its transaction
    await savepoint(tx, async (sp) => { await write(sp); });
    return true;
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    log.warn("records: a decision record was not saved", { brandId, key, code: typeof code === "string" ? code : "unknown" });
    try {
      await savepoint(tx, (sp) => raiseAlert(sp, { brandId, severity: "warning", kind: "cycle_record_missing", title: RECORD_MISSING_TITLE, body: RECORD_MISSING_BODY,
        dedupeKey: `record:${key}`, link: "/autopilot", evidence: { key } }));
    } catch { /* the alert is best effort; the routine still completes */ }
    return false;
  }
}

/** recordDecision for a record-only row: never queued for Notion one by one. */
const recordOnly = (tx: Db, d: DecisionInput) => recordDecision(tx, d, { notion: false });

// ------------------------------------------------------------------------------------------ links

async function planOf(tx: Db, brandId: string, planId: string): Promise<PlanRow | null> {
  const [p] = await tx`select * from daily_plans where id = ${planId} and brand_id = ${brandId}`;
  return p ? toPlan(p) : null;
}

async function policyVersionNo(tx: Db, policyVersionId: string | null): Promise<number | undefined> {
  if (!policyVersionId) return undefined;
  const [v] = await tx<{ version: number }[]>`select version from policy_versions where id = ${policyVersionId}`;
  return v?.version;
}

/** The owner's last choice on this action (its own event, or one for the whole plan version), or silence. */
async function reviewOf(tx: Db, brandId: string, a: PlanActionRow): Promise<NonNullable<RecordLinks["review"]>> {
  const [e] = await tx<{ choice: string; via: string; at: Date }[]>`
    select choice, via, at from plan_review_events where brand_id = ${brandId} and plan_id = ${a.planId} and (action_id = ${a.id} or action_id is null)
      and choice in ('approve', 'disapprove') order by at desc, created_at desc limit 1`;
  if (!e) return { choice: "none", via: "silence", at: null };
  return { choice: e.choice as "approve" | "disapprove", via: e.via === "chat" ? "chat" : "app", at: new Date(e.at).toISOString() };
}

/** The key of the record of the change that made this increase record (a reverse corrects it), when there is one. */
async function increaseKey(tx: Db, brandId: string, increaseRecordId: string): Promise<string | undefined> {
  const [d] = await tx<{ key: string }[]>`select d.key from autopilot_decisions d join increase_records r on r.proposal_id = d.proposal_id
    where r.id = ${increaseRecordId} and r.brand_id = ${brandId} and d.brand_id = ${brandId} and d.key like 'cycle:%' order by d.created_at desc limit 1`;
  return d?.key;
}

/** Every link of a plan action's record (D6). Undefined parts are left out. */
async function actionLinks(tx: Db, brandId: string, a: PlanActionRow, plan: PlanRow | null, proposalId: string | null): Promise<RecordLinks> {
  const l: RecordLinks = { actionId: a.id };
  if (plan) { l.planId = plan.id; l.planVersion = plan.version; if (plan.authorizationId) l.authorizationId = plan.authorizationId; }
  if (a.moveId) l.moveId = a.moveId;
  if (a.candidateKey) l.candidateKey = a.candidateKey;
  const pv = await policyVersionNo(tx, plan?.policyVersionId ?? null);
  if (pv !== undefined) l.policyVersion = pv;
  const skill = (a.provenance ?? {}).skillVersion;
  if (typeof skill === "string") l.skillVersion = skill;
  if (proposalId) l.proposalId = proposalId;
  if (a.fundedBy.length) l.fundingActionIds = [...a.fundedBy];
  l.review = await reviewOf(tx, brandId, a);
  const ev = a.evidence ?? {};
  if (a.kind === "budget_increase" && proposalId) {
    const [r] = await tx<{ id: string; economics_version: number | null }[]>`select id, economics_version from increase_records where brand_id = ${brandId} and proposal_id = ${proposalId} limit 1`;
    if (r) { l.increaseRecordId = r.id; if (r.economics_version !== null) l.economicsVersion = r.economics_version; }
  }
  if (a.kind === "budget_decrease" && typeof ev.increaseRecordId === "string") {
    l.increaseRecordId = ev.increaseRecordId;
    const corrects = await increaseKey(tx, brandId, ev.increaseRecordId);
    if (corrects) l.corrects = corrects;
  }
  return l;
}

// ------------------------------------------------------------------------------------------ ran and not run

/**
 * The record of a change that ran: key `cycle:<action id>`, looked at again after the conversion lag, and queued for Notion
 * (it is a lesson). Written by the 10 PM run, and by a refresh that read back a lost answer as applied (D8): the key makes it once.
 */
export async function recordRan(tx: Db, brandId: string, a: PlanActionRow, proposalId: string | null, testId: string | null, now: Date): Promise<void> {
  const plan = await planOf(tx, brandId, a.planId);
  const s = await getSettings(tx, brandId);
  const links = await actionLinks(tx, brandId, a, plan, proposalId);
  await recordDecision(tx, {
    brandId, key: keys.ran(a.id), kind: kindOf(a), adAccountId: a.adAccountMetaId, campaignMetaId: a.campaignMetaId, adsetMetaId: a.adsetMetaId,
    postId: a.postId, testId, rationale: a.reason ?? a.kind,
    evidence: { ...(a.evidence ?? {}), plan_id: a.planId, plan_version: plan?.version ?? null, move_id: a.moveId, disposition: "ran", links, expected: a.reason ?? null },
    oldValue: a.previous, newValue: a.proposed, budgetChangeMinor: a.spendImpactMinor, currency: plan?.currency ?? null, ruleRef: `cycle:${a.moveId ?? a.kind}`,
    policyVersion: plan?.policyVersionId ?? null, source: "loop", status: "executed", proposalId, nextEvaluationAt: new Date(now.getTime() + s.conversionLagHours * 3_600_000), createdAt: now,
  });
}

type NotRun = Exclude<Disposition, "ran" | "held" | "omitted" | "refused" | "judged" | "retired" | "no_plan">;

/** The record of an action that did not run: key `cycle-not:<action id>`, with its reason. Never queued for Notion one by one. */
export async function recordNotRun(tx: Db, brandId: string, actionId: string, disposition: NotRun, reason: string, now: Date): Promise<void> {
  const [row] = await tx`select * from plan_actions where id = ${actionId} and brand_id = ${brandId}`;
  if (!row) return;
  const a = toAction(row);
  const plan = await planOf(tx, brandId, a.planId);
  const links = await actionLinks(tx, brandId, a, plan, a.proposalId);
  await recordOnly(tx, {
    brandId, key: keys.notRun(a.id), kind: kindOf(a), adAccountId: a.adAccountMetaId, campaignMetaId: a.campaignMetaId, adsetMetaId: a.adsetMetaId, postId: a.postId,
    rationale: text(a.reason ?? a.kind) || a.kind, evidence: { disposition, links, expected: a.reason ? text(a.reason) : null, figures: { spendImpactMinor: a.spendImpactMinor.toString() } },
    oldValue: a.previous, newValue: a.proposed, budgetChangeMinor: a.spendImpactMinor, currency: plan?.currency ?? null, ruleRef: `cycle:${a.moveId ?? a.kind}`,
    policyVersion: plan?.policyVersionId ?? null, source: "loop", status: statusOf(disposition), statusReason: text(reason) || reason.slice(0, 500), proposalId: a.proposalId, createdAt: now,
  });
}

/** How an action that ended without running is recorded, from its own row: null while it can still run (or ran, or is unconfirmed). */
export function notRunDisposition(a: Pick<PlanActionRow, "execStatus" | "reviewStatus">): NotRun | null {
  switch (a.execStatus) {
    case "failed": return "failed";
    case "expired": return "expired";
    case "cancelled": return "cancelled";
    case "skipped": return a.reviewStatus === "disapproved" ? "vetoed" : a.reviewStatus === "invalidated" ? "removed" : "skipped";
    default: return null;
  }
}

/** Records each of these actions that ended without running, each in its own savepoint (see `safely`). */
export async function recordNotRunRows(tx: Db, brandId: string, actionIds: string[], now: Date): Promise<void> {
  if (actionIds.length === 0) return;
  // even the read runs in a savepoint: a failure here raises the alert and the routine goes on with the same result
  let rows: PlanActionRow[] = [];
  await safely(tx, brandId, "cycle-not:read", async (sp) => { rows = (await sp`select * from plan_actions where brand_id = ${brandId} and id = any(${actionIds}) order by created_at, id`).map(toAction); });
  for (const a of rows) {
    const d = notRunDisposition(a);
    if (!d) continue;
    await safely(tx, brandId, keys.notRun(a.id), (sp) => recordNotRun(sp, brandId, a.id, d, a.skipReason ?? a.invalidReason ?? d, now));
  }
}

// ------------------------------------------------------------------------------------------ noon

/**
 * The noon records for one account (D3): each hold, each allowed move the plan did not choose, each refused id. A move that is
 * chosen in a later version of the plan after an earlier one left it out becomes `planned` with LATER_VERSION. One savepoint for
 * the whole set: if it fails, one alert says so and the plan stands as stored.
 */
export async function recordNoon(tx: Db, brandId: string, accountId: string, date: string, ev: DecisionEvidence,
  chosenMoveIds: string[], refused: Array<{ moveId: string; reason: string }>, links: RecordLinks, now: Date): Promise<void> {
  await safely(tx, brandId, `cycle-noon:${accountId}:${date}`, async (tx) => {
    const currency = ev.account.currency;
    const base = { brandId, adAccountId: accountId, currency, ruleRef: "cycle:noon", source: "loop" as const, createdAt: now };
    // holds: one record per target; two holds on the same target the same noon get :2, :3 (never a lost hold)
    const seen = new Map<string, number>();
    for (const h of ev.holds) {
      const k0 = keys.hold(accountId, date, h);
      const n = (seen.get(k0) ?? 0) + 1;
      seen.set(k0, n);
      const key = n === 1 ? k0 : `${k0}:${n}`;
      const amount = h.amountMinor !== undefined ? BigInt(h.amountMinor) : null;
      await recordOnly(tx, {
        ...base, key, kind: "hold", adsetMetaId: h.metaId ?? null, testId: h.testId ?? null, rationale: text(h.reason) || "Held", statusReason: text(h.reason) || null, status: "held",
        budgetChangeMinor: amount,
        evidence: {
          disposition: "held", links: { ...links, ...(h.candidateKey ? { candidateKey: h.candidateKey } : {}) }, expected: null, target: holdTarget(h), subject: text(h.subject, 200), category: h.category,
          failedChecks: h.failedChecks ?? [], figures: { ...figuresOf(h.metrics), amountMinor: amount?.toString() ?? null, category: h.category },
        },
      });
    }
    const chosen = new Set(chosenMoveIds);
    const refusedIds = new Map(refused.map((r) => [r.moveId, r.reason]));
    const allowed = new Map(ev.allowedMoves.map((m) => [m.moveId, m]));
    for (const m of ev.allowedMoves) {
      const key = keys.omit(accountId, date, m.moveId);
      const moveLinks: RecordLinks = { ...links, moveId: m.moveId, ...(m.candidateKey ? { candidateKey: m.candidateKey } : {}) };
      const common = {
        ...base, key, kind: kindOf({ kind: m.kind, evidence: m.metrics }), adsetMetaId: m.level === "adset" ? m.metaId : null, postId: m.postId, rationale: text(m.reason) || m.kind,
        budgetChangeMinor: BigInt(m.spendImpactMinor), oldValue: m.previous, newValue: m.proposed,
      };
      const figures = { ...figuresOf(m.metrics), spendImpactMinor: String(m.spendImpactMinor) };
      if (chosen.has(m.moveId)) {
        // chosen now after an earlier version left it out: that record says so; otherwise nothing is written for a chosen move.
        // Not reachable through submitPlan today (one submission per account and day, ALREADY_SUBMITTED), so a later version
        // cannot exist yet; kept so that a record never claims "omitted" for a move a later version did choose, should a
        // second submission ever be allowed (tests/56 drives it by calling recordNoon again).
        const [prior] = await tx<{ status: string }[]>`select status from autopilot_decisions where brand_id = ${brandId} and key = ${key}`;
        if (prior && prior.status === "held") {
          await recordOnly(tx, { ...common, status: "planned", statusReason: LATER_VERSION, evidence: { disposition: "omitted", links: moveLinks, expected: text(m.reason) || null, figures } });
        }
        continue;
      }
      const why = refusedIds.get(m.moveId);
      if (why !== undefined) {
        await recordOnly(tx, { ...common, status: statusOf("refused"), statusReason: text(why), evidence: { disposition: "refused", links: moveLinks, expected: text(m.reason) || null, figures } });
        continue;
      }
      await recordOnly(tx, { ...common, status: statusOf("omitted"), statusReason: "Not chosen in today's plan", evidence: { disposition: "omitted", links: moveLinks, expected: text(m.reason) || null, figures } });
    }
    // ids that were not allowed moves: keyed by a hash, the submitted text is never stored
    for (const r of refused) {
      if (allowed.has(r.moveId)) continue;
      await recordOnly(tx, {
        ...base, key: keys.refused(accountId, date, r.moveId), kind: "no_action", rationale: "A submitted move id was not an allowed move", status: statusOf("refused"), statusReason: text(r.reason),
        evidence: { disposition: "refused", links, expected: null },
      });
    }
  });
}

// ------------------------------------------------------------------------------------------ tests and days

/**
 * A test judged (its verdict) or retired (paused on Meta, verified, and its creative marked tested: never retried on its own,
 * never deleted). `figures` are its spend and purchases. Written by reconcileTests inside a refresh or the cutoff.
 */
export async function recordTest(tx: Db, brandId: string, testId: string, state: "judged" | "retired", figures: Record<string, string | number | null>, now: Date): Promise<void> {
  const [t] = await tx<{ id: string; ad_account_meta_id: string; campaign_meta_id: string | null; adset_meta_id: string | null; ad_meta_id: string | null; state: string; state_reason: string | null; currency: string; candidate_id: string | null }[]>`
    select id, ad_account_meta_id, campaign_meta_id, adset_meta_id, ad_meta_id, state, state_reason, currency, candidate_id from discovery_tests where id = ${testId} and brand_id = ${brandId}`;
  if (!t) return;
  const [c] = t.candidate_id ? await tx<{ key: string }[]>`select key from discovery_candidates where id = ${t.candidate_id} and brand_id = ${brandId}` : [];
  const kind: DecisionInput["kind"] = state === "retired" || t.state === "stopped" ? "stop_test" : t.state === "ready_to_scale" ? "promote" : "continue";
  const reason = state === "retired" ? "Retired, not retried automatically" : text(t.state_reason) || t.state;
  await recordOnly(tx, {
    brandId, key: keys.test(t.id, state), kind, adAccountId: t.ad_account_meta_id, campaignMetaId: t.campaign_meta_id, adsetMetaId: t.adset_meta_id, adMetaId: t.ad_meta_id, testId: t.id,
    rationale: text(t.state_reason) || reason, status: statusOf(state), statusReason: reason, currency: t.currency, ruleRef: "cycle:test", source: "loop", createdAt: now,
    evidence: { disposition: state, links: c ? { candidateKey: c.key } : {}, expected: null, figures: { ...figures, state: t.state } },
  });
}

/** A day on which no plan was made for the account: one record with its reason, NO_PLAN by default (written at 8 AM the next day). */
export async function recordNoPlanDay(tx: Db, brandId: string, accountId: string, date: string, now: Date, reason: string = NO_PLAN): Promise<void> {
  const [a] = await tx<{ currency: string | null }[]>`select ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${accountId}`;
  await recordOnly(tx, {
    brandId, key: keys.day(accountId, date), kind: "no_action", adAccountId: accountId, rationale: reason, status: statusOf("no_plan"), statusReason: reason,
    currency: a?.currency ?? null, ruleRef: "cycle:day", source: "loop", createdAt: now, evidence: { disposition: "no_plan", links: {}, expected: null },
  });
}

// ------------------------------------------------------------------------------------------ the day sheet

export interface DaySheetAccount {
  accountId: string; currency: string; planId: string | null; planVersion: number | null; noPlanReason: string | null;
  tonightDeltaMinor: string; tonightActions: number; vetoUntil: string | null; roomLeftMinor: string | null;
  heldMinor: string; holdCounts: Record<HoldCategory | "other", number>; recordKeys: string[];
}
export interface DaySheet { date: string; writtenAt: string; accounts: DaySheetAccount[] }

const HOLD_CATEGORIES: HoldCategory[] = ["economics", "evidence", "capacity", "authority"];

/** Actions that are part of tonight's run: not vetoed, removed or ended without running. */
const TONIGHT_EXEC = ["not_dispatched", "deferred", "dispatched", "executed", "ambiguous"];

/**
 * "Will run tonight": the one filter for tonight's change and action count (the day sheet, the strip, Home and the chat). An
 * action counts while its run state can still run or has run, it is not disapproved or invalidated, and it is not a materially
 * edited action still waiting for approval (the 10 PM run never sends one: silence does not cover an edit).
 */
export function willRunTonight(a: Pick<PlanActionRow, "execStatus" | "reviewStatus" | "materialEdit">): boolean {
  return TONIGHT_EXEC.includes(a.execStatus) && !["disapproved", "invalidated"].includes(a.reviewStatus) && !(a.materialEdit && a.reviewStatus === "pending");
}

/** Why the room left could not be given (chosen here, plain words). */
export const ROOM_NOT_CONNECTED = "This account is not connected";
export const ROOM_OTHER_CURRENCY = "This account reports in another currency";
export const ROOM_UNREADABLE = "Could not be read";

/** Today's room left in the account's general budget (the 10 PM run's own check), or why it cannot be given. */
export async function roomLeftWhy(tx: Db, brandId: string, accountId: string, currency: string): Promise<{ minor: bigint; reason: null } | { minor: null; reason: string }> {
  try {
    // its own savepoint: a failed read here leaves the day sheet's other figures standing
    return await savepoint(tx, async (sp) => {
      const ctx = await accountContext(sp, brandId, accountId);
      if (!ctx?.currency) return { minor: null, reason: ROOM_NOT_CONNECTED };
      if (ctx.currency !== currency) return { minor: null, reason: ROOM_OTHER_CURRENCY };
      const policy = await effectivePolicy(sp, brandId, accountId);
      const h = await budgetHeadroom(sp, { tenantId: ctx.tenantId, brandId, adAccountId: accountId, budgetOwnerMetaId: null, currency, policy });
      if (!h.ok) return { minor: 0n, reason: null };
      const m = h.checks.reduce<bigint | null>((x, c) => (x === null || c.limit - c.used < x ? c.limit - c.used : x), null);
      return m === null ? { minor: null, reason: ROOM_UNREADABLE } : { minor: m, reason: null };
    });
  } catch (e) {
    log.warn("records: room left could not be read", { brandId, error: (e as Error)?.constructor?.name ?? "unknown" });
    return { minor: null, reason: ROOM_UNREADABLE };
  }
}

/** Today's room left in the account's general budget; null when it cannot be given (`roomLeftWhy` says why). */
export async function roomLeft(tx: Db, brandId: string, accountId: string, currency: string): Promise<bigint | null> {
  return (await roomLeftWhy(tx, brandId, accountId, currency)).minor;
}

/** What one account's plan does tonight, from the live stored plan and records (see `tonight`). */
export interface Tonight {
  accountId: string; date: string; currency: string;
  /** The current plan version (null: no plan), its stored status and the veto deadline it stores (review_closes_at). */
  planId: string | null; planVersion: number | null; planStatus: string | null; vetoUntil: Date | null;
  /** The cycle is live for this account (switched on, not stopped, and the account has a standing authorization). */
  live: boolean;
  /** Why there is no plan, when there is none and it is known. */
  noPlanReason: string | null;
  /** Tonight's change and the number of actions that will run (`willRunTonight`). */
  deltaMinor: bigint; actions: number;
  /** Held spend (each target once, its largest amount) and the holds per group, from the stored hold records. */
  heldMinor: bigint; holdCounts: Record<HoldCategory | "other", number>;
  /** The day's record keys (holds, omissions, the no-plan day, and what ran or did not run). */
  recordKeys: string[];
}

/**
 * The one answer to "what will happen tonight" for an account and Manila date (default: today), read live from the CURRENT plan
 * version's stored actions, the plan's stored deadline and the stored records: the strip, Home, the chat and the day sheet all
 * call it, so an owner's approve, disapprove or edit shows at once. Read-only; it decides nothing and writes nothing.
 */
export async function tonight(tx: Db, brandId: string, accountId: string, now: Date, date: string = manilaDate(now), opts: { state?: CycleState } = {}): Promise<Tonight> {
  const [row] = await tx`select * from daily_plans where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and cycle_date = ${date}::date and status <> 'superseded' order by version desc limit 1`;
  const plan = row ? toPlan(row) : null;
  const [acct] = await tx<{ currency: string | null }[]>`select ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${accountId}`;
  const currency = plan?.currency ?? acct?.currency ?? "";
  const actions = plan ? (await tx`select * from plan_actions where plan_id = ${plan.id} order by priority, created_at, id`).map(toAction) : [];
  const run = actions.filter(willRunTonight);
  // exact prefixes (M13): an account id holds "_", which a LIKE pattern would read as "any character"
  const prefix = `${accountId}:${date}:`;
  const dayRecords = await tx<{ key: string; status: string; status_reason: string | null; evidence: Record<string, unknown>; budget_change_minor: bigint | null }[]>`
    select key, status, status_reason, evidence, budget_change_minor from autopilot_decisions where brand_id = ${brandId}
      and (starts_with(key, ${`cycle-hold:${prefix}`}) or starts_with(key, ${`cycle-omit:${prefix}`}) or key = ${keys.day(accountId, date)}
        or key = any(${actions.flatMap((a) => [keys.ran(a.id), keys.notRun(a.id)])}))
    order by key`;
  const holdCounts: Record<HoldCategory | "other", number> = { economics: 0, evidence: 0, capacity: 0, authority: 0, other: 0 };
  // held spend counts each target once: the largest amount among that target's holds (two holds on one ad set are one budget)
  const heldByTarget = new Map<string, bigint>();
  for (const h of dayRecords.filter((r) => r.key.startsWith("cycle-hold:"))) {
    const cat = h.evidence?.category as HoldCategory | undefined;
    // a category this reader does not know (or none) is still counted, as "other"
    holdCounts[cat && (HOLD_CATEGORIES as string[]).includes(cat) ? cat : "other"] += 1;
    if (h.budget_change_minor === null || BigInt(h.budget_change_minor) <= 0n) continue;
    const target = heldTarget(h);
    const amount = BigInt(h.budget_change_minor);
    if ((heldByTarget.get(target) ?? 0n) < amount) heldByTarget.set(target, amount);
  }
  // the day's own record says why; else, from 8 PM, the reason follows when the cycle was switched on (never NO_PLAN for a day nothing was due)
  const [cs] = await tx<{ enabled: boolean; enabled_at: Date | null }[]>`select enabled, enabled_at from cycle_settings where brand_id = ${brandId}`;
  const dayRecord = dayRecords.find((r) => r.key === keys.day(accountId, date));
  const reason = plan ? null : dayRecord ? dayRecord.status_reason ?? NO_PLAN : now >= manilaAt(date, "20:00") ? noPlanReason(cs, date) : null;
  // the cutoff's own rule (cutoff.ts `stopReason` and `eligibleActions`): switched on, not stopped, this account authorized.
  // A caller reading several accounts passes the state it read once for the request.
  const state = opts.state ?? await cycleState(tx, brandId, now);
  const live = state.live && state.accounts.some((a) => a.id === accountId && !!a.authorization);
  return {
    accountId, date, currency, planId: plan?.id ?? null, planVersion: plan?.version ?? null, planStatus: plan?.status ?? null, vetoUntil: plan?.reviewClosesAt ?? null,
    live, noPlanReason: reason, deltaMinor: run.reduce((x, a) => x + a.spendImpactMinor, 0n), actions: run.length,
    heldMinor: [...heldByTarget.values()].reduce((x, y) => x + y, 0n), holdCounts, recordKeys: dayRecords.map((r) => r.key),
  };
}

/** A hold record's target: `evidence.target`; an older row's key without the ":2", ":3" suffix of a second hold on the same target. */
export const heldTarget = (h: { key: string; evidence: Record<string, unknown> | null }) =>
  typeof h.evidence?.target === "string" ? h.evidence.target : h.key.replace(/:\d+$/, "");

/**
 * The day sheet (D2): one per brand and Manila date in `cycle_summaries` kind 'daily', rewritten whole each time: the stored
 * snapshot for history and for past days. Per account, `tonight`'s answer at the time of writing (the plan or why there is none,
 * tonight's change and action count, the veto deadline, held spend, holds by group, the day's record keys) and the room left.
 * Database only; it reads records, it never decides anything. Screens read `tonight` for today and this sheet for a past date.
 */
export async function writeDaySheet(tx: Db, brandId: string, date: string, now: Date): Promise<DaySheet> {
  const s = await getSettings(tx, brandId);
  const plans = await tx<{ ad_account_meta_id: string }[]>`select distinct ad_account_meta_id from daily_plans where brand_id = ${brandId} and cycle_date = ${date}::date and status <> 'superseded'`;
  const accountIds = [...new Set([...s.accountIds, ...plans.map((p) => p.ad_account_meta_id)])].sort();
  const accounts: DaySheetAccount[] = [];
  for (const accountId of accountIds) {
    const t = await tonight(tx, brandId, accountId, now, date);
    const room = t.currency ? await roomLeft(tx, brandId, accountId, t.currency) : null;
    accounts.push({
      accountId, currency: t.currency, planId: t.planId, planVersion: t.planVersion, noPlanReason: t.noPlanReason,
      tonightDeltaMinor: t.deltaMinor.toString(), tonightActions: t.actions,
      vetoUntil: t.vetoUntil ? t.vetoUntil.toISOString() : null, roomLeftMinor: room === null ? null : room.toString(),
      heldMinor: t.heldMinor.toString(), holdCounts: t.holdCounts, recordKeys: t.recordKeys,
    });
  }
  const sheet: DaySheet = { date, writtenAt: now.toISOString(), accounts };
  await tx`insert into cycle_summaries (brand_id, kind, cycle_date, body) values (${brandId}, 'daily', ${date}::date, ${tx.json(jsonSafe(sheet) as never)})
    on conflict (brand_id, kind, cycle_date) do update set body = excluded.body, created_at = excluded.created_at`;
  return sheet;
}

/** The stored day sheet for a brand and Manila date, or null. */
export async function readDaySheet(tx: Db, brandId: string, date: string): Promise<DaySheet | null> {
  const [r] = await tx<{ body: DaySheet }[]>`select body from cycle_summaries where brand_id = ${brandId} and kind = 'daily' and cycle_date = ${date}::date`;
  return r ? r.body : null;
}

export interface RecordRow {
  key: string; kind: string; status: string; statusReason: string | null; adAccountId: string | null; adsetMetaId: string | null; testId: string | null;
  rationale: string; budgetChangeMinor: string | null; currency: string | null; evidence: Record<string, unknown>; createdAt: string;
}

/** The records with these keys, brand-scoped, oldest first: the reader the screens and the chat use. */
export async function readRecords(tx: Db, brandId: string, recordKeys: string[]): Promise<RecordRow[]> {
  if (recordKeys.length === 0) return [];
  const rows = await tx<{ key: string; kind: string; status: string; status_reason: string | null; ad_account_meta_id: string | null; adset_meta_id: string | null; test_id: string | null;
    rationale: string; budget_change_minor: bigint | null; currency: string | null; evidence: Record<string, unknown>; created_at: Date }[]>`
    select key, kind, status, status_reason, ad_account_meta_id, adset_meta_id, test_id, rationale, budget_change_minor, currency, evidence, created_at
    from autopilot_decisions where brand_id = ${brandId} and key = any(${recordKeys}) order by created_at, key`;
  return rows.map((r) => ({
    key: r.key, kind: r.kind, status: r.status, statusReason: r.status_reason, adAccountId: r.ad_account_meta_id, adsetMetaId: r.adset_meta_id, testId: r.test_id, rationale: r.rationale,
    budgetChangeMinor: r.budget_change_minor === null ? null : String(r.budget_change_minor), currency: r.currency, evidence: r.evidence, createdAt: new Date(r.created_at).toISOString(),
  }));
}
