import { withSystem, type Db } from "@/lib/db";
import { syncInsights, syncStructure } from "@/domain/sync";
import { monitorSchedules } from "@/domain/schedule";
import { reconcileTests, refreshCandidates } from "@/autopilot/discovery";
import { syncNotion } from "@/autopilot/notion-sync";
import { tick } from "@/jobs/scheduler";
import { LaneDeferred } from "@/meta/lanes";
import { MetaApiError } from "@/meta/errors";
import { log } from "@/lib/log";
import { adapterForConnection } from "@/meta";
import type { AdapterFactory } from "@/domain/executor";
import { slotFor } from "./clock";
import { beginRun, finishRun, type Caller } from "./runs";
import { cycleState } from "./authorization";
import { expireStalePlans } from "./expire";
import { followUnknownLaunches, reconcileUnknownWrites } from "./unknown-writes";
import { reviewIncreases } from "./increases";
import { revalidatePlans } from "./revalidate";
import { activityUse, syncActivity } from "@/domain/activity";
import { applyOutsideEdits } from "./outside-edits";

export { recheckPlans } from "./revalidate";

export type AccountStatus = "done" | "partial" | "deferred" | "failed";
export interface RefreshReport {
  slot: string;
  accounts: Array<{ id: string; status: AccountStatus; error?: string }>;
  partial: boolean;
  flagged: Array<{ actionId: string; reason: string }>;
  /** Tests reconcileTests could not bring up to date this time (each is skipped and logged); absent when none. */
  testErrors?: number;
  /** At 18:00: why the plan could not be re-derived from this evidence (nothing was removed for it); absent when it was. */
  recheckFailed?: string;
}

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

/**
 * Read-only refresh that Duet calls four times a day. It reads back writes whose outcome was unknown (reconcileUnknownWrites),
 * syncs every granted ad account (structure, then insights, then Meta's account activity log and, when the owner switched it on,
 * the outside edits it shows), runs the schedule monitor,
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
      // Meta's account activity log, after insights so a long log never defers them (a read of at most PAGES_PER_READ pages,
      // same factory, lane and call budget). It is always read and stored; only when the owner switched it on do edits outside
      // Ads Pilot, even ones undone before this read, hold what they touch (D10). It never fails the account: a failed or
      // refused read only leaves the account's coverage incomplete or off (syncActivity never throws), and acting on it is
      // caught here.
      await syncActivity(brandId, acct.id, now, factory).catch((e) => log.warn("refresh: activity log not read", { brandId, error: e instanceof Error ? e.message : String(e) }));
      if ((await withSystem((tx) => activityUse(tx, brandId)).catch(() => ({ on: false }))).on) {
        await withSystem((tx) => applyOutsideEdits(tx, brandId, acct.id, now))
          .catch((e) => log.warn("refresh: outside edits not applied", { brandId, error: e instanceof Error ? e.message : String(e) }));
      }
      acct.status = "done";
    } catch (err) {
      // Meta's own throttle is a wait, like our own pacing: the lane is already suspended for Meta's recovery estimate
      if (err instanceof LaneDeferred || (err instanceof MetaApiError && err.errorClass === "throttled")) acct.status = "deferred";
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
    const { errors } = await withSystem((tx) => reconcileTests(tx, brandId, now)).catch((e) => {
      log.warn("refresh: tests not reconciled", { brandId, error: e instanceof Error ? e.message : String(e) });
      return { errors: [e] };
    });
    if (errors.length) report.testErrors = errors.length;
    // increases whose review days have matured are judged against their frozen baselines (decision 5)
    await withSystem((tx) => reviewIncreases(tx, brandId, now)).catch((e) => log.warn("refresh: increases not reviewed", { brandId, error: e instanceof Error ? e.message : String(e) }));
    if (accounts.some((a) => a.status === "done")) await withSystem((tx) => refreshCandidates(tx, brandId)).catch(() => undefined); // no Autopilot settings yet is fine
    await tick(now).catch(() => undefined);
  }
  // at 18:00 the stored plan is re-derived from this evidence: what stopped qualifying is removed (decision 7)
  if (slotHm(s.slot) === "18") {
    const r = await withSystem((tx) => revalidatePlans(tx, brandId, now));
    report.flagged = r.removed;
    if (r.error) {
      report.recheckFailed = r.error;
      log.warn("refresh: plan not revalidated", { brandId, error: r.error });
    }
  }
  if (!outOfTime()) await syncNotion(brandId).catch(() => undefined); // no-op without a token and link

  report.partial = !allDone;
  await save(report.partial ? "partial" : "done");
  return report;
}

const slotHm = (slot: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", hourCycle: "h23" }).format(slot);
