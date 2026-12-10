import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { makeDemoVideo } from "@/demo/seed";
import { saveTemplate } from "@/domain/schedule";
import { FixtureDriveClient } from "@/drive/fixture";
import { acceptNotification, createGoogleConnection, createMapping, processChanges, startDashboardUpload, uploadDashboardChunk, verifyMappingAccess } from "@/drive/inbox";
import { sha256Hex } from "@/lib/crypto";

/**
 * Drive inbox against the simulated Drive (APP_ENV=demo). The inbox identity is a service account;
 * a teammate uploads into the shared folder. Every case runs the real queue handlers.
 */
const INBOX = "inbox@demo-project.iam.gserviceaccount.com";
const EDITOR = "editor@team.example";
let ids: DemoIds;
let conn: string;
let template: string;
let mapping: string;
const FOLDER = "fld_masterclass_inbox";
let clipA: Buffer;
let clipB: Buffer;

const files = () => db()<{ drive_file_id: string; name: string; status: string; content_hash: string | null; current_version_id: string | null }[]>`select drive_file_id, name, status, content_hash, current_version_id from drive_files where brand_id = ${ids.brands.masterclass} order by created_at`;
const versions = (fileId: string) => db()<{ status: string; video_id: string | null }[]>`select v.status, v.video_id from drive_file_versions v join drive_files f on f.id = v.drive_file_row_id where f.drive_file_id = ${fileId} order by v.created_at`;
const changes = () => processChanges(conn, "user");

beforeAll(async () => {
  ids = await freshDemo();
  clipA = await makeDemoVideo(4, "A");
  clipB = await makeDemoVideo(4, "B");
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_root", "Bex Team", null, [INBOX, EDITOR]);
    await FixtureDriveClient.folder(tx, FOLDER, "Masterclass inbox", "fld_root", [INBOX, EDITOR]);
    await FixtureDriveClient.folder(tx, "fld_other", "Other inbox", "fld_root", [INBOX, EDITOR]);
    conn = await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
    const t = await saveTemplate(tx, ids.brands.masterclass, {
      offerId: ids.offers.masterclass, name: "Masterclass tests", adAccountId: "act_demo_ph", pageId: "demo_page_rd", destinationUrl: "https://rdmorales.example/masterclass",
      countries: ["PH"], testDailyBudgetMinor: 50_000n, slotRules: [{ weekday: 1, time: "19:00" }, { weekday: 3, time: "19:00" }], durationHours: 72, reviewLeadHours: 24, maxSimultaneousTests: 2,
    }, ids.users.owner);
    template = t.id;
  });
  await sys(async (tx) => {
    mapping = await createMapping(tx, { tenantId: ids.tenantId, brandId: ids.brands.masterclass, offerId: ids.offers.masterclass, connectionId: conn, templateId: template, folderId: FOLDER }, ids.users.owner);
  });
  await drain(undefined, 20, ["drive_reconcile"]);
});

describe("Drive inbox mapping", () => {
  it("records the breadcrumb and refuses overlapping or duplicate folders", async () => {
    const [m] = await db()<{ folder_path: string[]; folder_ancestors: string[] }[]>`select folder_path, folder_ancestors from drive_mappings where id = ${mapping}`;
    expect(m.folder_path).toEqual(["Bex Team", "Masterclass inbox"]);
    const again = (folderId: string) => sys((tx) => createMapping(tx, { tenantId: ids.tenantId, brandId: ids.brands.masterclass, offerId: ids.offers.masterclass, connectionId: conn, templateId: template, folderId }, ids.users.owner));
    await expect(again(FOLDER)).rejects.toThrow(/already mapped/);
    await expect(again("fld_root")).rejects.toThrow(/inside this one is already mapped/);
    await FixtureDriveClient.folder(db(), "fld_nested", "Nested", FOLDER, [INBOX]);
    await expect(again("fld_nested")).rejects.toThrow(/parent of this folder is already mapped/);
  });

  it("refuses a folder the inbox identity cannot see, with the fix spelled out", async () => {
    await FixtureDriveClient.folder(db(), "fld_private", "Private", null, [EDITOR]);
    await expect(sys((tx) => createMapping(tx, { tenantId: ids.tenantId, brandId: ids.brands.masterclass, offerId: ids.offers.masterclass, connectionId: conn, templateId: template, folderId: "fld_private" }, ids.users.owner))).rejects.toThrow(/cannot see folder.*Share the folder/);
  });
});

describe("teammate uploads", () => {
  it("imports a file another person uploaded into the shared folder", async () => {
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: "f_hook1", parentId: FOLDER, name: "hook-1.mp4", bytes: clipA, owner: EDITOR, visibleTo: [INBOX, EDITOR] }));
    await changes();
    await drain(undefined, 20, ["drive_import", "process_video"]);
    const [f] = await files();
    expect(f).toMatchObject({ drive_file_id: "f_hook1", status: "imported" });
    const [v] = await versions("f_hook1");
    expect(v.status).toBe("imported");
    const [vid] = await db()<{ source: string; status: string; storage_key: string }[]>`select source, status, storage_key from videos where id = ${v.video_id}`;
    expect(vid.source).toBe("drive");
    expect(vid.status).toBe("ready");
    expect(vid.storage_key).toContain(ids.brands.masterclass); // copied into our private, brand-scoped storage
    const check = await sys((tx) => verifyMappingAccess(tx, mapping, "f_hook1"));
    expect(check.ok).toBe(true);
  });

  it("reports corrective action when a teammate's file is not visible to the inbox identity", async () => {
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: "f_private", parentId: FOLDER, name: "only-mine.mp4", bytes: clipB, owner: EDITOR, visibleTo: [EDITOR] }));
    const check = await sys((tx) => verifyMappingAccess(tx, mapping, "f_private"));
    expect(check.ok).toBe(false);
    expect(check.corrective).toMatch(/Share the folder .*Masterclass inbox.* with inbox@/);
    await changes();
    expect((await files()).some((f) => f.drive_file_id === "f_private")).toBe(false);
  });
});

describe("change feed semantics", () => {
  it("duplicate and replayed change events create no duplicate work", async () => {
    const before = await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'drive_import'`;
    // replay the same file twice (the fixture feed re-announces it)
    await sys(async (tx) => {
      await tx`insert into demo_drive_changes (file_id) values ('f_hook1'), ('f_hook1')`;
    });
    await changes();
    await changes();
    const after = await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'drive_import'`;
    expect(after[0].n).toBe(before[0].n);
    expect(await versions("f_hook1")).toHaveLength(1);
  });

  it("a rename alone never relaunches or re-imports", async () => {
    await sys((tx) => FixtureDriveClient.patch(tx, "f_hook1", { name: "hook-1 FINAL.mp4" }));
    const r = await changes();
    expect(r.outcomes.renamed).toBe(1);
    const [f] = (await files()).filter((x) => x.drive_file_id === "f_hook1");
    expect(f.name).toBe("hook-1 FINAL.mp4");
    expect(await versions("f_hook1")).toHaveLength(1);
  });

  it("new bytes create a new version that needs fresh checks; unlaunched work on the old one is held", async () => {
    // put the first version into a batch so there is unlaunched work to protect
    const [v1] = await versions("f_hook1");
    const { createBatch } = await import("@/domain/schedule");
    const [dv] = await db()<{ id: string }[]>`select v.id from drive_file_versions v join drive_files f on f.id = v.drive_file_row_id where f.drive_file_id = 'f_hook1'`;
    const batch = await sys((tx) => createBatch(tx, { brandId: ids.brands.masterclass, templateId: template, videoIds: [v1.video_id!], source: "drive", requestedBy: "test:replace", requestText: "replace", driveVersionIds: { [v1.video_id!]: dv.id }, when: "next" }));
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: "f_hook1", parentId: FOLDER, name: "hook-1 FINAL.mp4", bytes: clipB, owner: EDITOR, visibleTo: [INBOX, EDITOR] }));
    const r = await changes();
    expect(r.outcomes.new_version).toBe(1);
    const vs = await versions("f_hook1");
    expect(vs.map((v) => v.status)).toEqual(["superseded", "pending"]);
    const items = await db()<{ status: string; status_reason: string }[]>`select status, status_reason from schedule_items where batch_id = ${batch.batchId}`;
    expect(items[0].status).toBe("held");
    expect(items[0].status_reason).toMatch(/content was replaced/);
    await drain(undefined, 20, ["drive_import", "process_video"]);
    expect((await versions("f_hook1")).map((v) => v.status)).toEqual(["superseded", "imported"]);
  });

  it("revoked access and removal block unlaunched work instead of launching it", async () => {
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: "f_hook2", parentId: FOLDER, name: "hook-2.mp4", bytes: clipA, owner: EDITOR, visibleTo: [INBOX, EDITOR] }));
    await changes();
    await drain(undefined, 20, ["drive_import", "process_video"]);
    await sys((tx) => FixtureDriveClient.patch(tx, "f_hook2", { visibleTo: [EDITOR] })); // access revoked
    const r = await changes();
    expect(r.outcomes.removed).toBe(1);
    const [f] = (await files()).filter((x) => x.drive_file_id === "f_hook2");
    expect(f.status).toBe("access_lost");
    expect((await versions("f_hook2"))[0].status).toBe("blocked");
    // moving a file out of the folder is treated the same way
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: "f_hook3", parentId: FOLDER, name: "hook-3.mp4", bytes: Buffer.concat([clipA, Buffer.from("x")]), owner: EDITOR, visibleTo: [INBOX, EDITOR] }));
    await changes();
    await sys((tx) => FixtureDriveClient.patch(tx, "f_hook3", { parentId: "fld_other" }));
    await changes();
    const [f3] = (await files()).filter((x) => x.drive_file_id === "f_hook3");
    expect(f3.status).toBe("removed");
  });

  it("ignores files in unmapped folders, unsupported types and unfinished uploads", async () => {
    await sys(async (tx) => {
      await FixtureDriveClient.putFile(tx, { fileId: "f_elsewhere", parentId: "fld_other", name: "x.mp4", bytes: clipA, owner: EDITOR, visibleTo: [INBOX] });
      await FixtureDriveClient.putFile(tx, { fileId: "f_doc", parentId: FOLDER, name: "notes.pdf", bytes: Buffer.from("%PDF"), mime: "application/pdf", owner: EDITOR, visibleTo: [INBOX] });
      await FixtureDriveClient.putFile(tx, { fileId: "f_partial", parentId: FOLDER, name: "big.mp4", bytes: null, owner: EDITOR, visibleTo: [INBOX] });
    });
    await changes();
    const all = await files();
    expect(all.find((f) => f.drive_file_id === "f_elsewhere")).toBeUndefined();
    expect(all.find((f) => f.drive_file_id === "f_doc")?.status).toBe("unsupported");
    expect(all.find((f) => f.drive_file_id === "f_partial")?.status).toBe("incomplete");
  });

  it("the cursor only moves with the work it produced", async () => {
    const [c1] = await db()<{ page_token: string }[]>`select page_token from drive_cursors where connection_id = ${conn}`;
    await changes();
    const [c2] = await db()<{ page_token: string }[]>`select page_token from drive_cursors where connection_id = ${conn}`;
    expect(c2.page_token).toBe(c1.page_token); // nothing new: cursor unchanged
  });
});

describe("push notifications", () => {
  it("accepts only a known channel with the right token, once per message number", async () => {
    const channelId = "8b0d0f4e-3f0a-4c55-9a3e-1b2c3d4e5f60";
    await sys((tx) => tx`insert into drive_channels (id, connection_id, drive_key, resource_id, token_hash, expires_at) values (${channelId}, ${conn}, 'user', 'res-1', ${sha256Hex("s3cret")}, now() + interval '1 day')`);
    const h = { channelId, token: "s3cret", state: "change", messageNumber: "7", resourceId: "res-1" };
    expect(await sys((tx) => acceptNotification(tx, h))).toEqual({ connectionId: conn, driveKey: "user" });
    expect(await sys((tx) => acceptNotification(tx, h))).toBeNull(); // duplicate delivery
    expect(await sys((tx) => acceptNotification(tx, { ...h, messageNumber: "6" }))).not.toBeNull(); // reordered: still fine, the cursor decides
    expect(await sys((tx) => acceptNotification(tx, { ...h, messageNumber: "8", token: "wrong" }))).toBeNull();
    expect(await sys((tx) => acceptNotification(tx, { ...h, messageNumber: "9", channelId: "00000000-0000-4000-8000-000000000000" }))).toBeNull();
    expect(await sys((tx) => acceptNotification(tx, { ...h, messageNumber: "10", resourceId: "other" }))).toBeNull();
  });
});

describe("dashboard upload to Drive (resumable)", () => {
  it("uploads in chunks, resumes after a lost response, and never exposes the session address", async () => {
    const bytes = clipA;
    const up = await sys((tx) => startDashboardUpload(tx, { mappingId: mapping, brandId: ids.brands.masterclass, userId: ids.users.owner, filename: "from-dashboard.mp4", mime: "video/mp4", size: bytes.length }));
    expect(JSON.stringify(up)).not.toMatch(/googleapis|session/);
    const [row] = await db()<{ session_ciphertext: string }[]>`select session_ciphertext from drive_uploads where id = ${up.uploadId}`;
    expect(row.session_ciphertext).not.toMatch(/googleapis/); // encrypted at rest
    const half = Math.floor(bytes.length / 2);
    const first = await sys((tx) => uploadDashboardChunk(tx, { uploadId: up.uploadId, brandId: ids.brands.masterclass, userId: ids.users.owner, offset: 0, chunk: bytes.subarray(0, half) }));
    expect(first).toEqual({ received: half, complete: false });
    // the browser lost the response and resends from 0: the server answers with what was confirmed
    const again = await sys((tx) => uploadDashboardChunk(tx, { uploadId: up.uploadId, brandId: ids.brands.masterclass, userId: ids.users.owner, offset: 0, chunk: bytes.subarray(0, half) }));
    expect(again.received).toBe(half);
    // another user cannot continue someone else's upload
    await expect(sys((tx) => uploadDashboardChunk(tx, { uploadId: up.uploadId, brandId: ids.brands.masterclass, userId: ids.users.operator, offset: half, chunk: bytes.subarray(half) }))).rejects.toThrow(/not found/);
    const done = await sys((tx) => uploadDashboardChunk(tx, { uploadId: up.uploadId, brandId: ids.brands.masterclass, userId: ids.users.owner, offset: half, chunk: bytes.subarray(half) }));
    expect(done.complete).toBe(true);
    const [u] = await db()<{ status: string; session_ciphertext: string | null; drive_file_id: string }[]>`select status, session_ciphertext, drive_file_id from drive_uploads where id = ${up.uploadId}`;
    expect(u.status).toBe("complete");
    expect(u.session_ciphertext).toBeNull(); // credential dropped once finished
    expect((await files()).find((f) => f.drive_file_id === u.drive_file_id)?.status).toBe("importing");
  });
});
