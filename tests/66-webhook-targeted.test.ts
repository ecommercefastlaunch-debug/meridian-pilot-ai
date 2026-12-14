import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, freshDemo } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { resetEnvCache } from "@/lib/env";
import { syncObject, syncStructure } from "@/domain/sync";
import { handleMetaWebhook } from "@/server/inbound";
import { syncVersion } from "@/domain/sync-version";
import { withBrandScope } from "@/lib/db";

/**
 * Meta sync brief, step 4 and acceptance check 4: a verified webhook queues a read of the one object it names, bursts
 * collapse, a later event is not lost while a job runs, and no event writes to Meta or stamps an account as fresh.
 */
const APP_SECRET = "test-app-secret";
const ACCT = "act_demo_ph";
const sign = (raw: string) => `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;
const event = (time: number, value: unknown, field = "in_process_ad_objects", account = ACCT) =>
  JSON.stringify({ object: "ad_account", entry: [{ id: account, time, changes: [{ field, value }] }] });
const send = (raw: string) => handleMetaWebhook(raw, sign(raw));
const queued = (kind: string) => db()<{ id: string; payload: Record<string, string> }[]>`select id, payload from jobs where kind = ${kind} and status = 'queued' order by created_at`;

let ids: DemoIds;
let brand: string;
const CAMPAIGN = "120000000000001", ADSET = "120000000000002", AD = "120000000000003", OTHER_AD = "120000000000009";

beforeAll(async () => {
  Object.assign(process.env, { META_APP_ID: "123", META_APP_SECRET: APP_SECRET });
  resetEnvCache();
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  // simulated objects with ids shaped like Meta's (digits only)
  const now = new Date().toISOString();
  const put = (account: string, o: Record<string, unknown>) => db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data)
    values (${account}, ${String(o.level)}, ${String(o.id)}, ${db().json({ ...o, account } as never)})`;
  await put(ACCT, { id: CAMPAIGN, level: "campaign", name: "Webhook campaign", objective: "OUTCOME_SALES", status: "ACTIVE", special_ad_categories: [], updated_time: now });
  await put(ACCT, { id: ADSET, level: "adset", name: "Webhook ad set", campaign_id: CAMPAIGN, status: "ACTIVE", daily_budget: "30000", optimization_goal: "OFFSITE_CONVERSIONS", updated_time: now });
  await put(ACCT, { id: AD, level: "ad", name: "Webhook ad", campaign_id: CAMPAIGN, adset_id: ADSET, status: "ACTIVE", review: "APPROVED", updated_time: now });
  await put("act_demo_us", { id: OTHER_AD, level: "ad", name: "Another account's ad", campaign_id: "x", adset_id: "y", status: "ACTIVE", review: "APPROVED", updated_time: now });
  await syncStructure(brand, ACCT);
});
afterAll(() => {
  delete process.env.META_APP_SECRET;
  delete process.env.META_APP_ID;
  resetEnvCache();
});
beforeEach(async () => {
  await db()`delete from jobs`;
  await db()`delete from webhook_deliveries`;
  await db()`delete from meta_calls`;
});

describe("which events queue work", () => {
  it("an invalid signature, an account no brand may read, and a field this app does not act on queue nothing", async () => {
    const raw = event(1, { id: AD, level: "AD" });
    await expect(handleMetaWebhook(raw, "sha256=00")).rejects.toThrow(/Bad signature/);
    await expect(handleMetaWebhook(raw, null)).rejects.toThrow(/Missing/);
    expect(await send(event(2, { id: AD, level: "AD" }, "in_process_ad_objects", "act_999999"))).toEqual({ accepted: 0, duplicates: 0, ignored: 1 });
    expect(await send(event(3, { id: AD, level: "AD" }, "some_other_field"))).toEqual({ accepted: 0, duplicates: 0, ignored: 1 });
    // the connection was revoked: the mapping still exists, but the account may not be read
    await db()`update meta_connections set status = 'revoked' where id = ${ids.connectionId}`;
    expect(await send(event(4, { id: AD, level: "AD" }))).toEqual({ accepted: 0, duplicates: 0, ignored: 1 });
    await db()`update meta_connections set status = 'active' where id = ${ids.connectionId}`;
    expect((await db()`select 1 from jobs`).length).toBe(0);
  });

  it("a burst about one object is one waiting job; an event during a running job queues exactly one more", async () => {
    for (let t = 10; t < 15; t++) expect(await send(event(t, { id: AD, level: "AD", status_name: "IN_PROCESS" }))).toEqual({ accepted: 1, duplicates: 0, ignored: 0 });
    const jobs = await queued("sync_object");
    expect(jobs.length).toBe(1);
    expect(jobs[0].payload).toMatchObject({ brandId: brand, adAccountId: ACCT, level: "ad", metaId: AD });
    // a different object is its own job; Meta's retry of a delivery adds nothing
    await send(event(15, { id: ADSET, level: "AD_SET" }));
    expect(await send(event(15, { id: ADSET, level: "AD_SET" }))).toEqual({ accepted: 0, duplicates: 1, ignored: 0 });
    expect((await queued("sync_object")).length).toBe(2);
    // the ad's job starts; it may already have read Meta when the next change arrives
    await db()`update jobs set status = 'running' where id = ${jobs[0].id}`;
    await send(event(16, { id: AD, level: "AD", status_name: "ACTIVE" }));
    await send(event(17, { id: AD, level: "AD", status_name: "WITH_ISSUES" }, "with_issues_ad_objects"));
    const followUps = (await queued("sync_object")).filter((j) => j.payload.metaId === AD);
    expect(followUps.length).toBe(1); // one follow-up, however many events
  });

  it("an event that names no usable object queues one structure read, which a recent sync cannot swallow", async () => {
    await send(event(20, { id: "not-an-id" }, "with_issues_ad_objects"));
    await send(event(21, null, "with_issues_ad_objects"));
    const jobs = await queued("sync_structure");
    expect(jobs.length).toBe(1);
    // an object event while that read is waiting needs no job of its own: the read covers it
    await send(event(22, { id: AD, level: "AD" }));
    expect((await queued("sync_object")).length).toBe(0);
    // the account's structure was synced moments ago (beforeAll): the event's read still runs
    await drain(undefined, 3, ["sync_structure"]);
    const [done] = await db()<{ status: string; result: { skipped?: string; objects?: number } }[]>`select status, result from jobs where id = ${jobs[0].id}`;
    expect(done.status).toBe("succeeded");
    expect(done.result.skipped).toBeUndefined();
    expect(done.result.objects).toBeGreaterThan(0);
  });
});

describe("what the read stores", () => {
  it("stores what Meta says for that one object, without writing to Meta or stamping the account as fresh", async () => {
    const [before] = await db()<{ at: Date }[]>`select last_success_at as at from sync_state where ad_account_meta_id = ${ACCT} and kind = 'structure'`;
    const [journal] = await db()<{ n: number }[]>`select count(*)::int as n from meta_write_journal`;
    await DemoAdapter.humanEdit(db(), AD, { status: "PAUSED" });
    await send(event(30, { id: AD, level: "AD" }));
    const results = await drain(undefined, 3, ["sync_object"]);
    expect(results.map((r) => r.outcome)).toEqual(["succeeded"]);
    const [o] = await db()<{ status: string }[]>`select status from meta_objects where meta_id = ${AD}`;
    expect(o.status).toBe("PAUSED");
    const [after] = await db()<{ at: Date }[]>`select last_success_at as at from sync_state where ad_account_meta_id = ${ACCT} and kind = 'structure'`;
    expect(after.at).toEqual(before.at); // one object cannot certify an account
    expect((await db()<{ n: number }[]>`select count(*)::int as n from meta_write_journal`)[0].n).toBe(journal.n);
    expect((await db()`select 1 from meta_calls where method = 'POST'`).length).toBe(0);
  });

  it("duplicate and out-of-order events end on the latest readback", async () => {
    // a readback older than what is stored is dropped
    await db()`update meta_objects set meta_updated_time = now() + interval '1 day', name = 'Newer state' where meta_id = ${AD}`;
    expect(await syncObject(brand, ACCT, "ad", AD)).toEqual({ status: "stale" });
    expect((await db()<{ name: string }[]>`select name from meta_objects where meta_id = ${AD}`)[0].name).toBe("Newer state");
    // once Meta's state is the newer one, any number of repeated events land on it
    await db()`update meta_objects set meta_updated_time = now() - interval '1 day' where meta_id = ${AD}`;
    await DemoAdapter.humanEdit(db(), AD, { status: "ACTIVE", name: "Latest on Meta" });
    for (let t = 40; t < 43; t++) await send(event(t, { id: AD, level: "AD" }));
    await drain(undefined, 5, ["sync_object"]);
    expect(await syncObject(brand, ACCT, "ad", AD)).toEqual({ status: "stored" });
    const [o] = await db()<{ name: string; status: string }[]>`select name, status from meta_objects where meta_id = ${AD}`;
    expect(o).toEqual({ name: "Latest on Meta", status: "ACTIVE" });
  });

  it("refuses an object that belongs to another ad account, and one Meta does not return", async () => {
    await send(event(50, { id: OTHER_AD, level: "AD" }));
    await send(event(51, { id: "120000000000404", level: "AD" }));
    await drain(undefined, 5, ["sync_object"]);
    const jobs = await db()<{ result: { status: string; detail: string } }[]>`select result from jobs where kind = 'sync_object' order by created_at`;
    expect(jobs.map((j) => j.result.status)).toEqual(["skipped", "skipped"]);
    expect(jobs[0].result.detail).toMatch(/another ad account/);
    expect((await db()`select 1 from meta_objects where meta_id = ${OTHER_AD} and brand_id = ${brand}`).length).toBe(0);
  });
});

describe("the dashboard's version check", () => {
  it("changes when the brand's stored data or background work moves, and only then; it asks Meta nothing", async () => {
    const read = () => withBrandScope([brand], (tx) => syncVersion(tx, brand)); // as the signed-in page reads it
    const v0 = await read();
    expect(await read()).toBe(v0); // nothing happened: the page is not re-read
    await send(event(60, { id: AD, level: "AD" }));
    const v1 = await read();
    expect(v1).not.toBe(v0); // a job is waiting
    await drain(undefined, 3, ["sync_object"]);
    const v2 = await read();
    expect(v2).not.toBe(v1); // it finished
    await syncStructure(brand, ACCT);
    expect(await read()).not.toBe(v2); // a sync succeeded
    // another brand's work does not move this brand's version
    const mine = await read();
    await db()`insert into jobs (brand_id, kind, lane, idempotency_key) values (${ids.brands.shop}, 'tracking_health', 'internal', 'other-brand-job')`;
    expect(await read()).toBe(mine);
    expect((await db()`select 1 from meta_calls where path like '%sync-version%'`).length).toBe(0);
  });
});
