import { createHash } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { randomToken, sha256Hex } from "@/lib/crypto";
import { audit } from "@/domain/audit";
import type { Role } from "@/server/auth";

/**
 * OAuth 2.1 for the remote MCP connector (Claude custom connector). Authorization code + PKCE (S256)
 * only, public clients, dynamic client registration, short-lived access tokens, rotating refresh
 * tokens. Tokens are stored as hashes. What a token can touch is fixed at consent time
 * (user, tenant, chosen brands, scopes) and re-checked against the user's current roles on every call.
 */

export const SCOPES = ["schedule:read", "schedule:request", "cycle:operate"] as const;
export type Scope = (typeof SCOPES)[number];
export const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 86_400;
const CODE_TTL_S = 300;

export class OAuthFlowError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export const baseUrl = () => env().APP_URL.replace(/\/$/, "");
export const resourceUrl = () => `${baseUrl()}/api/mcp`;

export function authServerMetadata() {
  const b = baseUrl();
  return {
    issuer: b,
    authorization_endpoint: `${b}/mcp/authorize`,
    token_endpoint: `${b}/api/mcp/oauth/token`,
    registration_endpoint: `${b}/api/mcp/oauth/register`,
    revocation_endpoint: `${b}/api/mcp/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SCOPES],
  };
}

export function protectedResourceMetadata() {
  return { resource: resourceUrl(), authorization_servers: [baseUrl()], scopes_supported: [...SCOPES], bearer_methods_supported: ["header"], resource_name: "Ads Autopilot" };
}

function validRedirect(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

export async function registerClient(body: { client_name?: unknown; redirect_uris?: unknown }) {
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 5 || !uris.every(validRedirect)) throw new OAuthFlowError("invalid_redirect_uri", "redirect_uris must be 1-5 https (or localhost) URLs");
  const name = String(body.client_name ?? "MCP client").slice(0, 100);
  const clientId = `mcp_${randomToken(16)}`;
  await withSystem((tx) => tx`insert into mcp_clients (client_id, client_name, redirect_uris) values (${clientId}, ${name}, ${uris})`);
  return { client_id: clientId, client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
}

export async function getClient(db: Db, clientId: string) {
  const [c] = await db<{ client_id: string; client_name: string; redirect_uris: string[] }[]>`select * from mcp_clients where client_id = ${clientId}`;
  return c ?? null;
}

export async function issueCode(db: Db, i: { clientId: string; userId: string; tenantId: string; brandIds: string[]; scopes: Scope[]; codeChallenge: string; redirectUri: string; resource: string | null }): Promise<string> {
  const c = await getClient(db, i.clientId);
  if (!c || !c.redirect_uris.includes(i.redirectUri)) throw new OAuthFlowError("invalid_request", "Unknown client or redirect URI");
  if (!/^[A-Za-z0-9_-]{43}$/.test(i.codeChallenge)) throw new OAuthFlowError("invalid_request", "PKCE S256 code_challenge required");
  if (!i.brandIds.length) throw new OAuthFlowError("invalid_request", "Choose at least one brand");
  const code = randomToken(32);
  await db`insert into mcp_auth_codes (code_hash, client_id, user_id, tenant_id, brand_ids, scopes, code_challenge, redirect_uri, resource, expires_at)
    values (${sha256Hex(code)}, ${i.clientId}, ${i.userId}, ${i.tenantId}, ${i.brandIds}, ${i.scopes}, ${i.codeChallenge}, ${i.redirectUri}, ${i.resource}, now() + ${`${CODE_TTL_S} seconds`}::interval)`;
  for (const b of i.brandIds) await audit(db, { brandId: b, actor: `user:${i.userId}`, action: "mcp.authorized", target: i.clientId, detail: { client: c.client_name, scopes: i.scopes } });
  return code;
}

async function mint(db: Db, g: { clientId: string; userId: string; tenantId: string; brandIds: string[]; scopes: string[] }) {
  const access = `mat_${randomToken(32)}`;
  const refresh = `mrt_${randomToken(32)}`;
  await db`insert into mcp_tokens (access_hash, refresh_hash, client_id, user_id, tenant_id, brand_ids, scopes, expires_at, refresh_expires_at)
    values (${sha256Hex(access)}, ${sha256Hex(refresh)}, ${g.clientId}, ${g.userId}, ${g.tenantId}, ${g.brandIds}, ${g.scopes}, now() + ${`${ACCESS_TTL_S} seconds`}::interval, now() + ${`${REFRESH_TTL_S} seconds`}::interval)`;
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: g.scopes.join(" ") };
}

export async function exchange(form: URLSearchParams) {
  const grant = form.get("grant_type");
  const r = await withSystem(async (tx): Promise<Awaited<ReturnType<typeof mint>> | { reuse: true }> => {
    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      const [c] = await tx<{ client_id: string; user_id: string; tenant_id: string; brand_ids: string[]; scopes: string[]; code_challenge: string; redirect_uri: string; resource: string | null; expires_at: Date; used_at: Date | null }[]>`
        select * from mcp_auth_codes where code_hash = ${sha256Hex(code)} for update`;
      if (!c || c.used_at || c.expires_at < new Date()) throw new OAuthFlowError("invalid_grant", "Code is invalid, expired or already used");
      if (c.client_id !== form.get("client_id") || c.redirect_uri !== form.get("redirect_uri")) throw new OAuthFlowError("invalid_grant", "Client or redirect URI mismatch");
      if (c.resource && form.get("resource") && form.get("resource") !== c.resource) throw new OAuthFlowError("invalid_target", "Resource mismatch");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (verifier.length < 43 || challenge !== c.code_challenge) throw new OAuthFlowError("invalid_grant", "PKCE verification failed");
      await tx`update mcp_auth_codes set used_at = now() where code_hash = ${sha256Hex(code)}`;
      return mint(tx, { clientId: c.client_id, userId: c.user_id, tenantId: c.tenant_id, brandIds: c.brand_ids, scopes: c.scopes });
    }
    if (grant === "refresh_token") {
      const rt = form.get("refresh_token") ?? "";
      const [t] = await tx<{ id: string; client_id: string; user_id: string; tenant_id: string; brand_ids: string[]; scopes: string[]; refresh_expires_at: Date | null; revoked_at: Date | null }[]>`
        select * from mcp_tokens where refresh_hash = ${sha256Hex(rt)} for update`;
      if (!t || t.revoked_at || !t.refresh_expires_at || t.refresh_expires_at < new Date() || t.client_id !== form.get("client_id")) {
        // reuse of a rotated refresh token revokes the whole grant (committed before the error is returned)
        if (t?.revoked_at) {
          await tx`update mcp_tokens set revoked_at = coalesce(revoked_at, now()) where client_id = ${t.client_id} and user_id = ${t.user_id}`;
          return { reuse: true as const };
        }
        throw new OAuthFlowError("invalid_grant", "Refresh token is invalid");
      }
      await tx`update mcp_tokens set revoked_at = now() where id = ${t.id}`;
      return mint(tx, { clientId: t.client_id, userId: t.user_id, tenantId: t.tenant_id, brandIds: t.brand_ids, scopes: t.scopes });
    }
    throw new OAuthFlowError("unsupported_grant_type", "Use authorization_code or refresh_token");
  });
  if ("reuse" in r) throw new OAuthFlowError("invalid_grant", "Refresh token is invalid");
  return r;
}

export async function revoke(token: string) {
  await withSystem((tx) => tx`update mcp_tokens set revoked_at = now() where (access_hash = ${sha256Hex(token)} or refresh_hash = ${sha256Hex(token)}) and revoked_at is null`);
}

export interface McpPrincipal {
  userId: string;
  tenantId: string;
  clientId: string;
  scopes: Set<string>;
  /** brand id -> the user's CURRENT role, limited to brands granted at consent */
  roles: Map<string, Role>;
}

export async function principalFor(authHeader: string | null): Promise<McpPrincipal | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader ?? "");
  if (!m) return null;
  return withSystem(async (tx) => {
    const [t] = await tx<{ user_id: string; tenant_id: string; client_id: string; brand_ids: string[]; scopes: string[] }[]>`
      select t.user_id, t.tenant_id, t.client_id, t.brand_ids, t.scopes from mcp_tokens t join users u on u.id = t.user_id
      where t.access_hash = ${sha256Hex(m[1])} and t.revoked_at is null and t.expires_at > now() and u.disabled_at is null`;
    if (!t) return null;
    const ms = await tx<{ brand_id: string; role: Role }[]>`select m.brand_id, m.role from brand_memberships m join brands b on b.id = m.brand_id
      where m.user_id = ${t.user_id} and b.tenant_id = ${t.tenant_id} and b.status <> 'archived' and m.brand_id = any(${t.brand_ids})`;
    return { userId: t.user_id, tenantId: t.tenant_id, clientId: t.client_id, scopes: new Set(t.scopes), roles: new Map(ms.map((x) => [x.brand_id, x.role])) };
  });
}
