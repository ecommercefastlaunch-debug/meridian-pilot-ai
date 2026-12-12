import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { DEMO_PASSWORD, DEMO_USERS } from "@/demo/seed";
import { resetEnvCache } from "@/lib/env";
import { decryptSecret } from "@/lib/crypto";
import { AuthError, login, logout, requireRole, userFromToken } from "@/server/auth";
import { completeOAuth, handleDataDeletion, handleDeauthorize, OAuthError, parseSignedRequest, startOAuth } from "@/server/meta-oauth";
import { discoverPage } from "@/domain/sync";
import { GraphAdapter } from "@/meta/graph-adapter";
import type { MetaAdapter } from "@/meta/types";
import { handleCrmImport, handleMetaWebhook, InboundError, signCrmPayload, verifyWebhookSubscription } from "@/server/inbound";

let ids: DemoIds;
const APP_SECRET = "test-app-secret";
const signed = (payload: object, secret = APP_SECRET) => {
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${createHmac("sha256", secret).update(p).digest("base64url")}.${p}`;
};

beforeAll(async () => {
  ids = await freshDemo();
  Object.assign(process.env, { META_APP_ID: "123", META_APP_SECRET: APP_SECRET, META_WEBHOOK_VERIFY_TOKEN: "verify-me", APP_URL: "http://localhost:3200" });
  resetEnvCache();
});
afterAll(() => {
  process.env.APP_ENV = "demo";
  resetEnvCache();
});

describe("password sessions and roles", () => {
  it("logs in, resolves brand roles, and revokes on logout", async () => {
    const s = await login(DEMO_USERS.approver, DEMO_PASSWORD);
    const u = await userFromToken(s.token);
    expect(u!.roles[ids.brands.masterclass]).toBe("approver");
    expect(() => requireRole(u!, ids.brands.masterclass, ["owner"])).toThrow(/owner role/);
    const [row] = await db()<{ token_hash: string }[]>`select token_hash from sessions where user_id = ${u!.id}`;
    expect(row.token_hash).not.toContain(s.token); // only the hash is stored
    await logout(s.token);
    expect(await userFromToken(s.token)).toBeNull();
  });

  it("does not reveal brands the user cannot see", async () => {
    const s = await login(DEMO_USERS.viewer, DEMO_PASSWORD);
    const u = (await userFromToken(s.token))!;
    const other = Object.values(ids.brands).find((b) => !u.roles[b]);
    if (other) {
      try {
        requireRole(u, other, ["viewer"]);
        expect.unreachable();
      } catch (e) {
        expect((e as AuthError).status).toBe(404);
      }
    }
  });

  it("locks an email after repeated failures", async () => {
    for (let i = 0; i < 8; i++) await expect(login(DEMO_USERS.operator, "wrong-password")).rejects.toThrow(/incorrect/);
    await expect(login(DEMO_USERS.operator, DEMO_PASSWORD)).rejects.toThrow(/Too many failed attempts/);
  });
});

describe("Meta OAuth", () => {
  const owner = () => ({ id: ids.users.owner, tenantId: ids.tenantId, isTenantAdmin: true });
  const fakeFetch = (async (u: URL | string) => {
    const url = new URL(String(u));
    const body = url.searchParams.get("grant_type") === "fb_exchange_token" ? { access_token: "LONG-LIVED-TOKEN", expires_in: 5_184_000 } : { access_token: "SHORT-TOKEN" };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const inspect = async () => ({ valid: true, userId: "meta-user-1", userName: "RD", scopes: ["ads_read", "business_management", "pages_show_list"], expiresAt: new Date(Date.now() + 60 * 86_400_000), dataAccessExpiresAt: null, type: "user" as const });

  it("is disabled in demo mode, so fixtures never stand in for a live connection", async () => {
    await expect(startOAuth(db(), owner())).rejects.toThrow(/demo adapter/);
  });

  it("starts read-only and validates state, browser binding, user and single use", async () => {
    process.env.APP_ENV = "preview";
    resetEnvCache();
    const { url, state } = await startOAuth(db(), owner());
    const u = new URL(url);
    expect(u.searchParams.get("scope")!.split(",")).not.toContain("ads_management");
    expect(u.searchParams.get("redirect_uri")).toBe("http://localhost:3200/api/meta/oauth/callback");
    await expect(completeOAuth({ code: "c", state, cookieState: "x".repeat(state.length) }, owner(), { fetch: fakeFetch, inspect })).rejects.toThrow(/does not match this browser/);
    await expect(completeOAuth({ code: "c", state, cookieState: state }, { id: ids.users.viewer, tenantId: ids.tenantId }, { fetch: fakeFetch, inspect })).rejects.toThrow(/different user/);
    // the failed attempt above consumed the state: links are single-use
    await expect(completeOAuth({ code: "c", state, cookieState: state }, owner(), { fetch: fakeFetch, inspect })).rejects.toThrow(/expired or was already used/);

    const fresh = await startOAuth(db(), owner());
    const r = await completeOAuth({ code: "c", state: fresh.state, cookieState: fresh.state }, owner(), { fetch: fakeFetch, inspect });
    expect(r.declined).toEqual(["pages_read_engagement", "instagram_basic"]);
    const [c] = await db()<{ token_ciphertext: string; token_key_version: number; environment: string; adapter: string }[]>`select token_ciphertext, token_key_version, environment, adapter from meta_connections where id = ${r.connectionId}`;
    expect(c).toMatchObject({ environment: "preview", adapter: "graph" });
    expect(c.token_ciphertext).not.toContain("LONG");
    expect(decryptSecret(c.token_ciphertext, c.token_key_version)).toBe("LONG-LIVED-TOKEN");
    expect((await db()`select 1 from jobs where kind = 'discover_assets' and payload->>'connectionId' = ${r.connectionId}`).length).toBe(1);
    const audits = await db()<{ detail: Record<string, unknown> }[]>`select detail from audit_log where action = 'connection.created' and target = ${r.connectionId}`;
    expect(JSON.stringify(audits)).not.toMatch(/TOKEN/);

    // reconnecting the same Meta user updates the same connection
    const again = await startOAuth(db(), owner());
    const r2 = await completeOAuth({ code: "c2", state: again.state, cookieState: again.state }, owner(), { fetch: fakeFetch, inspect });
    expect(r2).toMatchObject({ connectionId: r.connectionId, reconnected: true });
  });

  it("discovers ad accounts without listing businesses when business_management is declined", async () => {
    const s = await startOAuth(db(), owner());
    // asked for, so Business Managers can be shown; the person may still decline it
    expect(new URL(s.url).searchParams.get("scope")!.split(",")).toContain("business_management");
    const readOnly = async () => ({ ...(await inspect()), userId: "meta-user-readonly", scopes: ["ads_read", "pages_show_list", "pages_read_engagement"] });
    const r = await completeOAuth({ code: "c", state: s.state, cookieState: s.state }, owner(), { fetch: fakeFetch, inspect: readOnly });
    expect(r.declined).toEqual(["instagram_basic", "business_management"]);
    const asked: string[] = [];
    const factory = async () => ({ discoverAssets: async (kind: string) => { asked.push(kind); throw new Error("me/businesses needs business_management"); } }) as unknown as MetaAdapter;
    await expect(discoverPage(r.connectionId, "business", null, null, factory)).resolves.toEqual({ upserted: 0, next: null });
    expect(asked).toEqual([]);
    const next = await db()<{ kind: string }[]>`select payload->>'kind' as kind from jobs where kind = 'discover_assets' and payload->>'connectionId' = ${r.connectionId} and payload->>'kind' = 'ad_account'`;
    expect(next.length).toBe(1);
  });

  it("reads every page again when the same lists are discovered a second time", async () => {
    const s = await startOAuth(db(), owner());
    const other = async () => ({ ...(await inspect()), userId: "meta-user-rescan", scopes: ["ads_read", "pages_show_list", "pages_read_engagement"] });
    const r = await completeOAuth({ code: "c", state: s.state, cookieState: s.state }, owner(), { fetch: fakeFetch, inspect: other });
    // Meta hands back the same cursor each time an unchanged list is read
    const factory = async () => ({
      discoverAssets: async (kind: string, cursor: string | null) => cursor
        ? { items: [{ kind, metaId: "act_rescan_2", name: "Second page" }], nextCursor: null }
        : { items: [{ kind, metaId: "act_rescan_1", name: "First page" }], nextCursor: "SAME-CURSOR" },
    }) as unknown as MetaAdapter;
    const nextPages = async () => (await db()`select 1 from jobs where kind = 'discover_assets' and payload->>'connectionId' = ${r.connectionId} and payload->>'kind' = 'ad_account' and payload->>'cursor' = 'SAME-CURSOR'`).length;
    await discoverPage(r.connectionId, "ad_account", null, null, factory);
    expect(await nextPages()).toBe(1);
    await discoverPage(r.connectionId, "ad_account", null, null, factory);
    expect(await nextPages()).toBe(2);
    // the follow-up job keeps its run, so its own follow-ups stay in that run
    const [job] = await db()<{ payload: { run: string } }[]>`select payload from jobs where kind = 'discover_assets' and payload->>'connectionId' = ${r.connectionId} and payload->>'cursor' = 'SAME-CURSOR' order by created_at desc limit 1`;
    await discoverPage(r.connectionId, "ad_account", "SAME-CURSOR", null, factory, job.payload.run);
    const pages = await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'discover_assets' and payload->>'connectionId' = ${r.connectionId} and payload->>'kind' = 'page' and payload->>'run' = ${job.payload.run}`;
    expect(pages[0].n).toBe(1);
  });

  it("reads Meta's list total for import progress, and imports without it when Meta refuses the total", async () => {
    const asked: string[] = [];
    const f = (async (u: URL | string) => {
      const url = new URL(String(u));
      asked.push(`${url.pathname.split("/").pop()}:${url.searchParams.get("summary") ?? "-"}`);
      if (url.pathname.endsWith("/advideos") && url.searchParams.get("summary"))
        return new Response(JSON.stringify({ error: { message: "(#100) Unknown summary field", type: "OAuthException", code: 100 } }), { status: 400 });
      return new Response(JSON.stringify({ data: [{ id: "1", hash: "h1", name: "x" }], summary: { total_count: 159 } }), { status: 200 });
    }) as typeof fetch;
    const g = new GraphAdapter("TOKEN", undefined, f);
    const images = await g.listAdImages("act_1", null);
    expect([images.total, images.read]).toEqual([159, 1]);
    const v1 = await g.listAdVideos("act_1", null);
    expect(v1.items).toHaveLength(1);
    expect(v1.total).toBe(159); // the retry without the summary still parses whatever Meta returned
    await g.listAdVideos("act_1", "c2");
    // refused once, then asked without the total from then on
    expect(asked).toEqual(["adimages:total_count", "advideos:total_count", "advideos:-", "advideos:-"]);
  });

  it("lists ad accounts without the owning business when business_management is missing", async () => {
    const asked: string[] = [];
    const f = (async (u: URL | string) => {
      const fields = new URL(String(u)).searchParams.get("fields") ?? "";
      asked.push(fields);
      if (fields.includes("business{id}")) {
        return new Response(JSON.stringify({ error: { message: "(#100) Requires business_management permission to access the field.", type: "OAuthException", code: 100 } }), { status: 400 });
      }
      return new Response(JSON.stringify({ data: [{ id: "act_1", name: "Shop", currency: "PHP", timezone_name: "Asia/Manila", account_status: 1, user_tasks: ["ANALYZE"] }] }), { status: 200 });
    }) as typeof fetch;
    const r = await new GraphAdapter("TOKEN", undefined, f).discoverAssets("ad_account", null);
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toContain("business");
    expect(r.items).toMatchObject([{ kind: "ad_account", metaId: "act_1", businessMetaId: null }]);
    expect(r.items[0].relationship).toBeUndefined();
  });

  it("refuses a token without ads_read", async () => {
    const s = await startOAuth(db(), owner());
    await expect(completeOAuth({ code: "c", state: s.state, cookieState: s.state }, owner(), { fetch: fakeFetch, inspect: async () => ({ ...(await inspect()), scopes: ["pages_show_list"] }) })).rejects.toThrow(/ads_read/);
  });

  it("handles Meta deauthorize and data deletion callbacks with verified signatures", async () => {
    expect(() => parseSignedRequest(signed({ algorithm: "HMAC-SHA256", user_id: "meta-user-1" }, "other-secret"), APP_SECRET)).toThrow(OAuthError);
    expect(await handleDeauthorize(signed({ algorithm: "HMAC-SHA256", user_id: "meta-user-1" }))).toBe(1);
    const [c] = await db()<{ status: string; token_ciphertext: string | null }[]>`select status, token_ciphertext from meta_connections where meta_user_id = 'meta-user-1'`;
    expect(c).toEqual({ status: "revoked", token_ciphertext: null });
    const del = await handleDataDeletion(signed({ algorithm: "HMAC-SHA256", user_id: "meta-user-1" }));
    expect(del.url).toContain(`/data-deletion?code=${del.confirmation_code}`);
    const [d] = await db()<{ status: string; meta_user_id: string }[]>`select status, meta_user_id from data_deletion_requests where confirmation_code = ${del.confirmation_code}`;
    expect(d.status).toBe("completed");
    expect(d.meta_user_id).not.toBe("meta-user-1"); // stored hashed
  });
});

describe("inbound webhooks, CRM and cron", () => {
  const sign = (raw: string) => `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;

  it("verifies the webhook subscription handshake", () => {
    expect(verifyWebhookSubscription(new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": "verify-me", "hub.challenge": "42" }))).toBe("42");
    expect(() => verifyWebhookSubscription(new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "42" }))).toThrow(InboundError);
  });

  it("rejects unsigned webhooks, schedules a sync once, and drops duplicates", async () => {
    const raw = JSON.stringify({ object: "ad_account", entry: [{ id: "act_demo_ph", time: 1, changes: [{ field: "with_issues_ad_objects", value: { id: "x" } }] }] });
    await expect(handleMetaWebhook(raw, "sha256=00")).rejects.toThrow(/Bad signature/);
    expect(await handleMetaWebhook(raw, sign(raw))).toEqual({ accepted: 1, duplicates: 0, ignored: 0 });
    expect(await handleMetaWebhook(raw, sign(raw))).toEqual({ accepted: 0, duplicates: 1, ignored: 0 });
    expect((await db()`select 1 from jobs where idempotency_key like 'webhook-structure:act_demo_ph:%'`).length).toBe(1);
  });

  it("accepts only fresh, correctly signed CRM imports", async () => {
    const raw = JSON.stringify({ source: "paymongo", events: [{ external_id: "p1", event_type: "paid_enrollment", occurred_at: new Date().toISOString(), value: "1997.00", currency: "PHP" }] });
    await expect(handleCrmImport(ids.brands.masterclass, raw, signCrmPayload(raw, "wrong"))).rejects.toThrow(/Bad signature/);
    await expect(handleCrmImport(ids.brands.masterclass, raw, signCrmPayload(raw, "test-crm-secret", Math.floor(Date.now() / 1000) - 3600))).rejects.toThrow(/expired/);
    const r = await handleCrmImport(ids.brands.masterclass, raw, signCrmPayload(raw, "test-crm-secret"));
    expect(r.inserted).toBe(1);
    const again = await handleCrmImport(ids.brands.masterclass, raw, signCrmPayload(raw, "test-crm-secret"));
    expect(again).toMatchObject({ inserted: 0, duplicates: 1 });
  });

  // M5: the cron route answers 410 (scheduling moved to the daily cycle), so its secret and checks are gone; the old
  // "requires the cron secret" case tested a route that no longer runs anything
  it("no cron secret is needed: a live deployment starts without CRON_SECRET, and the route is gone", async () => {
    const inbound = await import("@/server/inbound");
    expect("assertCron" in inbound).toBe(false);
    expect("runCronTick" in inbound).toBe(false);
    const { liveConfigProblems, env: readEnv } = await import("@/lib/env");
    const live = { ...readEnv(), APP_ENV: "production" as const, NODE_ENV: "production" as const, STORAGE_DRIVER: "s3" as const, SESSION_SECRET: "x".repeat(32), TOKEN_ENCRYPTION_KEYS: "k", CUSTOMER_HASH_SALT: "s", META_APP_ID: "1", META_APP_SECRET: "s" };
    expect(liveConfigProblems(live)).toEqual([]);
    const { GET } = await import("@/app/api/cron/tick/route");
    expect((await GET()).status).toBe(410);
  });
});

describe("deployment guards", () => {
  it("a live deployment refuses to start on dev fallbacks, and demo connections never run in production", async () => {
    const { liveConfigProblems, env: readEnv } = await import("@/lib/env");
    const base = readEnv();
    expect(liveConfigProblems(base)).toEqual([]); // demo needs nothing
    const problems = liveConfigProblems({ ...base, APP_ENV: "production", NODE_ENV: "production", SESSION_SECRET: "short", TOKEN_ENCRYPTION_KEYS: undefined, META_APP_ID: undefined, STORAGE_DRIVER: "local" });
    expect(problems).toEqual(expect.arrayContaining(["TOKEN_ENCRYPTION_KEYS is not set", "META_APP_ID is not set", "SESSION_SECRET must be at least 32 characters", "STORAGE_DRIVER must be s3 on a deployed server"]));

    process.env.APP_ENV = "production";
    process.env.STORAGE_DRIVER = "s3";
    resetEnvCache();
    try {
      const { adapterForConnection } = await import("@/meta");
      await expect(adapterForConnection(ids.connectionId)).rejects.toThrow("Demo connections never run in production");
    } finally {
      process.env.APP_ENV = "demo";
      process.env.STORAGE_DRIVER = "local";
      resetEnvCache();
    }
  });
});

describe("brands", () => {
  it("the account admin adds a brand that starts empty in Observe mode, owned by its creator", async () => {
    const { createBrand, BrandError } = await import("@/domain/brands");
    const { withSystem } = await import("@/lib/db");
    const ownerId = ids.users.owner;
    const id = await withSystem((tx) => createBrand(tx, ids.tenantId, "  RD   Masterclass  ", ownerId));
    const again = await withSystem((tx) => createBrand(tx, ids.tenantId, "RD Masterclass", ownerId));
    const rows = await db()<{ id: string; name: string; slug: string; status: string }[]>`select id, name, slug, status from brands where id in (${id}, ${again}) order by slug`;
    expect(rows.map((r) => r.slug)).toEqual(["rd-masterclass", "rd-masterclass-2"]);
    expect(rows[0].name).toBe("RD Masterclass");
    const [m] = await db()<{ role: string }[]>`select role from brand_memberships where brand_id = ${id} and user_id = ${ownerId}`;
    expect(m.role).toBe("owner");
    const [{ n }] = await db()<{ n: bigint }[]>`select count(*)::bigint as n from policy_versions where brand_id = ${id}`;
    expect(Number(n)).toBe(0); // no limits: automation cannot raise spend
    await expect(withSystem((tx) => createBrand(tx, ids.tenantId, "x", ownerId))).rejects.toBeInstanceOf(BrandError);
  });
});
