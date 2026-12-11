import { hostname } from "node:os";
import type { Db } from "@/lib/db";

/**
 * The worker says "still here" every 30 seconds, so the dashboard can show whether the Mac that
 * does the uploads, processing and sending is online. Holds no secrets: worker id, host name,
 * process id, app version and times only.
 */
export const HEARTBEAT_MS = 30_000;

export async function beat(db: Db, w: { workerId: string; environment: string; startedAt: Date; version?: string | null }): Promise<void> {
  await db`insert into worker_heartbeats (worker_id, environment, host, pid, version, started_at, last_seen_at)
    values (${w.workerId}, ${w.environment}, ${hostname()}, ${process.pid}, ${w.version ?? null}, ${w.startedAt}, now())
    on conflict (worker_id) do update set environment = excluded.environment, host = excluded.host, pid = excluded.pid,
      version = excluded.version, started_at = excluded.started_at, last_seen_at = now()`;
}
