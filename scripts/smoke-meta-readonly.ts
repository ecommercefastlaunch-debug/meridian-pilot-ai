/**
 * Read-only live smoke test against a stored Graph connection. It makes GET calls only
 * (debug_token, discovery, one account's structure and 3 days of insights), prints counts and
 * never prints tokens. Usage: npm run smoke:meta -- <connectionId> [act_123]
 */
import { closeDb, sql } from "@/lib/db";
import { adapterForConnection } from "@/meta";
import { GRAPH_API_VERSION } from "@/meta/version";

async function main() {
  const [connectionId, account] = process.argv.slice(2);
  if (!connectionId) throw new Error("Usage: npm run smoke:meta -- <connectionId> [act_id]");
  const [c] = await sql()<{ adapter: string }[]>`select adapter from meta_connections where id = ${connectionId}`;
  if (!c) throw new Error("Connection not found");
  if (c.adapter !== "graph") throw new Error("This is a demo connection; the smoke test only checks live Graph connections");
  const a = await adapterForConnection(connectionId, "read");
  console.log(`Graph API ${GRAPH_API_VERSION}`);
  const t = await a.debugToken();
  console.log(`token valid=${t.valid} type=${t.type} scopes=${t.scopes.join(",")} expires=${t.expiresAt?.toISOString() ?? "never"}`);
  const accts = await a.discoverAssets("ad_account", null);
  console.log(`ad accounts (first page): ${accts.items.length}${accts.nextCursor ? " (more pages)" : ""}`);
  const act = account ?? accts.items[0]?.metaId;
  if (!act) return;
  const info = await a.getAccount(act);
  console.log(`${act}: currency=${info.currency} tz=${info.timezoneName} status=${info.accountStatus}`);
  const camps = await a.listObjects(act, "campaign", null);
  console.log(`campaigns (first page): ${camps.items.length}`);
  const until = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const rows = await a.getInsightsDaily(act, "account", since, until);
  console.log(`account insight rows ${since}..${until}: ${rows.length}`);
  console.log("Read-only smoke test passed. Nothing was written.");
}

main()
  .catch((e) => {
    console.error("Smoke test failed:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
