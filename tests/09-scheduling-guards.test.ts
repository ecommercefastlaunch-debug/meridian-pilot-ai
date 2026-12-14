import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { db, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { makeDemoVideo, uploadDemoVideo } from "@/demo/seed";
import { editorDropsThreeHooks, setupSideHustle } from "@/demo/side-hustle";
import { advanceSimClock, appNow, resetSimClock } from "@/lib/clock";
import { enqueue } from "@/jobs/queue";
import { syncInsights, syncStructure } from "@/domain/sync";
import { DemoAdapter } from "@/meta/demo-adapter";
import { MetaApiError } from "@/meta/errors";
import type { AdapterFactory } from "@/domain/executor";
import type { MetaAdapter } from "@/meta/types";
import { MONEY_STAYS } from "@/launch/publish";
import { adapterForConnection } from "@/meta";
import { approveBatch, amendItem, cancelItem, createBatch, executeItem, getItems, listSlotsForTemplate, monitorSchedules, saveTemplate, type ItemRow } from "@/domain/schedule";
import { listSlots, maxCommitmentMinor, resolveLocal } from "@/domain/slots";
import { AgentRunError, runAgent } from "@/agents/runtime/runner";
import type { ModelTransport } from "@/agents/runtime/transport";

/**
 * Changes after approval, timing, limits and people's decisions. All on simulated providers.
 */
let ids: DemoIds;
let batchId: string;
const approver = () => ({ id: ids.users.approver, role: "approver" });
const operator = () => ({ id: ids.users.operator, role: "operator" });
const items = () => sys((tx) => getItems(tx, batchId));
const item = async (id: string) => (await db()<ItemRow[]>`select * from schedule_items where id = ${id}`)[0];
const version = async () => (await db()<{ version: number }[]>`select version from schedule_batches where id = ${batchId}`)[0].version;
const demoObj = async (metaId: string) => (await db()<{ data: { status: string } }[]>`select data from demo_meta_state where meta_id = ${metaId}`)[0]?.data;
let A: ItemRow, B: ItemRow, C: ItemRow;
let templateId: string;

beforeAll(async () => {
  ids = await freshDemo({ withVideos: false });
  await resetSimClock(db());
  const ctx = await setupSideHustle(ids);
  templateId = ctx.templateId;
  // unlike the demo, this template does not expire, so the third video gets a later slot
  await db()`update launch_templates set expires_at = null where id = ${templateId}`;
  batchId = await editorDropsThreeHooks(ctx.connectionId, ctx.mappingId);
  const all = (await items()).sort((x, y) => x.slot_start!.getTime() - y.slot_start!.getTime());
  [A, B, C] = all;
}, 180_000);

describe("who can approve", () => {
  it("an operator (or a folder, chat or calendar gesture) cannot approve spend", async () => {
    expect([A.status, B.status, C.status]).toEqual(["review_pending", "review_pending", "review_pending"]);
    expect(A.slot_start!.getTime()).toBe(B.slot_start!.getTime()); // the template allows 2 at once
    expect(C.slot_start!.getTime()).toBeGreaterThan(B.slot_end!.getTime() - 1);
    await expect(sys((tx) => approveBatch(tx, batchId, 1, operator()))).rejects.toThrow(/owners and approvers/);
    const [b] = await db()<{ status: string }[]>`select status from schedule_batches where id = ${batchId}`;
    expect(b.status).toBe("awaiting_approval");
  });
});

describe("changes after approval", () => {
  let oldA: number, oldB: number;
  it("a cancelled item's queued job does nothing when it runs", async () => {
    await sys(async (tx) => approveBatch(tx, batchId, await version(), approver()));
    A = await item(A.id);
    B = await item(B.id);
    expect([A.status, B.status, (await item(C.id)).status]).toEqual(["queued", "queued", "queued"]);
    oldA = A.version;
    oldB = B.version;
    const r = await sys((tx) => cancelItem(tx, A.id, operator(), "Owner changed their mind"));
    expect(r.needsMetaWrite).toBe(false);
    expect(await executeItem(A.id, oldA)).toMatchObject({ status: "stale" });
    expect((await item(A.id)).status).toBe("cancelled");
  });

  it("moving an approved item to another slot needs approval again; its old job is stale", async () => {
    const open = (await sys((tx) => listSlotsForTemplate(tx, templateId, 21, B.id))).find((s) => s.status === "open" && s.start.getTime() !== B.slot_start!.getTime())!;
    await sys((tx) => amendItem(tx, B.id, { slotStart: open.start.toISOString() }, operator()));
    const b = await item(B.id);
    expect(b.status).toBe("review_pending");
    expect(b.version).toBeGreaterThan(oldB);
    expect(b.slot_start!.getTime()).toBe(open.start.getTime());
    const [old] = await db()<{ status: string }[]>`select status from proposals where id = ${B.proposal_id}`;
    expect(old.status).toBe("superseded");
    expect(await executeItem(B.id, oldB)).toMatchObject({ status: "stale" });
    await drain(undefined, 10, ["schedule_item_execute"]);
    // only C (untouched, still approved) reached Meta
    expect((await item(C.id)).status).toBe("meta_scheduled");
    expect(await db()<{ n: number }[]>`select count(*)::int as n from demo_meta_state where account_meta_id = 'act_demo_ash' and kind = 'adset'`).toEqual([{ n: 1 }]);
    const held = await db()<{ n: number }[]>`select count(*)::int as n from budget_reservations where schedule_item_id = any(${[A.id, B.id]}) and status = 'held'`;
    expect(held[0].n).toBe(0);
  });

  it("a slot missed before execution is held, never activated late", async () => {
    await sys(async (tx) => approveBatch(tx, batchId, await version(), approver()));
    B = await item(B.id);
    expect(B.status).toBe("queued");
    const now = await sys((tx) => appNow(tx));
    // simulated time passes B's start before the worker gets to it
    await advanceSimClock(db(), B.slot_start!.getTime() - now.getTime() + 5 * 60_000);
    await syncStructure(ids.brands.sidehustle, "act_demo_ash"); await syncInsights(ids.brands.sidehustle, "act_demo_ash");
    await drain(undefined, 20, ["schedule_item_execute"]);
    B = await item(B.id);
    C = await item(C.id);
    expect(B.status).toBe("missed");
    expect(B.status_reason).toMatch(/not activated late/);
    expect(B.adset_meta_id).toBeNull();
    expect(C.status).toBe("meta_scheduled");
  });
});

describe("people's decisions in Ads Manager win", () => {
  it("a person pausing the test ad set holds the item; it is not resumed", async () => {
    await DemoAdapter.humanEdit(db(), C.adset_meta_id!, { status: "PAUSED" });
    const now = await sys((tx) => appNow(tx));
    await advanceSimClock(db(), C.slot_start!.getTime() - now.getTime() + 60 * 60_000);
    await syncStructure(ids.brands.sidehustle, "act_demo_ash"); await syncInsights(ids.brands.sidehustle, "act_demo_ash");
    await monitorSchedules(ids.brands.sidehustle);
    C = await item(C.id);
    expect(C.status).toBe("held");
    expect(C.status_reason).toMatch(/Paused by a person/);
    await monitorSchedules(ids.brands.sidehustle);
    expect((await demoObj(C.adset_meta_id!)).status).toBe("PAUSED");
  });

  it("cancel pauses what exists on Meta and is confirmed by reading it back", async () => {
    const r = await sys((tx) => cancelItem(tx, C.id, operator(), "Stop this test"));
    expect(r.needsMetaWrite).toBe(true);
    await drain(undefined, 10, ["schedule_item_cancel"]);
    C = await item(C.id);
    expect(C.status).toBe("cancelled");
    expect(C.status_reason).toMatch(/read back/);
    expect((await demoObj(C.ad_meta_id!)).status).toBe("PAUSED");
  });
});

describe("parent campaign, quota and overlapping budgets", () => {
  let parentId: string;
  let tpl: string;
  let item1: ItemRow;

  async function newReadyVideo(name: string) {
    const bytes = await makeDemoVideo(6, "A", 720, 1280);
    const vid = await sys(async (tx) => {
      const v = await uploadDemoVideo(tx, ids.brands.sidehustle, ids.offers.sidehustle, name, Buffer.concat([bytes, Buffer.from(name)]), [{ start_ms: 0, end_ms: 3000, text: "Isang prompt, buong content calendar." }, { start_ms: 3000, end_ms: 6000, text: "Join the live workshop." }], ids.users.owner);
      await enqueue(tx, { kind: "process_video", lane: "media", brandId: ids.brands.sidehustle, payload: { videoId: v, offerId: ids.offers.sidehustle, variantCount: 1 }, idempotencyKey: `process:${v}` });
      return v;
    });
    await drain(undefined, 10, ["process_video"]);
    return vid;
  }

  it("a test ad set inside an existing (parent) campaign is scheduled without touching the parent", async () => {
    const [conn] = await db()<{ id: string }[]>`select id from meta_connections where adapter = 'demo' limit 1`;
    const adapter = await adapterForConnection(conn.id, "write");
    parentId = (await adapter.createCampaign("act_demo_ash", { name: "Evergreen (person-managed)", objective: "OUTCOME_SALES", specialAdCategories: [], dailyBudgetMinor: null, clientRef: "parent-1" })).id;
    await adapter.setStatus("campaign", parentId, "ACTIVE");
    const now = await sys((tx) => appNow(tx));
    const t = await sys((tx) => saveTemplate(tx, ids.brands.sidehustle, {
      offerId: ids.offers.sidehustle, name: "Inside evergreen", adAccountId: "act_demo_ash", pageId: "demo_page_ash", destinationUrl: "https://rdmorales.example/ai-side-hustle", parentCampaignId: parentId,
      countries: ["PH"], testDailyBudgetMinor: 40_000n, slotRules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, time: "20:00" })), durationHours: 24, reviewLeadHours: 2, maxSimultaneousTests: 1,
    }, ids.users.owner));
    tpl = t.id;
    const v = await newReadyVideo("parent-test.mp4");
    const b = await sys((tx) => createBatch(tx, { brandId: ids.brands.sidehustle, templateId: tpl, videoIds: [v], source: "dashboard", requestedBy: `user:${ids.users.owner}` }));
    await drain(undefined, 10, ["schedule_prepare"]);
    const [bv] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${b.batchId}`;
    await sys((tx) => approveBatch(tx, b.batchId, bv.version, approver()));
    // the account is throttled when the worker first tries: nothing is spent, the item stays queued for a retry
    await DemoAdapter.injectFault(db(), "quota", { type: "throttle", account: "act_demo_ash", times: 1, regainSeconds: 60 });
    [item1] = await sys((tx) => getItems(tx, b.batchId));
    await expect(executeItem(item1.id, item1.version)).rejects.toThrow(/limit|deferred|throttl/i);
    item1 = await item(item1.id);
    expect(item1.status).toBe("queued");
    expect(await db()<{ n: number }[]>`select count(*)::int as n from budget_reservations where schedule_item_id = ${item1.id} and status = 'held'`).toEqual([{ n: 0 }]);
    await DemoAdapter.clearFaults(db());
    await db()`delete from lane_state where lane = 'meta:act_demo_ash'`; // a minute later Meta's usage has decayed
    expect(await executeItem(item1.id, item1.version)).toMatchObject({ status: "meta_scheduled" });
    item1 = await item(item1.id);
    expect(item1.campaign_meta_id).toBe(parentId);
    const parent = await db()<{ data: { daily_budget?: unknown; status: string } }[]>`select data from demo_meta_state where meta_id = ${parentId}`;
    expect(parent[0].data.status).toBe("ACTIVE");
    expect(parent[0].data.daily_budget ?? null).toBeNull();
  });

  it("overlapping tests that together exceed the experiment allocation are refused before Meta", async () => {
    const big = await sys((tx) => saveTemplate(tx, ids.brands.sidehustle, {
      offerId: ids.offers.sidehustle, name: "Big overlapping test", adAccountId: "act_demo_ash", pageId: "demo_page_ash", destinationUrl: "https://rdmorales.example/ai-side-hustle",
      countries: ["PH"], testDailyBudgetMinor: 70_000n, slotRules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, time: "20:00" })), durationHours: 24, reviewLeadHours: 2, maxSimultaneousTests: 1,
    }, ids.users.owner));
    const v = await newReadyVideo("big-test.mp4");
    const b = await sys((tx) => createBatch(tx, { brandId: ids.brands.sidehustle, templateId: big.id, videoIds: [v], source: "dashboard", requestedBy: `user:${ids.users.owner}`, when: item1.slot_start!.toISOString() }));
    await drain(undefined, 10, ["schedule_prepare"]);
    const [it] = await sys((tx) => getItems(tx, b.batchId));
    expect(it.slot_start!.getTime()).toBe(item1.slot_start!.getTime());
    const [bv] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${b.batchId}`;
    await sys((tx) => approveBatch(tx, b.batchId, bv.version, approver()));
    await drain(undefined, 10, ["schedule_item_execute"]);
    const after = await item(it.id);
    expect(after.status).toBe("held");
    expect(after.status_reason).toMatch(/Budget limits/);
    expect(after.adset_meta_id).toBeNull();
  });

  it("a person pausing the parent campaign holds the active child test; the parent stays paused", async () => {
    await DemoAdapter.humanEdit(db(), parentId, { status: "PAUSED" });
    const now = await sys((tx) => appNow(tx));
    if (item1.slot_start! > now) await advanceSimClock(db(), item1.slot_start!.getTime() - now.getTime() + 30 * 60_000);
    await monitorSchedules(ids.brands.sidehustle);
    const it = await item(item1.id);
    expect(it.status).toBe("held");
    expect(it.status_reason).toMatch(/parent campaign was paused by a person/);
    expect((await demoObj(parentId)).status).toBe("PAUSED");
    expect((await demoObj(it.adset_meta_id!)).status).toBe("ACTIVE");
  });

  it("A1 review 5: a failed pause-back keeps the item's money held (it may be live) until the next complete structure sync settles it", async () => {
    const t = await sys((tx) => saveTemplate(tx, ids.brands.sidehustle, {
      offerId: ids.offers.sidehustle, name: "Pause-back test", adAccountId: "act_demo_ash", pageId: "demo_page_ash", destinationUrl: "https://rdmorales.example/ai-side-hustle",
      countries: ["PH"], testDailyBudgetMinor: 10_000n, slotRules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, time: "20:00" })), durationHours: 24, reviewLeadHours: 2, maxSimultaneousTests: 1,
    }, ids.users.owner));
    const v = await newReadyVideo("pause-back-test.mp4");
    const b = await sys((tx) => createBatch(tx, { brandId: ids.brands.sidehustle, templateId: t.id, videoIds: [v], source: "dashboard", requestedBy: `user:${ids.users.owner}` }));
    await drain(undefined, 10, ["schedule_prepare"]);
    const [bv] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${b.batchId}`;
    await sys((tx) => approveBatch(tx, b.batchId, bv.version, approver()));
    const [it] = await sys((tx) => getItems(tx, b.batchId));
    // after the switch-on, reading the ad set back fails, and so does pausing that ad set again
    let on = false;
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v2 = Reflect.get(target, prop, receiver);
          if (typeof prop !== "string" || typeof v2 !== "function") return v2;
          return async (...args: unknown[]) => {
            if (prop === "setStatus" && args[2] === "ACTIVE") on = true;
            if (on && prop === "getObject" && args[0] === "adset") throw new MetaApiError("invalid", "Read-back of the ad set failed");
            if (prop === "setStatus" && args[0] === "adset" && args[2] === "PAUSED") throw new MetaApiError("invalid", "Pausing failed");
            return v2.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    // fresh data for the guards (the case before moved the simulated clock on)
    await syncStructure(ids.brands.sidehustle, "act_demo_ash");
    await syncInsights(ids.brands.sidehustle, "act_demo_ash");
    const out = await executeItem(it.id, it.version, factory);
    expect(out).toMatchObject({ status: "failed" });
    await db()`delete from jobs where kind = 'schedule_item_execute' and payload->>'itemId' = ${it.id} and status = 'queued'`;
    const reservation = async () => (await db()<{ status: string }[]>`select status from budget_reservations where schedule_item_id = ${it.id} order by created_at desc limit 1`)[0]?.status;
    expect(await reservation()).toBe("held");
    const [alert] = await db()<{ body: string; status: string }[]>`select body, status from alerts where kind = 'schedule_failed' and dedupe_key like ${`schedule_failed:${it.id}:%`}`;
    expect(alert.body.endsWith(MONEY_STAYS)).toBe(true);
    // the ad was paused again; the ad set may still be on: nothing of it can spend without an active ad, so the read-back releases it
    await syncStructure(ids.brands.sidehustle, "act_demo_ash");
    expect(await reservation()).toBe("released");
    const [after] = await db()<{ status: string }[]>`select status from alerts where kind = 'schedule_failed' and dedupe_key like ${`schedule_failed:${it.id}:%`}`;
    expect(after.status).toBe("resolved");
  });
});

describe("time zones and daylight saving", () => {
  it("rejects times that do not exist and flags times that happen twice", () => {
    expect(resolveLocal("2026-03-08", "02:30", "America/Los_Angeles").kind).toBe("nonexistent");
    const amb = resolveLocal("2026-11-01", "01:30", "America/Los_Angeles");
    expect(amb.kind).toBe("ambiguous");
    if (amb.kind === "ambiguous") expect(amb.later.getTime() - amb.earlier.getTime()).toBe(3_600_000);
    expect(resolveLocal("2026-12-14", "19:00", "Asia/Manila")).toEqual({ kind: "exact", utc: new Date("2026-12-14T11:00:00Z") });
  });

  it("weekly slots keep their local time across a change and never offer the missing hour", () => {
    const t = { timezone: "America/Los_Angeles", slot_rules: [{ weekday: 0, time: "02:30" }, { weekday: 6, time: "19:00" }, { weekday: 0, time: "19:00" }], duration_hours: 24, review_lead_hours: 0, max_simultaneous_tests: 1, expires_at: null };
    const from = new Date("2026-03-07T00:00:00Z");
    const s = listSlots(t, [], from, from, 3);
    expect(s.find((x) => x.localLabel.startsWith("2026-03-08 02:30"))?.status).toBe("nonexistent");
    const sat = s.find((x) => x.localLabel.startsWith("2026-03-07 19:00"))!;
    const sun = s.find((x) => x.localLabel.startsWith("2026-03-08 19:00"))!;
    expect(sat.start.toISOString()).toBe("2026-03-08T03:00:00.000Z"); // PST, UTC-8
    expect(sun.start.toISOString()).toBe("2026-03-09T02:00:00.000Z"); // PDT, UTC-7
    // a 24h window over two account days can spend on both: the maximum shows that
    expect(maxCommitmentMinor(10_000n, sun.start, sun.end, "America/Los_Angeles").days).toBe(2);
  });
});

describe("Claude run limits", () => {
  const Out = z.object({ ok: z.boolean() });

  it("says Claude is not connected instead of inventing output", async () => {
    const e = await runAgent({ role: "media_buyer", brandId: ids.brands.sidehustle, trigger: "system", actor: "test", task: "Review", output: Out }).catch((x) => x);
    expect(e).toBeInstanceOf(AgentRunError);
    expect((e as AgentRunError).kind).toBe("not_connected");
    const [r] = await db()<{ status: string; outcome: string | null }[]>`select status, outcome from agent_runs where id = ${(e as AgentRunError).runId}`;
    expect(r.status).toBe("failed");
  });

  it("refuses tools that are not on the role's allowlist", async () => {
    const { TOOLS } = await import("@/agents/runtime/tools");
    await expect(runAgent({ role: "creative_analyst", brandId: ids.brands.sidehustle, trigger: "system", actor: "test", task: "x", output: Out, tools: [TOOLS.request_budget_change] })).rejects.toThrow(/allowlist/);
  });

  it("stops a run that exceeds its time limit; nothing is submitted", async () => {
    await db()`insert into agent_limits (brand_id) values (${ids.brands.sidehustle}) on conflict do nothing`;
    await db()`update agent_limits set timeout_ms = 300 where brand_id = ${ids.brands.sidehustle}`;
    const hang: ModelTransport = {
      provider: "anthropic", modelId: "test-hang", workspace: null,
      call: (c) => new Promise((_res, rej) => c.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))),
    };
    const e = await runAgent({ role: "media_buyer", brandId: ids.brands.sidehustle, trigger: "system", actor: "test", task: "Review", output: Out }, hang).catch((x) => x);
    expect((e as AgentRunError).kind).toBe("timeout");
    const [r] = await db()<{ output: unknown }[]>`select output from agent_runs where id = ${(e as AgentRunError).runId}`;
    expect(r.output).toBeNull();
    await db()`update agent_limits set timeout_ms = 120000 where brand_id = ${ids.brands.sidehustle}`;
  });
});
