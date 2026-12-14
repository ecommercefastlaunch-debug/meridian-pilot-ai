import type { Db } from "@/lib/db";
import { log } from "@/lib/log";
import { MetaApiError } from "@/meta/errors";
import { LaneDeferred, suspendLane } from "@/meta/lanes";
import { backoffMs } from "@/meta/usage";

/**
 * Durable Postgres queue. Properties the acceptance tests rely on:
 *   - idempotency_key is UNIQUE: enqueuing the same logical work twice yields one job.
 *   - claim uses FOR UPDATE SKIP LOCKED: concurrent workers never run the same job.
 *   - jobs in a suspended lane are not claimed; other lanes continue.
 *   - write jobs whose outcome is unknown become 'blocked' (operator task), never auto-replayed.
 */
export interface JobRow {
  id: string;
  tenant_id: string | null;
  brand_id: string | null;
  kind: string;
  lane: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  status: string;
  is_write: boolean;
  attempts: number;
  max_attempts: number;
}

export interface EnqueueInput {
  kind: string;
  lane: string;
  payload?: Record<string, unknown>;
  idempotencyKey: string;
  brandId?: string | null;
  tenantId?: string | null;
  isWrite?: boolean;
  priority?: number;
  runAfter?: Date;
  maxAttempts?: number;
}

export async function enqueue(db: Db, j: EnqueueInput): Promise<{ id: string; created: boolean }> {
  const rows = await db<{ id: string }[]>`
    insert into jobs (tenant_id, brand_id, kind, lane, payload, idempotency_key, is_write, priority, run_after, max_attempts)
    values (${j.tenantId ?? null}, ${j.brandId ?? null}, ${j.kind}, ${j.lane}, ${db.json((j.payload ?? {}) as never)}, ${j.idempotencyKey},
            ${j.isWrite ?? false}, ${j.priority ?? 100}, ${j.runAfter ?? new Date()}, ${j.maxAttempts ?? 5})
    on conflict (idempotency_key) do nothing
    returning id`;
  if (rows.length) return { id: rows[0].id, created: true };
  const [existing] = await db<{ id: string }[]>`select id from jobs where idempotency_key = ${j.idempotencyKey}`;
  return { id: existing.id, created: false };
}

/**
 * Enqueue work that many events may ask for at once (a burst of webhook deliveries about one object). At most one job per
 * `scope` waits in the queue: an event that arrives while one is waiting adds nothing, because that job has not read Meta
 * yet and will see the change. A job that is already running is not counted: it may have read Meta before the change, so
 * an event that arrives during it queues exactly one follow-up. The scope is stored in the payload.
 */
export async function enqueueCoalesced(db: Db, scope: string, j: EnqueueInput): Promise<{ id: string; created: boolean }> {
  await db`select pg_advisory_xact_lock(hashtext(${`job-scope:${scope}`}))`;
  const [waiting] = await db<{ id: string }[]>`select id from jobs where status = 'queued' and kind = ${j.kind} and payload->>'scope' = ${scope} limit 1`;
  if (waiting) return { id: waiting.id, created: false };
  return enqueue(db, { ...j, payload: { ...(j.payload ?? {}), scope } });
}

export async function claim(db: Db, workerId: string, limit: number, kinds?: string[]): Promise<JobRow[]> {
  return db<JobRow[]>`
    with due as (
      select j.id from jobs j
      left join lane_state l on l.lane = j.lane
      left join automation_controls ac on ac.brand_id = j.brand_id
      where j.status = 'queued' and j.run_after <= now()
        and (l.suspended_until is null or l.suspended_until <= now())
        and not (j.is_write and coalesce(ac.automation_stopped, false) and j.kind <> 'emergency_pause')
        and (${kinds ?? null}::text[] is null or j.kind = any(${kinds ?? null}::text[]))
      order by j.priority, j.run_after
      for update of j skip locked
      limit ${limit}
    )
    update jobs set status = 'running', locked_by = ${workerId}, locked_until = now() + interval '15 minutes',
      attempts = attempts + 1, started_at = now()
    from due where jobs.id = due.id
    returning jobs.id, jobs.tenant_id, jobs.brand_id, jobs.kind, jobs.lane, jobs.payload, jobs.idempotency_key, jobs.status, jobs.is_write, jobs.attempts, jobs.max_attempts`;
}

export async function complete(db: Db, id: string, result: unknown): Promise<void> {
  await db`update jobs set status = 'succeeded', result = ${db.json((result ?? null) as never)}, finished_at = now(), locked_by = null, locked_until = null,
    last_error = null, error_class = null where id = ${id} and status = 'running'`;
}

export async function fail(db: Db, job: JobRow, err: unknown, now = new Date()): Promise<"requeued" | "failed" | "blocked"> {
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof LaneDeferred) {
    await db`update jobs set status = 'queued', run_after = ${new Date(err.untilMs)}, attempts = greatest(0, attempts - 1),
      locked_by = null, locked_until = null, last_error = ${msg}, error_class = 'deferred' where id = ${job.id}`;
    return "requeued";
  }
  if (err instanceof MetaApiError) {
    switch (err.errorClass) {
      case "throttled": {
        const wait = err.info.retryAfterMs ?? backoffMs(job.attempts, 30_000, 60 * 60_000);
        await suspendLane(db, job.lane, now.getTime() + wait, msg, err.info.code, err.info.subcode);
        // throttling does not consume an attempt: the request was refused, not failed
        await db`update jobs set status = 'queued', run_after = ${new Date(now.getTime() + wait)}, attempts = greatest(0, attempts - 1),
          locked_by = null, locked_until = null, last_error = ${msg}, error_class = 'throttled' where id = ${job.id}`;
        return "requeued";
      }
      case "transient":
        if (job.attempts < job.max_attempts) {
          await db`update jobs set status = 'queued', run_after = ${new Date(now.getTime() + backoffMs(job.attempts))},
            locked_by = null, locked_until = null, last_error = ${msg}, error_class = 'transient' where id = ${job.id}`;
          return "requeued";
        }
        break;
      case "ambiguous":
        await db`update jobs set status = 'blocked', finished_at = now(), locked_by = null, locked_until = null,
          last_error = ${msg}, error_class = 'ambiguous' where id = ${job.id}`;
        return "blocked";
      default:
        break; // auth, permission, invalid, policy, not_found: never retried
    }
    await db`update jobs set status = 'failed', finished_at = now(), locked_by = null, locked_until = null,
      last_error = ${msg}, error_class = ${err.errorClass} where id = ${job.id}`;
    return "failed";
  }
  if (err instanceof NonRetryableError) {
    await db`update jobs set status = 'failed', finished_at = now(), locked_by = null, locked_until = null,
      last_error = ${msg}, error_class = 'non_retryable' where id = ${job.id}`;
    return "failed";
  }
  if (job.attempts < job.max_attempts && !job.is_write) {
    await db`update jobs set status = 'queued', run_after = ${new Date(now.getTime() + backoffMs(job.attempts))},
      locked_by = null, locked_until = null, last_error = ${msg}, error_class = 'error' where id = ${job.id}`;
    return "requeued";
  }
  await db`update jobs set status = 'failed', finished_at = now(), locked_by = null, locked_until = null,
    last_error = ${msg}, error_class = 'error' where id = ${job.id}`;
  return "failed";
}

/** Jobs whose worker died. Reads are requeued; writes are blocked for reconciliation. */
export async function reapExpired(db: Db): Promise<number> {
  const rows = await db`
    update jobs set
      status = case when is_write then 'blocked' else 'queued' end,
      error_class = case when is_write then 'ambiguous' else 'lease_expired' end,
      last_error = 'worker lease expired',
      locked_by = null, locked_until = null
    where status = 'running' and locked_until < now()
    returning id`;
  if (rows.length) log.warn("reaped expired jobs", { count: rows.length });
  return rows.length;
}

export async function cancelQueuedWrites(db: Db, brandId: string): Promise<number> {
  const rows = await db`update jobs set status = 'cancelled', finished_at = now(), last_error = 'automation stopped'
    where brand_id = ${brandId} and is_write and status = 'queued' and kind <> 'emergency_pause' returning id`;
  return rows.length;
}

export class NonRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableError";
  }
}
