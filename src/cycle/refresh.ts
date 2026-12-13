import { withSystem, type Db } from "@/lib/db";
import { syncInsights, syncStructure } from "@/domain/sync";
import { monitorSchedules } from "@/domain/schedule";
import { reconcileTests, refreshCandidates } from "@/autopilot/discovery";
import { syncNotion } from "@/autopilot/notion-sync";
import { tick } from "@/jobs/scheduler";
import { LaneDeferred } from "@/meta/lanes";
import { log } from "@/lib/log";
import { adapterForConnection } from "@/meta";
import type { AdapterFactory } from "@/domain/executor";
import { manilaDate, slotFor } from "./clock";
import { beginRun, finishRun, type Caller } from "./runs";
import { cycleState } from "./authorization";
import { expireStalePlans } from "./expire";
import { followUnknownLaunches, reconcileUnknownWrites } from "./unknown-writes";
import { cycleLock } from "./invalidate";
import { reviewIncreases } from "./increases";
import { revalidatePlans } from "./revalidate";

export type AccountStatus = "done" | "partial" | "deferred" | "failed";
export interface RefreshReport {
  slot: string;
  accounts: Array<{ id: string; status: AccountStatus; error?: string }>;
  partial: boolean;
  flagged: Array<{ actionId: string; reason: string }>;
  /** Tests reconcileTests could not bring up to date this time (each is skipped and logged); absent when none. */
  testErrors?: number;
}

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);
const LEVEL_WORD: Record<string, string> = { campaign: "campaign", adset: "ad set", ad: "ad" };

/**
 * Read-only refresh that Duet calls four times a day. It reads back writes whose outcome was unknown (reconcileUnknownWrites),
 * syncs every granted ad account, runs the schedule monitor,
 * brings the tests up to date with what that verified (reconcileTests), runs the enqueue-only housekeeping, and at
 * 18:00 Manila revalidates today's plans (revalidate.ts). It never writes to Meta.
 * A cut-short run is stored as partial and the next call for the same slot resumes it.
 */
export async function refreshData(brandId: string, now: Date, opts: { caller: Caller; budgetMs?: number; factory?: AdapterFactory }): Promise<RefreshReport> {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 240_000;
  const factory = opts.factory ?? defaultFactory;
  const outOfTime = () => Date.now() - started >= budgetMs;

  const s = slotFor("refresh", now);
  if ("refused" in s) throw new Error(s.refused); // refresh has no closed window
  await withSystem((tx) => expireStalePlans(tx, brandId, now));
  const begun = await withSystem((tx) => beginRun(tx, brandId, "refresh", s.slot, opts.caller));
  if (begun.finished && begun.run.result) return begun.run.result as unknown as RefreshReport;

  const prior = new Map(((begun.run.result as { accounts?: RefreshReport["accounts"] } | null)?.accounts ?? []).map((a) => [a.id, a]));
  const state = await withSystem((tx) => cycleState(tx, brandId, now));
  const accounts: RefreshReport["accounts"] = state.accounts.map((a) => ({ id: a.id, status: "partial" as AccountStatus }));
  const report: RefreshReport = { slot: s.slot.toISOString(), accounts, partial: true, flagged: [] };
  const save = (status: "running" | "partial" | "done") => withSystem(async (tx) => {
    if (status === "running") await tx`update cycle_runs set result = ${tx.json(report as never)} where id = ${begun.run.id}`;
    else await finishRun(tx, begun.run.id, status, report as unknown as Record<string, unknown>);
  });

  // writes whose outcome was unknown are read back first (read-only), so the sync below never takes our own applied
  // change for a person's edit, and reconcileTests follows what they settle (decision 4)
  await reconcileUnknownWrites(brandId, now, factory).catch((e) => log.warn("refresh: unknown writes not reconciled", { brandId, error: e instanceof Error ? e.message : String(e) }));

  for (const acct of accounts) {
    if (prior.get(acct.id)?.status === "done") { acct.status = "done"; continue; }
    if (outOfTime()) break;
    try {
      await syncStructure(brandId, acct.id, factory);
      if (outOfTime()) { acct.status = "partial"; break; }
      await syncInsights(brandId, acct.id, {}, factory);
      acct.status = "done";
    } catch (err) {
      if (err instanceof LaneDeferred) acct.status = "deferred";
      else { acct.status = "failed"; acct.error = err instanceof Error ? err.message : "Sync failed"; }
    }
    await save("running");
  }

  const allDone = accounts.every((a) => a.status === "done");
  // One account that keeps failing must not starve the housekeeping (its connection checks are what alert on that failure).
  if (!outOfTime()) {
    // a launch whose switch-on had no answer and that the sync above shows live is followed again (database only)
    await followUnknownLaunches(brandId, now).catch((e) => log.warn("refresh: unknown launches not followed", { brandId, error: e instanceof Error ? e.message : String(e) }));
    await monitorSchedules(brandId, factory).catch(() => undefined);
    // the tests follow what the monitor and the receipts verified, before candidates are ranked again (decision 3)
    const { errors } = await withSystem((tx) => reconcileTests(tx, brandId, now));
    if (errors.length) report.testErrors = errors.length;
    // increases whose review days have matured are judged against their frozen baselines (decision 5)
    await withSystem((tx) => reviewIncreases(tx, brandId, now)).catch((e) => log.warn("refresh: increases not reviewed", { brandId, error: e instanceof Error ? e.message : String(e) }));
    if (accounts.some((a) => a.status === "done")) await withSystem((tx) => refreshCandidates(tx, brandId)).catch(() => undefined); // no Autopilot settings yet is fine
    await tick(now).catch(() => undefined);
  }
  // at 18:00 the stored plan is re-derived from this evidence: what stopped qualifying is removed (decision 7)
  if (slotHm(s.slot) === "18") report.flagged = await withSystem((tx) => revalidatePlans(tx, brandId, now));
  if (!outOfTime()) await syncNotion(brandId).catch(() => undefined); // no-op without a token and link

  report.partial = !allDone;
  await save(report.partial ? "partial" : "done");
  return report;
}

const slotHm = (slot: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", hourCycle: "h23" }).format(slot);

/**
 * Flags today's open actions whose object changed or vanished on Meta since the plan was made. Reads only our own tables.
 * At 18:00 tonight's plan is still a draft (it is published at 20:00), so drafts are checked too. Takes the cycle lock,
 * like every other change to tonight's plan, so it never races a submit, an edit or the cutoff.
 */
export async function recheckPlans(tx: Db, brandId: string, now: Date): Promise<Array<{ actionId: string; reason: string }>> {
  await cycleLock(tx, brandId);
  // "present": the structure sync lists only live objects (an archived or deleted one is simply not returned), so an
  // object that the latest complete sync of its account did not see is gone from Meta
  const rows = await tx<{ id: string; level: string | null; pre: { stateHash?: string | null } | null; o_hash: string | null; o_status: string | null; present: boolean }[]>`
    select a.id, a.level, a.preconditions as pre, o.state_hash as o_hash, o.status as o_status,
      (o.id is not null and not coalesce(ss.last_success_at >= ss.last_attempt_at and o.last_synced_at < ss.last_attempt_at, false)) as present
    from plan_actions a join daily_plans p on p.id = a.plan_id
    left join meta_objects o on o.brand_id = a.brand_id and o.meta_id = a.meta_id
    left join sync_state ss on ss.brand_id = a.brand_id and ss.ad_account_meta_id = a.ad_account_meta_id and ss.kind = 'structure'
    where a.brand_id = ${brandId} and p.cycle_date = ${manilaDate(now)} and p.status in ('draft', 'published', 'review_closed')
      and a.review_status in ('pending', 'approved') and a.exec_status in ('not_dispatched', 'deferred') and a.meta_id is not null`;
  const flagged: Array<{ actionId: string; reason: string }> = [];
  for (const r of rows) {
    let reason: string | null = null;
    if (!r.present || r.o_status === "ARCHIVED" || r.o_status === "DELETED") reason = `This ${LEVEL_WORD[r.level ?? ""] ?? "object"} no longer exists on Meta`;
    else if (r.pre?.stateHash && r.o_hash !== r.pre.stateHash) reason = "Changed on Meta since the plan was made";
    if (!reason) continue;
    await tx`update plan_actions set review_status = 'invalidated', invalid_reason = ${reason} where id = ${r.id}`;
    flagged.push({ actionId: r.id, reason });
  }
  return flagged;
}
