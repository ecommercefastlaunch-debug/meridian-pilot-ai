import type { Db } from "@/lib/db";

/** A worker counts as online when it checked in within this window (it beats every 30 s). */
export const ONLINE_WINDOW_MS = 2 * 60_000;

export type WorkerState = "online" | "offline" | "never";
export interface WorkerStatus {
  state: WorkerState;
  lastSeen: Date | null;
  startedAt: Date | null;
  host: string | null;
  version: string | null;
}

export function workerState(lastSeen: Date | null, now = new Date()): WorkerState {
  if (!lastSeen) return "never";
  return now.getTime() - lastSeen.getTime() < ONLINE_WINDOW_MS ? "online" : "offline";
}

/** The newest worker for this environment; with several, the one seen last decides. */
export async function workerStatus(db: Db, environment: string, now = new Date()): Promise<WorkerStatus> {
  const [w] = await db<{ last_seen_at: Date; started_at: Date; host: string; version: string | null }[]>`
    select last_seen_at, started_at, host, version from worker_heartbeats where environment = ${environment} order by last_seen_at desc limit 1`;
  return { state: workerState(w?.last_seen_at ?? null, now), lastSeen: w?.last_seen_at ?? null, startedAt: w?.started_at ?? null, host: w?.host ?? null, version: w?.version ?? null };
}

/** Background work for this brand that only the Mac can do, waiting while it is away. */
export async function waitingJobs(db: Db, brandId: string): Promise<number> {
  const [r] = await db<{ n: number }[]>`select count(*)::int as n from jobs where brand_id = ${brandId} and (status = 'running' or (status = 'queued' and run_after <= now()))`;
  return r?.n ?? 0;
}
