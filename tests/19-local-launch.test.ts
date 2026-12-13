import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { makeDemoVideo } from "@/demo/seed";
import { setAgentProvider, type AgentProvider } from "@/agents/llm";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { localDate, addDaysLocal } from "@/domain/slots";
import { approvalSummary, approveFolderBatch, chooseCover, createFolderBatch, saveFolderSettings, saveItemCopy, setExcluded, rescanRemembered, type FolderSettings } from "@/launch/batch";
import { setDriveDesktopForTests } from "@/launch/sources";
import { putObject } from "@/media/storage";
import { syncInsights, syncStructure } from "@/domain/sync";
import type { AdapterFactory } from "@/domain/executor";
import { adapterForConnection } from "@/meta";
import { CHECK_AND_REFRESH, followUnknownLaunches, READ_BACK_LIVE } from "@/cycle/unknown-writes";
import { requestRefresh } from "@/domain/refresh";
import { MetaApiError } from "@/meta/errors";
import { MONEY_STAYS } from "@/launch/publish";
import type { MetaAdapter } from "@/meta/types";

/**
 * Launch from folder against the simulated Drive and simulated Meta (APP_ENV=demo). No money moves:
 * the demo adapter only records objects. Every case runs the real queue handlers.
 */
const run = promisify(execFile);
const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";
const EDITOR = "editor@team.example";
let ids: DemoIds;
let owner: { id: string; role: string };
let operatorId: string;
let localDir: string;
let image: Buffer;
let clipA: Buffer;
let clipB: Buffer;

async function makeImage(color: string, size = 1080): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "mab-img-"));
  const out = path.join(dir, "i.png");
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${size}x${size}`, "-frames:v", "1", out]);
  return readFile(out);
}

const items = (batchId: string) => db()<{ id: string; status: string; status_reason: string | null; variant_id: string | null; cover_key: string | null; cover_kind: string | null; version: number; ad_meta_id: string | null; adset_meta_id: string | null; result: Record<string, unknown> | null; name: string; media_kind: string }[]>`
  select i.id, i.status, i.status_reason, i.variant_id, i.cover_key, i.cover_kind, i.version, i.ad_meta_id, i.adset_meta_id, i.result, v.original_filename as name, v.media_kind
  from schedule_items i join videos v on v.id = i.video_id where i.batch_id = ${batchId} order by v.original_filename`;
const batch = async (id: string) => (await db()<{ status: string; version: number; scan: { found: number; skipped: Array<{ name: string; reason: string }>; errors: Array<{ detail: string }>; reused: number } }[]>`select status, version, scan from schedule_batches where id = ${id}`)[0];
/** The status of each reservation the batch's approval holds. */
const reservationOf = async (batchId: string) => (await db()<{ status: string }[]>`
  select br.status from budget_reservations br join schedule_batches b on b.proposal_id = br.proposal_id where b.id = ${batchId}`).map((r) => r.status);
/** A structure read-back of the account, then the follow-up of launches that may be live (database only). */
const readBack = async () => {
  await syncStructure(ids.brands.masterclass, "act_demo_ph");
  await followUnknownLaunches(ids.brands.masterclass, new Date());
};
/** The batch's open launch_failed alert, if any. */
const openLaunchAlert = async (batchId: string) => (await db()<{ body: string; severity: string }[]>`select body, severity from alerts where kind = 'launch_failed'
  and dedupe_key like ${`launch_failed:${batchId}:%`} and status <> 'resolved' order by created_at desc limit 1`)[0];
/** A folder launch whose first switch-on (its ad) reached Meta and whose answer was lost: failed, its money held (X1). */
async function lostSwitchOn(): Promise<string> {
  const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
  await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
  const b = await batch(batchId);
  await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
  await DemoAdapter.injectFault(db(), "lost_switch_on", { type: "write_timeout_after_apply", op: "setStatus:ACTIVE", times: 1 });
  await drain(undefined, 10, ["launch_batch_execute"]);
  await db()`delete from demo_meta_state where kind = 'fault' and meta_id = 'lost_switch_on'`;
  expect(await reservationOf(batchId)).toEqual(["held"]);
  return batchId;
}
/** The launch's created objects by step (the ad's step is "ad:<id>"). */
const launchSteps = (batchId: string) => db()<{ step_key: string; meta_id: string | null; client_ref: string | null; launch_id: string }[]>`
  select s.step_key, s.meta_id, s.client_ref, s.launch_id from launch_steps s join schedule_batches b on b.launch_id = s.launch_id where b.id = ${batchId}
    and (s.step_key in ('campaign', 'adset') or s.step_key like 'adset:%' or s.step_key like 'ad:%') order by s.step_key`;

/** Status and budget writes the simulated Meta has seen (its objects' updated times). */
const metaWrites = async () => (await db()<{ n: string }[]>`select md5(string_agg(meta_id || coalesce(data->>'status', '') || coalesce(data->>'updated_time', ''), ',' order by meta_id)) as n from demo_meta_state where kind in ('campaign', 'adset', 'ad')`)[0].n;
const demoObjs = (level: string) => db()<{ meta_id: string; data: Record<string, unknown> }[]>`select meta_id, data from demo_meta_state where kind = ${level} order by meta_id`;

async function settings(over: Partial<FolderSettings> = {}): Promise<FolderSettings> {
  const today = localDate("Asia/Manila", new Date());
  return {
    adAccountId: "act_demo_ph", pageId: "demo_page_rd", destinationUrl: "https://rdmorales.example/masterclass", countries: ["PH"], ageMin: 21, ageMax: 55, placements: "advantage",
    budgetBasis: "daily", budgetMinor: 50_000n, startDate: addDaysLocal(today, 2), startTime: "09:00", endDate: addDaysLocal(today, 5), endTime: "21:00", campaignMode: "new", ...over,
  };
}

async function newBatch(links: string[], paths: string[] = [], remember = false) {
  const id = await sys((tx) => createFolderBatch(tx, { brandId: ids.brands.masterclass, userId: operatorId, offerId: ids.offers.masterclass, links, paths, remember }));
  await drain(undefined, 40, ["launch_scan", "launch_import", "launch_covers"]);
  return id;
}

beforeAll(async () => {
  ids = await freshDemo();
  owner = { id: ids.users.owner, role: "owner" };
  operatorId = ids.users.operator ?? ids.users.owner;
  clipA = await makeDemoVideo(4, "A");
  clipB = await makeDemoVideo(3, "B");
  image = await makeImage("0x1f6feb");
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_launch", "Launch week 1", null, [IDENTITY, EDITOR]);
    await FixtureDriveClient.folder(tx, "fld_launch_sub", "Statics", "fld_launch", [IDENTITY, EDITOR]);
    await FixtureDriveClient.folder(tx, "fld_solo", "Other", null, [IDENTITY, EDITOR]);
    await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
  });
  await sys(async (tx) => {
    await FixtureDriveClient.putFile(tx, { fileId: "lf_video_a", parentId: "fld_launch", name: "hook-a.mp4", bytes: clipA, owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "lf_image", parentId: "fld_launch_sub", name: "static-blue.png", bytes: image, mime: "image/png", owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "lf_notes", parentId: "fld_launch", name: "notes.txt", bytes: Buffer.from("brief"), mime: "text/plain", owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "lf_corrupt", parentId: "fld_launch", name: "broken.mp4", bytes: Buffer.from("not really a video".repeat(50)), owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
  });
  // a Drive for desktop folder on this Mac, simulated in a temp directory
  localDir = await mkdtemp(path.join(tmpdir(), "mab-drivefs-"));
  await writeFile(path.join(localDir, "hook-b.mp4"), clipB);
  await writeFile(path.join(localDir, "not-synced.mp4"), clipB);
  setDriveDesktopForTests({ roots: [localDir], itemId: async (p) => (p.endsWith("hook-b.mp4") ? "lf_local_b_0001" : null) });
});

describe("finding files", () => {
  let batchId: string;
  it("reads a folder link with subfolders, a repeated file link and a Drive for desktop folder; reports what it skipped", async () => {
    batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch_link_ignored_0".replace("fld_launch_link_ignored_0", "fld_launch"), "https://drive.google.com/file/d/lf_video_a/view?usp=sharing"], [localDir]);
    const b = await batch(batchId);
    const rows = await items(batchId);
    expect(rows.map((r) => r.name)).toEqual(["hook-a.mp4", "hook-b.mp4", "static-blue.png"]);
    const reasons = b.scan.skipped.map((s) => `${s.name}: ${s.reason}`).join("\n");
    expect(reasons).toMatch(/notes\.txt: Type text\/plain is not supported/);
    expect(reasons).toMatch(/hook-a\.mp4: Listed twice/);
    expect(reasons).toMatch(/not-synced\.mp4: Not synced to Google Drive yet/);
    expect(reasons).toMatch(/broken\.mp4: Not usable/);
    expect(b.status).toBe("awaiting_approval");
  });

  it("prepares each row: AI copy, six cover frames for videos, the image as its own cover", async () => {
    const rows = await items(batchId);
    const video = rows.find((r) => r.name === "hook-a.mp4")!;
    const img = rows.find((r) => r.name === "static-blue.png")!;
    expect(video.media_kind).toBe("video");
    expect(video.cover_kind).toBe("auto");
    const [v] = await db()<{ cover_candidates: unknown[] }[]>`select cover_candidates from videos v join schedule_items i on i.video_id = v.id where i.id = ${video.id}`;
    expect(v.cover_candidates).toHaveLength(6);
    expect(img.media_kind).toBe("image");
    expect(img.cover_kind).toBe("image");
    expect(rows.every((r) => r.variant_id)).toBe(true);
    expect(rows.every((r) => r.status === "review_pending")).toBe(true);
  });

  it("refuses folders outside Drive for desktop and links to other sites", async () => {
    await expect(sys((tx) => createFolderBatch(tx, { brandId: ids.brands.masterclass, userId: operatorId, offerId: ids.offers.masterclass, links: [], paths: ["/etc"], remember: false }))).rejects.toThrow(/not inside Google Drive for desktop/);
    await expect(sys((tx) => createFolderBatch(tx, { brandId: ids.brands.masterclass, userId: operatorId, offerId: ids.offers.masterclass, links: ["https://example.com/drive/folders/abcdefghijkl"], paths: [], remember: false }))).rejects.toThrow(/Only Google Drive links/);
  });

  it("a second batch from the same files reuses them instead of downloading again", async () => {
    const again = await newBatch(["https://drive.google.com/file/d/lf_video_a/view"]);
    const b = await batch(again);
    expect(b.scan.reused).toBe(1);
    const n = await db()<{ n: number }[]>`select count(*)::int as n from videos where drive_file_id = 'lf_video_a'`;
    expect(n[0].n).toBe(1);
  });

  it("expired Google sign-in: the scan says to reconnect and creates nothing", async () => {
    await db()`update google_connections set status = 'revoked'`;
    const id = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    const b = await batch(id);
    expect(b.scan.errors.map((e) => e.detail).join(" ")).toMatch(/Reconnect Google/);
    expect(await items(id)).toHaveLength(0);
    await db()`update google_connections set status = 'active'`;
  });

  it("AI unavailable: the row opens for manual copy, and is ready once copy is written", async () => {
    const failing: AgentProvider = { name: "anthropic", run: async () => { throw new Error("ANTHROPIC_API_KEY is not set"); } };
    setAgentProvider(failing);
    const clipC = await makeDemoVideo(2, "B", 640, 640);
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: "lf_video_c", parentId: "fld_solo", name: "hook-c.mp4", bytes: clipC, owner: EDITOR, visibleTo: [IDENTITY, EDITOR] }));
    const id = await newBatch(["https://drive.google.com/file/d/lf_video_c/view"]);
    setAgentProvider(null);
    const [row] = await items(id);
    expect(row.status).toBe("draft");
    expect(row.variant_id).toBeNull();
    expect(row.status_reason).toMatch(/AI copy is unavailable/);
    await sys((tx) => saveItemCopy(tx, ids.brands.masterclass, row.id, { primaryText: "Learn the method step by step.", headline: "Join the masterclass", ctaType: "LEARN_MORE" }, operatorId));
    expect((await items(id))[0].status).toBe("review_pending");
  });
});

describe("review, settings and one approval", () => {
  let batchId: string;
  beforeAll(async () => {
    batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
  });

  it("cannot be approved before the settings are filled in", async () => {
    const s = await sys((tx) => approvalSummary(tx, batchId));
    expect(s.blockers.join(" ")).toMatch(/Fill in the batch settings/);
  });

  it("refuses unmapped Pages, unapproved landing pages and past start times", async () => {
    await expect(sys((tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, { ...(awaitSettings()), pageId: "demo_page_client" } as FolderSettings, operatorId))).rejects.toThrow();
    await expect(sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings({ destinationUrl: "https://elsewhere.example" }), operatorId))).rejects.toThrow(/approved links/);
    await expect(sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings({ startDate: "2020-01-01", endDate: "2020-01-05" }), operatorId))).rejects.toThrow(/at least 15 minutes/);
  });

  it("an edited caption and a replacement cover are part of what gets approved; editing after approval voids it", async () => {
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const rows = await items(batchId);
    const video = rows.find((r) => r.name === "hook-a.mp4")!;
    await sys((tx) => saveItemCopy(tx, ids.brands.masterclass, video.id, { primaryText: "Three steps, ten minutes a day.", headline: "Start this week", ctaType: "SIGN_UP" }, operatorId));
    const [cand] = await db()<{ cover_candidates: Array<{ t_ms: number }> }[]>`select cover_candidates from videos where original_filename = 'hook-a.mp4'`;
    await sys((tx) => chooseCover(tx, ids.brands.masterclass, video.id, { ms: cand.cover_candidates[3].t_ms }, operatorId));
    let b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    expect((await items(batchId)).filter((r) => r.status === "queued")).toHaveLength(2);
    // a replacement cover uploaded after approval: approval is void, nothing is sent
    const key = `brands/${ids.brands.masterclass}/covers/upload-test.png`;
    await putObject(key, await makeImage("0xd73a49"), "image/png");
    await sys((tx) => chooseCover(tx, ids.brands.masterclass, video.id, { uploadKey: key }, operatorId));
    b = await batch(batchId);
    expect(b.status).toBe("awaiting_approval");
    expect((await items(batchId)).some((r) => r.status === "queued")).toBe(false);
    const adsBefore = (await demoObjs("ad")).length;
    const stale = await db()<{ status: string }[]>`select status from jobs where kind = 'launch_batch_execute'`;
    expect(stale.length).toBeGreaterThan(0);
    await drain(undefined, 10, ["launch_batch_execute"]);
    // the job queued by the voided approval ran and sent nothing
    expect((await demoObjs("ad")).length).toBe(adsBefore);
    expect((await items(batchId)).every((r) => r.ad_meta_id === null)).toBe(true);
    // an old version cannot be approved
    await expect(sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version - 1, owner))).rejects.toThrow(/changed after you opened it/);
  });

  it("one approval publishes ONE ad set with both ads, covers read back, budget on the ad set", async () => {
    const before = (await demoObjs("adset")).length;
    const b = await batch(batchId);
    const r = await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    expect(r.ads).toBe(2);
    await drain(undefined, 30, ["launch_batch_execute"]);
    const after = await batch(batchId);
    expect(after.status).toBe("scheduled");
    const rows = (await items(batchId)).filter((x) => x.status !== "excluded");
    expect(rows.every((x) => x.status === "meta_scheduled")).toBe(true);
    expect(new Set(rows.map((x) => x.adset_meta_id)).size).toBe(1);
    const adsets = await demoObjs("adset");
    expect(adsets.length).toBe(before + 1);
    const adset = adsets.find((a) => a.meta_id === rows[0].adset_meta_id)!;
    expect(adset.data.daily_budget).toBe("50000");
    const video = rows.find((x) => x.name === "hook-a.mp4")!;
    const creative = (await demoObjs("creative")).find((c) => c.meta_id === video.result!.creative)!;
    expect(creative.data.cover_hash).toBe(video.result!.cover_hash);
    expect(String(video.result!.ads_manager)).toContain(String(video.ad_meta_id));
    const img = rows.find((x) => x.name === "static-blue.png")!;
    const imgCreative = (await demoObjs("creative")).find((c) => c.meta_id === img.result!.creative)!;
    expect(imgCreative.data.image_hash).toBeTruthy();
    expect(imgCreative.data.video_id).toBeNull();
  });
});

describe("recovery", () => {
  // each case starts with the experiment allocation free again (earlier cases' ad sets count as ended)
  beforeEach(async () => {
    await db()`update budget_reservations set status = 'released' where status in ('held','committed')`;
    await db()`update meta_objects set end_time = now() - interval '1 day' where level = 'adset'`;
    await db()`update schedule_items set status = 'completed' where status in ('meta_scheduled','eligible','delivering')`;
    await db()`delete from meta_calls`; // each case starts with Meta's hourly call budget unused (the read-backs add calls)
  });

  it("a timeout after Meta created the ad is reconciled, not duplicated; an outage retries without duplicates", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    await DemoAdapter.injectFault(db(), "timeout_ad", { type: "write_timeout_after_apply", op: "createAd", times: 1 });
    await DemoAdapter.injectFault(db(), "throttle_once", { type: "throttle", account: "act_demo_ph", times: 1, regainSeconds: 0 });
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    for (let n = 0; n < 6; n++) {
      await db()`update jobs set run_after = now() where kind = 'launch_batch_execute' and status = 'queued'`;
      await db()`delete from lane_state`.catch(() => undefined);
      await drain(undefined, 10, ["launch_batch_execute"]);
    }
    expect((await batch(batchId)).status).toBe("scheduled");
    const rows = await items(batchId);
    const adIds = rows.map((r) => r.ad_meta_id);
    expect(new Set(adIds).size).toBe(2);
    const ads = (await demoObjs("ad")).filter((a) => rows.some((r) => r.adset_meta_id === a.data.adset_id));
    expect(ads).toHaveLength(2);
  });

  it("a lost answer while switching a folder launch on: the batch fails, its money stays counted, and the reason says it may be live", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    // the first switch-on reaches Meta, then its answer is lost
    await DemoAdapter.injectFault(db(), "lost_switch_on", { type: "write_timeout_after_apply", op: "setStatus:ACTIVE", times: 1 });
    await drain(undefined, 10, ["launch_batch_execute"]);
    await db()`delete from demo_meta_state where kind = 'fault' and meta_id = 'lost_switch_on'`;
    expect((await batch(batchId)).status).toBe("failed");
    const rows = await items(batchId);
    expect(rows.every((r) => r.status === "failed")).toBe(true);
    expect(rows[0].status_reason).toBe("Meta did not confirm the switch-on. It may be live: check it in Ads Manager. The draft is kept; correct it and approve again.");
    // X1 (controller ruling): the ad may be live, so its money stays counted (held) until a later read-back settles it
    expect(await reservationOf(batchId)).toEqual(["held"]);
    const [alert] = await db()<{ body: string }[]>`select body from alerts where kind = 'launch_failed' and dedupe_key like ${`launch_failed:${batchId}:%`} order by created_at desc limit 1`;
    expect(alert.body).toBe(`Meta did not confirm the switch-on. It may be live: check it in Ads Manager. ${MONEY_STAYS}`);
    // only the ad was switched on before the answer was lost: its ad set and campaign read back PAUSED, so nothing can spend
    await readBack();
    expect(await reservationOf(batchId)).toEqual(["released"]);
    // A1 review 1: the alert no longer says the money stays counted; it is resolved
    expect(await openLaunchAlert(batchId)).toBeUndefined();
  });

  it("X1: a manual launch whose last switch-on answer was lost and that reads back ACTIVE is settled as live", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    // every switch-on reaches Meta; the answer to the last one (the campaign) is lost
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (prop !== "setStatus" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (args[0] === "campaign" && args[2] === "ACTIVE") await DemoAdapter.injectFault(db(), "lost_campaign_on", { type: "write_timeout_after_apply", op: "setStatus:ACTIVE", times: 1 });
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    await drain(factory, 10, ["launch_batch_execute"]);
    await db()`delete from demo_meta_state where kind = 'fault' and meta_id = 'lost_campaign_on'`;
    expect((await batch(batchId)).status).toBe("failed");
    expect(await reservationOf(batchId)).toEqual(["held"]);
    // nothing settles before a structure sync that started after the failure
    await followUnknownLaunches(ids.brands.masterclass, new Date());
    expect(await reservationOf(batchId)).toEqual(["held"]);
    const writes = await metaWrites();
    await readBack();
    expect(await reservationOf(batchId)).toEqual(["committed"]);
    expect(await metaWrites()).toBe(writes); // the follow-up never writes to Meta
    // A1 review 1: read back live, the alert says it now counts as a running ad
    const alert = await openLaunchAlert(batchId);
    expect(alert!.body).toBe(`Meta did not confirm the switch-on. It may be live: check it in Ads Manager. ${READ_BACK_LIVE}`);
  });

  it("X1: a manual pause-back that fails keeps the money counted, and a read-back that finds the launch paused releases it", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    // after the switch-on, a person moves the ad set's end on Meta (the read-back differs) and pausing that ad set again fails
    let activated = false;
    let edited: string | null = null;
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (typeof prop !== "string" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (prop === "setStatus" && args[2] === "ACTIVE") activated = true;
            if (prop === "getObject" && args[0] === "adset" && activated && !edited) {
              edited = String(args[1]);
              const [row] = await db()<{ end: string }[]>`select data->>'end_time' as end from demo_meta_state where meta_id = ${edited} and kind <> 'fault'`;
              await DemoAdapter.humanEdit(db(), edited, { end_time: new Date(Date.parse(row.end) + 3_600_000).toISOString() });
              await DemoAdapter.injectFault(db(), `pause_fail:${edited}`, { type: "pause_fail", metaId: edited });
            }
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    try {
      await drain(factory, 10, ["launch_batch_execute"]);
      expect(edited).not.toBeNull();
      expect((await batch(batchId)).status).toBe("failed");
      const rows = (await items(batchId)).filter((x) => x.status !== "excluded");
      expect(rows[0].status_reason).toContain(`Pausing it again failed for ad set ${edited}, which may still be on`);
      expect(await reservationOf(batchId)).toEqual(["held"]);
      const [alert] = await db()<{ severity: string; body: string }[]>`select severity, body from alerts where kind = 'launch_failed' and dedupe_key like ${`launch_failed:${batchId}:%`} order by created_at desc limit 1`;
      expect(alert.severity).toBe("critical");
      expect(alert.body.endsWith(MONEY_STAYS)).toBe(true);
    } finally {
      await db()`delete from demo_meta_state where kind = 'fault' and data->>'type' = 'pause_fail'`;
    }
    // the ads and the campaign were paused again, so nothing of it can spend: the read-back releases the money
    await readBack();
    expect(await reservationOf(batchId)).toEqual(["released"]);
  });

  it("X1: a clean failure before anything was switched on still releases the money at once", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    await DemoAdapter.injectFault(db(), "bad_adset", { type: "write_invalid", op: "createAdSet", times: 1, message: "Invalid targeting" });
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    await drain(undefined, 10, ["launch_batch_execute"]);
    await db()`delete from demo_meta_state where kind = 'fault' and meta_id = 'bad_adset'`;
    expect((await batch(batchId)).status).toBe("failed");
    expect(await reservationOf(batchId)).toEqual(["released"]);
  });

  it("C1: a sign-in that expires during the switch-on is never 'nothing was sent': the money stays counted and the reason names what may be on", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    // the first switch-on reaches Meta; the sign-in is revoked before the second
    let switched = 0;
    const factory: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (prop !== "setStatus" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (args[2] === "ACTIVE" && ++switched === 2) await DemoAdapter.injectFault(db(), "revoked_mid_switch_on", { type: "token_revoked" });
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    try {
      await drain(factory, 10, ["launch_batch_execute"]);
      expect(switched).toBe(2);
      expect((await batch(batchId)).status).toBe("failed");
      const rows = (await items(batchId)).filter((x) => x.status !== "excluded");
      expect(rows.every((r) => r.status === "failed")).toBe(true);
      expect(rows[0].status_reason).not.toContain("nothing was sent");
      expect(rows[0].status_reason).toMatch(/^Meta sign-in expired or was revoked while the launch was being switched on, so it could not be paused again: .+ may be on\. Reconnect Meta in Connections and check Ads Manager now\./);
      // X1 (controller ruling): held, counted by every limit, until a read-back settles it (it was "committed", which no limit counts)
      expect(await reservationOf(batchId)).toEqual(["held"]);
      const [alert] = await db()<{ severity: string; body: string }[]>`select severity, body from alerts where kind = 'launch_failed' and dedupe_key like ${`launch_failed:${batchId}:%`} order by created_at desc limit 1`;
      expect(alert.severity).toBe("critical");
      expect(alert.body.endsWith(MONEY_STAYS)).toBe(true);
    } finally {
      await db()`delete from demo_meta_state where kind = 'fault' and data->>'type' = 'token_revoked'`;
      await db()`update meta_connections set status = 'active', status_detail = null where status = 'expired'`;
    }
    // once reconnected, the next read-back finds the ad and ad set on but the campaign never switched on: nothing can spend
    await readBack();
    expect(await reservationOf(batchId)).toEqual(["released"]);
  });

  it("A1 review: 'Refresh now' (the sync_structure job) settles a held manual launch, from the one place every complete sync goes through", async () => {
    const batchId = await lostSwitchOn();
    // the ad reads back ACTIVE, and so do its ad set and campaign (a person switched them on in Ads Manager)
    for (const s of await launchSteps(batchId)) if (s.meta_id) await DemoAdapter.humanEdit(db(), s.meta_id, { status: "ACTIVE" });
    await db()`delete from jobs where idempotency_key like 'refresh:%'`;
    const r = await sys((tx) => requestRefresh(tx, ids.brands.masterclass, ["act_demo_ph"], ids.users.owner));
    expect(r.started).toEqual(["act_demo_ph"]);
    await drain(undefined, 10, ["verify_grant", "sync_structure"]);
    expect(await reservationOf(batchId)).toEqual(["committed"]);
    expect((await openLaunchAlert(batchId))!.body.endsWith(READ_BACK_LIVE)).toBe(true);
  });

  it("A1 review 7: a structure sync that fails or stops part-way settles nothing; the next complete one does", async () => {
    const batchId = await lostSwitchOn();
    // the ad level cannot be listed: the sync stops after campaigns and ad sets, incomplete
    const broken: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (prop !== "listObjects" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (args[1] === "ad") throw new MetaApiError("invalid", "Listing ads failed");
            return v.apply(target, args);
          };
        },
      }) as MetaAdapter;
    };
    await expect(syncStructure(ids.brands.masterclass, "act_demo_ph", broken)).rejects.toThrow("Listing ads failed");
    const [ss] = await db()<{ ok: boolean }[]>`select last_success_at >= last_attempt_at as ok from sync_state where ad_account_meta_id = 'act_demo_ph' and kind = 'structure'`;
    expect(ss.ok).toBe(false);
    await followUnknownLaunches(ids.brands.masterclass, new Date());
    expect(await reservationOf(batchId)).toEqual(["held"]);
    expect((await openLaunchAlert(batchId))!.body.endsWith(MONEY_STAYS)).toBe(true);
    await readBack();
    expect(await reservationOf(batchId)).toEqual(["released"]);
  });

  it("A1 review 2: a settlement that errors rolls back only itself; the sync and the cycle's follow-ups go on, and the next sync settles it", async () => {
    const batchId = await lostSwitchOn();
    const [res] = await db()<{ proposal_id: string }[]>`select proposal_id from schedule_batches where id = ${batchId}`;
    await db()`create or replace function fail_settlement() returns trigger language plpgsql as $$ begin
      if new.proposal_id = ${db().unsafe(`'${res.proposal_id}'`)}::uuid and new.status <> 'held' then raise exception 'settlement down'; end if; return new; end $$`;
    await db()`create trigger fail_settlement before update on budget_reservations for each row execute function fail_settlement()`;
    try {
      await syncStructure(ids.brands.masterclass, "act_demo_ph");
      const [ss] = await db()<{ ok: boolean }[]>`select last_success_at >= last_attempt_at as ok from sync_state where ad_account_meta_id = 'act_demo_ph' and kind = 'structure'`;
      expect(ss.ok).toBe(true);
      await expect(followUnknownLaunches(ids.brands.masterclass, new Date())).resolves.toBeDefined();
      expect(await reservationOf(batchId)).toEqual(["held"]);
      // nothing of the failed settlement stayed: the alert still says the money stays counted
      expect((await openLaunchAlert(batchId))!.body.endsWith(MONEY_STAYS)).toBe(true);
    } finally {
      await db()`drop trigger if exists fail_settlement on budget_reservations`;
    }
    await readBack();
    expect(await reservationOf(batchId)).toEqual(["released"]);
  });

  it("A1 review 3: a held launch with a step whose answer was lost is released only when nothing of it is ACTIVE", async () => {
    // the ad was switched on and its answer lost; its step is then treated as unknown (no stored id), found by its client reference
    const held = await lostSwitchOn();
    const steps = await launchSteps(held);
    const on = new Set((await db()<{ meta_id: string }[]>`select meta_id from demo_meta_state where kind = 'ad' and data->>'status' = 'ACTIVE'`).map((r) => r.meta_id));
    const ad = steps.find((s) => s.step_key.startsWith("ad:") && on.has(s.meta_id!))!;
    expect(ad, "the ad switched on before the answer was lost").toBeTruthy();
    await db()`update launch_steps set meta_id = null, status = 'ambiguous' where launch_id = ${ad.launch_id} and step_key = ${ad.step_key}`;
    await readBack();
    // the ad is ACTIVE on Meta (its name carries the client reference): the money stays counted and the owner is asked to check it
    expect(await reservationOf(held)).toEqual(["held"]);
    const alert = (await openLaunchAlert(held))!;
    expect(alert.body.endsWith(CHECK_AND_REFRESH)).toBe(true);
    await readBack();
    expect((await openLaunchAlert(held))!.body.split(CHECK_AND_REFRESH)).toHaveLength(2); // said once
    // paused in Ads Manager, as the alert asks: the next complete sync releases it and resolves the alert
    for (const s of steps) if (s.step_key.startsWith("ad:")) await DemoAdapter.humanEdit(db(), s.meta_id!, { status: "PAUSED" });
    await readBack();
    expect(await reservationOf(held)).toEqual(["released"]);
    expect(await openLaunchAlert(held)).toBeUndefined();
  });

  it("A2 review 4: a lost step's object renamed in Ads Manager still keeps the money held while it is ACTIVE under the launch's campaign", async () => {
    const held = await lostSwitchOn();
    const steps = await launchSteps(held);
    const on = new Set((await db()<{ meta_id: string }[]>`select meta_id from demo_meta_state where kind = 'ad' and data->>'status' = 'ACTIVE'`).map((r) => r.meta_id));
    const ad = steps.find((s) => s.step_key.startsWith("ad:") && on.has(s.meta_id!))!;
    expect(ad, "the ad switched on before the answer was lost").toBeTruthy();
    await db()`update launch_steps set meta_id = null, status = 'ambiguous' where launch_id = ${ad.launch_id} and step_key = ${ad.step_key}`;
    // renamed: the client reference is gone from its name, so only its campaign ties it to the launch
    await DemoAdapter.humanEdit(db(), ad.meta_id!, { name: "Renamed by hand" });
    await readBack();
    expect(await reservationOf(held)).toEqual(["held"]);
    // paused: nothing of the launch is on, so the next complete sync releases it
    for (const s of steps) if (s.step_key.startsWith("ad:")) await DemoAdapter.humanEdit(db(), s.meta_id!, { status: "PAUSED" });
    await readBack();
    expect(await reservationOf(held)).toEqual(["released"]);
  });

  it("A1 review 7: a manual launch whose answer is lost while creating (before any switch-on) releases its money at once", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    // the ad set's create reaches Meta (paused), then its answer is lost; nothing is ever switched on
    const lost: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      let done = false;
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (typeof prop !== "string" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            if (prop === "findByClientRef") return null; // the retry search does not find it either
            const out = await v.apply(target, args);
            if (prop === "createAdSet" && !done) { done = true; throw new MetaApiError("ambiguous", "Network failure or timeout on createAdSet: AbortError"); }
            return out;
          };
        },
      }) as MetaAdapter;
    };
    await drain(lost, 10, ["launch_batch_execute"]);
    expect((await batch(batchId)).status).toBe("failed");
    expect(await reservationOf(batchId)).toEqual(["released"]);
    const [p] = await db()<{ held: boolean }[]>`select result ? 'may_be_live' as held from proposals where id = (select proposal_id from schedule_batches where id = ${batchId})`;
    expect(p.held ?? false).toBe(false);
  });

  it("expired Meta sign-in: nothing is created, the batch fails with a reason and keeps its drafts", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    const adsBefore = (await demoObjs("ad")).length;
    await DemoAdapter.injectFault(db(), "revoked", { type: "token_revoked" });
    await drain(undefined, 10, ["launch_batch_execute"]);
    await db()`delete from demo_meta_state where kind = 'fault' and data->>'type' = 'token_revoked'`;
    const [conn] = await db()<{ status: string }[]>`select status from meta_connections where status <> 'active'`;
    expect(conn?.status).toBe("expired");
    await db()`update meta_connections set status = 'active', status_detail = null where status = 'expired'`;
    expect((await batch(batchId)).status).toBe("failed");
    const rows = await items(batchId);
    expect(rows.every((r) => r.status === "failed" && r.ad_meta_id === null)).toBe(true);
    expect(rows[0].status_reason).toMatch(/Reconnect Meta.*draft is kept/);
    expect((await demoObjs("ad")).length).toBe(adsBefore);
    const res = await db()<{ status: string }[]>`select br.status from budget_reservations br join schedule_batches b on b.proposal_id = br.proposal_id where b.id = ${batchId}`;
    expect(res.every((r) => r.status === "released")).toBe(true);
  });

  it("stale account data blocks approval up front; a send refused at the last check returns the rows to ready", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    const saved = await db()<{ kind: string; last_success_at: Date }[]>`select kind, last_success_at from sync_state where ad_account_meta_id = 'act_demo_ph'`;
    await db()`update sync_state set last_success_at = now() - interval '10 hours' where ad_account_meta_id = 'act_demo_ph'`;
    try {
      await drain(undefined, 10, ["launch_batch_execute"]);
      const after = await batch(batchId);
      expect(after.status).toBe("awaiting_approval");
      expect(after.version).toBe(b.version + 1);
      const rows = await items(batchId);
      expect(rows.every((r) => r.status === "review_pending" && /^Not sent: .*Stale/.test(r.status_reason ?? ""))).toBe(true);
      const sum = await sys((tx) => approvalSummary(tx, batchId));
      expect(sum.blockers.join(" ")).toMatch(/Stale .* data/);
    } finally {
      for (const r of saved) await db()`update sync_state set last_success_at = ${r.last_success_at} where ad_account_meta_id = 'act_demo_ph' and kind = ${r.kind}`;
    }
  });

  it("partial batch: one ad refused by Meta fails alone; the others are scheduled", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    await DemoAdapter.injectFault(db(), "bad_creative", { type: "write_invalid", op: "createCreative", times: 1, message: "Text overlaps the call to action" });
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    await drain(undefined, 10, ["launch_batch_execute"]);
    expect((await batch(batchId)).status).toBe("partially_failed");
    const rows = await items(batchId);
    expect(rows.filter((r) => r.status === "failed")).toHaveLength(1);
    expect(rows.find((r) => r.status === "failed")!.status_reason).toMatch(/Text overlaps/);
    expect(rows.filter((r) => r.status === "meta_scheduled")).toHaveLength(1);
  });

  it("missed start (Mac asleep): nothing is sent; the batch asks for a new time", async () => {
    const batchId = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, await settings(), operatorId));
    const b = await batch(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    const adsBefore = (await demoObjs("ad")).length;
    // the Mac wakes 5 minutes after the approved start, while the approval (valid until a day after the start) still holds
    const s0 = await settings();
    const missedBy = new Date(`${s0.startDate}T${s0.startTime}:00+08:00`).getTime() - Date.now() + 5 * 60_000;
    await db()`insert into sim_clock (id, offset_ms) values (1, ${missedBy}) on conflict (id) do update set offset_ms = ${missedBy}`;
    await syncStructure(ids.brands.masterclass, "act_demo_ph"); await syncInsights(ids.brands.masterclass, "act_demo_ph");
    await drain(undefined, 10, ["launch_batch_execute"]);
    await db()`delete from sim_clock`;
    expect((await batch(batchId)).status).toBe("awaiting_approval");
    const rows = await items(batchId);
    expect(rows.every((r) => r.status === "review_pending" && /start time .* passed/.test(r.status_reason ?? ""))).toBe(true);
    expect((await demoObjs("ad")).length).toBe(adsBefore);
  });

  it("budget treatment: a lifetime budget sits on the one ad set; joining an existing ad set adds no budget", async () => {
    const life = await newBatch(["https://drive.google.com/drive/folders/fld_launch"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, life, await settings({ budgetBasis: "lifetime", budgetMinor: 300_000n }), operatorId));
    let b = await batch(life);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, life, b.version, owner));
    await drain(undefined, 10, ["launch_batch_execute"]);
    const [row] = await items(life);
    const adset = (await demoObjs("adset")).find((a) => a.meta_id === row.adset_meta_id)!;
    expect(adset.data.lifetime_budget).toBe("300000");
    expect(adset.data.daily_budget).toBeNull();

    const join = await newBatch(["https://drive.google.com/file/d/lf_video_a/view"]);
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, join, await settings({ campaignMode: "existing_adset", adsetId: row.adset_meta_id }), operatorId));
    const sum = await sys((tx) => approvalSummary(tx, join));
    expect(sum.maxCommitmentMinor).toBe(0n);
    b = await batch(join);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, join, b.version, owner));
    await drain(undefined, 10, ["launch_batch_execute"]);
    const [joined] = await items(join);
    expect(joined.adset_meta_id).toBe(row.adset_meta_id);
    const after = (await demoObjs("adset")).find((a) => a.meta_id === row.adset_meta_id)!;
    expect(after.data.lifetime_budget).toBe("300000");
  });

  it("a remembered folder drafts only new files and never approves them", async () => {
    await newBatch(["https://drive.google.com/drive/folders/fld_launch"], [], true);
    const clipNew = await makeDemoVideo(5, "B", 640, 640);
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: "lf_new", parentId: "fld_launch", name: "hook-new.mp4", bytes: clipNew, owner: EDITOR, visibleTo: [IDENTITY, EDITOR] }));
    await sys((tx) => rescanRemembered(tx, ids.brands.masterclass));
    await drain(undefined, 40, ["launch_scan", "launch_import", "launch_covers"]);
    const [w] = await db()<{ id: string; status: string }[]>`select id, status from schedule_batches where requested_by = 'system:watched_folder'`;
    const rows = await items(w.id);
    expect(rows.map((r) => r.name)).toEqual(["hook-new.mp4"]);
    expect(rows[0].status).toBe("review_pending");
    expect(w.status).toBe("awaiting_approval");
    const exec = await db()`select 1 from jobs where kind = 'launch_batch_execute' and payload->>'batchId' = ${w.id}`;
    expect(exec).toHaveLength(0);
  });
});

function awaitSettings(): Partial<FolderSettings> {
  return { adAccountId: "act_demo_ph", destinationUrl: "https://rdmorales.example/masterclass", countries: ["PH"], ageMin: 21, ageMax: 55, placements: "advantage", budgetBasis: "daily", budgetMinor: 50_000n, startDate: "2099-01-01", startTime: "09:00", endDate: "2099-01-04", endTime: "09:00", campaignMode: "new" };
}

void setExcluded;
