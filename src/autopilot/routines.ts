import type { Db } from "@/lib/db";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { formatMoney } from "@/lib/money";
import { audit } from "@/domain/audit";
import { addDaysLocal, localDate, resolveLocal } from "@/domain/slots";
import { getSettings } from "./settings";
import { startTests, DiscoveryError } from "./discovery";
import { recordDecision } from "./decisions";

/**
 * Recurring work RD delegates in chat ("every morning at 9 Manila time, find a new creative to test").
 * A routine exists only after the owner confirms it in the conversation; installing the app creates
 * none. Each run goes through the same testing workflow and limits as any test: it starts one test
 * when the testing budget has room, otherwise queues the best candidate for the next free slot.
 */

export interface Routine {
  id: string;
  brand_id: string;
  ad_account_meta_id: string;
  kind: "find_test";
  local_time: string;
  timezone: string;
  status: "active" | "stopped";
  status_reason: string | null;
  next_run_at: Date | null;
  last_run_at: Date | null;
  last_result: { started?: number; queued?: number; note?: string | null; tests?: string[] } | null;
  chat_action_id: string | null;
  created_at: Date;
}

// a failed attempt rolls back only its own writes; the run is still recorded
const savepoint = <T,>(tx: Db, f: (sp: Db) => Promise<T>): Promise<T> => (tx as unknown as { savepoint: (g: (sp: Db) => Promise<T>) => Promise<T> }).savepoint(f);

/** The next time the local clock in `tz` reads `time`, strictly after `after`. */
export function nextRunAt(time: string, tz: string, after: Date): Date {
  let day = localDate(tz, after);
  for (let i = 0; i < 3; i++) {
    const r = resolveLocal(day, time, tz);
    const at = r.kind === "exact" ? r.utc : r.kind === "ambiguous" ? r.earlier : null;
    if (at && at > after) return at;
    day = addDaysLocal(day, 1);
  }
  throw new Error(`No ${time} in ${tz} in the next days`);
}

export function describeRoutine(r: Pick<Routine, "kind" | "local_time" | "timezone">): string {
  return `Every day at ${r.local_time} (${r.timezone}): find a new creative to test within the testing budget`;
}

export async function listRoutines(db: Db, brandId: string, includeStopped = false): Promise<Routine[]> {
  return db<Routine[]>`select * from assistant_routines where brand_id = ${brandId} and (${includeStopped} or status = 'active') order by created_at desc limit 20`;
}

export async function createRoutine(db: Db, r: { brandId: string; account: string; time: string; timezone: string; chatActionId: string; createdBy: string | null; confirmedBy: string }): Promise<Routine> {
  // the same confirmed action makes one routine, however many times Confirm reaches the server
  const [existing] = await db<Routine[]>`select * from assistant_routines where chat_action_id = ${r.chatActionId}`;
  if (existing) return existing;
  const now = await appNow(db);
  const [row] = await db<Routine[]>`insert into assistant_routines (brand_id, ad_account_meta_id, kind, local_time, timezone, next_run_at, chat_action_id, created_by, confirmed_by)
    values (${r.brandId}, ${r.account}, 'find_test', ${r.time}, ${r.timezone}, ${nextRunAt(r.time, r.timezone, now)}, ${r.chatActionId}, ${r.createdBy}, ${r.confirmedBy}) returning *`;
  await audit(db, { brandId: r.brandId, actor: `user:${r.confirmedBy}`, action: "assistant.routine_created", target: row.id, detail: { kind: "find_test", time: r.time, timezone: r.timezone, account: r.account } });
  return row;
}

export async function stopRoutine(db: Db, brandId: string, routineId: string, actor: string): Promise<Routine | null> {
  const [row] = await db<Routine[]>`update assistant_routines set status = 'stopped', status_reason = 'Stopped in chat', stopped_by = ${actor}, next_run_at = null, updated_at = now()
    where id = ${routineId} and brand_id = ${brandId} returning *`;
  if (row) await audit(db, { brandId, actor, action: "assistant.routine_stopped", target: routineId });
  return row ?? null;
}

/** Routines whose time has come (the scheduler enqueues one job per routine per due time). */
export async function dueRoutines(db: Db): Promise<Array<{ id: string; brand_id: string; tenant_id: string; next_run_at: Date }>> {
  const now = await appNow(db);
  return db`select r.id, r.brand_id, b.tenant_id, r.next_run_at from assistant_routines r join brands b on b.id = r.brand_id
    where r.status = 'active' and r.next_run_at <= ${now}`;
}

/** One run. Safe to call twice for the same due time: the test key is per routine per local day. */
export async function runRoutine(routineId: string): Promise<{ ran: boolean; note: string | null }> {
  return withSystem(async (tx) => {
    const [r] = await tx<Routine[]>`select * from assistant_routines where id = ${routineId} for update`;
    if (!r || r.status !== "active") return { ran: false, note: "Routine is stopped" };
    const now = await appNow(tx);
    if (!r.next_run_at || r.next_run_at > now) return { ran: false, note: "Not due yet" };
    const day = localDate(r.timezone, r.next_run_at);
    const s = await getSettings(tx, r.brand_id);
    let result: NonNullable<Routine["last_result"]>;
    if (!s.accountIds.includes(r.ad_account_meta_id)) {
      result = { started: 0, queued: 0, note: `Ad account ${r.ad_account_meta_id} is no longer one Autopilot manages, so nothing was started` };
    } else {
      try {
        const t = await savepoint(tx, (sp) => startTests(sp, r.brand_id, { count: 1, key: `routine:${r.id}:${day}`, actor: `routine:${r.id}` }));
        result = { started: t.started.length, queued: t.queued.length, note: t.constraint, tests: [...t.started, ...t.queued].map((x) => x.id) };
        if (!t.duplicate) {
          await recordDecision(tx, {
            brandId: r.brand_id, key: `routine:${r.id}:${day}`, kind: "launch_test", adAccountId: r.ad_account_meta_id, testId: t.started[0]?.id ?? t.queued[0]?.id ?? null,
            rationale: `Daily ${r.local_time} routine: ${t.started.length ? "started a test" : t.queued.length ? "queued a test for the next free slot" : "found nothing to test"}. ${t.constraint ?? ""}`.trim(),
            ruleRef: "assistant.find_test", source: "chat", status: "executed", currency: s.currency,
          });
        }
      } catch (e) {
        if (!(e instanceof DiscoveryError)) throw e;
        result = { started: 0, queued: 0, note: e.message };
      }
    }
    await tx`update assistant_routines set last_run_at = ${now}, last_result = ${tx.json(result as never)}, next_run_at = ${nextRunAt(r.local_time, r.timezone, now)}, updated_at = now() where id = ${r.id}`;
    await audit(tx, { brandId: r.brand_id, actor: `routine:${r.id}`, action: "assistant.routine_ran", target: r.id, detail: result });
    return { ran: true, note: result.note ?? null };
  });
}

export function routineCard(r: Routine, currency: string | null, perTestMinor: bigint | null) {
  return {
    id: r.id,
    summary: describeRoutine(r),
    account: r.ad_account_meta_id,
    status: r.status,
    statusReason: r.status_reason,
    perTest: perTestMinor ? formatMoney(perTestMinor, currency) : null,
    nextRunAt: r.next_run_at?.toISOString() ?? null,
    lastRunAt: r.last_run_at?.toISOString() ?? null,
    lastResult: r.last_result,
  };
}
