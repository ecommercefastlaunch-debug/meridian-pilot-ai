import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { makeDemoVideo } from "@/demo/seed";
import { saveTemplate } from "@/domain/schedule";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection, createMapping, reconcileMapping } from "@/drive/inbox";
import { listLibrary } from "@/library/query";

/**
 * Google Drive is the one source of new creatives. Its subfolders count; Ads Pilot's own download
 * archive never does. Every imported version appears in the library once, as a Drive creative that
 * needs approval before anything is scheduled.
 */
const INBOX = "inbox@demo-project.iam.gserviceaccount.com";
const EDITOR = "editor@team.example";
const FOLDER = "fld_lib_inbox";
let ids: DemoIds;
let conn: string;
let mapping: string;

beforeAll(async () => {
  ids = await freshDemo();
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_lib_root", "Team", null, [INBOX, EDITOR]);
    await FixtureDriveClient.folder(tx, FOLDER, "Masterclass creatives", "fld_lib_root", [INBOX, EDITOR]);
    await FixtureDriveClient.folder(tx, "fld_lib_week2", "Week 2", FOLDER, [INBOX, EDITOR]);
    await FixtureDriveClient.folder(tx, "fld_lib_archive", "Archive (downloads from Meta)", FOLDER, [INBOX, EDITOR]);
  });
  let templateId = "";
  await sys(async (tx) => {
    conn = await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
    await tx`update google_connections set archive_folder_id = 'fld_lib_archive' where id = ${conn}`;
    const t = await saveTemplate(tx, ids.brands.masterclass, {
      offerId: ids.offers.masterclass, name: "Library tests", adAccountId: "act_demo_ph", pageId: "demo_page_rd", destinationUrl: "https://rdmorales.example/masterclass",
      countries: ["PH"], testDailyBudgetMinor: 50_000n, slotRules: [{ weekday: 1, time: "19:00" }], durationHours: 72, reviewLeadHours: 24, maxSimultaneousTests: 2,
    }, ids.users.owner);
    templateId = t.id;
  });
  await sys(async (tx) => {
    mapping = await createMapping(tx, { tenantId: ids.tenantId, brandId: ids.brands.masterclass, offerId: ids.offers.masterclass, connectionId: conn, templateId, folderId: FOLDER }, ids.users.owner);
  });
  const top = await makeDemoVideo(3, "A");
  const nested = await makeDemoVideo(3, "B");
  await sys(async (tx) => {
    await FixtureDriveClient.putFile(tx, { fileId: "f_lib_top", parentId: FOLDER, name: "hook-top.mp4", bytes: top, owner: EDITOR, visibleTo: [INBOX, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "f_lib_nested", parentId: "fld_lib_week2", name: "hook-week2.mp4", bytes: nested, owner: EDITOR, visibleTo: [INBOX, EDITOR] });
    // a file Ads Pilot downloaded from Meta into the archive: must never become a draft
    await FixtureDriveClient.putFile(tx, { fileId: "f_lib_archived", parentId: "fld_lib_archive", name: "from-meta.mp4", bytes: top, owner: INBOX, visibleTo: [INBOX, EDITOR] });
  });
  await reconcileMapping(mapping);
  await drain(undefined, 60, ["drive_import", "process_video", "drive_autobatch"]);
  await db()`update jobs set run_after = now() where kind = 'drive_autobatch' and status = 'queued'`;
  await drain(undefined, 20, ["drive_autobatch"]);
});

describe("Drive folders feed the library", () => {
  it("reads subfolders and skips the archive folder", async () => {
    const files = await db()<{ drive_file_id: string; status: string }[]>`select drive_file_id, status from drive_files where brand_id = ${ids.brands.masterclass} order by drive_file_id`;
    expect(files.map((f) => f.drive_file_id).sort()).toEqual(["f_lib_nested", "f_lib_top"]);
    const [m] = await db()<{ subfolder_ids: string[] }[]>`select subfolder_ids from drive_mappings where id = ${mapping}`;
    expect(m.subfolder_ids).toEqual(["fld_lib_week2"]);
  });

  it("lists each imported file once, as a Drive creative waiting for approval", async () => {
    const page = await sys((tx) => listLibrary(tx, ids.brands.masterclass, { accountIds: ["act_demo_ph"], since: null, until: "2100-01-01", tab: "all", sort: "added", dir: "desc", page: 1, pageSize: 100 }));
    const drive = page.rows.filter((r) => r.source === "drive");
    expect(drive.map((r) => r.name).sort()).toEqual(["hook-top.mp4", "hook-week2.mp4"]);
    expect(drive.every((r) => r.needsApproval)).toBe(true);
    expect(page.counts.needs_approval).toBe(2);
    // drafts only: nothing is on Meta or scheduled until the owner approves
    expect(drive.some((r) => r.localScheduled || r.metaScheduled || r.running)).toBe(false);
  });

  it("a file appearing in a new subfolder joins through the changes feed; a rename never creates a second draft", async () => {
    const { processChanges } = await import("@/drive/inbox");
    await processChanges(conn, "user"); // the feed starts from "now"
    await FixtureDriveClient.folder(db(), "fld_lib_week3", "Week 3", FOLDER, [INBOX, EDITOR]);
    await FixtureDriveClient.putFile(db(), { fileId: "f_lib_w3", parentId: "fld_lib_week3", name: "week3.mp4", bytes: await makeDemoVideo(2, "A"), owner: EDITOR, visibleTo: [INBOX, EDITOR] });
    await processChanges(conn, "user");
    await FixtureDriveClient.patch(db(), "f_lib_top", { name: "hook-top renamed.mp4" });
    await processChanges(conn, "user");
    const files = await db()<{ drive_file_id: string }[]>`select drive_file_id from drive_files where brand_id = ${ids.brands.masterclass}`;
    expect(files.map((f) => f.drive_file_id).sort()).toEqual(["f_lib_nested", "f_lib_top", "f_lib_w3"]);
    const versions = await db()<{ n: number }[]>`select count(*)::int as n from drive_file_versions v join drive_files f on f.id = v.drive_file_row_id where f.drive_file_id = 'f_lib_top'`;
    expect(versions[0].n).toBe(1);
  });
});
