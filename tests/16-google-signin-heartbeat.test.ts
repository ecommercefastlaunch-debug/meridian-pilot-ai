import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, freshDemo } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { resetEnvCache } from "@/lib/env";
import { decryptSecret } from "@/lib/crypto";
import { redact } from "@/lib/log";
import { completeGoogleOAuth, disconnectGoogle, DRIVE_FILE_SCOPE, rootFolderName, startGoogleOAuth } from "@/server/google-oauth";
import { completeOAuth, startOAuth } from "@/server/meta-oauth";
import { driveClientFor } from "@/drive/inbox";
import type { DriveClient, DriveFile } from "@/drive/client";
import { beat } from "@/worker/heartbeat";
import { ONLINE_WINDOW_MS, waitingJobs, workerState, workerStatus } from "@/ui/worker-status";

let ids: DemoIds;
const owner = () => ({ id: ids.users.owner, tenantId: ids.tenantId, isTenantAdmin: true });

beforeAll(async () => {
  ids = await freshDemo();
  Object.assign(process.env, { APP_URL: "http://localhost:3200", META_APP_ID: "123", META_APP_SECRET: "test-app-secret" });
  delete process.env.GOOGLE_OAUTH_CLIENT_ID;
  delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  resetEnvCache();
});
afterAll(() => {
  process.env.APP_ENV = "demo";
  delete process.env.GOOGLE_OAUTH_CLIENT_ID;
  delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  resetEnvCache();
});
afterEach(() => vi.restoreAllMocks());

/** Stands in for Google's token and userinfo endpoints. */
function googleFetch(o: { scope?: string; refresh?: boolean; sub?: string; calls?: string[] } = {}) {
  return (async (u: URL | string, init?: RequestInit) => {
    const url = String(u);
    o.calls?.push(`${url} ${init?.body instanceof URLSearchParams ? init.body.toString() : ""}`);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({
        access_token: "ya29.ACCESS-TOKEN-FOR-TESTS-0123456789",
        expires_in: 3599,
        scope: o.scope ?? `openid https://www.googleapis.com/auth/userinfo.email ${DRIVE_FILE_SCOPE}`,
        ...(o.refresh === false ? {} : { refresh_token: "1//0REFRESH-TOKEN-FOR-TESTS-0123456789" }),
      }), { status: 200 });
    }
    if (url.startsWith("https://openidconnect.googleapis.com/v1/userinfo")) return new Response(JSON.stringify({ sub: o.sub ?? "google-sub-1", email: "owner@example.com", email_verified: true }), { status: 200 });
    if (url.startsWith("https://oauth2.googleapis.com/revoke")) return new Response("{}", { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

/** A tiny in-memory Drive that records which folders were created. */
function memoryDrive(created: string[], existing = new Map<string, DriveFile>()) {
  return (identity: string): DriveClient => ({
    identity,
    getFile: async (id: string) => existing.get(id) ?? null,
    createFolder: async (name: string) => {
      const f = { id: `folder-${created.length + 1}`, name, mimeType: "application/vnd.google-apps.folder", trashed: false };
      created.push(name);
      existing.set(f.id, f);
      return f;
    },
  }) as unknown as DriveClient;
}

describe("Sign in with Google (drive.file)", () => {
  it("is off in demo mode and when the OAuth client is missing", async () => {
    await expect(startGoogleOAuth(db(), owner())).rejects.toThrow(/demo mode/);
    process.env.APP_ENV = "preview";
    resetEnvCache();
    await expect(startGoogleOAuth(db(), owner())).rejects.toThrow(/GOOGLE_OAUTH_CLIENT_ID/);
  });

  it("asks only for drive.file, offline access and PKCE", async () => {
    Object.assign(process.env, { APP_ENV: "preview", GOOGLE_OAUTH_CLIENT_ID: "client-id.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "client-secret" });
    resetEnvCache();
    const { url } = await startGoogleOAuth(db(), owner());
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("scope")!.split(" ")).toEqual(["openid", "email", DRIVE_FILE_SCOPE]);
    expect(u.searchParams.get("scope")).not.toMatch(/drive\.readonly|auth\/drive( |$)/);
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toBe("http://localhost:3200/api/google/oauth/callback");
    expect(u.searchParams.has("login_hint")).toBe(false);
  });

  it("checks state, keeps Meta and Google links apart, and stores the token encrypted", async () => {
    const created: string[] = [];
    const calls: string[] = [];
    const deps = { fetch: googleFetch({ calls }), drive: memoryDrive(created) };
    const s = await startGoogleOAuth(db(), owner());
    await expect(completeGoogleOAuth({ code: "c", state: s.state, cookieState: "x".repeat(s.state.length) }, owner(), deps)).rejects.toThrow(/does not match this browser/);
    // the state is still unused: a mismatched browser never reaches the database
    await expect(completeGoogleOAuth({ code: "c", state: s.state, cookieState: s.state }, { id: ids.users.viewer, tenantId: ids.tenantId }, deps)).rejects.toThrow(/different user/);
    await expect(completeGoogleOAuth({ code: "c", state: s.state, cookieState: s.state }, owner(), deps)).rejects.toThrow(/expired or was already used/);

    // a Meta sign-in link cannot finish a Google sign-in, and the other way round
    const meta = await startOAuth(db(), owner());
    await expect(completeGoogleOAuth({ code: "c", state: meta.state, cookieState: meta.state }, owner(), deps)).rejects.toThrow(/expired or was already used/);
    const g = await startGoogleOAuth(db(), owner());
    await expect(completeOAuth({ code: "c", state: g.state, cookieState: g.state }, owner(), { fetch: deps.fetch })).rejects.toThrow(/expired or was already used/);

    const fresh = await startGoogleOAuth(db(), owner());
    const r = await completeGoogleOAuth({ code: "c", state: fresh.state, cookieState: fresh.state }, owner(), deps);
    expect(r).toMatchObject({ email: "owner@example.com", reconnected: false, folderReady: true });
    expect(created).toEqual([rootFolderName("preview")]);
    expect(rootFolderName("preview")).toBe("Ads Pilot (staging)");
    expect(rootFolderName("production")).toBe("Ads Pilot");

    // PKCE: the verifier sent with the code matches the challenge in the sign-in link
    const tokenCall = calls.find((c) => c.startsWith("https://oauth2.googleapis.com/token"))!;
    const verifier = new URLSearchParams(tokenCall.split(" ")[1]).get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(new URL(fresh.url).searchParams.get("code_challenge"));

    const [c] = await db()<{ kind: string; environment: string; credential_ciphertext: string; credential_key_version: number; root_folder_id: string; google_sub: string; status: string }[]>`
      select kind, environment, credential_ciphertext, credential_key_version, root_folder_id, google_sub, status from google_connections where id = ${r.connectionId}`;
    expect(c).toMatchObject({ kind: "oauth_user", environment: "preview", root_folder_id: "folder-1", google_sub: "google-sub-1", status: "active" });
    expect(c.credential_ciphertext).not.toContain("REFRESH");
    expect(decryptSecret(c.credential_ciphertext, c.credential_key_version)).toBe("1//0REFRESH-TOKEN-FOR-TESTS-0123456789");
    const audits = await db()<{ detail: unknown }[]>`select detail from audit_log where target = ${r.connectionId}`;
    expect(JSON.stringify(audits)).not.toMatch(/REFRESH|ACCESS-TOKEN|ya29/);

    // signing in again with the same Google account updates it and keeps the same folder
    const again = await startGoogleOAuth(db(), owner());
    const r2 = await completeGoogleOAuth({ code: "c2", state: again.state, cookieState: again.state }, owner(), deps);
    expect(r2).toMatchObject({ connectionId: r.connectionId, reconnected: true, folderReady: true });
    expect(created).toHaveLength(1);
  });

  it("refuses a sign-in without Drive access or without lasting access", async () => {
    const noDrive = await startGoogleOAuth(db(), owner());
    await expect(completeGoogleOAuth({ code: "c", state: noDrive.state, cookieState: noDrive.state }, owner(), { fetch: googleFetch({ scope: "openid email" }), drive: memoryDrive([]) })).rejects.toThrow(/Drive access was not allowed/);
    const noRefresh = await startGoogleOAuth(db(), owner());
    await expect(completeGoogleOAuth({ code: "c", state: noRefresh.state, cookieState: noRefresh.state }, owner(), { fetch: googleFetch({ refresh: false }), drive: memoryDrive([]) })).rejects.toThrow(/lasting access/);
    await expect(completeGoogleOAuth({ code: null, state: null, cookieState: undefined, error: "access_denied" }, owner())).rejects.toThrow(/cancelled/);
  });

  it("asks to reconnect when Google refuses the stored sign-in, and disconnects cleanly", async () => {
    const s = await startGoogleOAuth(db(), owner());
    const r = await completeGoogleOAuth({ code: "c", state: s.state, cookieState: s.state }, owner(), { fetch: googleFetch({ sub: "google-sub-2" }), drive: memoryDrive([]) });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), { status: 400 }));
    const client = await driveClientFor(db(), r.connectionId);
    await expect(client.getFile("anything")).rejects.toThrow(/invalid_grant/);
    const [broken] = await db()<{ status: string; status_detail: string }[]>`select status, status_detail from google_connections where id = ${r.connectionId}`;
    expect(broken).toEqual({ status: "error", status_detail: expect.stringMatching(/Reconnect Google/) });
    await expect(driveClientFor(db(), r.connectionId)).rejects.toThrow(/reconnect/);
    vi.restoreAllMocks();

    const calls: string[] = [];
    await disconnectGoogle(r.connectionId, owner(), { fetch: googleFetch({ calls }) });
    expect(calls.some((c) => c.startsWith("https://oauth2.googleapis.com/revoke"))).toBe(true);
    const [gone] = await db()<{ status: string; credential_ciphertext: string | null }[]>`select status, credential_ciphertext from google_connections where id = ${r.connectionId}`;
    expect(gone).toEqual({ status: "revoked", credential_ciphertext: null });
    await expect(disconnectGoogle(r.connectionId, { id: ids.users.owner, tenantId: "00000000-0000-0000-0000-000000000000" })).rejects.toThrow(/not found/);
  });

  it("never logs Google tokens", () => {
    const out = JSON.stringify(redact({ message: "got ya29.ACCESS-TOKEN-FOR-TESTS-0123456789 and 1//0REFRESH-TOKEN-FOR-TESTS-0123456789" }));
    expect(out).not.toMatch(/ACCESS-TOKEN|REFRESH-TOKEN/);
  });
});

describe("Mac worker heartbeat", () => {
  it("is online within two minutes of its last check-in", () => {
    const now = new Date("2026-12-11T10:00:00Z");
    expect(workerState(null, now)).toBe("never");
    expect(workerState(new Date(now.getTime() - 30_000), now)).toBe("online");
    expect(workerState(new Date(now.getTime() - ONLINE_WINDOW_MS - 1), now)).toBe("offline");
  });

  it("records check-ins per worker and reports the newest for the environment", async () => {
    process.env.APP_ENV = "demo";
    resetEnvCache();
    await db()`delete from worker_heartbeats`;
    expect((await workerStatus(db(), "preview")).state).toBe("never");
    const startedAt = new Date(Date.now() - 3_600_000);
    await beat(db(), { workerId: "mac-a-staging", environment: "preview", startedAt, version: "abc1234" });
    await beat(db(), { workerId: "mac-a-staging", environment: "preview", startedAt, version: "abc1234" }); // same row again
    await db()`insert into worker_heartbeats (worker_id, environment, host, pid, started_at, last_seen_at) values ('old-mac', 'preview', 'old', 1, now() - interval '2 days', now() - interval '1 day')`;
    const st = await workerStatus(db(), "preview");
    expect(st).toMatchObject({ state: "online", version: "abc1234" });
    expect((await db()`select 1 from worker_heartbeats where worker_id = 'mac-a-staging'`).length).toBe(1);
    expect((await workerStatus(db(), "production")).state).toBe("never");
    await db()`update worker_heartbeats set last_seen_at = now() - interval '10 minutes'`;
    expect((await workerStatus(db(), "preview")).state).toBe("offline");
  });

  it("counts only work that is due now as waiting for the Mac", async () => {
    const brandId = ids.brands.masterclass;
    await db()`delete from jobs where brand_id = ${brandId} and status in ('queued','running')`;
    await db()`insert into jobs (brand_id, tenant_id, kind, lane, idempotency_key, status, run_after) values
      (${brandId}, ${ids.tenantId}, 'sync_insights', 'meta:x', 'due-now-1', 'queued', now() - interval '1 minute'),
      (${brandId}, ${ids.tenantId}, 'sync_insights', 'meta:x', 'later-1', 'queued', now() + interval '1 hour')`;
    expect(await waitingJobs(db(), brandId)).toBe(1);
  });
});
