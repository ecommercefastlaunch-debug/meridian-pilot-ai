import type { Db } from "@/lib/db";
import { LaneDeferred, type PriorityClass } from "./lanes";

/**
 * Our own limits on calls to Meta, enforced before every request, on top of the usage headers Meta
 * sends back (lanes.ts). Meta throttles an app that goes over its limits and restricts one that keeps
 * making calls it refuses, so the worker holds itself well below both:
 *
 *   - hourly call budgets per ad account, per Meta connection and for the whole app, set by the
 *     access tier Meta reports (an unknown tier gets the strict development numbers);
 *   - an error brake: an ad account whose calls Meta keeps refusing (permission, invalid request,
 *     missing object) is left alone for 30 minutes instead of being asked again;
 *   - every call is logged (method and path only, never a token or query) so the budgets are counted
 *     from what really went out, and so the Connections page can show how much is used.
 *
 * Going over a budget never fails a job: it waits (LaneDeferred) until the oldest call in the hour
 * leaves the window. Critical operations (pausing spend) are exempt from our own budgets so a pause is
 * never held back by routine reporting, but they still respect Meta's own suspensions.
 */
export interface Budget { account: number; connection: number; app: number }
export const CALL_BUDGETS: Record<"development_access" | "standard_access", Budget> = {
  development_access: { account: 200, connection: 400, app: 1500 },
  standard_access: { account: 1500, connection: 3000, app: 15000 },
};
export const WINDOW_MS = 60 * 60_000;
export const ERROR_BRAKE = { refusals: 10, pauseMs: 30 * 60_000 };
/** Error classes that mean "do not ask again": retrying them only adds to the app's error rate. */
export const REFUSAL_CLASSES = ["auth", "permission", "invalid", "not_found", "policy"] as const;

export function budgetFor(tier: string | null | undefined): Budget {
  return tier === "standard_access" ? CALL_BUDGETS.standard_access : CALL_BUDGETS.development_access;
}

export interface CallRecord {
  lane: string;
  connectionId: string;
  method: "GET" | "POST";
  /** URL path only. Anything after "?" is dropped here as a second line of defence. */
  path: string;
  httpStatus: number | null;
  errorCode?: number | null;
  errorClass?: string | null;
}

export function safePath(path: string): string {
  const p = path.split("?")[0].split("#")[0];
  return p.length > 300 ? p.slice(0, 300) : p;
}

export async function recordCall(db: Db, c: CallRecord): Promise<void> {
  await db`insert into meta_calls (lane, connection_id, method, path, http_status, error_code, error_class)
    values (${c.lane}, ${c.connectionId}, ${c.method}, ${safePath(c.path)}, ${c.httpStatus}, ${c.errorCode ?? null}, ${c.errorClass ?? null})`;
}

/** Throws LaneDeferred when this call would go over a budget or the lane is braked for refusals. */
export async function checkBudget(db: Db, lane: string, connectionId: string, cls: PriorityClass, now = new Date()): Promise<void> {
  if (cls === "critical") return;
  const since = new Date(now.getTime() - WINDOW_MS);
  const [r] = await db<{
    tier: string | null; lane_n: number; lane_oldest: Date | null; conn_n: number; conn_oldest: Date | null;
    app_n: number; app_oldest: Date | null; refusals: number; last_refusal: Date | null;
  }[]>`
    select
      coalesce((select access_tier from lane_state where lane = ${lane}),
               (select access_tier from lane_state where lane = ${`meta:app:${connectionId}`})) as tier,
      (select count(*)::int from meta_calls where lane = ${lane} and at > ${since}) as lane_n,
      (select min(at) from meta_calls where lane = ${lane} and at > ${since}) as lane_oldest,
      (select count(*)::int from meta_calls where connection_id = ${connectionId} and at > ${since}) as conn_n,
      (select min(at) from meta_calls where connection_id = ${connectionId} and at > ${since}) as conn_oldest,
      (select count(*)::int from meta_calls where at > ${since}) as app_n,
      (select min(at) from meta_calls where at > ${since}) as app_oldest,
      (select count(*)::int from meta_calls where lane = ${lane} and at > ${since} and error_class = any(${[...REFUSAL_CLASSES]}::text[])) as refusals,
      (select max(at) from meta_calls where lane = ${lane} and at > ${since} and error_class = any(${[...REFUSAL_CLASSES]}::text[])) as last_refusal`;
  const b = budgetFor(r.tier);
  const freeAt = (oldest: Date | null) => (oldest ? oldest.getTime() + WINDOW_MS : now.getTime() + 60_000);
  if (r.refusals >= ERROR_BRAKE.refusals && r.last_refusal) {
    throw new LaneDeferred(lane, r.last_refusal.getTime() + ERROR_BRAKE.pauseMs, `Meta refused ${r.refusals} calls in the last hour; paused 30 minutes to keep the app's error rate low`);
  }
  if (r.lane_n >= b.account && lane.startsWith("meta:act_")) throw new LaneDeferred(lane, freeAt(r.lane_oldest), `hourly call budget for this ad account used (${r.lane_n} of ${b.account})`);
  if (r.conn_n >= b.connection) throw new LaneDeferred(lane, freeAt(r.conn_oldest), `hourly call budget for this Meta connection used (${r.conn_n} of ${b.connection})`);
  if (r.app_n >= b.app) throw new LaneDeferred(lane, freeAt(r.app_oldest), `hourly call budget for the whole app used (${r.app_n} of ${b.app})`);
}

export interface UsageSummary {
  tier: string | null;
  budget: Budget;
  lastHour: number;
  refused: number;
  throttled: number;
  busiest: Array<{ lane: string; calls: number }>;
  paused: Array<{ lane: string; until: Date; reason: string }>;
}

/** What the Connections page shows for one Meta connection. */
export async function usageFor(db: Db, connectionId: string, now = new Date()): Promise<UsageSummary> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const [s] = await db<{ n: number; refused: number; throttled: number; tier: string | null }[]>`
    select count(*)::int as n,
      count(*) filter (where error_class = any(${[...REFUSAL_CLASSES]}::text[]))::int as refused,
      count(*) filter (where error_class = 'throttled' or http_status = 429)::int as throttled,
      (select access_tier from lane_state where lane = ${`meta:app:${connectionId}`}) as tier
    from meta_calls where connection_id = ${connectionId} and at > ${since}`;
  const busiest = await db<{ lane: string; calls: number }[]>`
    select lane, count(*)::int as calls from meta_calls where connection_id = ${connectionId} and at > ${since}
    group by lane order by calls desc limit 3`;
  const paused = await db<{ lane: string; until: Date; reason: string }[]>`
    select lane, suspended_until as until, coalesce(suspend_reason, 'throttled by Meta') as reason from lane_state
    where suspended_until > ${now} and lane in (select distinct lane from meta_calls where connection_id = ${connectionId} and at > now() - interval '1 day')`;
  return { tier: s.tier, budget: budgetFor(s.tier), lastHour: s.n, refused: s.refused, throttled: s.throttled, busiest, paused };
}
