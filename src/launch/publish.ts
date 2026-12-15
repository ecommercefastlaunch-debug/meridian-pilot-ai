import { withSystem, type Db } from "@/lib/db";
import { activationEnabled } from "@/lib/env";
import { appNow, clockOf } from "@/lib/clock";
import { jsonSafe } from "@/lib/json";
import { formatMoney } from "@/lib/money";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { JournalUnavailable } from "@/meta/journal";
import { LaneDeferred } from "@/meta/lanes";
import { adsManagerUrl, type MetaAdapter } from "@/meta/types";
import { getObjectBuffer } from "@/media/storage";
import { audit, raiseAlert, resolveAlert } from "@/domain/audit";
import { reserveBudget, settleReservation } from "@/domain/budget";
import type { AdapterFactory } from "@/domain/executor";
import { accountContext, preflight } from "@/domain/guards";
import { buildTargeting, ensureVideo, markStep, prepareLaunch, runStep, VideoNotReadyError, type LaunchPlan, type LaunchRow } from "@/domain/launch";
import { applySnapshot } from "@/domain/objects";
import { authorize, effectivePolicy } from "@/domain/policy";
import { currentInputHash, hasValidApproval, type ProposalRow } from "@/domain/proposals";
import { localDate } from "@/domain/slots";
import { urlTagsFor } from "@/domain/url-tags";
import { activeAuthorization, cycleState } from "@/cycle/authorization";

/**
 * Launch from folder, step 5: publish one approved batch as ONE ad set with N ads.
 *
 * Everything is created PAUSED with a client reference in its name, each step's Meta id is stored as
 * soon as Meta returns it (launch_steps), and an interrupted or timed-out step is looked up on Meta
 * before anything is created again. Covers are uploaded as images and read back from the creative.
 * One bad file fails only its own ad. "Scheduled" is shown only after Meta's read-back matches the
 * approved start, end, budget and status. Staging never activates: it stops at verified paused drafts.
 */

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

export interface FolderPlan extends LaunchPlan {
  adset_mode: "shared";
  budget_basis: "daily" | "lifetime";
  lifetime_budget_minor: string | null;
  existing_adset_meta_id: string | null;
  /** one entry per row: its copy and media, the existing post it reuses, or the Instagram media it reuses; adset is the ad set key */
  ads: Array<{ item_id: string; variant_id: string | null; video_id: string | null; kind: "video" | "image" | "post" | "instagram"; cover_key: string | null; name: string;
    post_id?: string | null; reuse_creative_id?: string | null; ig_media_id?: string | null; adset: string }>;
  /** ad sets to create: "shared" uses the batch settings; an audience test has one per approved audience */
  adsets: Array<{ key: string; name: string; targeting: Record<string, unknown> | null; daily_budget_minor: string | null; lifetime_budget_minor: string | null; audience_row_id: string | null }>;
}

/**
 * `ambiguous`: the failure was a lost answer (MetaApiError class ambiguous), or pausing back a launch that was switched on
 * failed, so something may be live. `stillOn` names the objects a failed pause-back may have left on.
 */
type Outcome = { status: string; detail: string; ambiguous?: boolean; stillOn?: string[]; owner?: string; creativeRefused?: boolean;
  /** The sign-in ended during the switch-on: what may be on, named as the alert names it (no Meta text). */
  signInLost?: string[] };

/**
 * Errors Meta returned when asked to create a creative that say Meta will not accept THIS creative (class invalid or
 * policy): the daily cycle sets that version of it aside for a while (M6, C4). An account-level or access problem (sign-in,
 * permission, the account disabled or unsettled, a wait, an outage, a lost answer) never does: the launch fails or waits,
 * and the creative can be offered again.
 */
const refusedCreatives = new WeakSet<object>();
const creativeRefusal = (e: unknown): never => {
  if (e instanceof MetaApiError && (e.errorClass === "invalid" || e.errorClass === "policy")) refusedCreatives.add(e);
  throw e;
};

/**
 * Fixed sentences the daily cycle shows the owner when a failure's detail carries Meta's own words (Part 2 final M5); the
 * detail itself goes to the receipt.
 */
export const LAUNCH_CHECKS_FAILED = "The pre-launch checks did not pass, so nothing was sent to Meta. The receipt says which.";
export const LAUNCH_AD_REFUSED = "Meta did not accept the ad, so nothing was switched on. Meta's answer is in the receipt.";
export const LAUNCH_PART_REFUSED = "Not everything was created on Meta as approved, so nothing was switched on. Meta's answer is in the receipt.";
export const LAUNCH_STEP_REFUSED = "Meta refused a step of this launch, so nothing was switched on. Meta's answer is in the receipt.";
export const LAUNCH_SWITCH_REFUSED = "Meta refused a step of the switch-on, so everything was paused again. Meta's answer is in the receipt.";
/** A daily-cycle launch whose start came within 10 minutes before it reached Meta: never "choose a new start time" (the plan set it). */
export const CYCLE_MISSED_START = "Its start time was less than 10 minutes away when it was about to be sent, so nothing was sent. The next plan can offer it again.";
const owned = (o: Outcome, owner: string): Outcome => ({ ...o, owner });
/** The alert's title when a launch stopped because the journal refused a write first (M1): nothing about Meta's answer. */
export const NOT_SENT_TITLE = "A launch batch was not sent";

/** The fixed start of what the owner reads when the Meta sign-in ended during a switch-on (alert and action card). */
export const SIGN_IN_LOST_SWITCH_ON = "Meta sign-in expired or was revoked while the launch was being switched on, so it could not be paused again";

/** Said in the alert of a launch that is not the daily cycle's and may be live: its money is held until a read-back (X1). */
export const MONEY_STAYS = "The money stays counted until Ads Pilot has read the ad's state again.";

/** Why a launch that is not the daily cycle's failed when Meta's answer to switching it on was lost. */
export const LOST_SWITCH_ON = "Meta did not confirm the switch-on. It may be live: check it in Ads Manager.";

interface BatchCtx {
  batch: { id: string; brand_id: string; name: string | null; version: number; template_id: string; proposal_id: string; offer_id: string; purpose: string | null; requested_by: string | null; approved_by: string | null };
  t: { id: string; version: number; ad_account_meta_id: string; page_meta_id: string; ig_meta_id: string | null; dataset_meta_id: string | null; conversion_event: string; destination_url: string;
    objective: string; optimization_goal: string; custom_event_type: string; countries: string[]; age_min: number; age_max: number; placements: LaunchPlan["placements"]; naming_pattern: string;
    test_daily_budget_minor: bigint; lifetime_budget_minor: bigint | null; budget_basis: "daily" | "lifetime"; currency: string; timezone: string; start_at: Date; end_at: Date;
    existing_adset_meta_id: string | null; parent_campaign_meta_id: string | null; offer_id: string };
  p: ProposalRow;
  launchId: string;
  connectionId: string;
  items: Array<{ id: string; version: number; variant_id: string | null; video_id: string | null; cover_key: string | null; source_post_id: string | null; source_creative_id: string | null; source_ig_media_id: string | null;
    audience_row_id: string | null; daily_budget_minor: bigint }>;
  audiences: Array<{ id: string; version: number; name: string; targeting: Record<string, unknown>; budget_minor: bigint | null }>;
}

/**
 * Why a launch must not be switched on now, read immediately before the switch-on (after the creates): automation stopped
 * for the brand, and for a batch the daily cycle prepared, the cycle paused or no longer live, or the account's standing
 * authorization changed or ended (`authorizationId`: the one the cutoff used). Null when it may go ahead.
 */
export async function switchOnStop(brandId: string, account: string, cycle: { requestedBy: string | null; approvedBy: string | null; authorizationId?: string }): Promise<string | null> {
  return withSystem(async (tx) => {
    const [ctl] = await tx<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`;
    if (cycle.requestedBy !== "agent:cycle") return ctl?.automation_stopped ? "Automation is stopped for this brand" : null;
    if (ctl?.automation_stopped) return "Automation stopped";
    const now = await appNow(tx);
    const state = await cycleState(tx, brandId, now);
    if (!state.enabled) return "The daily cycle is paused";
    if (!state.live) return "Automation stopped";
    const auth = await activeAuthorization(tx, brandId, account, now);
    if (!auth || (cycle.authorizationId ? auth.id !== cycle.authorizationId : auth.approved_by !== cycle.approvedBy)) return "This account's standing authorization changed or ended";
    return null;
  });
}

/** opts.authorizationId: the standing authorization the daily cycle's cutoff sends this batch under (read again before the switch-on). */
export async function executeFolderBatch(batchId: string, version: number, factory: AdapterFactory = defaultFactory, opts: { authorizationId?: string } = {}): Promise<Outcome> {
  const prep = await withSystem(async (tx): Promise<{ done: Outcome } | BatchCtx> => {
    const [batch] = await tx<(BatchCtx["batch"] & { status: string; kind: string; template_version: number })[]>`select * from schedule_batches where id = ${batchId} for update`;
    if (!batch || !["folder", "reuse"].includes(batch.kind)) return { done: { status: "stale", detail: "Batch not found" } };
    const now = await appNow(tx); // one clock for the whole validation
    if (batch.version !== version) return { done: { status: "stale", detail: `Batch changed (v${batch.version}); this job was for v${version}` } };
    if (!["approved", "scheduling"].includes(batch.status)) return { done: { status: "stale", detail: `Batch is ${batch.status}` } };
    const [t] = await tx<BatchCtx["t"][]>`select * from launch_templates where id = ${batch.template_id}`;
    const items = await tx<BatchCtx["items"]>`select id, version, variant_id, video_id, cover_key, source_post_id, source_creative_id, source_ig_media_id, audience_row_id, daily_budget_minor
      from schedule_items where batch_id = ${batchId} and status = 'queued' order by created_at`;
    const audiences = await tx<BatchCtx["audiences"]>`select id, version, name, targeting, budget_minor from launch_audiences where batch_id = ${batchId} and included and status <> 'removed' order by created_at`;
    const block = async (reason: string): Promise<{ done: Outcome }> => {
      // nothing was sent: the rows go back to ready with the reason, and the batch asks for approval again
      for (const it of items) await itemTo(tx, it.id, batch.brand_id, "review_pending", `Not sent: ${reason}. Approve again when this is fixed.`);
      await tx`update schedule_batches set status = 'awaiting_approval', proposal_id = null, version = version + 1, updated_at = now() where id = ${batchId}`;
      await tx`update proposals set status = 'cancelled', status_reason = ${reason.slice(0, 500)} where id = ${batch.proposal_id} and status in ('approved','pending')`;
      await tx`update budget_reservations set status = 'released', settled_at = ${now} where proposal_id = ${batch.proposal_id} and status = 'held'`;
      await raiseAlert(tx, { brandId: batch.brand_id, severity: "warning", kind: "launch_blocked", title: "A launch batch was not sent to Meta", body: reason, dedupeKey: `launch_blocked:${batchId}:${version}`, link: `/b/${batch.brand_id}/creatives/launch/${batchId}` });
      return { done: { status: "held", detail: reason } };
    };
    if (!t || t.version !== batch.template_version) return block("The batch settings changed after approval; approve again");
    const [p] = await tx<ProposalRow[]>`select * from proposals where id = ${batch.proposal_id}`;
    if (!p || !["approved", "executing"].includes(p.status)) return block("No approval for this batch version");
    if (Number(p.params.batch_version) !== version) return block("The approval was for an earlier version of this batch");
    const approvedItems = (p.params.items as Array<{ id: string; version: number; variant: string; cover: string | null }>) ?? [];
    for (const it of items) {
      const a = approvedItems.find((x) => x.id === it.id);
      if (!a || a.version !== it.version || a.variant !== it.variant_id || a.cover !== it.cover_key) return block("A row changed after approval; approve again");
    }
    if (!items.length) return block("No approved rows are left in this batch");
    const approvedAud = (p.params.audiences as Array<{ id: string; version: number }> | undefined) ?? [];
    for (const it of items.filter((x) => x.audience_row_id)) {
      const a = audiences.find((x) => x.id === it.audience_row_id);
      const ok = approvedAud.find((x) => x.id === it.audience_row_id);
      if (!a || !ok || ok.version !== a.version) return block("An audience changed after approval; approve again");
    }
    const current = await currentInputHash(tx, p, t.ad_account_meta_id);
    if (current.hash !== p.input_hash) return block("The brand's policy changed since approval; approvals do not carry over");
    // an Autopilot discovery test is covered by the owner's Autopilot policy, checked again now; anything else needs a person's approval
    const autopilotCovered = batch.purpose === "discovery" && p.proposed_by === "agent:autopilot"
      && authorize(await effectivePolicy(tx, batch.brand_id, t.ad_account_meta_id, null, now), "launch_test", { kind: "agent", id: "autopilot" }, false).decision === "execute";
    if (!autopilotCovered && !(await hasValidApproval(tx, p, now))) return block(batch.purpose === "discovery" ? "Autopilot no longer covers this test (paused, stopped or the policy changed)" : "The approval expired before the batch was sent");
    const ctx = await accountContext(tx, batch.brand_id, t.ad_account_meta_id);
    if (!ctx) return block("The ad account is no longer mapped to this brand");
    if (ctx.currency !== t.currency) return block("The account currency changed since approval");
    const policy = await effectivePolicy(tx, batch.brand_id, t.ad_account_meta_id, null, now);
    const reasons = await preflight(tx, { ctx, action: "schedule_delivery", actor: { kind: "agent", id: "scheduler" }, policy, target: null, now });
    if (reasons.length) return block(reasons.join("; "));

    // never activate late: a start that passed while the Mac was offline asks for a new time
    if (t.start_at.getTime() - now.getTime() < 10 * 60_000 && p.status === "approved") {
      // a daily-cycle launch's start is the reviewed one (never chosen again here): the next plan offers the creative again
      const reason = batch.requested_by === "agent:cycle" ? CYCLE_MISSED_START
        : `The start time (${t.start_at.toISOString()}) passed before the ads reached Meta, for example while the Mac was asleep. Nothing was sent. Choose a new start time and approve again.`;
      for (const it of items) await itemTo(tx, it.id, batch.brand_id, "review_pending", reason);
      await tx`update proposals set status = 'cancelled', status_reason = 'Missed start' where id = ${p.id}`;
      await tx`update schedule_batches set status = 'awaiting_approval', proposal_id = null, version = version + 1, updated_at = now() where id = ${batchId}`;
      await raiseAlert(tx, { brandId: batch.brand_id, severity: "warning", kind: "launch_missed", title: "Launch missed its start time", body: reason, dedupeKey: `launch_missed:${batchId}:${version}`, link: `/b/${batch.brand_id}/creatives/launch/${batchId}` });
      return { done: { status: "missed", detail: reason } };
    }
    // a held reservation means an earlier attempt already created objects on Meta and kept the money counted (C1)
    const [held] = p.status === "approved" ? await tx`select 1 from budget_reservations where proposal_id = ${p.id} and status = 'held'` : [];
    if (p.status === "approved" && !t.existing_adset_meta_id && !held) {
      const days = Math.ceil((t.end_at.getTime() - t.start_at.getTime()) / 86_400_000);
      const r = await reserveBudget(tx, {
        tenantId: ctx.tenantId, brandId: batch.brand_id, proposalId: p.id, adAccountId: t.ad_account_meta_id, budgetOwnerMetaId: null, currency: t.currency,
        dailyDeltaMinor: t.budget_basis === "lifetime" ? (t.lifetime_budget_minor! + BigInt(days) - 1n) / BigInt(days) : newDailyMinor(t, items),
        accountDate: localDate(t.timezone, t.start_at), policy, isExperiment: true, window: { start: t.start_at, end: t.end_at },
      }, now);
      if (!r.ok) return block(`Budget limits: ${r.reason}`);
    }
    await tx`update proposals set status = 'executing' where id = ${p.id}`;
    await tx`update schedule_batches set status = 'scheduling', updated_at = now() where id = ${batchId}`;
    const launchId = await ensureLaunchRow(tx, batch, t, items, audiences, p.id);
    return { batch, t, p, launchId, connectionId: ctx.connectionId, items, audiences };
  });
  if ("done" in prep) return prep.done;
  const { batch, t, p, launchId, items } = prep;
  let switchingOn = false; // the creates are done and the launch has started switching things on
  let created: SharedResult | undefined; // what createSharedLaunch made, for a pause-back after a failed switch-on
  let adapter: MetaAdapter | undefined;

  try {
    // one cheap read first: an expired sign-in must show as such, not as a failed pre-launch check
    adapter = await factory(prep.connectionId, "write");
    await adapter.getAccount(t.ad_account_meta_id);
    const checked = await prepareLaunch(launchId, factory);
    if (checked.status !== "ready") {
      const why = checked.missing ?? checked.checks.filter((c) => !c.ok).map((c) => c.detail).join("; ");
      return owned(await failBatch(batch, p, items, `Pre-launch checks failed: ${why}`, false), LAUNCH_CHECKS_FAILED);
    }
    const res = await createSharedLaunch(launchId, adapter);
    created = res;
    const okAds = Object.entries(res.ads).filter(([, r]) => r.ok);
    const creativeRefused = Object.values(res.ads).some((r) => r.creativeRefused) ? { creativeRefused: true } : {};
    if (!okAds.length) return { ...owned(await failBatch(batch, p, items, `Meta accepted none of the ads: ${Object.values(res.ads).map((r) => r.error).filter(Boolean).join("; ") || res.problems.join("; ")}`, false, res, adapter), LAUNCH_AD_REFUSED), ...creativeRefused };

    let activated = false;
    const problems = [...res.problems];
    // part of the batch was not created, or the paused read-back (budget, start, end, status, targeting) did not match what was
    // approved: nothing is switched on, and the batch fails saying which, never reported as scheduled (the drafts stay paused)
    if (activationEnabled() && problems.length) {
      const out = await failBatch(batch, p, items, `${notSwitchedOn(problems, res)} Nothing was switched on.`, false, res, adapter);
      // Meta's own words (a refused ad or ad set) go to the receipt; a read-back difference is our own sentence and is shown
      const metaWords = problems.some((x) => x.startsWith(NOT_CREATED)) || Object.values(res.ads).some((r) => !r.ok && r.error);
      return { ...(metaWords ? owned(out, LAUNCH_PART_REFUSED) : out), ...creativeRefused };
    }
    if (activationEnabled() && problems.length === 0) {
      // a stop pressed while the launch was being created wins: everything stays paused and the batch fails saying why (I2)
      const stop = await switchOnStop(batch.brand_id, t.ad_account_meta_id, { requestedBy: batch.requested_by, approvedBy: batch.approved_by, authorizationId: opts.authorizationId });
      if (stop) return await failBatch(batch, p, items, `${stop}: the launch was created paused on Meta and was not switched on, so nothing can spend.`, false, res, adapter);
      switchingOn = true;
      // ads first, then the ad set and campaign we created. Meta holds delivery until the start time.
      for (const [, r] of okAds) await adapter.setStatus("ad", r.adId!, "ACTIVE");
      if (!t.existing_adset_meta_id) for (const id of Object.values(res.adsets)) await adapter.setStatus("adset", id, "ACTIVE");
      if (res.createdCampaign) await adapter.setStatus("campaign", res.campaignId, "ACTIVE");
      for (const id of Object.values(res.adsets)) {
        const adset = await adapter.getObject("adset", id);
        if (!t.existing_adset_meta_id) {
          if (adset.status !== "ACTIVE") problems.push(`ad set ${id} is not active on Meta`);
          if (adset.startTime?.getTime() !== t.start_at.getTime()) problems.push(`the start time of ad set ${id} on Meta differs from the approved one`);
          if (adset.endTime?.getTime() !== t.end_at.getTime()) problems.push(`the end time of ad set ${id} on Meta differs from the approved one`);
        }
        await withSystem((tx) => applySnapshot(tx, batch.brand_id, adset, { kind: "own_write", proposalId: p.id }));
      }
      for (const [, r] of okAds) {
        const snap = await adapter.getObject("ad", r.adId!);
        if (snap.status !== "ACTIVE") problems.push(`ad ${r.adId} is ${snap.status}`);
        await withSystem((tx) => applySnapshot(tx, batch.brand_id, snap, { kind: "own_write", proposalId: p.id }));
      }
      if (problems.length) {
        // read-back mismatch: switch everything we turned on back off (ads, ad sets, the campaign), keep the drafts for correction
        const stillOn = await pauseBack(adapter, res, t.existing_adset_meta_id, batch.brand_id, p.id);
        const said = `Read-back after switching on did not match: ${problems.join(", ")}.`;
        return await pausedBackFail(batch, p, items, said, stillOn, launchId);
      }
      // the campaign is stored as our own write, so the next structure sync does not take it for an outside edit (I-1). It is
      // read only after the read-backs that decide the outcome (M-1): a failed read-back stores nothing and changes nothing
      if (res.createdCampaign) await storeOwn(adapter, batch.brand_id, p.id, "campaign", res.campaignId);
      activated = true;
    }
    return await withSystem(async (tx) => {
      const failed = items.filter((it) => !res.ads[it.id]?.ok);
      for (const it of items) {
        const r = res.ads[it.id];
        const adsetId = r?.adsetId ?? res.adsetId;
        const resultJson = { campaign: res.campaignId, adset: adsetId, ad: r?.adId ?? null, creative: r?.creativeId ?? null, cover_hash: r?.coverHash ?? null, post: r?.postId ?? null, ads_manager: r?.adId ? adsManagerUrl(t.ad_account_meta_id, "ad", r.adId) : null, error: r?.error ?? null };
        await tx`update schedule_items set campaign_meta_id = ${res.campaignId}, adset_meta_id = ${adsetId}, ad_meta_id = ${r?.adId ?? null}, launch_id = ${launchId},
            result = coalesce(result, '{}'::jsonb) || ${tx.json(jsonSafe(resultJson) as never)} where id = ${it.id}`;
        if (!r?.ok) await itemTo(tx, it.id, batch.brand_id, "failed", `Meta did not accept this ad: ${r?.error ?? "not created"}. The other ads are not affected; fix this one and launch it again.`);
        else if (activated) await itemTo(tx, it.id, batch.brand_id, "meta_scheduled", `Scheduled on Meta (read back): runs ${fmtLocal(t.start_at, t.timezone)} to ${fmtLocal(t.end_at, t.timezone)} account time, after Meta's ad review.`, { start: t.start_at, end: t.end_at });
        else await itemTo(tx, it.id, batch.brand_id, "paused_draft_verified", "Created paused on Meta and read back. Activation is disabled in this environment (staging), so nothing can spend.");
      }
      await settleReservation(tx, p.id, activated ? "committed" : "released");
      await tx`update proposals set status = 'executed', executed_at = ${await clockOf(tx)}, result = ${tx.json(jsonSafe({ campaign: res.campaignId, adset: res.adsetId, ads: okAds.length, failed: failed.length, activated }) as never)} where id = ${p.id}`;
      const status = failed.length ? "partially_failed" : "scheduled";
      await tx`update schedule_batches set status = ${status}, updated_at = now() where id = ${batch.id}`;
      await resolveAlert(tx, batch.brand_id, `launch_blocked:${batch.id}:${version}`);
      if (failed.length) await raiseAlert(tx, { brandId: batch.brand_id, severity: "warning", kind: "launch_partial", title: `${failed.length} of ${items.length} ads were not accepted by Meta`, body: failed.map((f) => res.ads[f.id]?.error ?? "not created").join("; "), dedupeKey: `launch_partial:${batch.id}`, link: `/b/${batch.brand_id}/creatives/launch/${batch.id}` });
      await audit(tx, { brandId: batch.brand_id, actor: "system:launch", action: activated ? "launch.batch_scheduled" : "launch.batch_paused_verified", target: res.adsetId, proposalId: p.id, detail: { adsets: Object.values(res.adsets), ads: okAds.length, failed: failed.length, start: t.start_at, end: t.end_at } });
      const sets = Object.values(res.adsets);
      return { status, detail: `${okAds.length} ads ${activated ? "scheduled" : "created paused"} in ${sets.length > 1 ? `${sets.length} ad sets` : `ad set ${res.adsetId}`}${failed.length ? `; ${failed.length} failed` : ""}` };
    });
  } catch (err) {
    if (err instanceof LaneDeferred || err instanceof VideoNotReadyError || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient"))) {
      // try again later: completed steps are reused. With nothing on Meta yet the reservation is taken again on the
      // next run; once anything was created (it may even be active) the reservation is kept, so that money stays counted.
      await withSystem(async (tx) => {
        const made = await launchFootprint(tx, launchId);
        if (!made.ids.length && !made.unsure.length) {
          await settleReservation(tx, p.id, "released");
          await tx`delete from budget_reservations where proposal_id = ${p.id} and status = 'released'`;
        }
        await tx`update proposals set status = 'approved' where id = ${p.id}`;
        await tx`update schedule_batches set status = 'approved' where id = ${batch.id}`;
      });
      throw err;
    }
    if (err instanceof MetaApiError && err.errorClass === "auth") {
      await withSystem(async (tx) => {
        await tx`update meta_connections set status = 'expired', status_detail = ${err.message.slice(0, 300)} where id = ${prep.connectionId}`;
        await raiseAlert(tx, { brandId: batch.brand_id, severity: "critical", kind: "reconnect", title: "Meta access expired or was revoked", body: "Writes are blocked until you reconnect in Connections.", dedupeKey: "reconnect", suggestedAction: "Open Connections and reconnect." });
      });
      if (switchingOn && created) {
        // the sign-in ended during the switch-on calls: part of the launch may already be on and nothing can be paused without
        // a token, so this is treated like a lost answer (C1): the money stays counted, everything it may have switched on is
        // named, and a daily-cycle batch gets the ambiguous outcome, so its test becomes unknown and is followed
        const mayBeOn = switchedObjects(created, t.existing_adset_meta_id);
        const message = `${SIGN_IN_LOST_SWITCH_ON}: ${mayBeOn.join(", ")} may be on. Reconnect Meta in Connections and check Ads Manager now.`;
        const followed = batch.requested_by === "agent:cycle";
        return { ...(await failBatch(batch, p, items, message, false, undefined, undefined, { launchId, followed }, mayBeOn)), signInLost: mayBeOn };
      }
      return failBatch(batch, p, items, "Meta sign-in expired or was revoked, so nothing was sent. Reconnect Meta in Connections.", false);
    }
    if (err instanceof JournalUnavailable) {
      // the journal refused the write first, so that write never left (M1): the owner reads the fixed sentence, never Meta's
      // refusal. A switch-on already part-way is paused back as for any failed switch-on.
      if (switchingOn && created && adapter) {
        const stillOn = await pauseBack(adapter, created, t.existing_adset_meta_id, batch.brand_id, p.id);
        return owned(await pausedBackFail(batch, p, items, err.message, stillOn, launchId, NOT_SENT_TITLE), err.message);
      }
      return owned(await failBatch(batch, p, items, err.message, true, created, adapter, undefined, [], NOT_SENT_TITLE), err.message);
    }
    const ambiguous = err instanceof MetaApiError && err.errorClass === "ambiguous";
    if (switchingOn && !ambiguous && created && adapter) {
      // Meta refused a step of the switch-on (or its read-back): what was already switched on is paused again, and only
      // what Meta confirms paused is reported so
      const stillOn = await pauseBack(adapter, created, t.existing_adset_meta_id, batch.brand_id, p.id);
      const out = await pausedBackFail(batch, p, items, `Switching on failed: ${(err as Error).message.slice(0, 300)}.`, stillOn, launchId);
      return stillOn.length ? out : owned(out, LAUNCH_SWITCH_REFUSED);
    }
    // a lost answer keeps the money counted until a later read-back settles it (followUnknownLaunches): any lost answer of a
    // launch made by the daily cycle (its test is followed by reconcileTests too), and a lost switch-on of any other launch,
    // which may have left an ad live (X1). A lost answer while creating paused objects of another launch cannot spend: released.
    const followed = ambiguous && batch.requested_by === "agent:cycle";
    const message = ambiguous && !followed && switchingOn
      ? LOST_SWITCH_ON
      : `${(err as Error).message}${ambiguous ? ". The outcome of the last step is unknown: check Ads Manager before launching again." : ""}`;
    const live = followed || (ambiguous && switchingOn) ? { launchId, followed } : undefined;
    const out = await failBatch(batch, p, items, message, !ambiguous, undefined, undefined, live);
    return err instanceof MetaApiError && !ambiguous ? owned(out, LAUNCH_STEP_REFUSED) : out;
  }
}

/**
 * What a launch already put on Meta: the campaign, ad sets and ads it created (ids), and the ones whose create call
 * may have reached Meta without an answer (unsure, by step). Images, videos and creatives are left out: they cannot spend.
 */
export async function launchFootprint(tx: Db, launchId: string | null): Promise<{ ids: string[]; unsure: string[] }> {
  if (!launchId) return { ids: [], unsure: [] };
  const steps = await tx<{ step_key: string; status: string; meta_id: string | null }[]>`
    select step_key, status, meta_id from launch_steps
    where launch_id = ${launchId} and (step_key in ('campaign', 'adset') or step_key like 'adset:%' or step_key like 'ad:%') order by step_key`;
  return {
    ids: steps.filter((x) => x.meta_id).map((x) => x.meta_id!),
    unsure: steps.filter((x) => !x.meta_id && ["in_flight", "ambiguous"].includes(x.status)).map((x) => x.step_key),
  };
}

const fmtLocal = (d: Date, tz: string) => d.toLocaleString("en-PH", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

async function itemTo(tx: Db, itemId: string, brandId: string, to: string, reason: string, evidence: Record<string, unknown> = {}) {
  const [it] = await tx<{ status: string; version: number }[]>`update schedule_items set status = ${to}, status_reason = ${reason}, updated_at = now() where id = ${itemId}
    returning (select status from schedule_items where id = ${itemId}) as status, version`;
  await tx`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, evidence, actor) values (${itemId}, ${brandId}, ${it?.status ?? null}, ${to}, ${it?.version ?? 1}, ${reason.slice(0, 600)}, ${tx.json(jsonSafe(evidence) as never)}, 'system:launch')`;
}

/**
 * Pauses back what a switch-on turned on: every ad, the ad sets it created and the campaign it created. Returns the ids
 * whose pause call failed (they may still be on). Joining an existing ad set never changes that ad set.
 */
async function pauseBack(adapter: MetaAdapter, res: SharedResult, existingAdset: string | null, brandId: string, proposalId: string): Promise<string[]> {
  const failed: string[] = [];
  const tried = switchable(res, existingAdset);
  for (const o of tried) {
    try {
      await adapter.setStatus(o.level, o.id, "PAUSED");
    } catch {
      failed.push(label(o));
    }
  }
  // every object it tried to pause is read back and stored as our own write (I-1), only after every pause was sent (M-1): a
  // read never uses the call a pause needed. One whose pause failed is stored as Meta reads it (still ACTIVE), so the next
  // sync does not take it for an outside edit (m-1); a failed read stores nothing
  for (const o of tried) await storeOwn(adapter, brandId, proposalId, o.level, o.id);
  return failed;
}

/**
 * Reads an object back after a status write of ours and stores it as our own write, as the scheduler does. A read-back
 * that fails stores nothing: the launch's outcome and its money handling never depend on it.
 */
async function storeOwn(adapter: MetaAdapter, brandId: string, proposalId: string, level: "ad" | "adset" | "campaign", id: string): Promise<void> {
  try {
    const snap = await adapter.getObject(level, id);
    await withSystem((tx) => applySnapshot(tx, brandId, snap, { kind: "own_write", proposalId }));
  } catch {
    // nothing stored; the next structure sync reads the object as before
  }
}

/** What a switch-on turns on, in order: every created ad, the ad sets it created and the campaign it created. */
function switchable(res: SharedResult, existingAdset: string | null): Array<{ level: "ad" | "adset" | "campaign"; id: string }> {
  const out: Array<{ level: "ad" | "adset" | "campaign"; id: string }> = [];
  for (const r of Object.values(res.ads)) if (r.ok && r.adId) out.push({ level: "ad", id: r.adId });
  if (!existingAdset) for (const id of Object.values(res.adsets)) out.push({ level: "adset", id });
  if (res.createdCampaign) out.push({ level: "campaign", id: res.campaignId });
  return out;
}
const label = (o: { level: "ad" | "adset" | "campaign"; id: string }) => `${o.level === "adset" ? "ad set" : o.level} ${o.id}`;
/** Everything a switch-on may have turned on, named as a failed pause-back names it. */
const switchedObjects = (res: SharedResult, existingAdset: string | null) => switchable(res, existingAdset).map(label);

/**
 * Fails a batch after a pause-back. Everything paused again: said so, and the money is released. A pause that failed: the
 * objects that may still be on are named, the money stays counted, the alert is critical, and a batch the daily cycle sent
 * returns the ambiguous outcome so its test becomes unknown and is followed.
 */
async function pausedBackFail(batch: BatchCtx["batch"], p: ProposalRow, items: BatchCtx["items"], said: string, stillOn: string[], launchId: string, title?: string): Promise<Outcome> {
  if (!stillOn.length) return failBatch(batch, p, items, `${said} Everything was paused again.`, false, undefined, undefined, undefined, [], title);
  const message = `${said} Pausing it again failed for ${stillOn.join(", ")}, which may still be on: check Ads Manager now.`;
  const followed = batch.requested_by === "agent:cycle";
  const out = await failBatch(batch, p, items, message, false, undefined, undefined, { launchId, followed }, stillOn, title);
  return { ...out, stillOn };
}

/**
 * With `live` the launch may be live on Meta: the last write's answer was lost (it may have applied), the sign-in ended during
 * the switch-on, or a pause-back failed. Once the launch created anything that can spend, its reservation stays held, so
 * that money stays counted by every limit until a later read-back settles it (followUnknownLaunches: live, committed;
 * nothing able to spend, released; and reconcileTests for the daily cycle's test). A launch the daily cycle sent
 * (`live.followed`) returns the ambiguous outcome, so its test becomes unknown and is followed. For any other launch the
 * time it may have gone live is stamped on its proposal (the application clock, after its last write), and its alert says
 * the money stays counted until the ad's state is read again (X1).
 */
async function failBatch(batch: BatchCtx["batch"], p: ProposalRow, items: BatchCtx["items"], message: string, pauseBack: boolean, res?: SharedResult, adapter?: MetaAdapter,
  live?: { launchId: string; followed: boolean }, stillOn: string[] = [], title = "Meta did not accept a launch batch"): Promise<Outcome> {
  // a failed pause-back (stillOn) keeps the money counted and is raised as critical
  let pausedBack = !stillOn.length;
  if (pauseBack && res && adapter) {
    for (const r of Object.values(res.ads)) if (r.adId) await adapter.setStatus("ad", r.adId, "PAUSED").catch(() => (pausedBack = false));
  }
  await withSystem(async (tx) => {
    const mayBeLive = !!live && (await launchFootprint(tx, live.launchId)).ids.length > 0;
    if (!mayBeLive) await settleReservation(tx, p.id, pausedBack ? "released" : "committed");
    const held = mayBeLive && !live.followed;
    const since = held ? { may_be_live: { since: (await appNow(tx)).toISOString(), launch_id: live.launchId, batch_id: batch.id, alert: `launch_failed:${batch.id}:${batch.version}` } } : {};
    await tx`update proposals set status = 'failed', status_reason = ${message.slice(0, 500)}, result = coalesce(result, '{}'::jsonb) || ${tx.json(since as never)} where id = ${p.id}`;
    for (const it of items) await itemTo(tx, it.id, batch.brand_id, "failed", `${message} The draft is kept; correct it and approve again.`);
    await tx`update schedule_batches set status = 'failed', updated_at = now() where id = ${batch.id}`;
    await raiseAlert(tx, { brandId: batch.brand_id, severity: pausedBack ? "warning" : "critical", kind: "launch_failed", title, body: held ? `${message} ${MONEY_STAYS}` : message,
      dedupeKey: `launch_failed:${batch.id}:${batch.version}`, link: `/b/${batch.brand_id}/creatives/launch/${batch.id}` });
  });
  return live?.followed ? { status: "failed", detail: message, ambiguous: true } : { status: "failed", detail: message };
}

const NOT_CREATED = "an ad set was not created";

/**
 * Why a batch is not switched on, in true words: what Meta did not create (with each refused ad's own error) is named apart
 * from what was created but read back differently, the first real problem first.
 */
function notSwitchedOn(problems: string[], res: SharedResult): string {
  const created = problems.filter((x) => x.startsWith(NOT_CREATED));
  const readBack = problems.filter((x) => !x.startsWith(NOT_CREATED));
  const adErrors = Object.values(res.ads).filter((r) => !r.ok && r.error).map((r) => r.error!);
  const parts: string[] = [];
  if (created.length) parts.push(`Not everything was created on Meta: ${created.join(", ")}`);
  if (adErrors.length) parts.push(`Meta did not accept ${adErrors.length} ad(s): ${adErrors.join("; ")}`);
  if (readBack.length) parts.push(`Read-back before switching on did not match: ${readBack.join(", ")}`);
  return parts.map((x) => (/[.!?]$/.test(x) ? x : `${x}.`)).join(" ");
}

/** New daily spend this batch adds: one budget per new ad set (rows in the same ad set share it). */
export function newDailyMinor(t: { test_daily_budget_minor: bigint; existing_adset_meta_id: string | null }, items: Array<{ audience_row_id: string | null; daily_budget_minor: bigint }>): bigint {
  if (t.existing_adset_meta_id) return 0n;
  const per = new Map<string, bigint>();
  for (const it of items) per.set(it.audience_row_id ?? "shared", it.audience_row_id ? BigInt(it.daily_budget_minor) : t.test_daily_budget_minor);
  return [...per.values()].reduce((a, b) => a + b, 0n);
}

async function ensureLaunchRow(tx: Db, batch: BatchCtx["batch"], t: BatchCtx["t"], items: BatchCtx["items"], audiences: BatchCtx["audiences"], proposalId: string): Promise<string> {
  const [offer] = await tx<{ name: string; special_ad_category: string }[]>`select name, special_ad_category from offers where id = ${t.offer_id}`;
  const media = await tx<{ id: string; media_kind: "video" | "image"; original_filename: string }[]>`select id, media_kind, original_filename from videos where id = any(${items.map((i) => i.video_id).filter((x): x is string => !!x)})`;
  const date = localDate(t.timezone, t.start_at);
  const name = t.naming_pattern.replace("{offer}", offer.name).replace("{batch}", batch.name ?? "batch").replace("{hook}", batch.name ?? "batch").replace("{date}", date).slice(0, 180);
  const sac = offer.special_ad_category;
  const plan: FolderPlan = {
    objective: t.objective, optimization_goal: t.optimization_goal, custom_event_type: t.custom_event_type, countries: t.countries, age_min: t.age_min, age_max: t.age_max,
    placements: t.placements, special_ad_categories: sac === "NONE" || sac === "REVIEW_REQUIRED" ? [] : [sac], start_time: t.start_at.toISOString(), end_time: t.end_at.toISOString(),
    campaign_name: name, adset_name_prefix: name.slice(0, 80), url_tags: (await urlTagsFor(tx, batch.brand_id, t.destination_url)).tags,
    hypothesis: `Launch from folder: ${batch.name}`, adset_mode: "shared", budget_basis: t.budget_basis, lifetime_budget_minor: t.lifetime_budget_minor?.toString() ?? null,
    existing_adset_meta_id: t.existing_adset_meta_id,
    ads: items.map((i) => {
      const aud = audiences.find((a) => a.id === i.audience_row_id);
      if (i.source_ig_media_id) {
        return { item_id: i.id, variant_id: null, video_id: null, kind: "instagram" as const, cover_key: null, ig_media_id: i.source_ig_media_id,
          adset: i.audience_row_id ?? "shared", name: `${name.slice(0, 80)} · ${aud ? aud.name.slice(0, 40) : "Instagram post"}` };
      }
      if (i.source_post_id) {
        return { item_id: i.id, variant_id: null, video_id: null, kind: "post" as const, cover_key: null, post_id: i.source_post_id, reuse_creative_id: i.source_creative_id,
          adset: i.audience_row_id ?? "shared", name: `${name.slice(0, 80)} · ${aud ? aud.name.slice(0, 40) : "existing post"}` };
      }
      const m = media.find((x) => x.id === i.video_id)!;
      return { item_id: i.id, variant_id: i.variant_id, video_id: i.video_id, kind: m.media_kind, cover_key: i.cover_key, adset: i.audience_row_id ?? "shared", name: `${name.slice(0, 80)} · ${m.original_filename.replace(/\.[a-z0-9]+$/i, "").slice(0, 60)}` };
    }),
    adsets: [...new Set(items.map((i) => i.audience_row_id ?? "shared"))].map((key) => {
      const aud = audiences.find((a) => a.id === key);
      const n = items.filter((i) => (i.audience_row_id ?? "shared") === key).length;
      return aud
        ? { key, name: `${name.slice(0, 70)} · ${aud.name.slice(0, 60)}`, targeting: aud.targeting, daily_budget_minor: (aud.budget_minor ?? t.test_daily_budget_minor).toString(), lifetime_budget_minor: null, audience_row_id: aud.id }
        : { key, name: `${name.slice(0, 80)} · ${n} ads`, targeting: null, daily_budget_minor: t.budget_basis === "lifetime" ? null : t.test_daily_budget_minor.toString(), lifetime_budget_minor: t.lifetime_budget_minor?.toString() ?? null, audience_row_id: null };
    }),
  };
  const [l] = await tx<{ id: string }[]>`insert into launches (brand_id, offer_id, ad_account_meta_id, page_meta_id, ig_meta_id, dataset_meta_id, conversion_event, destination_url,
      daily_budget_minor, currency, plan, variant_ids, status, idempotency_key, proposal_id, created_by, parent_campaign_meta_id)
    values (${batch.brand_id}, ${t.offer_id}, ${t.ad_account_meta_id}, ${t.page_meta_id}, ${t.ig_meta_id}, ${t.dataset_meta_id}, ${t.conversion_event}, ${t.destination_url},
      ${t.test_daily_budget_minor}, ${t.currency}, ${tx.json(jsonSafe(plan) as never)}, ${items.map((i) => i.variant_id).filter((x): x is string => !!x)}, 'draft', ${`folder:${batch.id}:v${batch.version}`}, ${proposalId}, 'system:launch', ${t.parent_campaign_meta_id})
    on conflict (idempotency_key) do update set updated_at = now() returning id`;
  await tx`update schedule_batches set launch_id = ${l.id} where id = ${batch.id}`;
  return l.id;
}

// ---------------------------------------------------------------------------- Meta writes

export interface SharedResult {
  campaignId: string;
  createdCampaign: boolean;
  /** the first (or only) ad set */
  adsetId: string;
  /** ad set key ("shared" or an audience row id) -> Meta id */
  adsets: Record<string, string>;
  /** keyed by schedule item id */
  ads: Record<string, { ok: boolean; adId?: string; creativeId?: string; coverHash?: string | null; postId?: string | null; adsetId?: string; error?: string; creativeRefused?: boolean }>;
  problems: string[];
}

/** Image bytes are content-addressed on Meta, so an upload is safe to repeat; the hash is still stored per step. */
async function ensureImage(l: LaunchRow, adapter: MetaAdapter, key: string, storageKey: string, name: string): Promise<string> {
  const [s] = await withSystem((tx) => tx<{ status: string; meta_id: string | null }[]>`select status, meta_id from launch_steps where launch_id = ${l.id} and step_key = ${key}`);
  if (s?.status === "done" && s.meta_id) return s.meta_id;
  await withSystem((tx) => tx`insert into launch_steps (launch_id, brand_id, step_key, client_ref, status) values (${l.id}, ${l.brand_id}, ${key}, ${key.slice(0, 40)}, 'in_flight') on conflict (launch_id, step_key) do update set status = 'in_flight', attempts = launch_steps.attempts + 1`);
  const bytes = await getObjectBuffer(storageKey);
  const r = await adapter.uploadImage(l.ad_account_meta_id!, { bytes, name });
  await markStep(l.id, key, "done", r.hash);
  return r.hash;
}

/** Audiences an approved test needs that do not exist yet: created once (client reference), then waited on until Meta says they are ready. */
async function ensureRequiredAudiences(l: LaunchRow, adapter: MetaAdapter, audienceRowId: string): Promise<string[]> {
  const [row] = await withSystem((tx) => tx<{ requires: Array<{ kind: "lookalike" | "website"; name: string; origin_audience_id?: string; ratio?: number; pixel_id?: string; retention_days?: number; event?: string | null }> }[]>`
    select requires from launch_audiences where id = ${audienceRowId}`);
  const ids: string[] = [];
  for (const [i, r] of (row?.requires ?? []).entries()) {
    const ref = `aud-${l.id.slice(0, 8)}-${audienceRowId.slice(0, 8)}-${i}`;
    const [existing] = await withSystem((tx) => tx<{ meta_id: string | null; status: string }[]>`select meta_id, status from created_audiences where client_ref = ${ref}`);
    let metaId = existing?.meta_id ?? null;
    if (!metaId) {
      // an earlier attempt may have created it before timing out: look it up before creating
      if (existing) metaId = await adapter.findAudienceByClientRef(l.ad_account_meta_id!, ref);
      if (!existing) await withSystem((tx) => tx`insert into created_audiences (brand_id, ad_account_meta_id, client_ref, kind, spec, proposal_id) values (${l.brand_id}, ${l.ad_account_meta_id}, ${ref}, ${r.kind}, ${tx.json(r as never)}, ${(l as LaunchRow & { proposal_id?: string | null }).proposal_id ?? null}) on conflict (client_ref) do nothing`);
      if (!metaId) {
        try {
          metaId = r.kind === "lookalike"
            ? (await adapter.createLookalike(l.ad_account_meta_id!, { name: r.name, originAudienceId: r.origin_audience_id!, ratio: r.ratio!, clientRef: ref })).id
            : (await adapter.createWebsiteAudience(l.ad_account_meta_id!, { name: r.name, pixelId: r.pixel_id!, retentionDays: r.retention_days!, event: r.event ?? null, clientRef: ref })).id;
        } catch (err) {
          if (err instanceof MetaApiError && err.errorClass === "invalid") await withSystem((tx) => tx`update created_audiences set status = 'failed', status_detail = ${err.message.slice(0, 300)}, updated_at = now() where client_ref = ${ref}`);
          throw err;
        }
      }
      await withSystem((tx) => tx`update created_audiences set meta_id = ${metaId}, status = 'populating', updated_at = now() where client_ref = ${ref}`);
      await withSystem((tx) => tx`update launch_audiences set status = 'waiting_audience', status_reason = 'Audience created on Meta; waiting until Meta has filled it', updated_at = now() where id = ${audienceRowId}`);
    }
    const info = await adapter.getCustomAudience(metaId!);
    if (info.deliveryStatus === 200) {
      await withSystem((tx) => tx`update created_audiences set status = 'ready', status_detail = ${info.operationDetail}, updated_at = now() where client_ref = ${ref}`);
    } else if (info.operationStatus === 441 || info.operationStatus === 431 || info.approxLower === null) {
      // Meta is still filling it (lookalikes take up to about 6 hours). Wait without using up an attempt.
      await withSystem((tx) => tx`update created_audiences set status = 'populating', status_detail = ${info.operationDetail}, updated_at = now() where client_ref = ${ref}`);
      throw new LaneDeferred("audience", Date.now() + 20 * 60_000, `waiting for audience ${metaId} to be ready on Meta`);
    } else {
      await withSystem((tx) => tx`update created_audiences set status = 'too_small', status_detail = ${info.operationDetail}, updated_at = now() where client_ref = ${ref}`);
      throw new MetaApiError("invalid", `Audience ${metaId} is not usable on Meta (${info.operationDetail ?? `delivery status ${info.deliveryStatus}`})`);
    }
    ids.push(metaId!);
  }
  return ids;
}

/** Fill "$requires:N" placeholders with the ids of the audiences created for this test. */
function withRequired(t: Record<string, unknown>, ids: string[]): Record<string, unknown> {
  const fix = (list: unknown) => (Array.isArray(list) ? list.map((x: { id: string }) => (typeof x?.id === "string" && x.id.startsWith("$requires:") ? { id: ids[Number(x.id.split(":")[1])] } : x)) : list);
  return { ...t, ...(t.custom_audiences ? { custom_audiences: fix(t.custom_audiences) } : {}), ...(t.excluded_custom_audiences ? { excluded_custom_audiences: fix(t.excluded_custom_audiences) } : {}) };
}

const idsOf = (list: unknown) => (Array.isArray(list) ? list.map((x: { id?: string } | string) => String(typeof x === "string" ? x : x.id)).sort() : []);
const interestIds = (t: Record<string, unknown> | null | undefined) => idsOf(((t?.flexible_spec as Array<{ interests?: unknown[] }>) ?? []).flatMap((f) => f.interests ?? []));

export async function createSharedLaunch(launchId: string, adapter: MetaAdapter): Promise<SharedResult> {
  const claimed = await withSystem(async (tx) => {
    const rows = await tx<LaunchRow[]>`update launches set status = 'creating', updated_at = now() where id = ${launchId} and status in ('ready','creating','blocked') returning *`;
    return rows[0] ?? null;
  });
  if (!claimed) throw new Error("Launch is not ready to create");
  const l = claimed;
  const plan = l.plan as FolderPlan;
  const account = l.ad_account_meta_id!;
  const problems: string[] = [];
  let campaignId: string;
  let createdCampaign = false;
  const adsets: Record<string, string> = {};
  const adsetErrors: Record<string, string> = {};
  const sets = plan.adsets?.length ? plan.adsets : [{ key: "shared", name: `${plan.adset_name_prefix} · ${plan.ads.length} ads`, targeting: null, daily_budget_minor: l.daily_budget_minor?.toString() ?? null, lifetime_budget_minor: plan.lifetime_budget_minor, audience_row_id: null }];

  if (plan.existing_adset_meta_id) {
    // joining an existing ad set: its budget, targeting, schedule and status are never changed
    const a = await adapter.getObject("adset", plan.existing_adset_meta_id);
    adsets.shared = a.metaId;
    campaignId = a.campaignMetaId ?? l.parent_campaign_meta_id ?? "";
  } else {
    if (l.parent_campaign_meta_id) {
      const parent = await adapter.getObject("campaign", l.parent_campaign_meta_id);
      if (parent.dailyBudgetMinor !== null || parent.lifetimeBudgetMinor !== null) throw new MetaApiError("invalid", "The chosen campaign has its own campaign budget, so a new ad set cannot carry this budget. Pick one of its ad sets, or another campaign.");
      if (parent.endTime && plan.end_time && parent.endTime < new Date(plan.end_time)) throw new MetaApiError("invalid", "The chosen campaign stops before this batch would end; its stop time would cut the ads short.");
      campaignId = parent.metaId;
    } else {
      campaignId = await runStep(l, adapter, "campaign", "campaign", (ref) =>
        adapter.createCampaign(account, { name: plan.campaign_name, objective: plan.objective, specialAdCategories: plan.special_ad_categories, specialAdCategoryCountries: plan.special_ad_categories.length ? plan.countries : undefined, dailyBudgetMinor: null, clientRef: ref }).then((r) => r.id));
      createdCampaign = true;
    }
    for (const set of sets) {
      try {
        // audiences first (created only now, after approval), then the ad set, all paused
        let targeting = set.targeting ?? buildTargeting(plan);
        if (set.audience_row_id) {
          await withSystem((tx) => tx`update launch_audiences set status = 'creating_audiences', updated_at = now() where id = ${set.audience_row_id} and status in ('proposed','failed','creating_audiences')`);
          targeting = withRequired(targeting, await ensureRequiredAudiences(l, adapter, set.audience_row_id));
          for (const id of idsOf(targeting.custom_audiences)) {
            const info = await adapter.getCustomAudience(id);
            if (info.deliveryStatus !== 200 && info.operationStatus !== 441) throw new MetaApiError("invalid", `Audience ${info.name} is not usable on Meta right now (${info.operationDetail ?? `delivery status ${info.deliveryStatus}`})`);
          }
        }
        const lifetime = set.lifetime_budget_minor && plan.budget_basis === "lifetime" ? BigInt(set.lifetime_budget_minor) : null;
        const stepKey = set.key === "shared" ? "adset:shared" : `adset:${set.key}`;
        adsets[set.key] = await runStep(l, adapter, stepKey, "adset", (ref) =>
          adapter.createAdSet(account, {
            name: set.name,
            campaignId,
            dailyBudgetMinor: lifetime ? null : BigInt(set.daily_budget_minor ?? l.daily_budget_minor ?? 0),
            lifetimeBudgetMinor: lifetime,
            optimizationGoal: plan.optimization_goal,
            billingEvent: "IMPRESSIONS",
            promotedObject: plan.optimization_goal === "LEAD_GENERATION" ? { page_id: l.page_meta_id! } : { pixel_id: l.dataset_meta_id!, custom_event_type: plan.custom_event_type },
            targeting,
            startTime: plan.start_time ?? undefined,
            endTime: plan.end_time ?? undefined,
            clientRef: ref,
          }).then((r) => r.id));
        if (set.audience_row_id) await withSystem((tx) => tx`update launch_audiences set adset_meta_id = ${adsets[set.key]}, targeting = ${tx.json(targeting as never)}, updated_at = now() where id = ${set.audience_row_id}`);
      } catch (err) {
        // a write the journal refused was never sent: the whole launch stops (never recorded as Meta's refusal of this ad set)
        if (err instanceof JournalUnavailable || err instanceof LaneDeferred || err instanceof VideoNotReadyError || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient" || err.errorClass === "ambiguous" || err.errorClass === "auth"))) throw err;
        // one audience Meta refuses fails only its own ad set; the others go ahead
        adsetErrors[set.key] = (err as Error).message.slice(0, 300);
        if (set.audience_row_id) await withSystem((tx) => tx`update launch_audiences set status = 'failed', status_reason = ${adsetErrors[set.key]}, updated_at = now() where id = ${set.audience_row_id}`);
      }
    }
  }

  const variants = await withSystem((tx) => tx<{ id: string; primary_text: string; headline: string; description: string; cta_type: string }[]>`select id, primary_text, headline, description, cta_type from variants where id = any(${plan.ads.map((a) => a.variant_id).filter((x): x is string => !!x)})`);
  const media = await withSystem((tx) => tx<{ id: string; storage_key: string; original_filename: string }[]>`select id, storage_key, original_filename from videos where id = any(${plan.ads.map((a) => a.video_id).filter((x): x is string => !!x)})`);
  const ads: SharedResult["ads"] = {};
  const postCreatives = new Map<string, string>();
  for (const a of plan.ads) {
    const adsetId = plan.existing_adset_meta_id ? adsets.shared : adsets[a.adset];
    if (!adsetId) {
      ads[a.item_id] = { ok: false, error: `The ad set was not created: ${adsetErrors[a.adset] ?? "unknown error"}` };
      continue;
    }
    try {
      let creativeId: string;
      let imageHash: string | null = null;
      if (a.kind === "post") {
        creativeId = postCreatives.get(a.post_id!) ?? (await postCreative(l, adapter, a));
        postCreatives.set(a.post_id!, creativeId);
      } else if (a.kind === "instagram") {
        creativeId = postCreatives.get(`ig:${a.ig_media_id}`) ?? (await instagramCreative(l, adapter, a));
        postCreatives.set(`ig:${a.ig_media_id}`, creativeId);
      } else {
        const v = variants.find((x) => x.id === a.variant_id)!;
        const m = media.find((x) => x.id === a.video_id)!;
        let videoMetaId: string | null = null;
        if (a.kind === "video") {
          videoMetaId = await ensureVideo(adapter, l, a.video_id!);
          if (!a.cover_key) throw new MetaApiError("invalid", "No cover chosen");
          imageHash = await ensureImage(l, adapter, `cover:${a.variant_id}`, a.cover_key, `cover-${m.original_filename}`.slice(0, 100));
        } else imageHash = await ensureImage(l, adapter, `image:${a.video_id}`, m.storage_key, m.original_filename);
        const hash = imageHash;
        creativeId = await runStep(l, adapter, `creative:${a.variant_id}`, "creative", (ref) =>
          adapter.createCreative(account, { name: a.name, pageId: l.page_meta_id!, instagramUserId: l.ig_meta_id, videoId: videoMetaId, imageHash: hash, primaryText: v.primary_text, headline: v.headline, description: v.description, ctaType: v.cta_type, linkUrl: l.destination_url!, urlTags: plan.url_tags, clientRef: ref }).then((r) => r.id, creativeRefusal));
        // the cover (or image) Meta stored must be the one that was approved; never silently replaced
        const info = await adapter.getCreative(account, creativeId);
        const stored = a.kind === "video" ? (info.coverHash ?? null) : info.imageHash;
        if (stored !== imageHash) throw new MetaApiError("invalid", `Meta did not keep the approved ${a.kind === "video" ? "cover" : "image"} (stored ${stored ?? "none"}, expected ${imageHash})`);
        if (a.kind === "video" && info.videoId !== videoMetaId) throw new MetaApiError("invalid", "Meta's creative does not use the uploaded video");
      }
      // folder rows keep their original step keys (ad:<variant>) so batches sent before this change reconcile
      const adKey = a.variant_id && a.adset === "shared" ? `ad:${a.variant_id}` : `ad:${a.item_id}`;
      const adId = await runStep(l, adapter, adKey, "ad", (ref) => adapter.createAd(account, { name: a.name, adsetId, creativeId, clientRef: ref }).then((r) => r.id));
      const snap = await adapter.getObject("ad", adId);
      if (snap.status !== "PAUSED") throw new MetaApiError("invalid", `The new ad is ${snap.status}, expected PAUSED`);
      if (snap.parentMetaId && snap.parentMetaId !== adsetId) throw new MetaApiError("invalid", "The ad is not in the batch's ad set");
      await withSystem(async (tx) => {
        await applySnapshot(tx, l.brand_id, snap, { kind: "own_write", proposalId: null });
        await tx`update meta_objects set management = 'managed' where meta_id = ${adId}`;
      });
      ads[a.item_id] = { ok: true, adId, creativeId, coverHash: imageHash, postId: a.post_id ?? null, adsetId };
    } catch (err) {
      // waits and outages retry the whole batch later (finished steps are reused); a refusal fails only this ad
      if (err instanceof JournalUnavailable || err instanceof LaneDeferred || err instanceof VideoNotReadyError || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient" || err.errorClass === "ambiguous"))) throw err;
      ads[a.item_id] = { ok: false, error: (err as Error).message.slice(0, 300), adsetId, ...(refusedCreatives.has(err as object) ? { creativeRefused: true } : {}) };
    }
  }

  // read back each ad set (budget, schedule, status, effective targeting) and register what we created as managed
  const snaps: Awaited<ReturnType<MetaAdapter["getObject"]>>[] = [];
  for (const set of sets) {
    const id = plan.existing_adset_meta_id ? adsets.shared : adsets[set.key];
    if (!id) continue;
    const snap = await adapter.getObject("adset", id);
    snaps.push(snap);
    if (plan.existing_adset_meta_id) break;
    if (snap.status !== "PAUSED") problems.push(`ad set ${id} is ${snap.status}, expected PAUSED`);
    const lifetime = set.lifetime_budget_minor && plan.budget_basis === "lifetime" ? BigInt(set.lifetime_budget_minor) : null;
    const daily = lifetime ? null : BigInt(set.daily_budget_minor ?? l.daily_budget_minor ?? 0);
    if (lifetime ? snap.lifetimeBudgetMinor !== lifetime : snap.dailyBudgetMinor !== daily) problems.push(`the budget of ad set ${id} on Meta (${formatMoney((lifetime ? snap.lifetimeBudgetMinor : snap.dailyBudgetMinor) ?? 0n, l.currency!)}) differs from the approved one`);
    if (plan.start_time && snap.startTime?.getTime() !== new Date(plan.start_time).getTime()) problems.push(`the start time of ad set ${id} on Meta differs from the approved one`);
    if (plan.end_time && snap.endTime?.getTime() !== new Date(plan.end_time).getTime()) problems.push(`the end time of ad set ${id} on Meta differs from the approved one`);
    if (set.audience_row_id) {
      const [aud] = await withSystem((tx) => tx<{ targeting: Record<string, unknown> }[]>`select targeting from launch_audiences where id = ${set.audience_row_id}`);
      const stored = snap.targeting ?? null;
      const lines = await adapter.getTargetingSentence(id).catch(() => [] as string[]);
      const mismatch: string[] = [];
      if (stored) {
        if (idsOf(stored.custom_audiences).join() !== idsOf(aud.targeting.custom_audiences).join()) mismatch.push("included audiences");
        if (idsOf(stored.excluded_custom_audiences).join() !== idsOf(aud.targeting.excluded_custom_audiences).join()) mismatch.push("excluded audiences");
        if (interestIds(stored).join() !== interestIds(aud.targeting).join()) mismatch.push("interests");
      }
      if (mismatch.length) problems.push(`the targeting of ad set ${id} on Meta differs from the approved audience (${mismatch.join(", ")})`);
      await withSystem((tx) => tx`update launch_audiences set status = ${mismatch.length ? "failed" : "created"}, status_reason = ${mismatch.length ? `Read-back differs: ${mismatch.join(", ")}` : "Created paused and read back"},
        effective_targeting = ${tx.json((stored ?? {}) as never)}, readback = ${tx.json({ lines, checked_at: new Date().toISOString() } as never)}, updated_at = now() where id = ${set.audience_row_id}`);
    }
  }
  const adsetId = adsets[sets[0].key] ?? Object.values(adsets)[0] ?? "";
  const brandPolicy = await withSystem((tx) => tx<{ id: string }[]>`select id from policies where brand_id = ${l.brand_id} and scope = 'brand'`);
  await withSystem(async (tx) => {
    for (const snap of snaps) {
      await applySnapshot(tx, l.brand_id, snap, { kind: "own_write", proposalId: null });
      if (!plan.existing_adset_meta_id) {
        await tx`update meta_objects set management = 'managed', managed_by_policy_id = ${brandPolicy[0]?.id ?? null}, pause_reason = 'policy' where meta_id = ${snap.metaId}`;
        if (brandPolicy[0]) await tx`insert into budget_owners (meta_object_id, brand_id, policy_id) select id, ${l.brand_id}, ${brandPolicy[0].id} from meta_objects where meta_id = ${snap.metaId} on conflict do nothing`;
      }
    }
    if (createdCampaign) {
      const c = await adapter.getObject("campaign", campaignId);
      await applySnapshot(tx, l.brand_id, c, { kind: "own_write", proposalId: null });
      await tx`update meta_objects set management = 'managed', managed_by_policy_id = ${brandPolicy[0]?.id ?? null}, pause_reason = 'policy' where meta_id = ${campaignId}`;
    }
    await tx`update launches set status = ${problems.length ? "blocked" : "created_paused"}, check_results = check_results || ${tx.json(problems.map((p) => ({ key: "readback", ok: false, detail: p })) as never)}, updated_at = now() where id = ${l.id}`;
    await audit(tx, { brandId: l.brand_id, actor: "system:launch", action: "launch.created_paused", target: l.id, detail: { campaign: campaignId, adsets: Object.values(adsets), ads: Object.values(ads).filter((a) => a.ok).length, failed: Object.values(ads).filter((a) => !a.ok).length, problems } });
  });
  for (const [key, err] of Object.entries(adsetErrors)) problems.push(`an ad set was not created (${key === "shared" ? "batch ad set" : "audience"}): ${err}`);
  return { campaignId, createdCampaign, adsetId, adsets, ads, problems };
}

/**
 * The creative for an existing post: the post must still exist, be readable and eligible right now.
 * A creative that already shows the post in this account is reused after reading it back; otherwise a
 * creative pointing at the same post id is made. Never a new post.
 */
async function postCreative(l: LaunchRow, adapter: MetaAdapter, a: FolderPlan["ads"][number]): Promise<string> {
  const post = await adapter.getPost(l.page_meta_id!, a.post_id!);
  if ("missing" in post) throw new MetaApiError("invalid", post.missing === "deleted" ? "The post no longer exists on Meta (deleted or removed); nothing was created for it" : `The post cannot be read with this connection: ${post.detail}`);
  if (post.eligibleForPromotion === false) throw new MetaApiError("invalid", "Meta says this post is not eligible for promotion");
  const account = l.ad_account_meta_id!;
  if (a.reuse_creative_id) {
    const info = await adapter.getCreative(account, a.reuse_creative_id).catch(() => null);
    if (info && (info.effectiveObjectStoryId === a.post_id || info.objectStoryId === a.post_id)) return a.reuse_creative_id;
  }
  const creativeId = await runStep(l, adapter, `creative:post:${a.post_id}`, "creative", (ref) =>
    adapter.createCreative(account, { name: a.name, pageId: l.page_meta_id!, instagramUserId: l.ig_meta_id, objectStoryId: a.post_id, primaryText: "", headline: "", description: "", ctaType: "LEARN_MORE", linkUrl: l.destination_url!, clientRef: ref }).then((r) => r.id, creativeRefusal));
  const info = await adapter.getCreative(account, creativeId);
  const story = info.effectiveObjectStoryId ?? info.objectStoryId;
  if (story !== a.post_id) throw new MetaApiError("invalid", `Meta's creative points at ${story ?? "no post"}, not the chosen post ${a.post_id}`);
  return creativeId;
}

/**
 * The creative for an Instagram post: the media must still exist and Meta must say it can be promoted right now (read
 * again here), then one creative names the media and its account (never a Facebook post id, never an upload), and it is read
 * back: a creative that does not reuse the chosen media fails the row.
 */
async function instagramCreative(l: LaunchRow, adapter: MetaAdapter, a: FolderPlan["ads"][number]): Promise<string> {
  const igId = l.ig_meta_id;
  if (!igId) throw new MetaApiError("invalid", "An Instagram post needs the Instagram account it belongs to");
  const media = await adapter.getInstagramMedia(igId, l.page_meta_id!, a.ig_media_id!);
  if ("missing" in media) throw new MetaApiError("invalid", "The Instagram post no longer exists on Meta (deleted or removed); nothing was created for it");
  if (media.eligibleForPromotion !== true) throw new MetaApiError("invalid", "Meta does not confirm this Instagram post can be promoted right now; nothing was created for it");
  const account = l.ad_account_meta_id!;
  const creativeId = await runStep(l, adapter, `creative:ig:${a.ig_media_id}`, "creative", (ref) =>
    adapter.createCreative(account, { name: a.name, pageId: l.page_meta_id!, instagramUserId: igId, sourceInstagramMediaId: a.ig_media_id, ctaType: "LEARN_MORE", linkUrl: l.destination_url!, primaryText: "", headline: "", description: "", clientRef: ref }).then((r) => r.id, creativeRefusal));
  const info = await adapter.getCreative(account, creativeId);
  if (info.sourceInstagramMediaId !== a.ig_media_id) throw new MetaApiError("invalid", "Meta's creative does not reuse the chosen Instagram post");
  return creativeId;
}
