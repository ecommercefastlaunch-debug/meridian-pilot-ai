import { withSystem, type Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { log } from "@/lib/log";
import { audit, raiseAlert, resolveAlert } from "@/domain/audit";
import { settleReservation } from "@/domain/budget";
import { desiredMatches, promotionIncompleteAlert, type AdapterFactory } from "@/domain/executor";
import { accountContext } from "@/domain/guards";
import { applySnapshot, getStoredObject } from "@/domain/objects";
import type { ProposalRow } from "@/domain/proposals";
import { MetaApiError } from "@/meta/errors";
import type { MetaObjectSnapshot, ObjectLevel } from "@/meta/types";
import { batchFootprint } from "./expire";
import { MONEY_STAYS } from "@/launch/publish";
import { toAction, type PlanActionRow } from "./plans";
import { recordAfterExecuted } from "./record-after";
import { recordNotRunRows, recordRan, safely } from "./records";

/**
 * Settles writes whose outcome was unknown (decision 4) by reading Meta again later. It only reads (getObject,
 * findByClientRef) and never writes to Meta: an ambiguous write is never sent twice. When a read fails nothing changes,
 * so the reservation stays held and the next call tries again.
 *
 * - An ambiguous pause, resume or budget proposal of the brand: the read-back decides. In the state the proposal asked
 *   for (desiredMatches, the new end date included) it is executed, its reservation committed and its plan action
 *   executed with a "reconciled" receipt; otherwise it failed, its reservation is released and its plan action failed.
 *   Meta answering that the object does not exist settles it failed the same way.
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
      // Meta answered that the object does not exist: the change cannot be on it, so it is settled failed
      if (e instanceof MetaApiError && e.errorClass === "not_found") {
        try {
          if (await withSystem((tx) => settleGone(tx, p, now))) result.settled.push({ proposalId: p.id, outcome: "failed" });
        } catch (err) {
          log.warn("reconcileUnknownWrites: settling failed, left unknown", { brandId, proposal: p.id, error: err instanceof Error ? err.message : String(err) });
          result.stillUnknown += 1;
        }
        continue;
      }
      // not read: nothing changes, the reservation stays held
      log.info("reconcileUnknownWrites: read failed, left unknown", { brandId, proposal: p.id, error: e instanceof Error ? e.message : String(e) });
      result.stillUnknown += 1;
      continue;
    }
    const outcome = desiredMatches(p, snap) ? "executed" : "failed";
    // each proposal settles on its own: one that fails is left for the next call and never skips the rest
    let executed: PlanActionRow[] | null;
    try {
      executed = await withSystem((tx) => settleProposal(tx, p, snap, outcome, now));
    } catch (e) {
      log.warn("reconcileUnknownWrites: settling failed, left unknown", { brandId, proposal: p.id, error: e instanceof Error ? e.message : String(e) });
      result.stillUnknown += 1;
      continue;
    }
    if (!executed) continue;
    result.settled.push({ proposalId: p.id, outcome });
    // after the settlement committed: a settled increase is recorded like one the cutoff confirmed (never throws)
    for (const a of executed) {
      await recordAfterExecuted(brandId, a, p.id, now);
      // its record again, now linking the increase record just written (same key: still one row)
      if (a.kind === "budget_increase" || a.kind === "budget_decrease") await withSystem((tx) => safely(tx, brandId, `cycle:${a.id}`, (sp) => recordRan(sp, brandId, a, p.id, null, now)));
    }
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

export const GONE_FROM_META = "The object no longer exists on Meta";

/**
 * Settles one ambiguous proposal whose target Meta reports as not existing, once (guarded by its status): the proposal and
 * its plan action failed, its held reservation released, its alert resolved. Returns false when another call settled it first.
 */
async function settleGone(tx: Db, p: ProposalRow, now: Date): Promise<boolean> {
  const [row] = await tx`update proposals set status = 'failed', status_reason = ${GONE_FROM_META} where id = ${p.id} and status = 'ambiguous' returning id`;
  if (!row) return false;
  await settleReservation(tx, p.id, "released");
  const receipt = { proposal_id: p.id, outcome: "reconciled", settled: "failed", detail: GONE_FROM_META, meta_id: p.target_meta_id, at: now.toISOString() };
  const failed = await tx<{ id: string }[]>`update plan_actions set exec_status = 'failed', skip_reason = ${GONE_FROM_META}, receipt = coalesce(receipt, '{}'::jsonb) || ${tx.json(jsonSafe(receipt) as never)}
    where brand_id = ${p.brand_id} and proposal_id = ${p.id} and exec_status = 'ambiguous' returning id`;
  await resolveAlert(tx, p.brand_id, `ambiguous:${p.id}`);
  await recordNotRunRows(tx, p.brand_id, failed.map((r) => r.id), now);
  return true;
}

/**
 * Settles one ambiguous proposal from its read-back, once (guarded by its status): the mirror takes what Meta has, the
 * proposal, its held reservation and its plan action follow the outcome. Returns false when another call settled it first.
 */
async function settleProposal(tx: Db, p: ProposalRow, snap: MetaObjectSnapshot, outcome: "executed" | "failed", now: Date): Promise<PlanActionRow[] | null> {
  const readback = { status: snap.status, effective_status: snap.effectiveStatus, daily_budget_minor: snap.dailyBudgetMinor, end_time: snap.endTime?.toISOString() ?? null };
  const [row] = outcome === "executed"
    ? await tx`update proposals set status = 'executed', executed_at = ${now}, status_reason = null, result = ${tx.json(jsonSafe(readback) as never)}
        where id = ${p.id} and status = 'ambiguous' returning id`
    : await tx`update proposals set status = 'failed', status_reason = ${NOT_ON_META} where id = ${p.id} and status = 'ambiguous' returning id`;
  if (!row) return null;
  if (outcome === "executed") {
    // what the mirror held before the write is the verified "before" of this change, as the executor records it
    const [before] = await tx<{ status: string | null; daily_budget_minor: bigint | null }[]>`select status, daily_budget_minor from meta_objects where brand_id = ${p.brand_id} and meta_id = ${snap.metaId}`;
    await audit(tx, { brandId: p.brand_id, actor: "system:reconcile", action: `execution.${p.action}`, target: snap.metaId, proposalId: p.id,
      detail: { before: { status: before?.status ?? null, daily_budget_minor: before?.daily_budget_minor ?? null }, after: { status: snap.status, effective_status: snap.effectiveStatus, daily_budget_minor: snap.dailyBudgetMinor }, reconciled: true } });
  }
  // our own write (it applied, or Meta still shows the state before it): never mistaken for a person's edit
  await applySnapshot(tx, p.brand_id, snap, { kind: "own_write", proposalId: p.id }, now);
  if (outcome === "executed") {
    if (p.action === "pause") await tx`update meta_objects set pause_reason = 'agent' where meta_id = ${snap.metaId}`;
    if (p.action === "resume") await tx`update meta_objects set pause_reason = null where meta_id = ${snap.metaId}`;
  }
  if (outcome === "failed") await promotionIncompleteAlert(tx, p, snap, snap.name);
  await settleReservation(tx, p.id, outcome === "executed" ? "committed" : "released");
  const receipt = { proposal_id: p.id, outcome: "reconciled", settled: outcome, detail: outcome === "executed" ? "Read back later: the change is on Meta" : NOT_ON_META,
    meta_id: snap.metaId, level: snap.level, readback, at: now.toISOString() };
  const actions = await tx`update plan_actions set exec_status = ${outcome}, skip_reason = ${outcome === "executed" ? null : NOT_ON_META},
      receipt = coalesce(receipt, '{}'::jsonb) || ${tx.json(jsonSafe(receipt) as never)}
    where brand_id = ${p.brand_id} and proposal_id = ${p.id} and exec_status = 'ambiguous' returning *`;
  await resolveAlert(tx, p.brand_id, `ambiguous:${p.id}`);
  // the record of each settled action (D8): a write the read-back found applied gets the same record as a normal run, under the
  // same key (so never two); one found not applied is recorded as failed
  const settled = actions.map(toAction);
  if (outcome === "executed") for (const a of settled) await safely(tx, p.brand_id, `cycle:${a.id}`, (sp) => recordRan(sp, p.brand_id, a, p.id, null, now));
  else await recordNotRunRows(tx, p.brand_id, settled.map((a) => a.id), now);
  // the executed plan actions: their increase records are written by the caller, after this commits
  return outcome === "executed" ? settled : [];
}

/**
 * A cycle test whose launch created everything and whose last write (switching it on) had no answer is `unknown`, and
 * may be live and spending. Once a complete structure sync that started after the test became unknown shows every object
 * the launch created ACTIVE, the launch did happen: its schedule item, batch, proposal, reservation and plan action are
 * settled as the launch's own success path would have settled them (the item to meta_scheduled with its Meta ids), so
 * the schedule monitor and reconcileTests follow it from there. Database only: it never calls Meta. A launch that stopped
 * part-way (a step whose outcome is unknown) or whose objects are not all active is left to reconcileTests (row 10).
 * A launch read back live also closes the batch's "launch failed" alert. A launch only partly on Meta (some of its levels
 * exist, its ad does not) is left unknown as before, and the owner is asked once to check it (launch_partly_on), in level
 * words only: never a name or an id. Returns the tests it brought back.
 */
export const PARTLY_ON_TITLE = "A test launch is only partly on Meta";
/** The levels a launch created, in plain words ("the campaign", "the campaign and ad set"); never names or ids. */
function levelWords(keys: string[]): string {
  const words = [keys.includes("campaign") ? "campaign" : null, keys.some((k) => k === "adset" || k.startsWith("adset:")) ? "ad set" : null].filter((x): x is string => !!x);
  return `the ${words.join(" and ")}`;
}
export const partlyOnBody = (named: string) =>
  `Meta has ${named} of tonight's test but not all of it. Nothing of it can spend: it was left paused. Ads Pilot will not send it again or remove it. Remove it in Ads Manager if you do not want it.`;

export async function followUnknownLaunches(brandId: string, now: Date): Promise<string[]> {
  return withSystem(async (tx) => {
    const tests = await tx<{ id: string; batch_id: string; ad_account_meta_id: string; idempotency_key: string; updated_at: Date; launch_id: string; batch_status: string; batch_version: number; proposal_id: string | null }[]>`
      select t.id, t.batch_id, t.ad_account_meta_id, t.idempotency_key, t.updated_at, b.launch_id, b.status as batch_status, b.version as batch_version, b.proposal_id
      from discovery_tests t join schedule_batches b on b.id = t.batch_id
      where t.brand_id = ${brandId} and t.state = 'unknown' and t.created_by = 'agent:cycle' and b.launch_id is not null
        and b.status not in ('scheduling', 'scheduled', 'partially_failed')
        -- once followed, its items carry the Meta ids: the monitor and reconcileTests take it from there (never followed twice)
        and not exists (select 1 from schedule_items i where i.batch_id = t.batch_id and i.adset_meta_id is not null)
      order by t.created_at, t.id`;
    const followed: string[] = [];
    for (const t of tests) {
      const made = await batchFootprint(tx, t.batch_id);
      if (!made.ids.length || made.unsure.length) continue;
      const [ss] = await tx<{ attempt: Date }[]>`select last_attempt_at as attempt from sync_state
        where brand_id = ${brandId} and ad_account_meta_id = ${t.ad_account_meta_id} and kind = 'structure'
          and last_success_at >= last_attempt_at and last_attempt_at > ${t.updated_at}`;
      if (!ss) continue;
      const madeKeys = (await tx<{ step_key: string }[]>`select step_key from launch_steps where launch_id = ${t.launch_id} and meta_id is not null
        and (step_key in ('campaign', 'adset') or step_key like 'adset:%' or step_key like 'ad:%')`).map((r) => r.step_key);
      if (!madeKeys.some((k) => k.startsWith("ad:"))) {
        // some levels exist and the ad does not: nothing more is sent or removed; the owner is asked to check it, once
        const actions = await tx<{ id: string }[]>`select id from plan_actions where brand_id = ${brandId} and kind = 'launch_test'
          and idempotency_key = ${t.idempotency_key} and exec_status = 'ambiguous' order by created_at, id`;
        for (const a of actions) {
          const key = `launch_partly:${a.id}`;
          if ((await tx`select 1 from alerts where brand_id = ${brandId} and dedupe_key = ${key} limit 1`).length) continue;
          await raiseAlert(tx, { brandId, severity: "warning", kind: "launch_partly_on", title: PARTLY_ON_TITLE, body: partlyOnBody(levelWords(madeKeys)),
            dedupeKey: key, adAccountMetaId: t.ad_account_meta_id, link: "/autopilot", evidence: { actionId: a.id, batchId: t.batch_id, testId: t.id } });
        }
        continue;
      }
      const active = await tx<{ meta_id: string }[]>`select meta_id from meta_objects
        where brand_id = ${brandId} and meta_id = any(${made.ids}) and last_synced_at >= ${ss.attempt} and status = 'ACTIVE'`;
      if (active.length !== made.ids.length) continue;
      const steps = new Map((await tx<{ step_key: string; meta_id: string }[]>`
        select step_key, meta_id from launch_steps where launch_id = ${t.launch_id} and meta_id is not null`).map((r) => [r.step_key, r.meta_id]));
      const adsets = [...steps.keys()].filter((k) => k === "adset" || k.startsWith("adset:"));
      if (adsets.length !== 1) continue; // a cycle test is one ad set; anything else is left for a person
      const adset = steps.get(adsets[0])!;
      const items = await tx<{ id: string; status: string; version: number; variant_id: string | null; slot_start: Date | null; slot_end: Date | null }[]>`
        select id, status, version, variant_id, slot_start, slot_end from schedule_items where batch_id = ${t.batch_id} order by created_at, id`;
      const ads = items.map((it) => steps.get(`ad:${it.variant_id}`) ?? steps.get(`ad:${it.id}`) ?? null);
      if (ads.some((x) => !x)) continue;
      const reason = "Scheduled on Meta (read back by a later sync): the launch was switched on, but its answer was lost at the time.";
      for (const [k, it] of items.entries()) {
        const [moved] = await tx`update schedule_items set campaign_meta_id = ${steps.get("campaign") ?? null}, adset_meta_id = ${adset}, ad_meta_id = ${ads[k]}, launch_id = ${t.launch_id},
            status = 'meta_scheduled', status_reason = ${reason}, updated_at = now() where id = ${it.id} and status = ${it.status} and adset_meta_id is null returning id`;
        if (!moved) continue;
        await tx`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, evidence, actor)
          values (${it.id}, ${brandId}, ${it.status}, 'meta_scheduled', ${it.version}, ${reason}, ${tx.json(jsonSafe({ start: it.slot_start, end: it.slot_end, synced: ss.attempt }) as never)}, 'system:reconcile')`;
      }
      await tx`update schedule_batches set status = 'scheduled', updated_at = now() where id = ${t.batch_id} and status = ${t.batch_status}`;
      if (t.proposal_id) {
        await tx`update proposals set status = 'executed', executed_at = ${now}, status_reason = 'Read back by a later sync' where id = ${t.proposal_id} and status in ('approved', 'executing', 'failed', 'ambiguous')`;
        await settleReservation(tx, t.proposal_id, "committed");
      }
      const receipt = { proposal_id: t.proposal_id, test_id: t.id, batch_id: t.batch_id, campaign: steps.get("campaign") ?? null, adset, ad: ads[0], outcome: "reconciled", settled: "executed",
        detail: "Read back later: the test is live on Meta", at: now.toISOString() };
      const settled = await tx`update plan_actions set exec_status = 'executed', skip_reason = null, receipt = coalesce(receipt, '{}'::jsonb) || ${tx.json(jsonSafe(receipt) as never)}
        where brand_id = ${brandId} and kind = 'launch_test' and idempotency_key = ${t.idempotency_key} and exec_status = 'ambiguous' returning *`;
      for (const a of settled) await resolveAlert(tx, brandId, `cycle_unconfirmed:${a.id}`);
      // the same record as a launch the cutoff confirmed (D8), once by its key
      for (const a of settled.map(toAction)) await safely(tx, brandId, `cycle:${a.id}`, (sp) => recordRan(sp, brandId, a, t.proposal_id, t.id, now));
      // the launch did happen: the batch's "Meta did not accept a launch batch" alert is no longer true
      await resolveAlert(tx, brandId, `launch_failed:${t.batch_id}:${t.batch_version}`);
      await audit(tx, { brandId, actor: "system:reconcile", action: "cycle.launch_read_back", target: `test:${t.id}`, detail: { batch: t.batch_id, adset, ads } });
      followed.push(t.id);
    }
    return followed;
  });
}

/** The alert line of a launch held because it was read back live: it now counts as a running ad (replaces MONEY_STAYS). */
export const READ_BACK_LIVE = "The launch was read back live; it is now counted as a running ad.";
/** The alert line of a launch held because part of it may be on Meta and Ads Pilot cannot tell which part. */
export const CHECK_AND_REFRESH = "Ads Pilot cannot tell what part of this launch reached Meta. Check Ads Manager, pause or remove what the launch left there, then press Refresh now.";

/**
 * A launch that is not the daily cycle's and may be live on Meta (a lost switch-on answer, a sign-in that ended during the
 * switch-on, a pause-back that failed) kept its reservation held and stamped on its proposal when (X1). This settles that money
 * after every successful, complete structure sync of the account: syncStructure calls it as its last step, so the scheduled
 * refresh and the owner's "Refresh now" (the sync_structure job) settle alike, from this one place; a failed or incomplete
 * sync never reaches it. Only a sync that started after the stamp counts. From what that sync saw of the objects the launch
 * created (by their stored ids, and by the client reference of a step whose answer was lost):
 * - every step known: something of it can spend (its campaign, an ad set and an ad all ACTIVE), the money is committed and
 *   the alert says it now counts as a running ad; nothing can spend, the money is released and the alert resolved;
 * - a step whose outcome is unknown: nothing of the launch ACTIVE, released and resolved; otherwise the money stays held and
 *   the alert gains one line asking the owner to check Ads Manager and press Refresh now.
 * Database only: it never calls or writes to Meta. Each launch settles in its own transaction, apart from the sync and from
 * the daily cycle's follow-ups, so an error in one settles nothing of it and stops nothing else; each is guarded by its
 * reservation still being held.
 */
export async function settleHeldLaunches(brandId: string, adAccountId: string, now: Date): Promise<void> {
  const open = await withSystem((tx) => tx<{ proposal_id: string }[]>`
    select p.id as proposal_id from proposals p join launches l on l.id = (p.result->'may_be_live'->>'launch_id')::uuid and l.brand_id = p.brand_id
    where p.brand_id = ${brandId} and l.ad_account_meta_id = ${adAccountId} and p.status = 'failed' and p.result ? 'may_be_live'
      and exists (select 1 from budget_reservations r where r.proposal_id = p.id and r.status = 'held')
    order by p.created_at, p.id`);
  for (const o of open) {
    try {
      await withSystem((tx) => settleHeldLaunch(tx, brandId, o.proposal_id, now));
    } catch (e) {
      log.warn("settleHeldLaunches: a held launch was not settled; the next sync tries again", { brandId, proposal: o.proposal_id, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
    }
  }
}

async function settleHeldLaunch(tx: Db, brandId: string, proposalId: string, now: Date): Promise<void> {
  // from the proposal itself, never through its batch: a batch approved again points at a newer proposal
  const [o] = await tx<{ batch_id: string | null; alert_key: string | null; launch_id: string; account: string; since: Date }[]>`
    select p.result->'may_be_live'->>'batch_id' as batch_id, p.result->'may_be_live'->>'alert' as alert_key, l.id as launch_id, l.ad_account_meta_id as account,
      (p.result->'may_be_live'->>'since')::timestamptz as since
    from proposals p join launches l on l.id = (p.result->'may_be_live'->>'launch_id')::uuid and l.brand_id = p.brand_id
    where p.id = ${proposalId} and p.brand_id = ${brandId} and p.status = 'failed'
      and exists (select 1 from budget_reservations r where r.proposal_id = p.id and r.status = 'held')
    for update of p`;
  if (!o) return;
  const [ss] = await tx<{ attempt: Date }[]>`select last_attempt_at as attempt from sync_state
    where brand_id = ${brandId} and ad_account_meta_id = ${o.account} and kind = 'structure'
      and last_success_at >= last_attempt_at and last_attempt_at > ${o.since}`;
  if (!ss) return;
  const steps = await tx<{ step_key: string; meta_id: string | null; status: string; client_ref: string | null }[]>`
    select step_key, meta_id, status, client_ref from launch_steps where launch_id = ${o.launch_id}
      and (step_key in ('campaign', 'adset') or step_key like 'adset:%' or step_key like 'ad:%')`;
  const made = steps.filter((x) => x.meta_id);
  const unsure = steps.filter((x) => !x.meta_id && ["in_flight", "ambiguous"].includes(x.status));
  const seen = new Map((await tx<{ meta_id: string; status: string | null }[]>`select meta_id, status from meta_objects
    where brand_id = ${brandId} and meta_id = any(${made.map((x) => x.meta_id!)}) and last_synced_at >= ${ss.attempt}`).map((r) => [r.meta_id, r.status]));
  // the alert of the failure, by the key stamped with it (older stamps: the batch's open launch_failed alert)
  const alertKey = o.alert_key ?? (o.batch_id ? (await tx<{ dedupe_key: string }[]>`select dedupe_key from alerts where brand_id = ${brandId} and kind = 'launch_failed'
    and dedupe_key like ${`launch_failed:${o.batch_id}:%`} and status <> 'resolved' order by created_at desc limit 1`)[0]?.dedupe_key ?? null : null);
  let outcome: "committed" | "released" | "held";
  if (unsure.length) {
    // a step whose answer was lost: its object, if Meta made it, carries the step's client reference in its name
    const refs = unsure.map((x) => x.client_ref).filter((x): x is string => !!x);
    const [found] = refs.length ? await tx<{ n: number }[]>`select count(*)::int as n from meta_objects m
      where m.brand_id = ${brandId} and m.ad_account_meta_id = ${o.account} and m.last_synced_at >= ${ss.attempt} and m.status = 'ACTIVE'
        and exists (select 1 from unnest(${refs}::text[]) r(ref) where position(r.ref in coalesce(m.name, '')) > 0)` : [{ n: 0 }];
    // stricter than the name: an object renamed in Ads Manager loses the reference, so any ACTIVE ad set or ad the complete sync
    // shows under a campaign this launch itself created (by stored id) keeps the money held. Everything under such a campaign was
    // created after the launch was sent, so no time filter is needed (and no database clock is compared).
    const campaigns = made.filter((x) => x.step_key === "campaign").map((x) => x.meta_id!);
    const [under] = campaigns.length ? await tx<{ n: number }[]>`select count(*)::int as n from meta_objects m
      where m.brand_id = ${brandId} and m.ad_account_meta_id = ${o.account} and m.last_synced_at >= ${ss.attempt} and m.status = 'ACTIVE'
        and m.level in ('adset', 'ad') and m.campaign_meta_id = any(${campaigns})` : [{ n: 0 }];
    const anyOn = made.some((x) => seen.get(x.meta_id!) === "ACTIVE") || found.n > 0 || under.n > 0;
    outcome = anyOn ? "held" : "released";
  } else {
    const on = (k: (key: string) => boolean) => made.filter((x) => k(x.step_key)).map((x) => seen.get(x.meta_id!) === "ACTIVE");
    const campaign = on((k) => k === "campaign");
    const adsets = on((k) => k === "adset" || k.startsWith("adset:"));
    const ads = on((k) => k.startsWith("ad:"));
    outcome = campaign.every(Boolean) && (adsets.length === 0 || adsets.some(Boolean)) && ads.some(Boolean) ? "committed" : "released";
  }
  if (outcome === "held") {
    // something of it is on and Ads Pilot cannot tell what: the money stays counted, and the owner is asked once to check it
    if (alertKey) await tx`update alerts set body = body || ' ' || ${CHECK_AND_REFRESH} where brand_id = ${brandId} and dedupe_key = ${alertKey} and status <> 'resolved'
      and position(${CHECK_AND_REFRESH} in body) = 0`;
    return;
  }
  await settleReservation(tx, proposalId, outcome);
  if (alertKey) {
    if (outcome === "released") await resolveAlert(tx, brandId, alertKey);
    else await tx`update alerts set body = case when position(${MONEY_STAYS} in body) > 0 then replace(body, ${MONEY_STAYS}, ${READ_BACK_LIVE}) else body || ' ' || ${READ_BACK_LIVE} end
      where brand_id = ${brandId} and dedupe_key = ${alertKey} and status <> 'resolved' and position(${READ_BACK_LIVE} in body) = 0`;
  }
  await audit(tx, { brandId, actor: "system:reconcile", action: "launch.read_back_settled", target: `batch:${o.batch_id ?? "unknown"}`, proposalId,
    detail: { outcome, synced: ss.attempt, at: now.toISOString(), objects: made.map((x) => ({ step: x.step_key, id: x.meta_id, status: seen.get(x.meta_id!) ?? null })), unsure: unsure.map((x) => x.step_key) } });
}
