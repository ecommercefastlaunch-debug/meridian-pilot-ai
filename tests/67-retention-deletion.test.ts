import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { resetEnvCache } from "@/lib/env";
import { appNow } from "@/lib/clock";
import { accountLocalDate } from "@/domain/executor";
import { addDays, dailyReport, GrantGone } from "@/domain/coverage";
import { fetchDaily } from "@/domain/insights-fetch";
import { applyRetention } from "@/domain/retention";
import { syncInsights } from "@/domain/sync";
import { adapterForConnection } from "@/meta";
import { handleDataDeletion, handleDeauthorize } from "@/server/meta-oauth";
import { brandKey, headObject, putObject } from "@/media/storage";

/**
 * Meta sync brief, step 5 and acceptance check 5: what is derived from Meta's data expires with it, a disconnect or a
 * deletion request removes every copy in scope and nothing else, and removed records do not come back. Synthetic records only.
 */
const APP_SECRET = "test-app-secret";
const signed = (payload: object) => {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${createHmac("sha256", APP_SECRET).update(body).digest("base64url")}.${body}`;
};
const ACCT = "act_demo_ph";
let ids: DemoIds;
const today = async () => accountLocalDate("Asia/Manila", await sys((tx) => appNow(tx)));
const n = async (q: PromiseLike<{ length: number }>) => (await q).length;

beforeAll(async () => {
  Object.assign(process.env, { META_APP_ID: "123", META_APP_SECRET: APP_SECRET, APP_URL: "http://localhost:3200" });
  resetEnvCache();
  ids = await freshDemo({ withVideos: true });
});
afterAll(() => {
  delete process.env.META_APP_SECRET;
  delete process.env.META_APP_ID;
  resetEnvCache();
});

describe("retention", () => {
  it("reach windows and the coverage record expire with the daily results they belong to, and are not downloaded again", async () => {
    const brand = ids.brands.masterclass;
    const t = await today();
    await db()`update brands set insights_retention_days = 60 where id = ${brand}`;
    try {
      await syncInsights(brand, ACCT);
      await drain(undefined, 20, ["insights_history"]);
      // nothing older than the brand's 60 days was asked for, although the dashboard's own target is 180
      const [oldest] = await db()<{ d: string }[]>`select min(date)::text as d from insights_coverage where ad_account_meta_id = ${ACCT}`;
      expect(oldest.d).toBe(addDays(t, -59));
      // records from before the limit (as an older, longer retention would have left them)
      const old = addDays(t, -90);
      await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor) values (${brand}, ${ACCT}, 'account', ${ACCT}, ${old}, 'PHP', 1)`;
      await db()`insert into insights_window (brand_id, ad_account_meta_id, level, object_meta_id, since, until, reach) values (${brand}, ${ACCT}, 'account', ${ACCT}, ${addDays(old, -6)}, ${old}, 10)`;
      await db()`insert into insights_coverage (brand_id, ad_account_meta_id, level, report, date, status, requested_at, row_count) values (${brand}, ${ACCT}, 'account', ${dailyReport("PHP")}, ${old}, 'complete', now(), 1)`;
      await db()`insert into insights_report_runs (brand_id, ad_account_meta_id, level, report, since, until, report_run_id, requested_at) values (${brand}, ${ACCT}, 'ad', ${dailyReport("PHP")}, ${old}, ${old}, '123', now() - interval '2 days')`;
      await sys((tx) => applyRetention(tx));
      expect(await n(db()`select 1 from insights_daily where ad_account_meta_id = ${ACCT} and date = ${old}`)).toBe(0);
      expect(await n(db()`select 1 from insights_window where ad_account_meta_id = ${ACCT} and until = ${old}`)).toBe(0);
      expect(await n(db()`select 1 from insights_coverage where ad_account_meta_id = ${ACCT} and date = ${old}`)).toBe(0);
      expect(await n(db()`select 1 from insights_report_runs where report_run_id = '123'`)).toBe(0);
      // current windows and coverage stay
      expect(await n(db()`select 1 from insights_window where ad_account_meta_id = ${ACCT} and until = ${t}`)).toBeGreaterThan(0);
      // and the next refresh queues no import for the expired days
      await syncInsights(brand, ACCT);
      expect(await n(db()`select 1 from jobs where kind = 'insights_history' and status = 'queued'`)).toBe(0);
      expect(await n(db()`select 1 from insights_daily where ad_account_meta_id = ${ACCT} and date < ${addDays(t, -59)}`)).toBe(0);
    } finally {
      await db()`update brands set insights_retention_days = 760 where id = ${brand}`;
    }
  });
});

describe("revocation and deletion", () => {
  const GONE = "act_9001";        // only this person's connection provides it
  const SHARED = "act_demo_us";   // the demo connection provides it too: independently authorised
  const PAGE = "5550001";
  let conn: string;
  let brand: string;
  let thumbKey: string;
  let ownerAsset: string;

  beforeAll(async () => {
    brand = ids.brands.client;
    const [c] = await db()<{ id: string }[]>`insert into meta_connections (tenant_id, environment, adapter, meta_user_id, token_ciphertext, token_key_version, token_type, status)
      values (${ids.tenantId}, 'demo', 'graph', 'meta-user-77', 'ciphertext', 1, 'user', 'active') returning id`;
    conn = c.id;
    const asset = async (kind: string, metaId: string) => (await db()<{ id: string }[]>`insert into meta_assets (tenant_id, connection_id, kind, meta_id, name, currency, timezone_name)
      values (${ids.tenantId}, ${conn}, ${kind}, ${metaId}, ${`Synthetic ${metaId}`}, 'PHP', 'Asia/Manila') returning id`)[0].id;
    const goneAsset = await asset("ad_account", GONE);
    await asset("ad_account", SHARED);
    await asset("page", PAGE);
    await db()`insert into asset_grants (brand_id, asset_id, kind, meta_id, verification_status) values (${brand}, ${goneAsset}, 'ad_account', ${GONE}, 'verified')`;
    const t = await today();
    for (const acct of [GONE, SHARED]) {
      const b = acct === GONE ? brand : ids.brands.shop;
      await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor) values (${b}, ${acct}, 'ad', 'syn_ad', ${t}, 'PHP', 5)`;
      await db()`insert into insights_window (brand_id, ad_account_meta_id, level, object_meta_id, since, until, reach) values (${b}, ${acct}, 'ad', 'syn_ad', ${addDays(t, -6)}, ${t}, 9)`;
      await db()`insert into insights_coverage (brand_id, ad_account_meta_id, level, report, date, status, requested_at, row_count) values (${b}, ${acct}, 'ad', ${dailyReport("PHP")}, ${t}, 'complete', now(), 1)`;
      await db()`insert into insights_report_stats (brand_id, ad_account_meta_id, level, report, rows_per_day) values (${b}, ${acct}, 'ad', ${dailyReport("PHP")}, 1)`;
      await db()`insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, match_state, first_seen_at) values (${b}, ${acct}, ${`k-${acct}`}, now(), 'update_ad_set_budget', 'budget', 'unmatched', now())`;
    }
    // Meta's media as the library holds it, with a cached preview in storage
    thumbKey = brandKey(brand, "library", "thumbs", "synthetic.jpg");
    await putObject(thumbKey, Buffer.from("preview"), "image/jpeg");
    const [meta] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id, thumbnail_key, thumbnail_kind)
      values (${brand}, 'video', 'meta', 'Synthetic Meta video', ${GONE}, ${thumbKey}, 'cached') returning id`;
    await db()`insert into library_asset_keys (brand_id, ad_account_meta_id, key_kind, meta_key, asset_id) values (${brand}, ${GONE}, 'video', 'v1', ${meta.id})`;
    await db()`insert into library_creatives (brand_id, ad_account_meta_id, creative_meta_id, asset_id, primary_text) values (${brand}, ${GONE}, 'cr1', ${meta.id}, 'Copy from Meta')`;
    await db()`insert into library_ads (brand_id, ad_account_meta_id, ad_meta_id, asset_id) values (${brand}, ${GONE}, 'syn_ad', ${meta.id})`;
    const [post] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, page_meta_id) values (${brand}, 'post', 'page_post', 'Synthetic Page post', ${PAGE}) returning id`;
    await db()`insert into library_asset_keys (brand_id, ad_account_meta_id, key_kind, meta_key, asset_id) values (${brand}, ${PAGE}, 'story', ${`${PAGE}_1`}, ${post.id})`;
    // a file the owner supplied themselves, linked to the Meta video it was uploaded as
    const [v] = await db()<{ id: string; brand_id: string }[]>`select id, brand_id from videos limit 1`;
    const [own] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, video_id) values (${v.brand_id}, 'video', 'upload', 'Owner original', ${v.id})
      on conflict do nothing returning id`;
    ownerAsset = own?.id ?? (await db()<{ id: string }[]>`select id from library_assets where video_id = ${v.id}`)[0].id;
    await db()`insert into library_asset_keys (brand_id, ad_account_meta_id, key_kind, meta_key, asset_id) values (${v.brand_id}, ${GONE}, 'video', 'v-own', ${ownerAsset})`;
    await db()`insert into jobs (brand_id, kind, lane, idempotency_key, payload) values (${brand}, 'sync_insights', ${`meta:${GONE}`}, 'syn-queued', ${db().json({ brandId: brand, adAccountId: GONE })})`;
  });

  it("revocation keeps the last good data but stops every read, including a result that arrives late", async () => {
    expect(await handleDeauthorize(signed({ algorithm: "HMAC-SHA256", user_id: "meta-user-77" }))).toBe(1);
    const [c] = await db()<{ status: string; token_ciphertext: string | null }[]>`select status, token_ciphertext from meta_connections where id = ${conn}`;
    expect(c).toEqual({ status: "revoked", token_ciphertext: null });
    expect(await n(db()`select 1 from insights_daily where ad_account_meta_id = ${GONE}`)).toBe(1); // reporting shows the last good data
    await expect(adapterForConnection(conn)).rejects.toThrow(/reconnect required/); // no new call can be made
    // a report that was already on its way back is not stored
    const late = { getInsightsDaily: async () => [] } as never;
    await expect(fetchDaily({ brandId: brand, adAccountId: GONE, currency: "PHP", adapter: late, level: "account", from: "2026-11-01", to: "2026-11-02" })).rejects.toBeInstanceOf(GrantGone);
    expect(await n(db()`select 1 from insights_coverage where ad_account_meta_id = ${GONE} and level = 'account' and status = 'complete'`)).toBe(0);
  });

  it("a signed deletion request removes every copy in scope, keeps what is independently authorised or the owner's own, and answers with a status link", async () => {
    await expect(handleDataDeletion("bad.signature")).rejects.toThrow();
    const res = await handleDataDeletion(signed({ algorithm: "HMAC-SHA256", user_id: "meta-user-77" }));
    expect(res.url).toBe(`http://localhost:3200/data-deletion?code=${res.confirmation_code}`);
    const [req] = await db()<{ status: string; connections_purged: number; meta_user_id: string }[]>`select status, connections_purged, meta_user_id from data_deletion_requests where confirmation_code = ${res.confirmation_code}`;
    expect({ status: req.status, purged: req.connections_purged }).toEqual({ status: "completed", purged: 1 });
    expect(req.meta_user_id).not.toContain("meta-user-77"); // only a hash of the person's id is kept
    for (const table of ["insights_daily", "insights_window", "insights_coverage", "insights_report_stats", "meta_activity", "library_creatives", "library_ads"]) {
      expect(await n(db().unsafe(`select 1 from ${table} where ad_account_meta_id = '${GONE}'`)), table).toBe(0);
    }
    expect(await n(db()`select 1 from library_assets where ad_account_meta_id = ${GONE} or page_meta_id = ${PAGE}`)).toBe(0);
    expect(await n(db()`select 1 from library_asset_keys where ad_account_meta_id in (${GONE}, ${PAGE})`)).toBe(0);
    expect(await headObject(thumbKey)).toBeNull(); // the cached preview is gone from storage
    expect(await n(db()`select 1 from asset_grants where meta_id = ${GONE}`)).toBe(0);
    expect((await db()<{ status: string }[]>`select status from jobs where idempotency_key = 'syn-queued'`)[0].status).toBe("cancelled");
    // the account another active connection still provides keeps its data
    for (const table of ["insights_daily", "insights_window", "insights_coverage", "meta_activity"]) {
      expect(await n(db().unsafe(`select 1 from ${table} where ad_account_meta_id = '${SHARED}'`)), table).toBeGreaterThan(0);
    }
    // the owner's own file keeps its library row; only its link to Meta's id is gone
    expect(await n(db()`select 1 from library_assets where id = ${ownerAsset}`)).toBe(1);
    // the audit log says what was removed, without the data itself
    const [a] = await db()<{ detail: { purged_accounts: string[]; purged_pages: string[]; files_removed: number } }[]>`select detail from audit_log where action = 'connection.purged' and target = ${conn}`;
    expect(a.detail).toMatchObject({ purged_accounts: [GONE], purged_pages: [PAGE], files_removed: 1 });
  });

  it("deleted records do not come back when a late result or a retry arrives", async () => {
    const late = { getInsightsDaily: async () => [] } as never;
    await expect(fetchDaily({ brandId: brand, adAccountId: GONE, currency: "PHP", adapter: late, level: "ad", from: "2026-11-01", to: "2026-11-02" })).rejects.toBeInstanceOf(GrantGone);
    await expect(syncInsights(brand, GONE)).rejects.toThrow(/not mapped/);
    expect(await n(db()`select 1 from insights_daily where ad_account_meta_id = ${GONE}`)).toBe(0);
    expect(await n(db()`select 1 from insights_coverage where ad_account_meta_id = ${GONE} and status = 'complete'`)).toBe(0);
    // asking again for the same deletion is safe
    const again = await handleDataDeletion(signed({ algorithm: "HMAC-SHA256", user_id: "meta-user-77" }));
    expect(again.confirmation_code).toBeTruthy();
  });
});
