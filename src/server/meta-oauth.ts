import { createHmac, timingSafeEqual } from "node:crypto";
import { encryptSecret, randomToken, sha256Hex } from "@/lib/crypto";
import { withSystem, type Db } from "@/lib/db";
import { env, requireEnv } from "@/lib/env";
import { audit, raiseAlert, resolveAlert } from "@/domain/audit";
import { purgeConnection } from "@/domain/retention";
import { startDiscovery } from "@/domain/sync";
import { GraphAdapter } from "@/meta/graph-adapter";
import { GRAPH_API_VERSION } from "@/meta/version";
import type { TokenInfo } from "@/meta/types";

/**
 * Meta connection lifecycle: OAuth start/callback with a one-time state bound to the signed-in
 * user and a browser cookie, token exchange server-side only, encrypted storage, disconnect with
 * purge, and Meta's deauthorize and data-deletion callbacks (signed_request).
 *
 * New connections are read-only. Write permissions are requested only when an owner turns on a
 * feature that needs them (docs/meta-capabilities.md section 3).
 */
export const SCOPE_SETS = {
  // business_management is the only way Meta shows which Business Manager owns each ad account,
  // Page and pixel, so owners can pick a brand's assets by portfolio. Meta words it as "Manage your
  // business"; this app only reads with it (no write path uses it without ads_management).
  read: ["ads_read", "pages_show_list", "pages_read_engagement", "instagram_basic", "business_management"],
  manage: ["ads_management", "pages_manage_ads", "business_management"],
  leads: ["leads_retrieval"],
  // organic numbers (post and Instagram media insights): asked for only when an owner reconnects on purpose from the
  // Connections page, never on a normal sign-in. UNVERIFIED that these are what the insights edges need
  // (docs/meta-capabilities.md section 9); NUMBERS_PERMISSION in src/library/organic.ts names the same two.
  organic: ["read_insights", "instagram_manage_insights"],
} as const;
export type Feature = keyof typeof SCOPE_SETS;

/** The features an OAuth start link asks for (`?features=manage,organic`); anything else is ignored. */
export function requestedFeatures(raw: string | null): Feature[] {
  const known: Feature[] = ["manage", "leads", "organic"];
  return [...new Set((raw ?? "").split(",").filter((f): f is Feature => (known as string[]).includes(f)))];
}
export const OAUTH_STATE_COOKIE = "mab_oauth_state";
const STATE_TTL_MIN = 10;

export class OAuthError extends Error {}

export function redirectUri(): string {
  return `${env().APP_URL.replace(/\/$/, "")}/api/meta/oauth/callback`;
}

export function scopesFor(features: Feature[]): string[] {
  return [...new Set(["read", ...features].flatMap((f) => SCOPE_SETS[f as Feature]))];
}

export async function startOAuth(db: Db, user: { id: string; tenantId: string }, features: Feature[] = []): Promise<{ url: string; state: string }> {
  const appId = requireEnv("META_APP_ID");
  if (env().APP_ENV === "demo") throw new OAuthError("This deployment runs the demo adapter; live Meta connections are disabled (APP_ENV=demo)");
  const state = randomToken(24);
  const scopes = scopesFor(features);
  await db`insert into oauth_states (state_hash, tenant_id, user_id, environment, requested_scopes, expires_at)
    values (${sha256Hex(state)}, ${user.tenantId}, ${user.id}, ${env().APP_ENV}, ${scopes}, now() + make_interval(mins => ${STATE_TTL_MIN}))`;
  const u = new URL(`https://www.facebook.com/${GRAPH_API_VERSION}/dialog/oauth`);
  u.searchParams.set("client_id", appId);
  u.searchParams.set("redirect_uri", redirectUri());
  u.searchParams.set("state", state);
  u.searchParams.set("response_type", "code");
  const configId = env().META_LOGIN_CONFIG_ID;
  if (configId) {
    // Facebook Login for Business: the configuration chooses permissions and lets the client pick assets
    u.searchParams.set("config_id", configId);
    u.searchParams.set("override_default_response_type", "true");
  } else {
    u.searchParams.set("scope", scopes.join(","));
  }
  return { url: u.toString(), state };
}

export interface CallbackDeps {
  fetch?: typeof fetch;
  inspect?: (token: string) => Promise<TokenInfo & { granted?: string[] }>;
}

async function graphGet(f: typeof fetch, path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
  const u = new URL(`${env().META_GRAPH_BASE}/${GRAPH_API_VERSION}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await f(u, { method: "GET", signal: AbortSignal.timeout(20_000) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.error) {
    const msg = (body.error as { message?: string } | undefined)?.message ?? `HTTP ${res.status}`;
    throw new OAuthError(`Meta token exchange failed: ${msg}`); // never includes the code or token
  }
  return body;
}

/**
 * Validate state (exists, unexpired, unused, same user, matches the browser cookie), exchange the
 * code, store the encrypted token and start paginated discovery. Reconnecting the same Meta user
 * in the same environment updates the existing connection.
 */
export async function completeOAuth(
  input: { code: string | null; state: string | null; cookieState: string | undefined; error?: string | null; errorDescription?: string | null },
  user: { id: string; tenantId: string },
  deps: CallbackDeps = {},
): Promise<{ connectionId: string; declined: string[]; reconnected: boolean }> {
  if (input.error) throw new OAuthError(`Meta returned: ${input.errorDescription ?? input.error}`);
  if (!input.state || !input.code) throw new OAuthError("Missing code or state");
  if (!input.cookieState || input.cookieState.length !== input.state.length || !timingSafeEqual(Buffer.from(input.cookieState), Buffer.from(input.state))) {
    throw new OAuthError("State does not match this browser. Start the connection again.");
  }
  const f = deps.fetch ?? fetch;
  const st = await withSystem(async (tx) => {
    const [row] = await tx<{ user_id: string; tenant_id: string; environment: string; requested_scopes: string[] }[]>`
      update oauth_states set consumed_at = now()
      where state_hash = ${sha256Hex(input.state!)} and provider = 'meta' and consumed_at is null and expires_at > now()
      returning user_id, tenant_id, environment, requested_scopes`;
    return row;
  });
  if (!st) throw new OAuthError("This connection link expired or was already used. Start again.");
  if (st.user_id !== user.id || st.tenant_id !== user.tenantId) throw new OAuthError("This connection was started by a different user.");
  if (st.environment !== env().APP_ENV) throw new OAuthError("This connection was started in a different environment.");

  const appId = requireEnv("META_APP_ID");
  const secret = requireEnv("META_APP_SECRET");
  const short = await graphGet(f, "oauth/access_token", { client_id: appId, client_secret: secret, redirect_uri: redirectUri(), code: input.code });
  let token = String(short.access_token ?? "");
  if (!token) throw new OAuthError("Meta did not return an access token");
  try {
    const long = await graphGet(f, "oauth/access_token", { grant_type: "fb_exchange_token", client_id: appId, client_secret: secret, fb_exchange_token: token });
    if (long.access_token) token = String(long.access_token);
  } catch {
    // business-integration system-user tokens are already long-lived; keep the original
  }
  const info = deps.inspect ? await deps.inspect(token) : await new GraphAdapter(token, undefined, f).debugToken();
  if (!info.valid) throw new OAuthError("Meta reports the new token as invalid");
  const declined = st.requested_scopes.filter((s) => !info.scopes.includes(s));
  const missingCore = ["ads_read"].filter((s) => !info.scopes.includes(s));
  if (missingCore.length) throw new OAuthError(`Required permission not granted: ${missingCore.join(", ")}. Reconnect and allow it.`);
  const enc = encryptSecret(token);

  return withSystem(async (tx) => {
    const [existing] = await tx<{ id: string; scopes: string[] }[]>`select id, scopes from meta_connections
      where tenant_id = ${user.tenantId} and environment = ${env().APP_ENV} and adapter = 'graph' and meta_user_id = ${info.userId}`;
    let id: string;
    if (existing) {
      id = existing.id;
      await tx`update meta_connections set token_ciphertext = ${enc.ciphertext}, token_key_version = ${enc.keyVersion}, token_type = ${info.type},
        scopes = ${info.scopes}, declined_scopes = ${declined}, expires_at = ${info.expiresAt}, data_access_expires_at = ${info.dataAccessExpiresAt},
        status = 'active', status_detail = null, last_checked_at = now(), disconnected_at = null, meta_user_name = ${info.userName}
        where id = ${id}`;
      const brands = await tx<{ brand_id: string }[]>`select distinct ag.brand_id from asset_grants ag join meta_assets ma on ma.id = ag.asset_id where ma.connection_id = ${id}`;
      for (const b of brands) await resolveAlert(tx, b.brand_id, `reconnect:${id}`);
    } else {
      const [c] = await tx<{ id: string }[]>`insert into meta_connections (tenant_id, environment, adapter, meta_user_id, meta_user_name, token_ciphertext, token_key_version,
        token_type, scopes, declined_scopes, expires_at, data_access_expires_at, status, last_checked_at, created_by)
        values (${user.tenantId}, ${env().APP_ENV}, 'graph', ${info.userId}, ${info.userName}, ${enc.ciphertext}, ${enc.keyVersion}, ${info.type}, ${info.scopes}, ${declined},
          ${info.expiresAt}, ${info.dataAccessExpiresAt}, 'active', now(), ${user.id}) returning id`;
      id = c.id;
    }
    await audit(tx, { brandId: null, tenantId: user.tenantId, actor: `user:${user.id}`, action: existing ? "connection.reconnected" : "connection.created", target: id, detail: { scopes: info.scopes, declined, token_type: info.type } });
    const permissionsChanged = !existing || [...existing.scopes].sort().join(",") !== [...info.scopes].sort().join(",");
    await startDiscovery(tx, id, user.tenantId, { permissionsChanged });
    return { connectionId: id, declined, reconnected: !!existing };
  });
}

export async function disconnect(connectionId: string, user: { id: string; tenantId: string; isTenantAdmin: boolean }): Promise<{ accounts: string[] }> {
  return withSystem(async (tx) => {
    const [c] = await tx<{ tenant_id: string; created_by: string | null }[]>`select tenant_id, created_by from meta_connections where id = ${connectionId}`;
    if (!c || c.tenant_id !== user.tenantId) throw new OAuthError("Connection not found");
    if (!user.isTenantAdmin && c.created_by !== user.id) throw new OAuthError("Only the person who connected it or a workspace admin can disconnect");
    return purgeConnection(tx, connectionId, `user:${user.id}`, "Disconnected by user");
  });
}

// ---------------------------------------------------------------- Meta callbacks (signed_request)
export function parseSignedRequest(signed: string, appSecret: string): { user_id: string; algorithm: string; issued_at?: number } {
  const [sigB64, payloadB64] = signed.split(".");
  if (!sigB64 || !payloadB64) throw new OAuthError("Malformed signed_request");
  const expected = createHmac("sha256", appSecret).update(payloadB64).digest();
  const got = Buffer.from(sigB64, "base64url");
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new OAuthError("signed_request signature mismatch");
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as { user_id?: string; algorithm?: string; issued_at?: number };
  if (payload.algorithm?.toUpperCase() !== "HMAC-SHA256" || !payload.user_id) throw new OAuthError("Unsupported signed_request");
  return payload as { user_id: string; algorithm: string; issued_at?: number };
}

/** User removed the app in Facebook settings: stop using the token at once and ask for a reconnect. */
export async function handleDeauthorize(signed: string): Promise<number> {
  const { user_id } = parseSignedRequest(signed, requireEnv("META_APP_SECRET"));
  return withSystem(async (tx) => {
    const cs = await tx<{ id: string; tenant_id: string }[]>`update meta_connections set status = 'revoked', status_detail = 'App removed by the user in Facebook settings', token_ciphertext = null
      where meta_user_id = ${user_id} and adapter = 'graph' and status <> 'disconnected' returning id, tenant_id`;
    for (const c of cs) {
      await audit(tx, { brandId: null, tenantId: c.tenant_id, actor: "system:meta_deauthorize", action: "connection.revoked", target: c.id, detail: {} });
      const brands = await tx<{ brand_id: string }[]>`select distinct ag.brand_id from asset_grants ag join meta_assets ma on ma.id = ag.asset_id where ma.connection_id = ${c.id}`;
      for (const b of brands)
        await raiseAlert(tx, { brandId: b.brand_id, severity: "critical", kind: "connection_revoked", title: "Meta access was removed", body: "The person who connected Meta removed this app's access. Reporting has stopped; automation cannot write. Reconnect to continue.", dedupeKey: `reconnect:${c.id}`, link: "/connections", suggestedAction: "Reconnect Meta from the Connections page." });
    }
    return cs.length;
  });
}

/** Meta Data Deletion Request callback: purge everything obtained through this person's tokens. */
export async function handleDataDeletion(signed: string): Promise<{ url: string; confirmation_code: string }> {
  const { user_id } = parseSignedRequest(signed, requireEnv("META_APP_SECRET"));
  const code = randomToken(12);
  await withSystem(async (tx) => {
    const cs = await tx<{ id: string }[]>`select id from meta_connections where meta_user_id = ${user_id} and adapter = 'graph'`;
    for (const c of cs) await purgeConnection(tx, c.id, "system:meta_data_deletion", "Meta data deletion request");
    await tx`insert into data_deletion_requests (confirmation_code, meta_user_id, connections_purged, status, completed_at)
      values (${code}, ${sha256Hex(user_id)}, ${cs.length}, 'completed', now())`;
  });
  return { url: `${env().APP_URL.replace(/\/$/, "")}/data-deletion?code=${code}`, confirmation_code: code };
}
