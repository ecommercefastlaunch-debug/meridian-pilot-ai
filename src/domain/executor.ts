import { withSystem, type Db } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { jsonSafe } from "@/lib/json";
import { log } from "@/lib/log";
import { formatMoney } from "@/lib/money";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { LaneDeferred, type PriorityClass } from "@/meta/lanes";
import { adsManagerUrl, type MetaAdapter, type MetaObjectSnapshot } from "@/meta/types";
import { audit, raiseAlert } from "./audit";
import { reserveBudget, settleReservation } from "./budget";
import { accountContext, preflight } from "./guards";
import { applySnapshot, getStoredObject, stateHash, type StoredObject } from "./objects";
import { authorize, effectivePolicy, POSITIVE_SPEND_ACTIONS, type Actor } from "./policy";
import { currentInputHash, getProposal, hasValidApproval, type ProposalRow } from "./proposals";

/**
 * The deterministic execution service. It is the ONLY code path that writes to Meta.
 * Models produce proposals; this service validates them against live object state and the
 * active policy immediately before execution, takes a budget reservation, writes, reads back,
 * and records the outcome in the append-only audit trail.
 */

export type ExecOutcome =
  | { status: "executed"; detail: string }
  | { status: "needs_approval"; detail: string }
  | { status: "blocked"; detail: string; reasons: string[] }
  | { status: "expired"; detail: string }
  | { status: "failed"; detail: string }
  | { status: "ambiguous"; detail: string }
  | { status: "retry"; detail: string; error: Error };

export type AdapterFactory = (connectionId: string, priority: PriorityClass) => Promise<MetaAdapter>;
const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

export function accountLocalDate(tz: string | null, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * Additional daily spend an action would authorise. A budget change that also moves the end date of an ad set that is paused or
 * already past its end revives spend that is counted nowhere: its whole new budget is the delta.
 */
async function spendDelta(db: Db, p: ProposalRow, target: StoredObject | null, now: Date): Promise<{ delta: bigint; ownerMetaId: string | null }> {
  if (!target) return { delta: 0n, ownerMetaId: null };
  if (p.action === "change_budget") {
    const next = BigInt(String(p.params.new_daily_budget_minor));
    const notSpending = target.status !== "ACTIVE" || (target.end_time !== null && target.end_time <= now);
    if (newEndTime(p) !== null && target.level === "adset" && notSpending) return { delta: next, ownerMetaId: target.meta_id };
    return { delta: next - (target.daily_budget_minor ?? 0n), ownerMetaId: target.meta_id };
  }
  if (p.action === "resume" || p.action === "activate") {
    if (target.is_budget_owner) {
      if (target.level === "campaign") return { delta: target.daily_budget_minor ?? 0n, ownerMetaId: target.meta_id };
      // ABO ad set: adds its budget only if its campaign is active
      const [c] = await db<{ status: string | null }[]>`select status from meta_objects where meta_id = ${target.campaign_meta_id}`;
      return { delta: c?.status === "ACTIVE" ? (target.daily_budget_minor ?? 0n) : 0n, ownerMetaId: target.meta_id };
    }
    if (target.level === "campaign") {
      // ABO campaign: activating it lets every active ad set spend
      const [s] = await db<{ total: bigint }[]>`select coalesce(sum(daily_budget_minor), 0)::bigint as total from meta_objects
        where campaign_meta_id = ${target.meta_id} and level = 'adset' and is_budget_owner and status = 'ACTIVE'`;
      return { delta: s.total, ownerMetaId: target.meta_id };
    }
    return { delta: 0n, ownerMetaId: null }; // an ad under an already-counted owner
  }
  return { delta: 0n, ownerMetaId: null };
}

/** The ad set end date a change also sets (a promotion), as an ISO string; null when it sets none. */
const newEndTime = (p: ProposalRow): string | null => (typeof p.params.new_end_time === "string" ? p.params.new_end_time : null);

/** A promotion's end-date move, for the cash ceiling: the ad set's budget after the change, and its new end. */
function extensionOf(p: ProposalRow, target: StoredObject): { nextDailyMinor: bigint; newEnd: Date } | null {
  const end = target.level === "adset" ? newEndTime(p) : null;
  if (end === null) return null;
  const next = p.action === "change_budget" ? BigInt(String(p.params.new_daily_budget_minor)) : (target.daily_budget_minor ?? 0n);
  return { nextDailyMinor: next, newEnd: new Date(end) };
}

/** True when the object read back from Meta is in the state the proposal asked for (including its new end date, if any). */
export function desiredMatches(p: ProposalRow, snap: MetaObjectSnapshot): boolean {
  const end = newEndTime(p);
  // Meta stores times to the second
  if (end !== null && (!snap.endTime || Math.floor(snap.endTime.getTime() / 1000) !== Math.floor(Date.parse(end) / 1000))) return false;
  switch (p.action) {
    case "pause":
    case "emergency_pause":
      return snap.status === "PAUSED";
    case "resume":
    case "activate":
      return snap.status === "ACTIVE";
    case "change_budget":
      return snap.dailyBudgetMinor?.toString() === String(p.params.new_daily_budget_minor);
    default:
      return true;
  }
}

/**
 * The Meta write(s) for a proposal. A promotion also sets an ad set's end date (params.new_end_time): a budget change
 * raises the budget first, then moves the end date (if the second write fails, delivery still stops at the old end);
 * a resume moves the end date first, then switches the ad set on (it never runs without its new end date).
 * `wrote` is called after each write that Meta accepted.
 */
async function performWrite(adapter: MetaAdapter, p: ProposalRow, target: StoredObject, wrote: () => void): Promise<void> {
  const level = target.level;
  const end = level === "adset" ? newEndTime(p) : null;
  switch (p.action) {
    case "pause":
    case "emergency_pause":
      await adapter.setStatus(level, target.meta_id, "PAUSED");
      return wrote();
    case "resume":
    case "activate":
      if (end !== null) { await adapter.setAdSetSchedule(target.meta_id, null, end); wrote(); }
      await adapter.setStatus(level, target.meta_id, "ACTIVE");
      return wrote();
    case "change_budget":
      if (level !== "campaign" && level !== "adset") throw new MetaApiError("invalid", "Budgets live on campaigns or ad sets");
      await adapter.setDailyBudget(level, target.meta_id, BigInt(String(p.params.new_daily_budget_minor)));
      wrote();
      if (end !== null) { await adapter.setAdSetSchedule(target.meta_id, null, end); wrote(); }
      return;
    default:
      throw new MetaApiError("invalid", `Action ${p.action} is not executed by executeProposal`);
  }
}

export async function executeProposal(proposalId: string, actor: Actor, factory: AdapterFactory = defaultFactory): Promise<ExecOutcome> {
  // ---------------------------------------------------------------- phase 1: validate + reserve (one transaction)
  const prep = await withSystem(async (tx) => {
    const [p] = await tx<ProposalRow[]>`select * from proposals where id = ${proposalId} for update`;
    if (!p) return { done: { status: "failed", detail: "Proposal not found" } as ExecOutcome };
    if (!["pending", "approved"].includes(p.status)) return { done: { status: "failed", detail: `Proposal is ${p.status}` } as ExecOutcome };
    if (p.launch_id) return { done: { status: "failed", detail: "Launch proposals execute through the launch service" } as ExecOutcome };

    const adAccountId = String(p.params.ad_account_id ?? "");
    const ctx = await accountContext(tx, p.brand_id, adAccountId);
    const target = p.target_meta_id ? await getStoredObject(tx, p.target_meta_id) : null;
    if (!target) return { done: await finish(tx, p, "failed", "Target object is not in the local mirror") };
    if (target.brand_id !== p.brand_id) return { done: await finish(tx, p, "blocked", "Target belongs to another brand") };
    const now = await clockOf(tx);
    const policy = await effectivePolicy(tx, p.brand_id, adAccountId, target.campaign_meta_id, now);

    const current = await currentInputHash(tx, p, adAccountId);
    if (current.hash !== p.input_hash) {
      return { done: await finish(tx, p, "expired", "Inputs changed since the proposal was made (object edited or policy changed). Approvals do not carry over.") };
    }
    const approved = p.status === "approved" && (await hasValidApproval(tx, p, now));
    if (p.status === "approved" && !approved) return { done: await finish(tx, p, "expired", "Approval expired or no longer matches this version") };

    const auth = authorize(policy, p.action, actor, approved);
    if (auth.decision === "blocked") return { done: await finish(tx, p, "blocked", auth.reason, [auth.reason]) };
    if (auth.decision === "needs_approval") return { done: { status: "needs_approval", detail: auth.reason } as ExecOutcome };

    const { delta, ownerMetaId } = POSITIVE_SPEND_ACTIONS.has(p.action) ? await spendDelta(tx, p, target, now) : { delta: 0n, ownerMetaId: null };
    // a budget decrease adds no exposure: it is never held back for stale data (brief step 6). One that also moves the
    // ad set's end date extends delivery, so it is checked like any change that adds spend.
    const addsSpend = p.action !== "change_budget" || delta > 0n || newEndTime(p) !== null;
    const reasons = await preflight(tx, { ctx, action: p.action, actor, policy, target, now, addsSpend });
    if (reasons.length) return { done: await finish(tx, p, "blocked", reasons.join("; "), reasons) };

    let reserved = false;
    if (POSITIVE_SPEND_ACTIONS.has(p.action)) {
      if (delta > 0n) {
        const r = await reserveBudget(tx, {
          tenantId: ctx!.tenantId,
          brandId: p.brand_id,
          proposalId: p.id,
          adAccountId,
          budgetOwnerMetaId: ownerMetaId,
          campaignMetaId: target.campaign_meta_id,
          currency: ctx!.currency!,
          dailyDeltaMinor: delta,
          accountDate: accountLocalDate(ctx!.timezone, now),
          policy,
          extension: extensionOf(p, target),
          // the per-change limits judge the change in the object's budget, whatever the reservation counts: a resume or an
          // activation at an unchanged budget raises nothing (its whole budget still counts against every envelope and the cash ceiling)
          increaseMinor: p.action === "change_budget" ? BigInt(String(p.params.new_daily_budget_minor)) - (target.daily_budget_minor ?? 0n) : 0n,
        }, now);
        if (!r.ok) return { done: await finish(tx, p, "blocked", r.reason, [r.reason]) };
        reserved = true;
      }
    }
    await tx`update proposals set status = 'executing' where id = ${p.id}`;
    await audit(tx, { brandId: p.brand_id, actor: actorKey(actor), action: "execution.started", target: target.meta_id, proposalId: p.id, detail: { action: p.action, authorization: auth.reason, reserved } });
    return { p, ctx: ctx!, target, reserved };
  });
  if ("done" in prep && prep.done) return prep.done;
  const { p, ctx, target, reserved } = prep;

  // ---------------------------------------------------------------- phase 2: live check, write, read back
  const priority: PriorityClass = p.action === "pause" || p.action === "emergency_pause" ? "critical" : "write";
  let adapter: MetaAdapter;
  try {
    adapter = await factory(ctx.connectionId, priority);
  } catch (err) {
    return withSystem((tx) => abort(tx, p, reserved, err));
  }

  try {
    const live = await adapter.getObject(target.level, target.meta_id);
    if (stateHash(live) !== target.state_hash) {
      // someone changed it after we validated: record the edit and stop
      return await withSystem(async (tx) => {
        await applySnapshot(tx, p.brand_id, live, { kind: "sync" });
        if (reserved) await settleReservation(tx, p.id, "released");
        return finish(tx, p, "blocked", "Conflicting edit: the live object differs from the version this proposal was validated against", ["conflicting edit"]);
      });
    }
  } catch (err) {
    return withSystem((tx) => abort(tx, p, reserved, err));
  }

  let writes = 0;
  try {
    await performWrite(adapter, p, target, () => { writes += 1; });
  } catch (err) {
    if (err instanceof MetaApiError && err.errorClass === "ambiguous") {
      return reconcileAmbiguous(adapter, p, target, reserved, actor);
    }
    // part of a two-step change already reached Meta: record what Meta has before failing, so the mirror (and the
    // ledger, which counts it) show the change that did apply. The proposal fails; it is never sent again.
    if (writes > 0) return partialFailure(adapter, p, target, reserved, err);
    return withSystem((tx) => abort(tx, p, reserved, err));
  }
  return readBackAndFinish(adapter, p, target, reserved, actor);
}

async function readBackAndFinish(adapter: MetaAdapter, p: ProposalRow, target: StoredObject, reserved: boolean, actor: Actor): Promise<ExecOutcome> {
  let snap: MetaObjectSnapshot;
  try {
    snap = await adapter.getObject(target.level, target.meta_id);
  } catch (err) {
    // the write was accepted but we cannot confirm it: do not claim success
    return withSystem(async (tx) => {
      await tx`update proposals set status = 'ambiguous', status_reason = 'Write accepted but read-back failed' where id = ${p.id}`;
      await operatorTask(tx, p, target, `Write accepted but read-back failed: ${(err as Error).message}`);
      return { status: "ambiguous", detail: "Write accepted; effective state not yet confirmed" } as ExecOutcome;
    });
  }
  return withSystem(async (tx) => {
    await applySnapshot(tx, p.brand_id, snap, { kind: "own_write", proposalId: p.id });
    if (!desiredMatches(p, snap)) {
      if (reserved) await settleReservation(tx, p.id, "released");
      await raiseAlert(tx, { brandId: p.brand_id, severity: "critical", kind: "readback_mismatch", title: `Change not confirmed on ${target.name}`, body: `Meta accepted the request but reports status ${snap.status} / budget ${snap.dailyBudgetMinor ?? "n/a"}.`, dedupeKey: `readback:${p.id}`, adAccountMetaId: target.ad_account_meta_id, targetMetaId: target.meta_id, link: adsManagerUrl(target.ad_account_meta_id, target.level === "creative" ? "account" : target.level, target.meta_id) });
      return finish(tx, p, "failed", "Read-back does not match the requested state");
    }
    if (p.action === "pause" || p.action === "emergency_pause") {
      const reason = p.action === "emergency_pause" ? "emergency" : actor.kind === "user" ? "human" : "agent";
      await tx`update meta_objects set pause_reason = ${reason} where meta_id = ${target.meta_id}`;
    }
    if (p.action === "resume" || p.action === "activate") await tx`update meta_objects set pause_reason = null where meta_id = ${target.meta_id}`;
    if (reserved) await settleReservation(tx, p.id, "committed");
    await tx`update proposals set status = 'executed', executed_at = ${await clockOf(tx)}, result = ${tx.json(jsonSafe({ status: snap.status, effective_status: snap.effectiveStatus, daily_budget_minor: snap.dailyBudgetMinor, ...(newEndTime(p) ? { end_time: snap.endTime?.toISOString() ?? null } : {}) }) as never)} where id = ${p.id}`;
    await audit(tx, {
      brandId: p.brand_id,
      actor: actorKey(actor),
      action: `execution.${p.action}`,
      target: target.meta_id,
      proposalId: p.id,
      detail: { before: { status: target.status, daily_budget_minor: target.daily_budget_minor }, after: { status: snap.status, effective_status: snap.effectiveStatus, daily_budget_minor: snap.dailyBudgetMinor } },
    });
    return { status: "executed", detail: `${p.action} confirmed: status ${snap.status}${snap.dailyBudgetMinor !== null ? `, daily budget ${snap.dailyBudgetMinor}` : ""}` } as ExecOutcome;
  });
}

/**
 * The first write of a two-step change applied and the second failed: read back what Meta has, then fail. When the
 * read-back fails too, the outcome is unknown: the proposal is ambiguous, its reservation stays held and a person is
 * told, until reconcileUnknownWrites reads it back later.
 */
async function partialFailure(adapter: MetaAdapter, p: ProposalRow, target: StoredObject, reserved: boolean, err: unknown): Promise<ExecOutcome> {
  const snap = await adapter.getObject(target.level, target.meta_id).catch(() => null);
  const msg = `${err instanceof Error ? err.message : String(err)} (part of the change reached Meta; it is not sent again)`;
  if (!snap) {
    return withSystem(async (tx) => {
      await tx`update proposals set status = 'ambiguous', status_reason = 'Part of the change reached Meta and the read-back failed' where id = ${p.id}`;
      await operatorTask(tx, p, target, `Part of this change reached Meta, then a write failed and the read-back failed: ${msg}. Replay is blocked until it is read back.`);
      return { status: "ambiguous", detail: "Part of the change reached Meta; its state is not confirmed yet" } as ExecOutcome;
    });
  }
  return withSystem(async (tx) => {
    await applySnapshot(tx, p.brand_id, snap, { kind: "own_write", proposalId: p.id });
    await promotionIncompleteAlert(tx, p, snap, target.name);
    if (reserved) await settleReservation(tx, p.id, "released");
    return finish(tx, p, "failed", msg);
  });
}

/**
 * Tells the owner when a promotion's budget raise is on Meta but its end date did not move (the promotion did not
 * complete: delivery still stops at the old end date). Nothing when the read-back shows anything else.
 */
export async function promotionIncompleteAlert(db: Db, p: ProposalRow, snap: MetaObjectSnapshot, name: string): Promise<void> {
  const end = newEndTime(p);
  if (p.action !== "change_budget" || end === null || desiredMatches(p, snap)) return;
  if (snap.dailyBudgetMinor?.toString() !== String(p.params.new_daily_budget_minor)) return;
  const day = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric" }).format(d);
  const still = snap.endTime ? `still ends ${day(snap.endTime)}` : "still has no end date";
  await raiseAlert(db, {
    brandId: p.brand_id, severity: "warning", kind: "promotion_incomplete", title: `Promotion of ${name} did not complete`,
    body: `The daily budget of ${name} went up to ${formatMoney(snap.dailyBudgetMinor, p.currency)}, but its end date did not move: it ${still}, not ${day(new Date(end))}. The promotion did not complete, so it is not scaling.`,
    dedupeKey: `promotion_incomplete:${p.id}`, adAccountMetaId: snap.accountMetaId, targetMetaId: snap.metaId,
    link: adsManagerUrl(snap.accountMetaId, "adset", snap.metaId),
    suggestedAction: "Check the ad set's end date in Ads Manager; the next plan can offer the promotion again.",
  });
}

/** A write timed out. Read Meta's state before doing anything else; never blindly replay. */
async function reconcileAmbiguous(adapter: MetaAdapter, p: ProposalRow, target: StoredObject, reserved: boolean, actor: Actor): Promise<ExecOutcome> {
  let snap: MetaObjectSnapshot | null = null;
  try {
    snap = await adapter.getObject(target.level, target.meta_id);
  } catch {
    snap = null;
  }
  if (snap && desiredMatches(p, snap)) {
    log.info("ambiguous write reconciled as applied", { proposal: p.id });
    return readBackAndFinish(adapter, p, target, reserved, actor);
  }
  if (snap && stateHash(snap) === target.state_hash) {
    // Meta still shows the original state: the write did not apply. Safe to fail and let a fresh proposal retry.
    return withSystem(async (tx) => {
      if (reserved) await settleReservation(tx, p.id, "released");
      return finish(tx, p, "failed", "Write timed out and Meta shows it was not applied; nothing changed");
    });
  }
  return withSystem(async (tx) => {
    await tx`update proposals set status = 'ambiguous', status_reason = 'Write timed out; outcome unknown' where id = ${p.id}`;
    await operatorTask(tx, p, target, "Write timed out and the outcome could not be confirmed. Replay is blocked until a person checks Ads Manager.");
    // keep the reservation held: unknown spend counts as exposure
    return { status: "ambiguous", detail: "Write timed out; outcome unknown. Operator task created and replay blocked." } as ExecOutcome;
  });
}

async function operatorTask(db: Db, p: ProposalRow, target: StoredObject, body: string) {
  await raiseAlert(db, {
    brandId: p.brand_id,
    severity: "critical",
    kind: "ambiguous_write",
    title: `Unconfirmed change on ${target.name}`,
    body,
    dedupeKey: `ambiguous:${p.id}`,
    adAccountMetaId: target.ad_account_meta_id,
    targetMetaId: target.meta_id,
    link: adsManagerUrl(target.ad_account_meta_id, target.level === "creative" ? "account" : target.level, target.meta_id),
    evidence: { proposal_id: p.id, action: p.action, params: p.params },
    suggestedAction: "Check the object in Ads Manager, then resolve the task in Decisions (mark applied / not applied).",
  });
}

async function abort(db: Db, p: ProposalRow, reserved: boolean, err: unknown): Promise<ExecOutcome> {
  if (reserved) await settleReservation(db, p.id, "released");
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof LaneDeferred || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient"))) {
    // put the proposal back so the retried job re-validates and re-reserves from scratch
    await db`update proposals set status = ${(await hasValidApproval(db, p)) ? "approved" : "pending"}, status_reason = ${msg} where id = ${p.id}`;
    return { status: "retry", detail: msg, error: err as Error };
  }
  if (err instanceof MetaApiError && err.errorClass === "auth") {
    await db`update meta_connections set status = 'expired', status_detail = ${msg} where id = (
      select ma.connection_id from asset_grants ag join meta_assets ma on ma.id = ag.asset_id where ag.brand_id = ${p.brand_id} and ag.kind = 'ad_account' and ag.meta_id = ${String(p.params.ad_account_id)} limit 1)`;
    await raiseAlert(db, { brandId: p.brand_id, severity: "critical", kind: "reconnect", title: "Meta access expired or was revoked", body: "Writes are blocked until you reconnect in Connections.", dedupeKey: "reconnect", suggestedAction: "Open Connections and reconnect." });
  }
  if (err instanceof MetaApiError && err.errorClass === "policy") {
    await raiseAlert(db, { brandId: p.brand_id, severity: "critical", kind: "meta_policy", title: "Meta refused the change for policy reasons", body: `${err.info.userTitle ?? ""} ${err.info.userMessage ?? msg}`.trim(), dedupeKey: `policy:${p.id}` });
  }
  return finish(db, p, "failed", msg);
}

async function finish(db: Db, p: ProposalRow, status: "blocked" | "failed" | "expired", reason: string, reasons: string[] = []): Promise<ExecOutcome> {
  await db`update proposals set status = ${status}, status_reason = ${reason} where id = ${p.id}`;
  await audit(db, { brandId: p.brand_id, actor: "system:executor", action: `execution.${status}`, target: p.target_meta_id, proposalId: p.id, detail: { reason } });
  if (status === "blocked") return { status, detail: reason, reasons: reasons.length ? reasons : [reason] };
  return { status, detail: reason } as ExecOutcome;
}

export function actorKey(a: Actor): string {
  return `${a.kind}:${a.id}`;
}

export function describeMoney(minor: bigint | null, currency: string | null): string {
  return formatMoney(minor, currency);
}

export { getProposal };
