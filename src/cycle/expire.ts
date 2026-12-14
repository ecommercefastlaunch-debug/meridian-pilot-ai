import type { Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { audit, raiseAlert } from "@/domain/audit";
import { launchFootprint } from "@/launch/publish";
import { OPEN_STATES, reconcileTests, releaseAfterSecondAudience, testReason } from "@/autopilot/discovery";
import { manilaDate } from "./clock";
import { recordNotRunRows } from "./records";

/** Plans that could still have run. Done, expired and superseded plans are left as they are. */
const OPEN_PLAN = ["draft", "published", "review_closed", "executing", "no_authority"];
export const NOT_RUN_BY_CUTOFF = "Not run by 11:59 PM";
export const FUNDING_DID_NOT_RUN = "Its funding action did not run";
/**
 * The expiry reason of a plan action, as SQL over the row being updated: `why`, followed by the check that held it back when
 * it was deferred for stale data or a failed recheck (its "Not sent: …" reason), so the missing check stays visible.
 */
export const expiredReason = (tx: Db, why: Parameters<Db>[1] | string) =>
  tx`(${why}::text || case when exec_status = 'deferred' and skip_reason like 'Not sent:%' then '. Before that: ' || skip_reason else '' end)`;
export const UNCONFIRMED_TITLE = "A planned change may or may not have reached Meta; check it";
/** A claimed action still dispatched this long after its claim was interrupted (the Mac slept or the run died). */
const STALE_DISPATCH_MS = 10 * 60_000;

/** What the launch behind a test batch already created on Meta (see launchFootprint). */
export async function batchFootprint(tx: Db, batchId: string): Promise<{ ids: string[]; unsure: string[] }> {
  const [b] = await tx<{ launch_id: string | null }[]>`select launch_id from schedule_batches where id = ${batchId}`;
  return launchFootprint(tx, b?.launch_id ?? null);
}

export interface ActionRef { id: string; brand_id: string; kind: string; idempotency_key: string | null; proposal_id: string | null }

/**
 * Nothing may send a cycle action that did not run (Ruling R17: the cutoff is the only sender). Its proposal is
 * cancelled; for a new test, the test, its batch and the batch's approval are withdrawn, unless the batch is
 * already on its way to Meta or sent. Writes only our own tables; safe to call more than once.
 */
export async function withdrawAction(tx: Db, a: ActionRef, reason: string): Promise<void> {
  const why = reason.slice(0, 500);
  if (a.kind === "launch_test") {
    if (!a.idempotency_key) return;
    const [t] = await tx<{ id: string; brand_id: string; batch_id: string | null; candidate_id: string | null; audience_ref: string; batch_status: string | null; batch_proposal: string | null }[]>`
      select t.id, t.brand_id, t.batch_id, t.candidate_id, t.audience_ref, b.status as batch_status, b.proposal_id as batch_proposal
      from discovery_tests t left join schedule_batches b on b.id = t.batch_id
      where t.brand_id = ${a.brand_id} and t.idempotency_key = ${a.idempotency_key} and t.created_by = 'agent:cycle' and t.state in ('launching', 'unknown')
      for update of t`;
    if (!t || (t.batch_id && !["awaiting_approval", "approved"].includes(t.batch_status ?? ""))) return;
    // an interrupted send may have left objects on Meta (possibly active): never cancel the test or its money then (C1)
    const made = t.batch_id ? await batchFootprint(tx, t.batch_id) : { ids: [], unsure: [] };
    if (made.ids.length || made.unsure.length) {
      const named = [...made.ids, ...made.unsure.map((k) => `${k} (unknown)`)].join(", ");
      await raiseAlert(tx, {
        brandId: a.brand_id, severity: "warning", kind: "cycle_unconfirmed", title: UNCONFIRMED_TITLE,
        body: `A test of tonight's plan did not finish (${why}), but Meta already has ${named}. Ads Pilot left it as it is. Check it in Ads Manager.`,
        dedupeKey: `cycle_unconfirmed:${a.id}`, link: "/autopilot", evidence: { actionId: a.id, testId: t.id, batchId: t.batch_id, created: made.ids, unsure: made.unsure },
      });
      return;
    }
    await tx`update discovery_tests set state = 'cancelled', state_reason = ${await testReason(tx, t, why)}, updated_at = now() where id = ${t.id}`;
    if (t.batch_id) {
      await tx`update schedule_batches set status = 'cancelled', updated_at = now() where id = ${t.batch_id} and status in ('awaiting_approval', 'approved')`;
      await tx`update schedule_items set status = 'cancelled', status_reason = ${why}, updated_at = now() where batch_id = ${t.batch_id} and status in ('draft', 'review_pending', 'queued')`;
      if (t.batch_proposal) await tx`update proposals set status = 'cancelled', status_reason = ${why} where id = ${t.batch_proposal} and status in ('pending', 'approved')`;
    }
    // the creative is free to test again, unless another test of it still runs (its broad test, beside a second audience's);
    // a second audience's test never changes the creative's status, which follows its broad test only
    if (t.candidate_id && t.audience_ref === "broad") await tx`update discovery_candidates set status = 'eligible' where id = ${t.candidate_id} and status = 'testing'
      and not exists (select 1 from discovery_tests x where x.candidate_id = ${t.candidate_id} and x.id <> ${t.id} and x.state = any(${[...OPEN_STATES]}))`;
    else await releaseAfterSecondAudience(tx, t);
    return;
  }
  await tx`update proposals set status = 'cancelled', status_reason = ${why}
    where brand_id = ${a.brand_id} and status in ('pending', 'approved') and (id = ${a.proposal_id} or rule_ref = ${`cycle:${a.id}`})`;
}

/**
 * Actions left dispatched by an interrupted run (claimed more than 10 minutes ago and never settled) are never
 * sent again. If their proposal or test batch shows they reached Meta they are executed, with a receipt;
 * otherwise they are unconfirmed (ambiguous) and the owner is asked to check them on Meta.
 */
export async function recoverDispatched(tx: Db, brandId: string, now: Date): Promise<number> {
  const rows = await tx<(ActionRef & { plan_id: string; ad_account_meta_id: string; meta_id: string | null; level: string | null })[]>`
    select id, brand_id, kind, idempotency_key, proposal_id, plan_id, ad_account_meta_id, meta_id, level from plan_actions
    where brand_id = ${brandId} and exec_status = 'dispatched' and coalesce(dispatched_at, created_at) < ${new Date(now.getTime() - STALE_DISPATCH_MS)}
    for update skip locked`;
  for (const a of rows) {
    let sent: { proposalId: string | null; receipt: Record<string, unknown> } | null = null;
    let testId: string | null = null;
    if (a.kind === "launch_test") {
      const [b] = a.idempotency_key ? await tx<{ test_id: string; batch_id: string; status: string; proposal_id: string | null }[]>`
        select t.id as test_id, b.id as batch_id, b.status, b.proposal_id from discovery_tests t join schedule_batches b on b.id = t.batch_id
        where t.brand_id = ${brandId} and t.idempotency_key = ${a.idempotency_key} and t.created_by = 'agent:cycle'` : [];
      testId = b?.test_id ?? null;
      if (b && ["scheduled", "partially_failed"].includes(b.status)) {
        sent = { proposalId: b.proposal_id, receipt: { proposal_id: b.proposal_id, test_id: b.test_id, batch_id: b.batch_id, outcome: b.status, detail: "Settled after an interrupted run", at: now.toISOString() } };
      }
    } else {
      const [p] = await tx<{ id: string; status: string; result: unknown }[]>`
        select id, status, result from proposals where brand_id = ${brandId} and (id = ${a.proposal_id} or rule_ref = ${`cycle:${a.id}`}) order by created_at desc limit 1`;
      if (p?.status === "executed") {
        sent = { proposalId: p.id, receipt: { proposal_id: p.id, outcome: "executed", detail: "Settled after an interrupted run", meta_id: a.meta_id, level: a.level, readback: p.result ?? null, at: now.toISOString() } };
      }
    }
    if (sent) {
      await tx`update plan_actions set exec_status = 'executed', skip_reason = null, proposal_id = coalesce(${sent.proposalId}, proposal_id),
          receipt = ${tx.json(jsonSafe(sent.receipt) as never)} where id = ${a.id} and exec_status = 'dispatched'`;
      // the test follows the stored schedule item its launch read back (stable ids, no call to Meta)
      if (testId) await reconcileTests(tx, brandId, now, { testId });
      continue;
    }
    // never sent again: nothing else may pick up what the interrupted run prepared
    await withdrawAction(tx, a, "The run sending this was interrupted");
    await tx`update plan_actions set exec_status = 'ambiguous', skip_reason = 'The run sending this was interrupted; check it on Meta' where id = ${a.id} and exec_status = 'dispatched'`;
    if (testId) await reconcileTests(tx, brandId, now, { testId });
    await raiseAlert(tx, {
      brandId, severity: "warning", kind: "cycle_unconfirmed", title: UNCONFIRMED_TITLE,
      body: `Tonight's plan was interrupted while sending a ${a.kind.replace(/_/g, " ")}${a.meta_id ? ` for ${a.meta_id}` : ""}. It will not be sent again. Check it in Ads Manager.`,
      dedupeKey: `cycle_unconfirmed:${a.id}`, adAccountMetaId: a.ad_account_meta_id, targetMetaId: a.meta_id ?? undefined, link: "/autopilot", evidence: { planId: a.plan_id, actionId: a.id },
    });
    await audit(tx, { brandId, actor: "system:cycle", action: "cycle.action_unconfirmed", target: `plan_action:${a.id}`, detail: { kind: a.kind, meta_id: a.meta_id } });
  }
  return rows.length;
}

/**
 * A plan not run by 23:59 Manila on its cycle date is expired, and every action of it that was never
 * dispatched is expired with it; whatever was prepared for an action that did not run is withdrawn.
 * Dispatched, executed, failed and ambiguous actions keep their state (an interrupted dispatch is settled
 * first). Called at the start of refreshData, submitPlan and the cutoff. Writes only our own tables.
 */
export async function expireStalePlans(tx: Db, brandId: string, now: Date): Promise<number> {
  await recoverDispatched(tx, brandId, now);
  const today = manilaDate(now);
  const plans = await tx<{ id: string }[]>`
    update daily_plans set status = 'expired'
    where brand_id = ${brandId} and cycle_date < ${today} and status = any(${OPEN_PLAN})
    returning id`;
  if (plans.length === 0) return 0;
  const ids = plans.map((p) => p.id);
  // an action whose funding action never ran says so; the rest simply were not run by 11:59 PM
  await tx`update plan_actions a set exec_status = 'expired', skip_reason = ${expiredReason(tx, tx`case when exists (
      select 1 from plan_actions f where f.id = any(a.funded_by) and f.exec_status <> 'executed') then ${FUNDING_DID_NOT_RUN} else ${NOT_RUN_BY_CUTOFF} end`)}
    where a.plan_id = any(${ids}) and a.exec_status in ('not_dispatched', 'deferred')`;
  const unrun = await tx<ActionRef[]>`select id, brand_id, kind, idempotency_key, proposal_id from plan_actions
    where plan_id = any(${ids}) and exec_status in ('expired', 'skipped', 'cancelled')`;
  for (const a of unrun) await withdrawAction(tx, a, NOT_RUN_BY_CUTOFF);
  // each of them gets its record (expired with its reason, or how it ended before), each in its own savepoint
  await recordNotRunRows(tx, brandId, unrun.map((a) => a.id), now);
  await audit(tx, { brandId, actor: "system:cycle", action: "cycle.plans_expired", detail: { plans: ids } });
  return plans.length;
}
