import { withSystem } from "@/lib/db";
import { log } from "@/lib/log";
import type { AdapterFactory } from "@/domain/executor";
import { runJob } from "@/jobs/handlers";
import { claim, complete, fail, reapExpired, type JobRow } from "@/jobs/queue";

/**
 * Claim and run up to `limit` jobs. Each job runs on its own; a throttled lane only delays jobs
 * in that lane (claim skips suspended lanes), so one brand's limits never stall the others.
 */
export async function runOnce(workerId: string, limit: number, factory?: AdapterFactory, kinds?: string[]): Promise<{ ran: number; results: Array<{ id: string; kind: string; outcome: string }> }> {
  const jobs: JobRow[] = await withSystem((tx) => claim(tx, workerId, limit, kinds));
  const results = await Promise.all(
    jobs.map(async (job) => {
      const started = Date.now();
      try {
        const result = await runJob(job, factory);
        await withSystem((tx) => complete(tx, job.id, result));
        log.info("job succeeded", { kind: job.kind, id: job.id, ms: Date.now() - started });
        return { id: job.id, kind: job.kind, outcome: "succeeded" };
      } catch (err) {
        const outcome = await withSystem((tx) => fail(tx, job, err));
        log.warn("job did not succeed", { kind: job.kind, id: job.id, outcome, error: err instanceof Error ? err.message : String(err) });
        return { id: job.id, kind: job.kind, outcome };
      }
    }),
  );
  return { ran: jobs.length, results };
}

/** How often the worker reclaims jobs whose lease expired (once at start-up, then about once a minute). */
export const REAP_EVERY_MS = 60_000;

/**
 * The worker's lease reaper: the first call reaps, later calls reap only when `everyMs` has passed since the
 * last reap. Same rule as `reapExpired`: reads are requeued, writes become `blocked` for reconciliation and
 * are never re-sent. It enqueues nothing new.
 */
export function createReaper(everyMs = REAP_EVERY_MS): (nowMs: number) => Promise<number> {
  let last: number | null = null;
  return async (nowMs) => {
    if (last !== null && nowMs - last < everyMs) return 0;
    last = nowMs;
    return withSystem((tx) => reapExpired(tx));
  };
}

/**
 * One pass of the worker's loop: reclaim expired leases when due, then claim and run jobs. The loop is
 * sequential, so when it reaps, every job this worker claimed earlier has already finished.
 */
export async function workerStep(workerId: string, limit: number, reapIfDue: (nowMs: number) => Promise<number>, nowMs: number, factory?: AdapterFactory): Promise<{ reaped: number; ran: number; results: Array<{ id: string; kind: string; outcome: string }> }> {
  const reaped = await reapIfDue(nowMs);
  const r = await runOnce(workerId, limit, factory);
  return { reaped, ...r };
}

/** Run until the queue has nothing due (tests and the demo script). */
export async function drain(factory?: AdapterFactory, maxRounds = 50, kinds?: string[]): Promise<Array<{ id: string; kind: string; outcome: string }>> {
  const all: Array<{ id: string; kind: string; outcome: string }> = [];
  for (let i = 0; i < maxRounds; i++) {
    const r = await runOnce("drain", 8, factory, kinds);
    all.push(...r.results);
    if (r.ran === 0) break;
  }
  return all;
}
