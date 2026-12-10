/**
 * No-spend staging verification, run by the owner against the staging deployment's database and URL.
 *
 *   APP_ENV=preview npm run staging:verify -- --confirm
 *   APP_ENV=preview npm run staging:verify -- --confirm --batch <batchId>   # after approving one test batch
 *
 * It refuses to run unless APP_ENV=preview and activation is disabled (ALLOW_ACTIVATION is not "1"),
 * so a scheduled test can at most become a verified PAUSED draft on Meta. It makes read calls to
 * Meta and Google Drive and ONE tiny Claude call (a few tokens). It prints PASS, BLOCKED (with exactly
 * what is missing) or FAIL for each check. It never prints tokens, keys or signed URLs.
 */
import { closeDb, sql, withSystem } from "@/lib/db";
import { activationEnabled, env } from "@/lib/env";
import { verifyClaude } from "@/agents/runtime/transport";
import { adapterForConnection } from "@/meta";
import { driveClientFor, verifyMappingAccess } from "@/drive/inbox";

type Result = { check: string; status: "PASS" | "BLOCKED" | "FAIL"; detail: string };
const results: Result[] = [];
const pass = (check: string, detail: string) => results.push({ check, status: "PASS", detail });
const blocked = (check: string, detail: string) => results.push({ check, status: "BLOCKED", detail });
const fail = (check: string, detail: string) => results.push({ check, status: "FAIL", detail });
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/(access_token|key|token)=[^&\s]+/gi, "$1=[redacted]").slice(0, 300);

async function main() {
  const args = process.argv.slice(2);
  const e = env();
  if (!args.includes("--confirm")) throw new Error("Pass --confirm to run the staging verification (read calls plus one tiny Claude call; no spend).");
  if (e.APP_ENV !== "preview") throw new Error(`Refusing: APP_ENV is ${e.APP_ENV}. This script runs only against staging (APP_ENV=preview).`);
  if (activationEnabled(e)) throw new Error("Refusing: activation is enabled (ALLOW_ACTIVATION=1). Staging must not be able to spend; unset it and rerun.");
  pass("environment", "APP_ENV=preview, activation disabled: scheduled tests stop at a verified PAUSED draft");

  // database and migrations
  try {
    const m = await sql()<{ name: string }[]>`select name from schema_migrations order by name`;
    const has = (n: string) => m.some((x) => x.name.startsWith(n));
    if (has("0003")) pass("database", `${m.length} migrations applied, including 0003_claude_drive_scheduling`);
    else fail("database", "Migration 0003_claude_drive_scheduling is not applied: run npm run db:migrate against staging");
  } catch (err) {
    fail("database", `Cannot reach the database: ${msg(err)}`);
  }

  // Claude
  try {
    if (!e.ANTHROPIC_API_KEY) blocked("claude", "ANTHROPIC_API_KEY is not set for staging. Create a key in the Claude Console staging workspace and add it to the deployment and worker.");
    else {
      const r = await withSystem((tx) => verifyClaude(tx));
      if (r.ok) pass("claude", `${e.AGENT_MODEL} reachable (${r.detail}); request id ${r.requestId ?? "n/a"}`);
      else fail("claude", r.detail);
    }
  } catch (err) {
    fail("claude", msg(err));
  }

  // Meta (read only)
  const conns = await sql()<{ id: string; adapter: string; status: string }[]>`select id, adapter, status from meta_connections where adapter = 'graph' and environment <> 'demo'`;
  if (!conns.length) blocked("meta", "No live Meta connection in staging. Connect a Meta business (System User token) on the Connections screen.");
  for (const c of conns) {
    try {
      const a = await adapterForConnection(c.id, "read");
      const t = await a.debugToken();
      if (!t.valid) {
        fail(`meta ${c.id.slice(0, 8)}`, "Token is not valid: reconnect Meta");
        continue;
      }
      const missing = ["ads_read", "ads_management", "business_management"].filter((s) => !t.scopes.includes(s));
      if (missing.length) blocked(`meta ${c.id.slice(0, 8)}`, `Token lacks ${missing.join(", ")}`);
      else pass(`meta ${c.id.slice(0, 8)}`, `Token valid (${t.type}); scopes ok`);
      const grants = await sql()<{ meta_id: string }[]>`select distinct g.meta_id from asset_grants g join meta_assets a on a.id = g.asset_id where a.connection_id = ${c.id} and g.kind = 'ad_account'`;
      for (const g of grants) {
        const info = await a.getAccount(g.meta_id);
        if (info.accountStatus === 1) pass(`ad account ${g.meta_id}`, `active, ${info.currency}, ${info.timezoneName}`);
        else fail(`ad account ${g.meta_id}`, `account status ${info.accountStatus}: fix it in Business Settings`);
      }
    } catch (err) {
      fail(`meta ${c.id.slice(0, 8)}`, msg(err));
    }
  }

  // Google Drive (read only)
  const gconns = await sql()<{ id: string; kind: string; identity_email: string }[]>`select id, kind, identity_email from google_connections where kind <> 'fixture' and status = 'active'`;
  if (!gconns.length) blocked("drive", "No Google connection. Add the service account JSON on the Drive inbox screen and share the editor folder with its email.");
  for (const g of gconns) {
    try {
      const client = await withSystem((tx) => driveClientFor(tx, g.id));
      await client.startPageToken(null);
      pass(`drive ${g.identity_email}`, "Changes feed reachable");
    } catch (err) {
      fail(`drive ${g.identity_email}`, msg(err));
      continue;
    }
    const maps = await sql()<{ id: string; folder_name: string | null }[]>`select id, folder_path[array_length(folder_path, 1)] as folder_name from drive_mappings where connection_id = ${g.id} and status <> 'disabled'`;
    if (!maps.length) blocked(`drive ${g.identity_email}`, "No folder is watched yet: add one on the Drive inbox screen");
    for (const m of maps) {
      const r = await withSystem((tx) => verifyMappingAccess(tx, m.id));
      (r.ok ? pass : fail)(`folder ${m.folder_name ?? m.id.slice(0, 8)}`, r.ok ? r.detail : `${r.detail}${r.corrective ? ` Fix: ${r.corrective}` : ""}`);
    }
  }
  if (!e.DRIVE_WEBHOOK_URL?.startsWith("https://")) blocked("drive push", "DRIVE_WEBHOOK_URL is not an https URL: new files are found by polling every 5 minutes instead of within seconds");
  else pass("drive push", `Notifications go to ${new URL(e.DRIVE_WEBHOOK_URL).host}`);

  // MCP endpoint (public URL)
  try {
    const base = e.APP_URL.replace(/\/$/, "");
    if (!base.startsWith("https://")) blocked("mcp", "APP_URL is not https; Claude can only connect to an https MCP endpoint");
    else {
      const meta = await fetch(`${base}/.well-known/oauth-protected-resource`);
      const unauth = await fetch(`${base}/api/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const www = unauth.headers.get("www-authenticate") ?? "";
      if (meta.ok && unauth.status === 401 && www.includes("resource_metadata")) pass("mcp", `${base}/api/mcp asks for OAuth and publishes its metadata`);
      else fail("mcp", `metadata ${meta.status}, unauthenticated call ${unauth.status}${www ? "" : " without WWW-Authenticate"}`);
    }
  } catch (err) {
    fail("mcp", msg(err));
  }

  // one approved test batch: each item must end as a verified PAUSED draft
  const bi = args.indexOf("--batch");
  if (bi >= 0) {
    const batchId = args[bi + 1];
    const items = await sql()<{ id: string; status: string; status_reason: string | null; adset_meta_id: string | null; ad_meta_id: string | null; brand_id: string; template_id: string }[]>`
      select id, status, status_reason, adset_meta_id, ad_meta_id, brand_id, template_id from schedule_items where batch_id = ${batchId}`;
    if (!items.length) fail("batch", "No items: check the batch id");
    for (const it of items) {
      if (it.status !== "paused_draft_verified") {
        (["review_pending", "queued", "awaiting_capacity"].includes(it.status) ? blocked : fail)(`item ${it.id.slice(0, 8)}`, `${it.status}: ${it.status_reason ?? ""}`);
        continue;
      }
      const [c] = await sql()<{ connection_id: string; ad_account_meta_id: string }[]>`select a.connection_id, t.ad_account_meta_id from launch_templates t join asset_grants g on g.brand_id = t.brand_id and g.meta_id = t.ad_account_meta_id join meta_assets a on a.id = g.asset_id where t.id = ${it.template_id} limit 1`;
      const a = await adapterForConnection(c.connection_id, "read");
      const ad = await a.getObject("ad", it.ad_meta_id!);
      const adset = await a.getObject("adset", it.adset_meta_id!);
      if (ad.status === "PAUSED" && adset.status === "PAUSED") pass(`item ${it.id.slice(0, 8)}`, `Paused draft on Meta read back: ad set ${it.adset_meta_id} start ${adset.startTime?.toISOString()} end ${adset.endTime?.toISOString()}`);
      else fail(`item ${it.id.slice(0, 8)}`, `Expected PAUSED, Meta reports ad ${ad.status} / ad set ${adset.status}. Pause it in Ads Manager now.`);
    }
  } else blocked("schedule flow", "Not run. Approve one Drive batch in staging, wait for the worker, then rerun with --batch <id>.");

  const w = Math.max(...results.map((r) => r.check.length));
  for (const r of results) console.log(`${r.status.padEnd(7)} ${r.check.padEnd(w)}  ${r.detail}`);
  const failed = results.filter((r) => r.status === "FAIL").length;
  const blockedN = results.filter((r) => r.status === "BLOCKED").length;
  console.log(`\n${results.length - failed - blockedN} passed, ${blockedN} blocked, ${failed} failed. Nothing was activated; no money was spent.`);
  process.exitCode = failed ? 1 : 0;
}

main()
  .catch((err) => {
    console.error(msg(err));
    process.exitCode = 1;
  })
  .finally(() => closeDb());
