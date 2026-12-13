import { decryptSecret } from "@/lib/crypto";
import { sql, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { DemoAdapter } from "./demo-adapter";
import { MetaApiError } from "./errors";
import { GraphAdapter } from "./graph-adapter";
import type { GraphClientHooks } from "./graph-client";
import { checkBudget, recordCall } from "./guard";
import { checkPost, journaled, type WriteScope } from "./journal";
import { checkLane, laneForAccount, laneForConnection, recordUsage, type PriorityClass } from "./lanes";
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
    beforeRequest: async (method, path) => {
      checkPost(scope, method, path);
      await lane.beforeRequest?.(method, path);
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

export function laneHooks(connectionId: string, priority: PriorityClass, db: Db): GraphClientHooks {
  let lastLane = laneForConnection(connectionId);
  let lastMethod: "GET" | "POST" = "GET";
  let lastPath = "";
  return {
    beforeRequest: async (method, path) => {
      lastLane = laneFromPath(connectionId, path);
      lastMethod = method === "POST" ? "POST" : "GET";
      lastPath = path;
      await checkLane(db, lastLane, priority);
      await checkBudget(db, lastLane, connectionId, priority);
    },
    afterResponse: async (usage, requestId, outcome) => {
      await recordUsage(db, lastLane, usage, requestId);
      // every call is counted, including refused and failed ones: Meta counts those too
      await recordCall(db, {
        lane: lastLane, connectionId, method: outcome?.method ?? lastMethod, path: outcome?.path ?? lastPath,
        httpStatus: outcome ? outcome.httpStatus : usage.maxPct !== null && usage.maxPct >= 100 ? 429 : 200,
        errorCode: outcome?.errorCode ?? null, errorClass: outcome?.errorClass ?? (usage.maxPct !== null && usage.maxPct >= 100 ? "throttled" : null),
      });
    },
  };
}
