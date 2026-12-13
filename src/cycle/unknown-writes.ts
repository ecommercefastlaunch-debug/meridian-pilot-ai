import { withSystem, type Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { log } from "@/lib/log";
import { resolveAlert } from "@/domain/audit";
import { settleReservation } from "@/domain/budget";
import { desiredMatches, type AdapterFactory } from "@/domain/executor";
import { accountContext } from "@/domain/guards";
import { applySnapshot, getStoredObject } from "@/domain/objects";
import type { ProposalRow } from "@/domain/proposals";
import type { MetaObjectSnapshot, ObjectLevel } from "@/meta/types";

/**
 * Settles writes whose outcome was unknown (decision 4) by reading Meta again later. It only reads (getObject,
 * findByClientRef) and never writes to Meta: an ambiguous write is never sent twice. When a read fails nothing changes,
 * so the reservation stays held and the next call tries again.
 *
 * - An ambiguous pause, resume or budget proposal of the brand: the read-back decides. In the state the proposal asked
 *   for (desiredMatches, the new end date included) it is executed, its reservation committed and its plan action
 *   executed with a "reconciled" receipt; otherwise it failed, its reservation is released and its plan action failed.
 * - A launch step of the brand's cycle batches left in flight or ambiguous without an id: found by its client reference,
 *   the id is stored, the step done and the object mirrored; not found, the step failed. reconcileTests then follows the
 *   test from what is now known.
 */
export const NOT_ON_META = "Read back later: the change is not on Meta";

export interface UnknownWritesResult { settled: Array<{ proposalId: string; outcome: "executed" | "failed" }>; stillUnknown: number }

/** Steps whose objects can spend (batchFootprint looks at the same ones), and the level each is searched at. */
const STEP_LEVEL = (key: string): ObjectLevel | null =>
  key === "campaign" ? "campaign" : key === "adset" || key.startsWith("adset:") ? "adset" : key.startsWith("ad:") ? "ad" : null;

export async function reconcileUnknownWrites(brandId: string, now: Date, factory: AdapterFactory): Promise<UnknownWritesResult> {
  const result: UnknownWritesResult = { settled: [], stillUnknown: 0 };
  const adapters = new Map<string, ReturnType<AdapterFactory>>();
  const adapterFor = async (account: string) => {
    if (!adapters.has(account)) {
      adapters.set(account, (async () => {
        const ctx = await withSystem((tx) => accountContext(tx, brandId, account));
        if (!ctx) throw new Error("This ad account is not mapped to the brand");
        return factory(ctx.connectionId, "read");
      })());
    }
    return adapters.get(account)!;
  };

  // ---------------------------------------------------------------- ambiguous pauses, resumes and budget changes
  const proposals = await withSystem((tx) => tx<ProposalRow[]>`
    select * from proposals where brand_id = ${brandId} and status = 'ambiguous' and action in ('pause', 'resume', 'change_budget') and target_meta_id is not null
    order by created_at, id`);
  for (const p of proposals) {
    let snap: MetaObjectSnapshot;
    try {
      const target = await withSystem((tx) => getStoredObject(tx, p.target_meta_id!));
      if (!target || target.brand_id !== brandId) throw new Error("Target object is not in the local mirror");
      const adapter = await adapterFor(String(p.params.ad_account_id ?? target.ad_account_meta_id));
      snap = await adapter.getObject(target.level, target.meta_id);
    } catch (e) {
      // not read: nothing changes, the reservation stays held
      log.info("reconcileUnknownWrites: read failed, left unknown", { brandId, proposal: p.id, error: e instanceof Error ? e.message : String(e) });
      result.stillUnknown += 1;
      continue;
    }
    const outcome = desiredMatches(p, snap) ? "executed" : "failed";
    if (await withSystem((tx) => settleProposal(tx, p, snap, outcome, now))) result.settled.push({ proposalId: p.id, outcome });
  }

  // ---------------------------------------------------------------- launch steps of cycle tests left without an answer
  const steps = await withSystem((tx) => tx<{ launch_id: string; step_key: string; client_ref: string; account: string; proposal_id: string | null }[]>`
    select s.launch_id, s.step_key, s.client_ref, l.ad_account_meta_id as account, b.proposal_id
    from launch_steps s join launches l on l.id = s.launch_id join schedule_batches b on b.launch_id = s.launch_id
    where b.brand_id = ${brandId} and b.requested_by = 'agent:cycle' and b.status <> 'scheduling'
      and s.status in ('in_flight', 'ambiguous') and s.meta_id is null
      and (s.step_key in ('campaign', 'adset') or s.step_key like 'adset:%' or s.step_key like 'ad:%')
    order by s.launch_id, s.step_key`);
  for (const s of steps) {
    const level = STEP_LEVEL(s.step_key)!;
    let found: string | null;
    let snap: MetaObjectSnapshot | null = null;
    try {
      const adapter = await adapterFor(s.account);
      found = await adapter.findByClientRef(s.account, level, s.client_ref);
      if (found) snap = await adapter.getObject(level, found).catch(() => null); // the id alone settles the step
    } catch (e) {
      log.info("reconcileUnknownWrites: step search failed, left unknown", { brandId, launch: s.launch_id, step: s.step_key, error: e instanceof Error ? e.message : String(e) });
      result.stillUnknown += 1;
      continue;
    }
    await withSystem(async (tx) => {
      const [row] = await tx`update launch_steps set status = ${found ? "done" : "failed"}, meta_id = ${found}, error = ${found ? null : NOT_ON_META}, updated_at = now()
        where launch_id = ${s.launch_id} and step_key = ${s.step_key} and status in ('in_flight', 'ambiguous') and meta_id is null returning step_key`;
      if (row && snap) await applySnapshot(tx, brandId, snap, { kind: "own_write", proposalId: s.proposal_id }, now);
    });
  }
  return result;
}

/**
 * Settles one ambiguous proposal from its read-back, once (guarded by its status): the mirror takes what Meta has, the
 * proposal, its held reservation and its plan action follow the outcome. Returns false when another call settled it first.
 */
async function settleProposal(tx: Db, p: ProposalRow, snap: MetaObjectSnapshot, outcome: "executed" | "failed", now: Date): Promise<boolean> {
  const readback = { status: snap.status, effective_status: snap.effectiveStatus, daily_budget_minor: snap.dailyBudgetMinor, end_time: snap.endTime?.toISOString() ?? null };
  const [row] = outcome === "executed"
    ? await tx`update proposals set status = 'executed', executed_at = ${now}, status_reason = null, result = ${tx.json(jsonSafe(readback) as never)}
        where id = ${p.id} and status = 'ambiguous' returning id`
    : await tx`update proposals set status = 'failed', status_reason = ${NOT_ON_META} where id = ${p.id} and status = 'ambiguous' returning id`;
  if (!row) return false;
  // our own write (it applied, or Meta still shows the state before it): never mistaken for a person's edit
  await applySnapshot(tx, p.brand_id, snap, { kind: "own_write", proposalId: p.id }, now);
  if (outcome === "executed") {
    if (p.action === "pause") await tx`update meta_objects set pause_reason = 'agent' where meta_id = ${snap.metaId}`;
    if (p.action === "resume") await tx`update meta_objects set pause_reason = null where meta_id = ${snap.metaId}`;
  }
  await settleReservation(tx, p.id, outcome === "executed" ? "committed" : "released");
  const receipt = { proposal_id: p.id, outcome: "reconciled", settled: outcome, detail: outcome === "executed" ? "Read back later: the change is on Meta" : NOT_ON_META,
    meta_id: snap.metaId, level: snap.level, readback, at: now.toISOString() };
  await tx`update plan_actions set exec_status = ${outcome}, skip_reason = ${outcome === "executed" ? null : NOT_ON_META},
      receipt = coalesce(receipt, '{}'::jsonb) || ${tx.json(jsonSafe(receipt) as never)}
    where brand_id = ${p.brand_id} and proposal_id = ${p.id} and exec_status = 'ambiguous'`;
  await resolveAlert(tx, p.brand_id, `ambiguous:${p.id}`);
  return true;
}
