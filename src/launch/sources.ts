import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { enqueue } from "@/jobs/queue";
import { audit } from "@/domain/audit";
import { DriveError, type DriveClient, type DriveFile } from "@/drive/client";
import { driveClientFor } from "@/drive/inbox";
import { ALLOWED_IMAGE_MIME, ALLOWED_MIME, processVideo } from "@/media/process";
import { brandKey, downloadToFile, headObject, putFile } from "@/media/storage";
import { appDataDir } from "@/library/media";
import { syncLocalAssets } from "@/library/sync";
import { prepareItem, settleWatchedBatch } from "./batch";

/**
 * Launch from folder, step 1: find the files. Google Drive is the only source of new creatives:
 * - Drive links (files or folders, subfolders included),
 * - folders on this Mac that live inside Drive for desktop (each file carries its Drive id),
 * - uploads made in Ads Pilot, which are saved to the Ads Pilot folder in Drive first.
 * Every file is copied once into an immutable staging folder outside Drive, checksummed, and
 * deduplicated by Drive file id + revision (or content checksum). File names and folder names are
 * untrusted labels: they never decide anything.
 */

const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const MAX_DEPTH = 6;
const MAX_FILES = 300;
const EXT_MIME: Record<string, string> = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4v": "video/x-m4v", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
export const SUPPORTED_MEDIA = [...ALLOWED_MIME, ...ALLOWED_IMAGE_MIME];

export interface FoundFile {
  fileId: string;
  revision: string;
  name: string;
  mime: string;
  size: number;
  /** Where it was found, for the person: "Week 2 / hook-a.mp4". */
  path: string;
  /** Drive for desktop: the synced file on this Mac (read when the Drive API cannot serve it). */
  localPath?: string | null;
  sourceId: string;
}
export interface Skipped {
  name: string;
  reason: string;
  sourceId?: string;
}

// ---------------------------------------------------------------------------- input parsing

/** A Drive file or folder id from a link someone pasted. Only drive.google.com and docs.google.com links count. */
export function parseDriveLink(input: string): { id: string } | { error: string } {
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{20,}$/.test(s)) return { id: s };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: "Not a link. Paste a Google Drive link (drive.google.com/...)." };
  }
  if (u.protocol !== "https:" || !["drive.google.com", "docs.google.com"].includes(u.hostname)) return { error: "Only Google Drive links work here. Other sites are not read." };
  const m = u.pathname.match(/\/(?:folders|d)\/([A-Za-z0-9_-]{10,})/) ?? null;
  const id = m?.[1] ?? u.searchParams.get("id");
  if (!id || !/^[A-Za-z0-9_-]{10,}$/.test(id)) return { error: "That Drive link has no file or folder id in it." };
  return { id };
}

/** Folders on this Mac that Drive for desktop syncs. Anything else is refused: Drive is the only source. */
export function driveDesktopRoots(): string[] {
  if (testHooks.roots) return testHooks.roots;
  const configured = (env().DRIVE_DESKTOP_ROOTS ?? "").split(":").map((s) => s.trim()).filter(Boolean);
  if (configured.length) return configured;
  return [path.join(os.homedir(), "Library", "CloudStorage"), "/Volumes/GoogleDrive"];
}

export function checkLocalPath(input: string): { path: string } | { error: string } {
  const s = input.trim().replace(/^~(?=\/)/, os.homedir());
  if (!s.startsWith("/") || s.includes("\0")) return { error: "Enter the full folder path, for example ~/Library/CloudStorage/GoogleDrive-you@gmail.com/My Drive/Ads/Week 2." };
  const p = path.resolve(s);
  const roots = driveDesktopRoots();
  const inside = roots.some((r) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`));
  if (!inside || (!testHooks.roots && !/\/GoogleDrive/.test(p))) return { error: "That folder is not inside Google Drive for desktop. Move the files into your Google Drive folder first: Drive is the only source of new creatives." };
  return { path: p };
}

// ---------------------------------------------------------------------------- test hooks

const testHooks: { roots: string[] | null; itemId: ((p: string) => Promise<string | null>) | null } = { roots: null, itemId: null };
/** Tests: pretend these folders are Drive for desktop and give each file a Drive id. */
export function setDriveDesktopForTests(h: { roots: string[]; itemId: (p: string) => Promise<string | null> } | null) {
  testHooks.roots = h?.roots ?? null;
  testHooks.itemId = h?.itemId ?? null;
}

const run = promisify(execFile);
/** Drive for desktop stores each synced item's Drive id in an extended attribute. */
async function driveItemId(p: string): Promise<string | null> {
  if (testHooks.itemId) return testHooks.itemId(p);
  try {
    const { stdout } = await run("xattr", ["-p", "com.google.drivefs.item-id#S", p], { timeout: 5000 });
    const id = stdout.trim();
    return /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------- connection

export async function launchDriveConnection(db: Db, brandId: string): Promise<{ id: string; kind: string; rootFolderId: string | null } | null> {
  const [c] = await db<{ id: string; kind: string; root_folder_id: string | null }[]>`
    select g.id, g.kind, g.root_folder_id from google_connections g join brands b on b.tenant_id = g.tenant_id
    where b.id = ${brandId} and g.environment = ${env().APP_ENV}
    order by (g.status = 'active') desc, (g.kind = 'oauth_user') desc, g.created_at desc limit 1`;
  return c ? { id: c.id, kind: c.kind, rootFolderId: c.root_folder_id } : null;
}

// ---------------------------------------------------------------------------- listing

function asFound(f: DriveFile, where: string, sourceId: string): FoundFile {
  return { fileId: f.id, revision: f.md5Checksum ?? `size:${f.size ?? 0}:${f.modifiedTime ?? ""}`, name: f.name, mime: f.mimeType, size: Number(f.size ?? 0), path: where ? `${where} / ${f.name}` : f.name, sourceId };
}

function skipReason(f: { name: string; mimeType: string; size?: string; md5Checksum?: string; trashed?: boolean; appProperties?: Record<string, string> }): string | null {
  if (f.trashed) return "In the Drive trash";
  if (f.mimeType.startsWith("application/vnd.google-apps.")) return "Google Docs, Sheets and Slides are not ad media";
  if (!SUPPORTED_MEDIA.includes(f.mimeType)) return `Type ${f.mimeType || "unknown"} is not supported. Use MP4 or MOV video, or JPG, PNG or WebP images.`;
  if (!f.size || Number(f.size) === 0) return "Empty file, or still uploading to Drive";
  if (Number(f.size) > env().MAX_VIDEO_BYTES) return `Larger than the ${(env().MAX_VIDEO_BYTES / 1e9).toFixed(1)} GB limit`;
  return null;
}

/** A Drive link: one file, or a folder walked with its subfolders. Ads Pilot's own archive is skipped. */
async function listDriveItem(client: DriveClient, id: string, sourceId: string, found: FoundFile[], skipped: Skipped[]): Promise<string> {
  let item = await client.getFile(id);
  if (!item) throw new DriveError(`Ads Pilot cannot open this Drive item with ${client.identity}. Open it with "Add from Google Drive" so Ads Pilot may read it, or check the link.`, 404);
  if (item.mimeType === SHORTCUT) {
    const target = (item as DriveFile & { shortcutDetails?: { targetId?: string } }).shortcutDetails?.targetId;
    const t = target ? await client.getFile(target) : null;
    if (!t) throw new DriveError("That shortcut points to a file Ads Pilot cannot open.", 404);
    item = t;
  }
  if (item.mimeType !== FOLDER) {
    const why = skipReason(item);
    if (why) skipped.push({ name: item.name, reason: why, sourceId });
    else found.push(asFound(item, "", sourceId));
    return item.name;
  }
  const queue: Array<{ id: string; where: string; depth: number }> = [{ id: item.id, where: item.name, depth: 0 }];
  while (queue.length) {
    const { id: folderId, where, depth } = queue.shift()!;
    let token: string | undefined;
    do {
      const page = await client.listFolder(folderId, item.driveId ?? null, token);
      for (const f of page.files) {
        if (f.mimeType === FOLDER) {
          if (f.appProperties?.adsPilotRole === "archive") skipped.push({ name: `${where} / ${f.name}`, reason: "Ads Pilot's download archive: files there came from Meta and never become new drafts", sourceId });
          else if (depth + 1 > MAX_DEPTH) skipped.push({ name: `${where} / ${f.name}`, reason: `More than ${MAX_DEPTH} folders deep`, sourceId });
          else queue.push({ id: f.id, where: `${where} / ${f.name}`, depth: depth + 1 });
          continue;
        }
        const why = skipReason(f);
        if (why) skipped.push({ name: `${where} / ${f.name}`, reason: why, sourceId });
        else if (found.length >= MAX_FILES) skipped.push({ name: `${where} / ${f.name}`, reason: `Only the first ${MAX_FILES} files are read in one batch`, sourceId });
        else found.push(asFound(f, where, sourceId));
      }
      token = page.nextPageToken;
    } while (token);
  }
  return item.name;
}

/** A Drive for desktop folder on this Mac: each file's Drive id comes from the sync client's attribute. */
async function listLocalFolder(client: DriveClient | null, input: string, sourceId: string, found: FoundFile[], skipped: Skipped[]): Promise<string> {
  const checked = checkLocalPath(input);
  if ("error" in checked) throw new DriveError(checked.error, 400);
  let root: string;
  try {
    root = await realpath(checked.path);
  } catch {
    throw new DriveError("That folder does not exist on this Mac (or Drive for desktop has not downloaded it yet).", 404);
  }
  // a symlink must not lead outside Drive for desktop (roots compared in their resolved form too)
  const realRoots = await Promise.all(driveDesktopRoots().map((r) => realpath(r).catch(() => r)));
  if (!realRoots.some((r) => root === r || root.startsWith(`${r}/`))) throw new DriveError("That folder leads outside Google Drive for desktop. Move the files into your Google Drive folder first.", 400);
  const st = await stat(root);
  const walk = async (dir: string, where: string, depth: number) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      const label = where ? `${where} / ${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        skipped.push({ name: label, reason: "Links to other places are not followed", sourceId });
        continue;
      }
      if (e.isDirectory()) {
        if (depth + 1 > MAX_DEPTH) skipped.push({ name: label, reason: `More than ${MAX_DEPTH} folders deep`, sourceId });
        else await walk(full, label, depth + 1);
        continue;
      }
      const mime = EXT_MIME[path.extname(e.name).toLowerCase()] ?? "";
      const fst = await stat(full);
      const why = skipReason({ name: e.name, mimeType: mime || "unknown", size: String(fst.size) });
      if (why) {
        skipped.push({ name: label, reason: why, sourceId });
        continue;
      }
      const id = await driveItemId(full);
      if (!id) {
        skipped.push({ name: label, reason: "Not synced to Google Drive yet (Drive for desktop has no Drive id for it). Wait for the sync to finish, then scan again.", sourceId });
        continue;
      }
      if (found.length >= MAX_FILES) {
        skipped.push({ name: label, reason: `Only the first ${MAX_FILES} files are read in one batch`, sourceId });
        continue;
      }
      // prefer Drive's own metadata (revision checksum); fall back to the synced bytes on this Mac
      const meta = client ? await client.getFile(id).catch(() => null) : null;
      found.push({
        fileId: id,
        revision: meta?.md5Checksum ?? `md5:${await md5File(full)}`,
        name: e.name,
        mime: meta?.mimeType && SUPPORTED_MEDIA.includes(meta.mimeType) ? meta.mimeType : mime,
        size: fst.size,
        path: `${path.basename(root)} / ${label}`,
        localPath: full,
        sourceId,
      });
    }
  };
  if (st.isDirectory()) await walk(root, "", 0);
  else {
    skipped.push({ name: path.basename(root), reason: "Choose a folder, not a single file (or paste the file's Drive link)", sourceId });
  }
  return path.basename(root);
}

async function md5File(file: string): Promise<string> {
  const h = createHash("md5");
  for await (const c of createReadStream(file)) h.update(c as Buffer);
  return h.digest("hex");
}

// ---------------------------------------------------------------------------- scan job

export interface ScanReport {
  scanned_at: string;
  found: number;
  imported: number;
  reused: number;
  skipped: Skipped[];
  errors: Array<{ source: string; detail: string }>;
  pending: number;
}

/** Job: list every source of a batch, then queue one import per new file. */
export async function scanBatch(batchId: string): Promise<ScanReport> {
  const ctx = await withSystem(async (tx) => {
    const [b] = await tx<{ id: string; brand_id: string; tenant_id: string; status: string; requested_by: string }[]>`select b.id, b.brand_id, br.tenant_id, b.status, b.requested_by from schedule_batches b join brands br on br.id = b.brand_id where b.id = ${batchId} and b.kind = 'folder'`;
    if (!b) return null;
    const sources = await tx<{ id: string; kind: string; input: string; drive_item_id: string | null }[]>`select id, kind, input, drive_item_id from launch_sources where batch_id = ${batchId} and status <> 'stopped' order by created_at`;
    const conn = await launchDriveConnection(tx, b.brand_id);
    return { b, sources, conn };
  });
  if (!ctx) throw new Error("Batch not found");
  const { b, sources, conn } = ctx;
  const found: FoundFile[] = [];
  const skipped: Skipped[] = [];
  const errors: Array<{ source: string; detail: string }> = [];
  const client = conn ? await withSystem((tx) => driveClientFor(tx, conn.id)).catch((e: Error) => {
    errors.push({ source: "Google Drive", detail: `${e.message}. Reconnect Google on the Connections page, then scan again.` });
    return null;
  }) : null;
  if (!conn) errors.push({ source: "Google Drive", detail: "Google Drive is not connected. Sign in with Google on the Connections page, then scan again." });

  for (const s of sources) {
    await withSystem((tx) => tx`update launch_sources set status = 'scanning', detail = null where id = ${s.id}`);
    try {
      let label: string;
      if (s.kind === "local_path") label = await listLocalFolder(client, s.input, s.id, found, skipped);
      else {
        if (!client) throw new DriveError("Google Drive is not connected", 401);
        const id = s.drive_item_id ?? (() => {
          const r = parseDriveLink(s.input);
          if ("error" in r) throw new DriveError(r.error, 400);
          return r.id;
        })();
        label = await listDriveItem(client, id, s.id, found, skipped);
      }
      await withSystem((tx) => tx`update launch_sources set status = 'done', label = ${label.slice(0, 200)}, last_scanned_at = now() where id = ${s.id}`);
    } catch (err) {
      const e = err as Error;
      const authLost = err instanceof DriveError && (err.status === 401 || /reconnect|invalid_grant|expired/i.test(e.message));
      const detail = authLost ? `Google sign-in expired or was revoked. Reconnect Google on the Connections page, then scan again. (${e.message})` : e.message;
      errors.push({ source: s.input.slice(0, 120), detail });
      await withSystem((tx) => tx`update launch_sources set status = 'failed', detail = ${detail.slice(0, 500)}, last_scanned_at = now() where id = ${s.id}`);
      if (!(err instanceof DriveError)) throw err; // unexpected: let the queue retry
    }
  }

  // one file listed twice (repeated link, folder plus a file inside it) is imported once
  const seen = new Map<string, FoundFile>();
  for (const f of found) {
    const k = `${f.fileId}:${f.revision}`;
    if (seen.has(k)) skipped.push({ name: f.path, reason: `Listed twice (same Drive file as ${seen.get(k)!.path})`, sourceId: f.sourceId });
    else seen.set(k, f);
  }
  const unique = [...seen.values()];
  const report = await withSystem(async (tx) => {
    let reused = 0;
    let pending = 0;
    for (const f of unique) {
      const [existing] = await tx<{ id: string; status: string; duplicate_of: string | null }[]>`select id, status, duplicate_of from videos where brand_id = ${b.brand_id} and drive_file_id = ${f.fileId} and drive_revision = ${f.revision}`;
      if (existing && existing.status !== "failed" && b.requested_by === "system:watched_folder") {
        skipped.push({ name: f.path, reason: "Already imported earlier: a remembered folder only drafts new files", sourceId: f.sourceId });
        continue;
      }
      if (existing && existing.status !== "failed") {
        reused++;
        await prepareItem(tx, batchId, existing.duplicate_of ?? existing.id, `Already imported from Drive (same file and revision): reused, not downloaded again`);
        continue;
      }
      pending++;
      await enqueue(tx, { kind: "launch_import", lane: "media", brandId: b.brand_id, tenantId: b.tenant_id, priority: 40, payload: { batchId, file: f }, idempotencyKey: `launch_import:${batchId}:${f.fileId}:${f.revision}`, maxAttempts: 5 });
    }
    const r: ScanReport = { scanned_at: new Date().toISOString(), found: unique.length, imported: 0, reused, skipped, errors, pending };
    await tx`update schedule_batches set scan = ${tx.json(r as never)}, status = case when status = 'preparing' and ${pending} = 0 then 'awaiting_approval' else status end, version = version + 1, updated_at = now() where id = ${batchId}`;
    if (pending === 0 && b.requested_by === "system:watched_folder") await settleWatchedBatch(tx, batchId);
    await audit(tx, { brandId: b.brand_id, actor: "system:launch", action: "launch.scanned", target: batchId, detail: { found: unique.length, skipped: skipped.length, errors: errors.length } });
    return r;
  });
  return report;
}

/** Job: copy one Drive file into immutable staging, store it, process it, and add its row to the batch. */
export async function importFile(batchId: string, f: FoundFile): Promise<{ status: string; videoId?: string }> {
  const ctx = await withSystem(async (tx) => {
    const [b] = await tx<{ brand_id: string; offer_id: string | null }[]>`select brand_id, offer_id from schedule_batches where id = ${batchId}`;
    const conn = b ? await launchDriveConnection(tx, b.brand_id) : null;
    return { b, conn };
  });
  if (!ctx.b) return { status: "missing" };
  const { b, conn } = ctx;
  const [existing] = await withSystem((tx) => tx<{ id: string; status: string; duplicate_of: string | null }[]>`select id, status, duplicate_of from videos where brand_id = ${b.brand_id} and drive_file_id = ${f.fileId} and drive_revision = ${f.revision}`);
  let videoId = existing?.id;
  if (!existing) {
    const dir = path.join(appDataDir(), "staging", batchId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const ext = Object.entries(EXT_MIME).find(([, m]) => m === f.mime)?.[0] ?? "";
    const staged = path.join(dir, `${f.fileId}-${createHash("sha1").update(f.revision).digest("hex").slice(0, 10)}${ext}`);
    const exists = await stat(staged).then(() => true).catch(() => false);
    if (!exists) {
      const part = `${staged}.${randomUUID().slice(0, 8)}.part`;
      try {
        let viaApi = false;
        if (conn) {
          const client = await withSystem((tx) => driveClientFor(tx, conn.id));
          try {
            await client.download(f.fileId, part);
            viaApi = true;
          } catch (err) {
            if (!f.localPath) throw err;
          }
        }
        if (!viaApi) {
          if (!f.localPath) throw new DriveError("Google Drive is not connected", 401);
          await copyFile(f.localPath, part);
        }
        // the bytes must match the revision that was listed; a file changed mid-copy is read again later
        if (!f.revision.startsWith("size:")) {
          const md5 = await md5File(part);
          const want = f.revision.replace(/^md5:/, "");
          if (md5 !== want) throw new DriveError("The file changed while it was being copied; it is read again on the next scan", 409, true);
        }
        await rename(part, staged);
        await chmod(staged, 0o444); // staging is immutable: what was reviewed is what Meta receives
      } catch (err) {
        await rm(part, { force: true });
        if (err instanceof DriveError && !err.retryable) {
          await recordSkip(batchId, { name: f.path, reason: `Could not read it from Drive: ${err.message}`, sourceId: f.sourceId });
          return { status: "unreadable" };
        }
        throw err;
      }
    }
    const id = randomUUID();
    const key = brandKey(b.brand_id, "videos", `${id}${ext || ".bin"}`);
    await putFile(key, staged, f.mime);
    const size = (await stat(staged)).size;
    const inserted = await withSystem((tx) => tx<{ id: string }[]>`insert into videos (id, brand_id, offer_id, storage_key, original_filename, declared_size_bytes, mime, status, source, media_kind, drive_file_id, drive_revision, drive_path)
      values (${id}, ${b.brand_id}, ${b.offer_id}, ${key}, ${f.name.slice(0, 300)}, ${size}, ${f.mime}, 'uploaded', 'drive', ${ALLOWED_IMAGE_MIME.includes(f.mime) ? "image" : "video"},
        ${f.fileId}, ${f.revision}, ${f.path.slice(0, 500)})
      on conflict (brand_id, drive_file_id, drive_revision) where drive_file_id is not null do nothing returning id`);
    videoId = inserted[0]?.id;
    if (!videoId) {
      const [again] = await withSystem((tx) => tx<{ id: string }[]>`select id from videos where brand_id = ${b.brand_id} and drive_file_id = ${f.fileId} and drive_revision = ${f.revision}`);
      videoId = again.id;
    }
  }
  const r = await withSystem((tx) => processVideo(tx, videoId!));
  // same bytes as an earlier file whose stored copy has gone missing: put these identical bytes back,
  // so the reused record is usable again (the checksum already proved they are the same file)
  const [dup] = await withSystem((tx) => tx<{ new_key: string; orig_key: string; mime: string }[]>`select n.storage_key as new_key, o.storage_key as orig_key, o.mime from videos n join videos o on o.id = n.duplicate_of where n.id = ${videoId}`);
  if (dup && !(await headObject(dup.orig_key)) && (await headObject(dup.new_key))) {
    const tmp = path.join(appDataDir(), "staging", `restore-${videoId}`);
    await mkdir(path.dirname(tmp), { recursive: true, mode: 0o700 });
    try {
      await downloadToFile(dup.new_key, tmp);
      await putFile(dup.orig_key, tmp, dup.mime);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  return withSystem(async (tx) => {
    const [v] = await tx<{ id: string; status: string; duplicate_of: string | null; failure_reason: string | null; original_filename: string }[]>`select id, status, duplicate_of, failure_reason, original_filename from videos where id = ${videoId}`;
    if (v.status === "failed") {
      await recordSkip(batchId, { name: f.path, reason: `Not usable: ${v.failure_reason ?? r.reason ?? "processing failed"}`, sourceId: f.sourceId }, tx);
      return { status: "failed" };
    }
    await syncLocalAssets(tx, b.brand_id);
    const mediaId = v.duplicate_of ?? v.id;
    let note: string | null = null;
    if (v.duplicate_of) {
      const [orig] = await tx<{ original_filename: string }[]>`select original_filename from videos where id = ${v.duplicate_of}`;
      note = `Same bytes as ${orig?.original_filename ?? "an earlier file"}: uses that one`;
    }
    await prepareItem(tx, batchId, mediaId, note);
    await tx`update schedule_batches set scan = jsonb_set(scan, '{imported}', to_jsonb(coalesce((scan->>'imported')::int, 0) + 1)), updated_at = now() where id = ${batchId}`;
    await finishScanIfDone(tx, batchId);
    return { status: "imported", videoId: mediaId };
  });
}

async function recordSkip(batchId: string, s: Skipped, db?: Db) {
  const write = async (tx: Db) => {
    await tx`update schedule_batches set scan = jsonb_set(scan, '{skipped}', coalesce(scan->'skipped', '[]'::jsonb) || ${tx.json([s] as never)}), updated_at = now() where id = ${batchId}`;
    await finishScanIfDone(tx, batchId);
  };
  if (db) await write(db);
  else await withSystem(write);
}

/** When no import is left, the batch moves from "preparing" to review. */
async function finishScanIfDone(tx: Db, batchId: string) {
  const left = await tx`select 1 from jobs where kind = 'launch_import' and payload->>'batchId' = ${batchId} and status in ('queued','running') limit 2`;
  // this job itself is still 'running' while it finishes
  if (left.length <= 1) {
    const done = await tx<{ requested_by: string }[]>`update schedule_batches set status = 'awaiting_approval', version = version + 1, updated_at = now() where id = ${batchId} and status = 'preparing' returning requested_by`;
    if (done[0]?.requested_by === "system:watched_folder") await settleWatchedBatch(tx, batchId);
  }
  else await tx`update schedule_batches set version = version + 1 where id = ${batchId}`;
}
