import type { Db } from "@/lib/db";
import { enqueue } from "@/jobs/queue";

/**
 * Job keys and lanes for the POS jobs (sales attribution plan, Task 5). Every POS job runs in its connection's own lane, so a
 * rate-limited shop only delays itself, and carries the payload `{ connectionId }`. Nothing here passes `runAfter`: a job is
 * either due now or not queued at all (R1/R7); the idempotency key decides whether a second trigger adds anything.
 */
const HOUR = 3_600_000;
const MANILA_OFFSET = 8 * HOUR;
const SLOT = 6 * HOUR;

/** The start of the Manila six-hour slot (00:00, 06:00, 12:00, 18:00 Manila) that contains `now`. Manila has no daylight saving. */
export function reconcileSlot(now: Date): Date {
  const t = now.getTime() + MANILA_OFFSET;
  return new Date(Math.floor(t / SLOT) * SLOT - MANILA_OFFSET);
}

export const posLane = (connectionId: string) => `pos:${connectionId}`;

export type ConnRef = { id: string; brandId: string; tenantId: string };

const bucket = (now: Date, ms: number) => new Date(Math.floor(now.getTime() / ms) * ms).toISOString();

async function put(tx: Db, c: ConnRef, kind: string, key: string, priority: number): Promise<boolean> {
  const r = await enqueue(tx, { kind, lane: posLane(c.id), brandId: c.brandId, tenantId: c.tenantId, payload: { connectionId: c.id }, idempotencyKey: key, priority });
  return r.created;
}

/**
 * Queues a reconcile of one connection. Keys: `slot` `pos_reconcile:<id>:<slot ISO>` (tick, webhook, worker recovery);
 * `manual` `…:manual:<minute ISO>` (Sync now); `hint` `…:hint:<5-minute ISO>` (a webhook without an order id); `check`
 * `…:check:<ref>` (after a key was replaced; `ref` is the saved key's time). True when a new job was queued.
 */
export async function enqueueReconcile(tx: Db, c: ConnRef, now: Date, why: "slot" | "manual" | "check" | "hint", ref?: string): Promise<boolean> {
  const base = `pos_reconcile:${c.id}`;
  let key: string;
  if (why === "slot") key = `${base}:${reconcileSlot(now).toISOString()}`;
  else if (why === "manual") key = `${base}:manual:${bucket(now, 60_000)}`;
  else if (why === "hint") key = `${base}:hint:${bucket(now, 5 * 60_000)}`;
  else {
    if (!ref) throw new Error("A check reconcile needs the saved key's time");
    key = `${base}:check:${ref}`;
  }
  return put(tx, c, "pos_reconcile", key, 60);
}

/**
 * Queues a drain of the connection's dirty orders, at most one waiting per shop. Nothing is added while a drain of the shop is
 * queued (it will read what is dirty when it runs) or running with a live lease (it reads orders hinted during its run). Else
 * the key is `pos_drain:<id>:<minute ISO>`; when that minute's key belongs to a drain that already finished (or died), the
 * next free `…:r<n>`, so an order hinted after a finished drain in the same minute is not left for the next slot (T8-R5).
 * Callers on one shop queue behind each other (a transaction lock), so two hints at once add one drain.
 */
export async function enqueueDrain(tx: Db, c: ConnRef, now: Date): Promise<boolean> {
  const base = `pos_drain:${c.id}:${bucket(now, 60_000)}`;
  await tx`select pg_advisory_xact_lock(hashtextextended(${`pos_drain:${c.id}`}, 0))`;
  const [busy] = await tx`select 1 from jobs where brand_id = ${c.brandId} and status in ('queued', 'running') and kind = 'pos_drain'
    and lane = ${posLane(c.id)} and (status = 'queued' or locked_until > now()) limit 1`;
  if (busy) return false;
  // a minute holds few finished drains of one shop; each try is one insert on the unique key
  for (let n = 0; n < 100; n++) if (await put(tx, c, "pos_drain", n === 0 ? base : `${base}:r${n}`, 40)) return true;
  return false;
}

/** Queues a check, a diagnostic or a backfill under the full idempotency key the caller names. */
export async function enqueuePosJob(tx: Db, c: ConnRef, kind: "pos_check" | "pos_diagnose" | "pos_backfill", key: string): Promise<boolean> {
  if (!key.startsWith(`${kind}:${c.id}:`)) throw new Error(`A ${kind} key must start with "${kind}:<connection id>:"`);
  return put(tx, c, kind, key, 60);
}

/**
 * `attr_rematch` jobs run behind the default reads (priority 100) in their lane (final review M13): a re-match is database
 * work that can wait for the reads the screens need.
 */
export const REMATCH_PRIORITY = 120;

/**
 * Queues a re-match of every order of one connection that `where` names, in ONE statement (final review I7/I8): the same
 * kind, lane, payload and key scheme as `enqueueRematch` (`attr_rematch:<order id>:<reason>`, lane `internal`, payload
 * `{ orderId }`), due now (R1), at most `limit` orders (by id) when given. `where` is an SQL fragment over `pos_orders o`.
 * An order already queued under the same reason adds nothing. Returns how many jobs were added.
 */
export async function enqueueRematchSet(tx: Db, c: { id: string; tenantId: string }, reason: string, where: ReturnType<Db>, limit?: number): Promise<number> {
  const r = await tx`insert into jobs (tenant_id, brand_id, kind, lane, payload, idempotency_key, is_write, priority, run_after, max_attempts)
    select ${c.tenantId}, o.brand_id, 'attr_rematch', 'internal', jsonb_build_object('orderId', o.id::text), 'attr_rematch:' || o.id::text || ':' || ${reason}::text,
      false, ${REMATCH_PRIORITY}, ${new Date()}, 5
    from pos_orders o where o.connection_id = ${c.id} and (${where})
    order by o.id ${limit === undefined ? tx`` : tx`limit ${limit}`}
    on conflict (idempotency_key) do nothing`;
  return r.count;
}
