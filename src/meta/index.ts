import { decryptSecret } from "@/lib/crypto";
import { sql, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { DemoAdapter } from "./demo-adapter";
import { MetaApiError } from "./errors";
import { GraphAdapter } from "./graph-adapter";
import type { GraphClientHooks } from "./graph-client";
import { checkBudget, recordCall } from "./guard";
import { checkPost, journaled, type WriteScope } from "./journal";
import { checkLane, laneForAccount, laneForConnection, recordUsage, suspendLane, type PriorityClass } from "./lanes";
import type { MetaAdapter } from "./types";

export interface ConnectionRow {
  id: string;
  tenant_id: string;
  environment: "demo" | "preview" | "production";
  adapter: "demo" | "graph";
  token_ciphertext: string | null;
  token_key_version: number | null;
  status: string;
}

/**
 * Build the adapter for a stored connection. The adapter kind is a property of the connection,
 * chosen when it was created. There is no fallback: a live connection that cannot be used raises.
 * Preview credentials can never be used by a production deployment and vice versa.
 */
export async function adapterForConnection(connectionId: string, priority: PriorityClass = "read", db: Db = sql()): Promise<MetaAdapter> {
  const [c] = await db<ConnectionRow[]>`select id, tenant_id, environment, adapter, token_ciphertext, token_key_version, status from meta_connections where id = ${connectionId}`;
  if (!c) throw new MetaApiError("auth", "Connection not found");
  if (c.status !== "active") throw new MetaApiError("auth", `Connection is ${c.status}; reconnect required`);
  const appEnv = env().APP_ENV;
  if (c.adapter === "graph" && c.environment !== appEnv) {
    throw new MetaApiError("permission", `Connection belongs to ${c.environment}; this deployment is ${appEnv}`);
  }
  if (c.adapter === "demo" && appEnv === "production") {
    throw new MetaApiError("permission", "Demo connections never run in production");
  }
  // every write call of the adapter is journaled here, for the live adapter and the simulated twin alike (src/meta/journal.ts);
  // `sent` counts requests that passed our own limits and left, so a write stopped before sending is journaled as refused
  // A POST outside a journaled write call is refused before it leaves (checkPost), except the listed reads over POST.
  let sent = 0;
  const scope: WriteScope = { depth: 0 };
  const lane = laneHooks(c.id, priority, db);
  const hooks: GraphClientHooks = {
    ...lane,
    beforeRequest: async (method, path, ctx) => {
      checkPost(scope, method, path);
      await lane.beforeRequest?.(method, path, ctx);
      sent += 1;
    },
  };
  if (c.adapter === "demo") return journaled(new DemoAdapter(hooks), () => sent, scope);
  if (!c.token_ciphertext || !c.token_key_version) throw new MetaApiError("auth", "Connection has no stored token");
  return journaled(new GraphAdapter(decryptSecret(c.token_ciphertext, c.token_key_version), hooks), () => sent, scope);
}

function laneFromPath(connectionId: string, path: string): string {
  const m = path.match(/act_[A-Za-z0-9_]+/);
  return m ? laneForAccount(m[0]) : laneForConnection(connectionId);
}

/** Wait this long after a throttled call when Meta gave no recovery estimate. */
export const THROTTLE_FALLBACK_MS = 5 * 60_000;

/**
 * The lane, budget and call-log hooks of one adapter. Each call is filed under its own lane: the ad account the caller
 * named (an asynchronous report is polled and paged by a report id, with no account in the URL), else the account in the
 * path, else the connection. Nothing about a call is kept between `beforeRequest` and `afterResponse`: the outcome carries
 * the method, path and account, so calls running at the same time never file under each other's lane.
 *
 * A throttled call suspends its lane here, for Meta's own recovery estimate, whoever made it: the worker's queue did this
 * already when a job failed, but the refresh that Duet calls directly and the cutoff's own read do not go through the queue.
 */
export function laneHooks(connectionId: string, priority: PriorityClass, db: Db): GraphClientHooks {
  const laneOf = (path: string, account?: string) => (account ? laneForAccount(account) : laneFromPath(connectionId, path));
  return {
    beforeRequest: async (_method, path, ctx) => {
      const lane = laneOf(path, ctx?.account);
      await checkLane(db, lane, priority);
      await checkBudget(db, lane, connectionId, priority);
    },
    afterResponse: async (usage, requestId, outcome) => {
      const lane = laneOf(outcome?.path ?? "", outcome?.account);
      const throttled = outcome ? outcome.errorClass === "throttled" || outcome.httpStatus === 429 : usage.maxPct !== null && usage.maxPct >= 100;
      await recordUsage(db, lane, usage, requestId);
      // every call is counted, including refused and failed ones: Meta counts those too
      await recordCall(db, {
        lane, connectionId, method: outcome?.method ?? "GET", path: outcome?.path ?? "",
        httpStatus: outcome ? outcome.httpStatus : throttled ? 429 : 200,
        errorCode: outcome?.errorCode ?? null, errorClass: outcome?.errorClass ?? (throttled ? "throttled" : null),
      });
      if (throttled) {
        const wait = outcome?.retryAfterMs ?? usage.regainAfterMs ?? THROTTLE_FALLBACK_MS;
        await suspendLane(db, lane, Date.now() + wait, "Meta throttled this lane; waiting for its recovery estimate", outcome?.errorCode);
      }
    },
  };
}
