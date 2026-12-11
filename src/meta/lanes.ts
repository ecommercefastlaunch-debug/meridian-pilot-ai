import type { Db } from "@/lib/db";
import type { UsageSnapshot } from "./usage";

/**
 * Centralised API scheduling state. A "lane" is a throttling domain: one per ad account
 * ('meta:act_123'), plus 'meta:app:<connection>' for app/user-level calls (discovery, debug_token).
 * One throttled account suspends only its own lane, so unrelated brands keep running.
 *
 * Priority classes reserve headroom: routine reads stop first, writes next, and critical
 * operations (pause / emergency pause) may use the last slice of quota.
 */
export type PriorityClass = "read" | "write" | "critical";
const MIN_HEADROOM_PCT: Record<PriorityClass, number> = { read: 25, write: 12, critical: 2 };
// Meta's development tier has far lower limits: keep a bigger reserve so routine reads stop earlier.
const MIN_HEADROOM_PCT_DEV: Record<PriorityClass, number> = { read: 40, write: 20, critical: 2 };
export function minHeadroom(cls: PriorityClass, tier: string | null): number {
  return (tier === "standard_access" ? MIN_HEADROOM_PCT : MIN_HEADROOM_PCT_DEV)[cls];
}
const USAGE_FRESH_MS = 5 * 60_000;

export class LaneDeferred extends Error {
  constructor(
    public readonly lane: string,
    public readonly untilMs: number,
    public readonly reason: string,
  ) {
    super(`Lane ${lane} deferred: ${reason}`);
    this.name = "LaneDeferred";
  }
}

export function laneForAccount(adAccountId: string): string {
  return `meta:${adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`}`;
}

export function laneForConnection(connectionId: string): string {
  return `meta:app:${connectionId}`;
}

export async function checkLane(db: Db, lane: string, cls: PriorityClass, now = new Date()): Promise<void> {
  const [row] = await db<{ suspended_until: Date | null; suspend_reason: string | null; headroom_pct: number | null; access_tier: string | null; updated_at: Date }[]>`
    select suspended_until, suspend_reason, headroom_pct, access_tier, updated_at from lane_state where lane = ${lane}`;
  if (!row) return;
  if (row.suspended_until && row.suspended_until > now) {
    // critical operations still respect a hard Meta suspension: calls would only fail and extend the block
    throw new LaneDeferred(lane, row.suspended_until.getTime(), row.suspend_reason ?? "suspended");
  }
  // A usage reading is only meaningful while it is fresh: Meta's windows roll, and a reading taken
  // before a suspension ended says nothing about now. Stale readings never block (no deadlock).
  const fresh = now.getTime() - row.updated_at.getTime() < USAGE_FRESH_MS && !(row.suspended_until && row.suspended_until <= now && row.suspended_until > row.updated_at);
  const reserve = minHeadroom(cls, row.access_tier);
  if (fresh && row.headroom_pct !== null && row.headroom_pct < reserve) {
    // soft defer: re-check in a minute; usage decays as Meta's rolling window moves
    throw new LaneDeferred(lane, now.getTime() + 60_000, `headroom ${row.headroom_pct}% below ${reserve}% reserved for ${cls}`);
  }
}

export async function recordUsage(db: Db, lane: string, usage: UsageSnapshot, requestId: string | null): Promise<void> {
  const headroom = usage.maxPct === null ? null : Math.max(0, Math.round(100 - usage.maxPct));
  await db`insert into lane_state (lane, last_usage, headroom_pct, access_tier, last_request_id, updated_at)
    values (${lane}, ${db.json(usage.byHeader as never)}, ${headroom}, ${usage.accessTier}, ${requestId}, now())
    on conflict (lane) do update set
      last_usage = excluded.last_usage,
      headroom_pct = coalesce(excluded.headroom_pct, lane_state.headroom_pct),
      access_tier = coalesce(excluded.access_tier, lane_state.access_tier),
      last_request_id = excluded.last_request_id,
      updated_at = now()`;
}

export async function suspendLane(db: Db, lane: string, untilMs: number, reason: string, code?: number, subcode?: number): Promise<void> {
  const until = new Date(untilMs);
  await db`insert into lane_state (lane, suspended_until, suspend_reason, last_error_code, last_error_subcode, updated_at)
    values (${lane}, ${until}, ${reason}, ${code ?? null}, ${subcode ?? null}, now())
    on conflict (lane) do update set
      suspended_until = greatest(coalesce(lane_state.suspended_until, ${until}), ${until}),
      suspend_reason = excluded.suspend_reason,
      last_error_code = excluded.last_error_code,
      last_error_subcode = excluded.last_error_subcode,
      updated_at = now()`;
}
