import { withSystem, type Db } from "@/lib/db";
import { log } from "@/lib/log";
import type { AdapterFactory } from "@/domain/executor";
import { runJob } from "@/jobs/handlers";
import { claim, complete, fail, reapExpired, type JobRow } from "@/jobs/queue";
import { recoverPosWork } from "@/pos/schedule";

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

const CONNECTION_CODES = new Set([
  // Node sockets and DNS: the Mac losing Wi-Fi, waking from sleep, or the database host going away
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH",
  // postgres.js
  "CONNECT_TIMEOUT", "CONNECTION_ENDED", "CONNECTION_CLOSED", "CONNECTION_DESTROYED",
  // Postgres: administrator shutdown, crash shutdown, cannot connect now
  "57P01", "57P02", "57P03",
]);

/**
 * Whether an error means the worker lost the database (the socket, DNS and postgres.js connection codes, a Postgres
 * shutdown or restart `57P01`–`57P03`, or any SQLSTATE of class 08, connection exception), as opposed to a failed
 * statement or a bug.
 */
export function isDbConnectionError(err: unknown): boolean {
  const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  if (typeof code !== "string") return false;
  return CONNECTION_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code);
}

/** An error's class for a log line: a short code when it has one, else its constructor's name. Never its message. */
function errorClass(err: unknown): string {
  const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  const name = err && typeof err === "object" ? (err as object).constructor?.name : undefined;
  return typeof name === "string" && name ? name : typeof err;
}

/**
 * The worker's recovery step (sales attribution plan, Task 7, R1/R7): once at start, and once each time the worker regains
 * the database after losing it, it runs `recover` (by default `recoverPosWork`: the current slot's `pos_reconcile` for
 * enabled shops not read in more than six hours or never read, and nothing else). It is a one-off on an event, never a timer.
 *
 * It never crashes or stalls the worker: `onStart` and `onLoopOk` never throw or reject; any failure (migration 0019 missing,
 * the database down, anything else) is logged by its class only and resolves 0. A failed start counts as a loss, so the
 * first good pass after it tries once more; a later attempt that fails because the database is gone again also tries at
 * the next good pass. `onLoopError` remembers a loss only for a lost database (`isDbConnectionError`). A blip while the
 * loop sleeps between passes reconnects silently (the pool opens a new connection) and does not trigger recovery; the
 * next tick covers it. Single-flight: while one recovery runs, another call joins it (same promise) instead of starting
 * a second.
 */
export function createRecovery(recover: (tx: Db, now: Date) => Promise<number> = recoverPosWork): {
  onStart(now: Date): Promise<number>;
  onLoopError(err: unknown): void;
  onLoopOk(now: Date): Promise<number>;
} {
  let lost = false;
  let running: Promise<number> | null = null;
  const run = async (now: Date, retryOn: (err: unknown) => boolean): Promise<number> => {
    try {
      return await withSystem((tx) => recover(tx, now));
    } catch (err) {
      if (retryOn(err)) lost = true;
      log.warn("worker: recovery skipped", { error: errorClass(err) });
      return 0;
    }
  };
  const attempt = (now: Date, retryOn: (err: unknown) => boolean): Promise<number> => {
    if (running) return running;
    const p = run(now, retryOn).finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  };
  return {
    onStart: (now) => attempt(now, () => true),
    onLoopError: (err) => {
      if (isDbConnectionError(err)) lost = true;
    },
    onLoopOk: async (now) => {
      if (!lost) return 0;
      lost = false;
      return attempt(now, isDbConnectionError);
    },
  };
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
