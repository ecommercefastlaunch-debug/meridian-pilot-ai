import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { decryptSecret, encryptSecret, randomToken, sha256Hex } from "@/lib/crypto";
import { withSystem, type Db } from "@/lib/db";
import { env, requireEnv } from "@/lib/env";
import { log } from "@/lib/log";
import { audit } from "@/domain/audit";
import { RestDriveClient, type DriveClient, type DriveFile } from "@/drive/client";

/**
 * "Sign in with Google" for the owner's own Drive.
 *
 * Scope is drive.file only: the app sees the files it uploaded itself and files the owner picks in
 * Google's own picker, nothing else in the Drive. The consent screen must be published ("In
 * production") or Google expires the sign-in after 7 days (docs/google-drive.md).
 *
 * Same safeguards as the Meta sign-in: a one-time state bound to the signed-in user and this
 * browser, PKCE, the code exchanged on the server only, the refresh token stored encrypted and
 * never logged or sent to the browser. Signing in again with the same Google account updates the
 * same connection.
 */
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/drive.file"] as const;
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const GOOGLE_STATE_COOKIE = "mab_google_state";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const STATE_TTL_MIN = 10;

export class GoogleOAuthError extends Error {}

export function googleRedirectUri(): string {
  return `${env().APP_URL.replace(/\/$/, "")}/api/google/oauth/callback`;
}

/** Google sign-in needs a client id and secret on this server and a live environment. */
export function googleSignInAvailable(): { ok: true } | { ok: false; reason: string } {
  const e = env();
  if (e.APP_ENV === "demo") return { ok: false, reason: "Live Google connections are switched off in demo mode." };
  if (!e.GOOGLE_OAUTH_CLIENT_ID || !e.GOOGLE_OAUTH_CLIENT_SECRET) return { ok: false, reason: "Google sign-in is not set up on this server yet: GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET are missing (docs/google-drive.md)." };
  return { ok: true };
}

/** The Drive folder every upload goes under, one per environment so staging never mixes with live. */
export function rootFolderName(appEnv = env().APP_ENV): string {
  return appEnv === "production" ? "Ads Pilot" : "Ads Pilot (staging)";
}

// PKCE verifier derived from the state and a server secret, so nothing extra is stored
function pkceVerifier(state: string): string {
  return createHmac("sha256", requireEnv("SESSION_SECRET")).update(`google-pkce:${state}`).digest("base64url");
}
const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export async function startGoogleOAuth(db: Db, user: { id: string; tenantId: string }): Promise<{ url: string; state: string }> {
  const avail = googleSignInAvailable();
  if (!avail.ok) throw new GoogleOAuthError(avail.reason);
  const state = randomToken(24);
  await db`insert into oauth_states (state_hash, tenant_id, user_id, environment, requested_scopes, provider, expires_at)
    values (${sha256Hex(state)}, ${user.tenantId}, ${user.id}, ${env().APP_ENV}, ${[...GOOGLE_SCOPES]}, 'google', now() + make_interval(mins => ${STATE_TTL_MIN}))`;
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_id", env().GOOGLE_OAUTH_CLIENT_ID!);
  u.searchParams.set("redirect_uri", googleRedirectUri());
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
  u.searchParams.set("state", state);
  u.searchParams.set("access_type", "offline"); // a refresh token, so the Mac can read files later
  u.searchParams.set("prompt", "consent"); // Google returns a refresh token only on consent
  u.searchParams.set("code_challenge", pkceChallenge(pkceVerifier(state)));
  u.searchParams.set("code_challenge_method", "S256");
  return { url: u.toString(), state };
}

export interface GoogleCallbackDeps {
  fetch?: typeof fetch;
  /** builds the Drive client used to create the "Ads Pilot" folder; tests pass a fixture */
  drive?: (identity: string, accessToken: string) => DriveClient;
}

async function postForm(f: typeof fetch, url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await f(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body), signal: AbortSignal.timeout(20_000) });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new GoogleOAuthError(`Google sign-in failed: ${String(j.error_description ?? j.error ?? `HTTP ${res.status}`)}`); // never the code or a token
  return j;
}

/**
 * Validate state, exchange the code, check that drive.file was granted, store the encrypted
 * refresh token and make sure the "Ads Pilot" folder exists in that Drive.
 */
export async function completeGoogleOAuth(
  input: { code: string | null; state: string | null; cookieState: string | undefined; error?: string | null },
  user: { id: string; tenantId: string },
  deps: GoogleCallbackDeps = {},
): Promise<{ connectionId: string; email: string; reconnected: boolean; folderReady: boolean }> {
  if (input.error) throw new GoogleOAuthError(input.error === "access_denied" ? "Google sign-in was cancelled. Nothing was connected." : `Google returned: ${input.error}`);
  if (!input.state || !input.code) throw new GoogleOAuthError("Missing code or state");
  if (!input.cookieState || input.cookieState.length !== input.state.length || !timingSafeEqual(Buffer.from(input.cookieState), Buffer.from(input.state))) {
    throw new GoogleOAuthError("State does not match this browser. Start the Google sign-in again.");
  }
  const avail = googleSignInAvailable();
  if (!avail.ok) throw new GoogleOAuthError(avail.reason);
  const f = deps.fetch ?? fetch;
  const st = await withSystem(async (tx) => {
    const [row] = await tx<{ user_id: string; tenant_id: string; environment: string }[]>`
      update oauth_states set consumed_at = now()
      where state_hash = ${sha256Hex(input.state!)} and provider = 'google' and consumed_at is null and expires_at > now()
      returning user_id, tenant_id, environment`;
    return row;
  });
  if (!st) throw new GoogleOAuthError("This sign-in link expired or was already used. Start again.");
  if (st.user_id !== user.id || st.tenant_id !== user.tenantId) throw new GoogleOAuthError("This sign-in was started by a different user.");
  if (st.environment !== env().APP_ENV) throw new GoogleOAuthError("This sign-in was started in a different environment.");

  const e = env();
  const tok = await postForm(f, TOKEN_URL, {
    grant_type: "authorization_code",
    code: input.code,
    client_id: e.GOOGLE_OAUTH_CLIENT_ID!,
    client_secret: e.GOOGLE_OAUTH_CLIENT_SECRET!,
    redirect_uri: googleRedirectUri(),
    code_verifier: pkceVerifier(input.state),
  });
  const accessToken = String(tok.access_token ?? "");
  const refreshToken = String(tok.refresh_token ?? "");
  const granted = String(tok.scope ?? "").split(" ");
  if (!accessToken) throw new GoogleOAuthError("Google did not return an access token");
  if (!granted.includes(DRIVE_FILE_SCOPE)) throw new GoogleOAuthError("Google Drive access was not allowed. Sign in again and tick \"See, edit, create and delete only the specific Google Drive files you use with this app\".");
  if (!refreshToken) throw new GoogleOAuthError("Google did not return lasting access. Remove Ads Pilot under your Google Account → Security → Third-party access, then sign in again.");

  const infoRes = await f(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20_000) });
  const info = (await infoRes.json().catch(() => ({}))) as { sub?: string; email?: string; email_verified?: boolean };
  if (!infoRes.ok || !info.sub || !info.email) throw new GoogleOAuthError("Google did not say which account signed in. Try again.");
  const enc = encryptSecret(refreshToken);

  const saved = await withSystem(async (tx) => {
    const [existing] = await tx<{ id: string; root_folder_id: string | null }[]>`select id, root_folder_id from google_connections
      where tenant_id = ${user.tenantId} and environment = ${e.APP_ENV} and google_sub = ${info.sub!}`;
    let id: string;
    if (existing) {
      id = existing.id;
      await tx`update google_connections set credential_ciphertext = ${enc.ciphertext}, credential_key_version = ${enc.keyVersion}, identity_email = ${info.email!},
        scopes = ${granted}, status = 'active', status_detail = null, last_checked_at = now(), updated_at = now() where id = ${id}`;
    } else {
      const [c] = await tx<{ id: string }[]>`insert into google_connections (tenant_id, kind, environment, identity_email, credential_ciphertext, credential_key_version, scopes, google_sub, last_checked_at, created_by)
        values (${user.tenantId}, 'oauth_user', ${e.APP_ENV}, ${info.email!}, ${enc.ciphertext}, ${enc.keyVersion}, ${granted}, ${info.sub!}, now(), ${user.id}) returning id`;
      id = c.id;
    }
    await audit(tx, { brandId: null, tenantId: user.tenantId, actor: `user:${user.id}`, action: existing ? "google.reconnected" : "google.connected", target: id, detail: { scopes: granted } });
    return { id, rootFolderId: existing?.root_folder_id ?? null, reconnected: !!existing };
  });

  let folderReady = false;
  try {
    const client = deps.drive ? deps.drive(info.email, accessToken) : new RestDriveClient(info.email, async () => accessToken);
    const root = await ensureRootFolder(client, saved.rootFolderId);
    await withSystem((tx) => tx`update google_connections set root_folder_id = ${root.id}, updated_at = now() where id = ${saved.id}`);
    folderReady = true;
  } catch (err) {
    // the sign-in itself is saved; the folder is created again on the next upload
    log.warn("google.root_folder failed", { connection: saved.id, error: err instanceof Error ? err.message : String(err) });
  }
  return { connectionId: saved.id, email: info.email, reconnected: saved.reconnected, folderReady };
}

/** Reuse the app's "Ads Pilot" folder if it is still there (not trashed), otherwise create it. */
export async function ensureRootFolder(client: DriveClient, existingId: string | null): Promise<DriveFile> {
  if (existingId) {
    const f = await client.getFile(existingId);
    if (f && !f.trashed && f.mimeType === "application/vnd.google-apps.folder") return f;
  }
  return client.createFolder(rootFolderName(), null, { adsPilot: "root", env: env().APP_ENV });
}

/**
 * Mark a sign-in as broken when Google refuses its refresh token (revoked, expired, password
 * reset, or the OAuth client changed). Uploads and downloads stop and the dashboard asks to reconnect.
 */
export async function markGoogleBroken(connectionId: string, reason: string): Promise<void> {
  const detail = /invalid_client|unauthorized_client/.test(reason)
    ? "The Google OAuth client id or secret on this server no longer matches. Check GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET, then reconnect Google."
    : "Google sign-in expired or was removed. Reconnect Google to keep uploading.";
  await withSystem(async (tx) => {
    const [c] = await tx<{ tenant_id: string; status: string }[]>`update google_connections set status = 'error', status_detail = ${detail}, last_checked_at = now(), updated_at = now()
      where id = ${connectionId} and status = 'active' returning tenant_id, status`;
    if (c) await audit(tx, { brandId: null, tenantId: c.tenant_id, actor: "system", action: "google.signin_broken", target: connectionId, detail: { detail } });
  });
}

/** Disconnect: ask Google to revoke the token (best effort), then forget it here. Files in Drive stay. */
export async function disconnectGoogle(connectionId: string, user: { id: string; tenantId: string }, deps: { fetch?: typeof fetch } = {}): Promise<void> {
  const [c] = await withSystem((tx) => tx<{ tenant_id: string; kind: string; credential_ciphertext: string | null; credential_key_version: number | null }[]>`
    select tenant_id, kind, credential_ciphertext, credential_key_version from google_connections where id = ${connectionId}`);
  if (!c || c.tenant_id !== user.tenantId) throw new GoogleOAuthError("Google connection not found");
  if (c.kind === "oauth_user" && c.credential_ciphertext) {
    try {
      const token = decryptSecret(c.credential_ciphertext, c.credential_key_version!);
      await (deps.fetch ?? fetch)(REVOKE_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(15_000) });
    } catch (err) {
      log.warn("google.revoke failed", { connection: connectionId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  await withSystem(async (tx) => {
    await tx`update google_connections set status = 'revoked', status_detail = 'Disconnected by an owner', credential_ciphertext = null, credential_key_version = null, updated_at = now() where id = ${connectionId}`;
    await audit(tx, { brandId: null, tenantId: user.tenantId, actor: `user:${user.id}`, action: "google.disconnected", target: connectionId, detail: {} });
  });
}

