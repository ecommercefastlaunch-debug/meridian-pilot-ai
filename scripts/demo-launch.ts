/**
 * Demo only: put a "Launch week" folder (two videos, an image, a text file and a broken file) in the
 * simulated Google Drive, connect it, and start a Launch from folder batch for the masterclass offer.
 * The batch is read through the real jobs; it stops at "awaiting approval". Refuses outside the demo.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { closeDb, sql, withSystem } from "@/lib/db";
import { env } from "@/lib/env";
import { makeDemoVideo } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { drain } from "@/worker/run";

const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";
const EDITOR = "editor@team.example";

async function main() {
  if (env().APP_ENV !== "demo") throw new Error("demo:launch only runs against the demo (APP_ENV=demo)");
  const [b] = await sql()<{ id: string; tenant_id: string }[]>`select id, tenant_id from brands where slug = 'masterclass' and is_demo`;
  if (!b) throw new Error("No demo data. Run `npm run db:reset` first.");
  const [owner] = await sql()<{ id: string }[]>`select u.id from users u join brand_memberships m on m.user_id = u.id where m.brand_id = ${b.id} and m.role = 'owner' limit 1`;
  const [offer] = await sql()<{ id: string }[]>`select id from offers where brand_id = ${b.id} order by created_at limit 1`;
  const dir = await mkdtemp(path.join(tmpdir(), "mab-demo-launch-"));
  await promisify(execFile)("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x2f6f9f:s=1080x1080", "-frames:v", "1", path.join(dir, "i.png")]);
  const image = await readFile(path.join(dir, "i.png"));
  const [a, c] = [await makeDemoVideo(6, "A"), await makeDemoVideo(5, "B")];
  await withSystem(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_demo_launch", "Launch week 50", null, [IDENTITY, EDITOR]);
    await FixtureDriveClient.folder(tx, "fld_demo_launch_static", "Statics", "fld_demo_launch", [IDENTITY, EDITOR]);
    const has = await tx`select 1 from google_connections where tenant_id = ${b.tenant_id} and status = 'active'`;
    if (!has.length) await createGoogleConnection(tx, b.tenant_id, { kind: "fixture" }, owner.id);
  });
  await withSystem(async (tx) => {
    await FixtureDriveClient.putFile(tx, { fileId: "demo_launch_hook_a", parentId: "fld_demo_launch", name: "hook-a-3-steps.mp4", bytes: a, owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "demo_launch_hook_b", parentId: "fld_demo_launch", name: "hook-b-testimonial.mp4", bytes: c, owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "demo_launch_static", parentId: "fld_demo_launch_static", name: "static-offer.png", bytes: image, mime: "image/png", owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "demo_launch_notes", parentId: "fld_demo_launch", name: "editor-notes.txt", bytes: Buffer.from("cuts"), mime: "text/plain", owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
    await FixtureDriveClient.putFile(tx, { fileId: "demo_launch_broken", parentId: "fld_demo_launch", name: "export-failed.mp4", bytes: Buffer.from("not a video".repeat(60)), owner: EDITOR, visibleTo: [IDENTITY, EDITOR] });
  });
  const batchId = await withSystem((tx) => createFolderBatch(tx, { brandId: b.id, userId: owner.id, offerId: offer.id, name: "Week 50 hooks", links: ["https://drive.google.com/drive/folders/fld_demo_launch"], paths: [], remember: false }));
  await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
  const [s] = await sql()<{ status: string }[]>`select status from schedule_batches where id = ${batchId}`;
  console.log(`Batch ${batchId}: ${s.status}. Open /b/${b.id}/creatives/launch/${batchId}`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
