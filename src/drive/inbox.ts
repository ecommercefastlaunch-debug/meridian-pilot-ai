import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { decryptSecret, encryptSecret, randomToken, sha256Hex, safeEqualHex } from "@/lib/crypto";
import { audit, raiseAlert } from "@/domain/audit";
import { createBatch, getTemplate } from "@/domain/schedule";
import { enqueue } from "@/jobs/queue";
import { ALLOWED_IMAGE_MIME, processVideo } from "@/media/process";
import { brandKey, putFile, putObject } from "@/media/storage";
import { syncLocalAssets } from "@/library/sync";
import { DriveError, RestDriveClient, refreshTokenTokens, serviceAccountTokens, SUPPORTED_VIDEO, type DriveClient, type DriveFile } from "./client";
import { FixtureDriveClient } from "./fixture";
import { markGoogleBroken } from "@/server/google-oauth";

/**
 * The Drive inbox: a private folder per offer that teammates drop videos into.
 *
 * - Mappings pin connection, Drive, folder, brand, offer and launch template. Overlapping or
 *   ambiguous mappings are refused, so a file can only ever belong to one brand and offer.
 * - Discovery = initial reconciliation + the Drive changes feed, with a persisted cursor per
 *   connection and Drive. Notifications only wake the poller; processing is cursor-driven, so
 *   missed, duplicated or reordered notifications are harmless. The cursor is committed in the
 *   same transaction as the jobs it produced.
 * - Dedupe by brand + file id + content checksum. A rename alone never creates new work; new
 *   bytes create a new version that needs fresh checks. Removal, a move out of the folder or lost
 *   access blocks unlaunched work pending review; a delivering ad is never replaced silently.
 */

export interface MappingRow {
  id: string;
  tenant_id: string;
  brand_id: string;
  offer_id: string;
  connection_id: string;
  template_id: string;
  drive_id: string | null;
  folder_id: string;
  folder_path: string[];
  folder_ancestors: string[];
  status: string;
  access_check: Record<string, unknown>;
  subfolder_ids?: string[];
}

const FOLDER = "application/vnd.google-apps.folder";
/** The inbox folder and every subfolder found at the last full check. */
export const inboxFolders = (m: MappingRow) => [m.folder_id, ...(m.subfolder_ids ?? [])];
/** Folders Ads Pilot writes into (the download archive) are never read as a source of new creatives. */
async function archiveFolders(db: Db, connectionId: string): Promise<Set<string>> {
  const rows = await db<{ archive_folder_id: string | null }[]>`select archive_folder_id from google_connections where id = ${connectionId} or tenant_id = (select tenant_id from google_connections where id = ${connectionId})`;
  return new Set(rows.map((r) => r.archive_folder_id).filter((v): v is string => !!v));
}
const isArchive = (f: DriveFile, archive: Set<string>) => archive.has(f.id) || f.appProperties?.adsPilotRole === "archive";

// ---------------------------------------------------------------------------- connections

export async function createGoogleConnection(db: Db, tenantId: string, i: { kind: "service_account" | "oauth_user" | "fixture"; secret?: string; identityEmail?: string }, userId: string): Promise<string> {
  const e = env();
  let identity = i.identityEmail ?? "";
  let ciphertext: string | null = null;
  let keyVersion: number | null = null;
  if (i.kind === "fixture") {
    if (e.APP_ENV !== "demo") throw new DriveError("The simulated Drive exists only in demo mode");
    identity = identity || "inbox@demo-project.iam.gserviceaccount.com";
  } else {
    if (!i.secret) throw new DriveError(i.kind === "service_account" ? "Paste the service account key JSON" : "Missing Google sign-in");
    if (i.kind === "service_account") identity = serviceAccountTokens(i.secret).email; // validates the JSON
    const enc = encryptSecret(i.secret);
    ciphertext = enc.ciphertext;
    keyVersion = enc.keyVersion;
  }
  const [row] = await db<{ id: string }[]>`insert into google_connections (tenant_id, kind, environment, identity_email, credential_ciphertext, credential_key_version, scopes, created_by)
    values (${tenantId}, ${i.kind}, ${e.APP_ENV}, ${identity}, ${ciphertext}, ${keyVersion}, ${["drive.readonly", "drive.file"]}, ${userId}) returning id`;
  return row.id;
}

export async function driveClientFor(db: Db, connectionId: string): Promise<DriveClient> {
  const [c] = await db<{ kind: string; identity_email: string; credential_ciphertext: string | null; credential_key_version: number | null; status: string; environment: string }[]>`
    select kind, identity_email, credential_ciphertext, credential_key_version, status, environment from google_connections where id = ${connectionId}`;
  if (!c) throw new DriveError("Google connection not found");
  if (c.status !== "active") throw new DriveError(`Google connection is ${c.status}; reconnect it`);
  if (c.environment !== env().APP_ENV) throw new DriveError("This Google connection belongs to another environment");
  if (c.kind === "fixture") return new FixtureDriveClient(c.identity_email);
  const secret = decryptSecret(c.credential_ciphertext!, c.credential_key_version!);
  if (c.kind === "service_account") {
    const sa = serviceAccountTokens(secret);
    return new RestDriveClient(sa.email, sa.token);
  }
  const e = env();
  if (!e.GOOGLE_OAUTH_CLIENT_ID || !e.GOOGLE_OAUTH_CLIENT_SECRET) throw new DriveError("GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET are not set");
  const tokens = refreshTokenTokens(secret, e.GOOGLE_OAUTH_CLIENT_ID, e.GOOGLE_OAUTH_CLIENT_SECRET);
  return new RestDriveClient(c.identity_email, async () => {
    try {
      return await tokens();
    } catch (err) {
      // 400 invalid_grant: revoked, expired or password reset; 401: the OAuth client changed
      if (err instanceof DriveError && (err.status === 400 || err.status === 401)) await markGoogleBroken(connectionId, err.message);
      throw err;
    }
  });
}

const driveKeyOf = (driveId: string | null) => driveId ?? "user";

// ---------------------------------------------------------------------------- mappings

async function breadcrumb(client: DriveClient, folderId: string): Promise<{ names: string[]; ancestors: string[]; folder: DriveFile }> {
  const folder = await client.getFile(folderId);
  if (!folder) throw new DriveError(`The inbox identity (${client.identity}) cannot see folder ${folderId}. Share the folder with it as Viewer (or add it to the Shared Drive).`);
  if (folder.mimeType !== "application/vnd.google-apps.folder") throw new DriveError("That id is a file, not a folder");
  const names = [folder.name];
  const ancestors: string[] = [];
  let parent = folder.parents?.[0];
  for (let i = 0; parent && i < 12; i++) {
    ancestors.push(parent);
    const p = await client.getFile(parent);
    if (!p) break;
    names.unshift(p.name);
    parent = p.parents?.[0];
  }
  return { names, ancestors, folder };
}

export async function createMapping(db: Db, i: { tenantId: string; brandId: string; offerId: string; connectionId: string; templateId: string; folderId: string; driveId?: string | null }, userId: string): Promise<string> {
  const folderId = i.folderId.trim().replace(/^.*\/folders\//, "").replace(/[?#].*$/, "");
  if (!/^[A-Za-z0-9_-]{6,}$/.test(folderId)) throw new DriveError("Enter the folder id (the part after /folders/ in its Drive address)");
  const t = await getTemplate(db, i.templateId);
  if (t.brand_id !== i.brandId || t.offer_id !== i.offerId) throw new DriveError("The launch template must belong to the same brand and offer");
  const [conn] = await db<{ tenant_id: string }[]>`select tenant_id from google_connections where id = ${i.connectionId}`;
  if (!conn || conn.tenant_id !== i.tenantId) throw new DriveError("Google connection not found");
  const client = await driveClientFor(db, i.connectionId);
  const { names, ancestors, folder } = await breadcrumb(client, folderId);
  const driveId = i.driveId ?? folder.driveId ?? null;
  // refuse ambiguous or overlapping mappings: same folder, a parent of it, or a child of it
  const others = await db<{ id: string; brand_id: string; folder_id: string; folder_ancestors: string[] }[]>`select id, brand_id, folder_id, folder_ancestors from drive_mappings where tenant_id = ${i.tenantId} and status <> 'disabled'`;
  for (const o of others) {
    if (o.folder_id === folderId) throw new DriveError("That folder is already mapped. One folder maps to exactly one brand, offer and template.");
    if (ancestors.includes(o.folder_id)) throw new DriveError("A parent of this folder is already mapped; nested inbox folders are ambiguous. Use a sibling folder instead.");
    if (o.folder_ancestors.includes(folderId)) throw new DriveError("A folder inside this one is already mapped; mapping its parent would be ambiguous.");
  }
  const [m] = await db<{ id: string }[]>`insert into drive_mappings (tenant_id, brand_id, offer_id, connection_id, template_id, drive_id, folder_id, folder_path, folder_ancestors, created_by)
    values (${i.tenantId}, ${i.brandId}, ${i.offerId}, ${i.connectionId}, ${i.templateId}, ${driveId}, ${folderId}, ${names}, ${ancestors}, ${userId}) returning id`;
  await audit(db, { brandId: i.brandId, actor: `user:${userId}`, action: "drive.mapping_created", target: m.id, detail: { folder: names.join(" / "), template: t.id } });
  // the cursor starts before the first listing, so nothing uploaded during reconciliation is missed
  const key = driveKeyOf(driveId);
  const existing = await db`select 1 from drive_cursors where connection_id = ${i.connectionId} and drive_key = ${key}`;
  if (!existing.length) await db`insert into drive_cursors (connection_id, drive_key, page_token) values (${i.connectionId}, ${key}, ${await client.startPageToken(driveId)})`;
  await enqueue(db, { kind: "drive_reconcile", lane: "drive", brandId: i.brandId, priority: 30, payload: { mappingId: m.id }, idempotencyKey: `drive_reconcile:${m.id}:initial` });
  return m.id;
}

/**
 * Least-privilege access check. Lists the folder as the inbox identity and looks for a file that
 * someone else uploaded. If the owner names a teammate's file id that the identity cannot see,
 * the result says exactly what to change.
 */
export async function verifyMappingAccess(db: Db, mappingId: string, teammateFileId?: string | null): Promise<{ ok: boolean; detail: string; corrective: string | null }> {
  const [m] = await db<MappingRow[]>`select * from drive_mappings where id = ${mappingId}`;
  const client = await driveClientFor(db, m.connection_id);
  let result: { ok: boolean; detail: string; corrective: string | null };
  try {
    const { files } = await client.listFolder(m.folder_id, m.drive_id);
    const others = files.filter((f) => (f.owners?.[0]?.emailAddress ?? f.lastModifyingUser?.emailAddress) && (f.owners?.[0]?.emailAddress ?? f.lastModifyingUser?.emailAddress) !== client.identity);
    if (teammateFileId) {
      const f = await client.getFile(teammateFileId);
      if (!f) {
        result = { ok: false, detail: `The inbox identity ${client.identity} cannot see file ${teammateFileId}.`, corrective: m.drive_id ? `Add ${client.identity} to the Shared Drive as a member (Viewer is enough), and make sure the file is inside "${m.folder_path.join(" / ")}".` : `Share the folder "${m.folder_path.join(" / ")}" (not just one file) with ${client.identity} as Viewer, and ask the teammate to upload into that folder rather than their own My Drive.` };
      } else if (!f.parents?.includes(m.folder_id)) {
        result = { ok: false, detail: `File ${f.name} is visible but not in the inbox folder.`, corrective: `Move it into "${m.folder_path.join(" / ")}". Files elsewhere are ignored on purpose.` };
      } else {
        const perms = await client.listPermissions(f.id).catch(() => []);
        const publicLink = perms.some((p) => p.type === "anyone");
        result = { ok: true, detail: `Teammate file "${f.name}" is visible to ${client.identity} through the folder.${publicLink ? " Warning: this file is shared with anyone who has the link; the dashboard never needs that, so you can turn link sharing off." : ""}`, corrective: publicLink ? "Turn off 'Anyone with the link' on that file." : null };
      }
    } else if (others.length) {
      result = { ok: true, detail: `${files.length} file(s) visible, including ${others.length} uploaded by other people.`, corrective: null };
    } else {
      result = { ok: false, detail: `${files.length} file(s) visible; none uploaded by another person yet, so teammate access is not verified.`, corrective: "Ask a teammate to upload a short test video into the folder, then run the check again with that file's id." };
    }
  } catch (e) {
    result = { ok: false, detail: e instanceof Error ? e.message : String(e), corrective: `Share the folder with ${client.identity} as Viewer.` };
  }
  await db`update drive_mappings set status = ${result.ok ? "active" : m.status === "verifying" && result.corrective?.startsWith("Ask a teammate") ? "active" : "access_problem"},
    access_check = ${db.json({ ...result, checked_at: new Date().toISOString(), identity: client.identity } as never)} where id = ${mappingId}`;
  return result;
}

// ---------------------------------------------------------------------------- per-file decisions

type FileOutcome = "ignored" | "renamed" | "unchanged" | "new_version" | "incomplete" | "unsupported" | "removed";

async function blockUnlaunched(db: Db, fileRowId: string, brandId: string, reason: string, exceptVersionId?: string) {
  const items = await db<{ id: string; status: string; version: number }[]>`select si.id, si.status, si.version from schedule_items si join drive_file_versions v on v.id = si.drive_file_version_id
    where v.drive_file_row_id = ${fileRowId} and (${exceptVersionId ?? null}::uuid is null or v.id <> ${exceptVersionId ?? null})`;
  for (const it of items) {
    if (["draft", "awaiting_capacity", "review_pending", "queued"].includes(it.status)) {
      await db`update schedule_items set status = 'held', status_reason = ${reason}, version = version + 1, updated_at = now() where id = ${it.id}`;
      await db`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, actor) values (${it.id}, ${brandId}, ${it.status}, 'held', ${it.version + 1}, ${reason}, 'system:drive')`;
      await db`update proposals set status = 'cancelled', status_reason = ${reason} where id = (select proposal_id from schedule_items where id = ${it.id}) and status in ('pending','approved')`;
    } else if (["meta_scheduled", "eligible", "delivering", "paused_draft_verified"].includes(it.status)) {
      await raiseAlert(db, { brandId, severity: "warning", kind: "drive_source_changed", title: "The Drive source of a live test changed", body: `${reason} The ad on Meta keeps its original video; nothing is replaced automatically.`, dedupeKey: `drive_src:${it.id}` });
    }
  }
}

export async function upsertFile(db: Db, m: MappingRow, f: DriveFile | null, fileId: string, removed: boolean): Promise<FileOutcome> {
  const [row] = await db<{ id: string; name: string; content_hash: string | null; status: string }[]>`select id, name, content_hash, status from drive_files where brand_id = ${m.brand_id} and drive_file_id = ${fileId}`;
  const folders = inboxFolders(m);
  const inFolder = !!f && !f.trashed && (f.parents ?? []).some((p) => folders.includes(p));
  if (removed || !f || !inFolder) {
    if (!row || row.status === "removed" || row.status === "access_lost") return "ignored";
    const status = removed || !f ? "access_lost" : "removed";
    const why = !f || removed ? "The file was deleted or the inbox lost access to it." : f.trashed ? "The file was moved to the trash." : "The file was moved out of the inbox folder.";
    await db`update drive_files set status = ${status}, status_detail = ${why}, last_seen_at = now() where id = ${row.id}`;
    await db`update drive_file_versions set status = 'blocked', status_detail = ${why} where drive_file_row_id = ${row.id} and status in ('pending','importing','imported')`;
    await blockUnlaunched(db, row.id, m.brand_id, `${why} Unlaunched work is held for review.`);
    return "removed";
  }
  const size = f.size ? Number(f.size) : 0;
  const owner = f.owners?.[0]?.emailAddress ?? f.lastModifyingUser?.emailAddress ?? null;
  const base = { name: f.name.slice(0, 300), mime: f.mimeType, size, ownerHash: owner ? sha256Hex(owner.toLowerCase()).slice(0, 16) : null };
  let fileRowId = row?.id;
  if (!fileRowId) {
    const [ins] = await db<{ id: string }[]>`insert into drive_files (tenant_id, brand_id, mapping_id, drive_file_id, name, mime_type, size_bytes, created_by_email_hash)
      values (${m.tenant_id}, ${m.brand_id}, ${m.id}, ${fileId}, ${base.name}, ${base.mime}, ${size}, ${base.ownerHash})
      on conflict (brand_id, drive_file_id) do update set last_seen_at = now() returning id`;
    fileRowId = ins.id;
  }
  if (!SUPPORTED_VIDEO.includes(f.mimeType)) {
    await db`update drive_files set status = 'unsupported', status_detail = ${`Type ${f.mimeType} is not supported; use MP4 or MOV`}, name = ${base.name}, last_seen_at = now() where id = ${fileRowId}`;
    return "unsupported";
  }
  if (!f.md5Checksum || size === 0) {
    await db`update drive_files set status = 'incomplete', status_detail = 'Upload not finished yet; it is picked up when complete', name = ${base.name}, last_seen_at = now() where id = ${fileRowId}`;
    return "incomplete";
  }
  if (row && row.content_hash === f.md5Checksum) {
    if (row.name !== base.name) {
      await db`update drive_files set name = ${base.name}, last_seen_at = now() where id = ${fileRowId}`;
      return "renamed"; // a rename never relaunches anything
    }
    if (row.status === "access_lost" || row.status === "removed") {
      await db`update drive_files set status = 'imported', status_detail = 'Access restored', last_seen_at = now() where id = ${fileRowId}`;
    }
    return "unchanged";
  }
  // new bytes: new version, fresh checks; earlier versions are superseded and their unlaunched work held
  const [v] = await db<{ id: string }[]>`insert into drive_file_versions (brand_id, drive_file_row_id, content_hash, size_bytes) values (${m.brand_id}, ${fileRowId}, ${f.md5Checksum}, ${size})
    on conflict (drive_file_row_id, content_hash) do nothing returning id`;
  if (!v) return "unchanged"; // the same bytes came back (e.g. a revert): already known
  if (row?.content_hash) {
    await db`update drive_file_versions set status = 'superseded', status_detail = 'Replaced by newer bytes' where drive_file_row_id = ${fileRowId} and id <> ${v.id} and status <> 'blocked'`;
    await blockUnlaunched(db, fileRowId, m.brand_id, "The file's content was replaced in Drive. The new version needs fresh checks; the old one is held.", v.id);
  }
  await db`update drive_files set content_hash = ${f.md5Checksum}, current_version_id = ${v.id}, status = 'importing', status_detail = null, name = ${base.name}, size_bytes = ${size}, last_seen_at = now() where id = ${fileRowId}`;
  await enqueue(db, { kind: "drive_import", lane: "media", brandId: m.brand_id, tenantId: m.tenant_id, priority: 40, payload: { versionId: v.id }, idempotencyKey: `drive_import:${v.id}`, maxAttempts: 6 });
  return "new_version";
}

// ---------------------------------------------------------------------------- discovery

export async function reconcileMapping(mappingId: string): Promise<Record<string, number>> {
  const [m] = await withSystem((tx) => tx<MappingRow[]>`select * from drive_mappings where id = ${mappingId}`);
  if (!m || m.status === "disabled") return {};
  const client = await withSystem((tx) => driveClientFor(tx, m.connection_id));
  const counts: Record<string, number> = {};
  const seen = new Set<string>();
  const archive = await withSystem((tx) => archiveFolders(tx, m.connection_id));
  // walk the folder and its subfolders (breadth first, bounded), skipping Ads Pilot's own archive
  const queue: Array<{ id: string; depth: number }> = [{ id: m.folder_id, depth: 0 }];
  const subfolders: string[] = [];
  const MAX_DEPTH = 6;
  const MAX_FOLDERS = 500;
  while (queue.length) {
    const { id: folderId, depth } = queue.shift()!;
    let pageToken: string | undefined;
    do {
      const page = await client.listFolder(folderId, m.drive_id, pageToken);
      const files = page.files.filter((f) => f.mimeType !== FOLDER);
      for (const f of page.files) {
        if (f.mimeType !== FOLDER || f.trashed) continue;
        if (isArchive(f, archive)) {
          counts.archive_skipped = (counts.archive_skipped ?? 0) + 1;
          continue;
        }
        if (depth + 1 > MAX_DEPTH || subfolders.length >= MAX_FOLDERS) {
          counts.too_deep = (counts.too_deep ?? 0) + 1;
          continue;
        }
        subfolders.push(f.id);
        queue.push({ id: f.id, depth: depth + 1 });
      }
      const mm = { ...m, subfolder_ids: [...new Set([...(m.subfolder_ids ?? []), ...subfolders])] };
      await withSystem(async (tx) => {
        for (const f of files) {
          seen.add(f.id);
          const o = await upsertFile(tx, mm, f, f.id, false);
          counts[o] = (counts[o] ?? 0) + 1;
        }
      });
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  m.subfolder_ids = subfolders;
  await withSystem((tx) => tx`update drive_mappings set subfolder_ids = ${subfolders} where id = ${m.id}`);
  // files we knew that are no longer listed: confirm individually before treating them as gone
  const known = await withSystem((tx) => tx<{ drive_file_id: string }[]>`select drive_file_id from drive_files where mapping_id = ${m.id} and status not in ('removed','access_lost')`);
  for (const k of known.filter((k) => !seen.has(k.drive_file_id))) {
    const f = await client.getFile(k.drive_file_id);
    await withSystem((tx) => upsertFile(tx, m, f, k.drive_file_id, !f));
    counts.removed = (counts.removed ?? 0) + 1;
  }
  return counts;
}

/** Process the changes feed for one connection + Drive from its persisted cursor. */
export async function processChanges(connectionId: string, driveKey: string): Promise<{ changes: number; outcomes: Record<string, number> }> {
  const client = await withSystem((tx) => driveClientFor(tx, connectionId));
  const driveId = driveKey === "user" ? null : driveKey;
  const outcomes: Record<string, number> = {};
  let total = 0;
  for (let pages = 0; pages < 20; pages++) {
    const [cur] = await withSystem((tx) => tx<{ page_token: string }[]>`select page_token from drive_cursors where connection_id = ${connectionId} and drive_key = ${driveKey}`);
    const token = cur?.page_token ?? (await client.startPageToken(driveId));
    const page = await client.listChanges(token, driveId);
    const next = page.nextPageToken ?? page.newStartPageToken ?? token;
    // apply the page and move the cursor in ONE transaction: jobs are durable before the cursor moves
    await withSystem(async (tx) => {
      const [lock] = await tx<{ page_token: string }[]>`select page_token from drive_cursors where connection_id = ${connectionId} and drive_key = ${driveKey} for update`;
      if (lock && lock.page_token !== token) return; // another worker already applied this page
      const mappings = await tx<MappingRow[]>`select * from drive_mappings where connection_id = ${connectionId} and coalesce(drive_id, 'user') = ${driveKey} and status <> 'disabled'`;
      for (const c of page.changes) {
        total++;
        const parents = c.file?.parents ?? [];
        // a file is processed for the mapping whose folder holds it, or for the mapping that knew it before (moves, removals)
        const known = await tx<{ mapping_id: string }[]>`select mapping_id from drive_files where drive_file_id = ${c.fileId} and mapping_id = any(${mappings.map((m) => m.id)})`;
        // a new subfolder inside an inbox joins it right away (the archive never does)
        if (c.file && c.file.mimeType === FOLDER && !c.file.trashed && !c.removed) {
          const archive = await archiveFolders(tx, connectionId);
          for (const m of mappings) {
            if (!isArchive(c.file, archive) && parents.some((p) => inboxFolders(m).includes(p)) && !inboxFolders(m).includes(c.file.id)) {
              m.subfolder_ids = [...(m.subfolder_ids ?? []), c.file.id];
              await tx`update drive_mappings set subfolder_ids = ${m.subfolder_ids} where id = ${m.id}`;
            }
          }
          outcomes.folder = (outcomes.folder ?? 0) + 1;
          continue;
        }
        const targets = mappings.filter((m) => parents.some((p) => inboxFolders(m).includes(p)) || known.some((k) => k.mapping_id === m.id));
        if (targets.length === 0) {
          outcomes.ignored = (outcomes.ignored ?? 0) + 1;
          continue;
        }
        for (const m of targets) {
          const o = await upsertFile(tx, m, c.file ?? null, c.fileId, c.removed);
          outcomes[o] = (outcomes[o] ?? 0) + 1;
        }
      }
      await tx`insert into drive_cursors (connection_id, drive_key, page_token) values (${connectionId}, ${driveKey}, ${next})
        on conflict (connection_id, drive_key) do update set page_token = ${next}, updated_at = now()`;
    });
    if (!page.nextPageToken) break;
  }
  return { changes: total, outcomes };
}

/** Validate a Drive push notification. Returns the work to do, or null when it must be ignored. */
export async function acceptNotification(db: Db, h: { channelId: string | null; token: string | null; state: string | null; messageNumber: string | null; resourceId: string | null }): Promise<{ connectionId: string; driveKey: string } | null> {
  if (!h.channelId || !/^[0-9a-f-]{36}$/.test(h.channelId) || !h.token || !h.messageNumber || !/^\d+$/.test(h.messageNumber)) return null;
  const [ch] = await db<{ connection_id: string; drive_key: string; token_hash: string; status: string; expires_at: Date; resource_id: string | null }[]>`select * from drive_channels where id = ${h.channelId}`;
  if (!ch || ch.status !== "active" || ch.expires_at <= new Date()) return null;
  if (!safeEqualHex(ch.token_hash, sha256Hex(h.token))) return null;
  if (ch.resource_id && h.resourceId && ch.resource_id !== h.resourceId) return null;
  const fresh = await db`insert into drive_notifications (channel_id, message_number, resource_state) values (${h.channelId}, ${h.messageNumber}, ${h.state ?? "unknown"}) on conflict do nothing returning 1`;
  if (!fresh.length) return null; // duplicate delivery
  if (h.state === "sync") return null; // channel created; nothing changed yet
  return { connectionId: ch.connection_id, driveKey: ch.drive_key };
}

export async function enqueueChanges(db: Db, connectionId: string, driveKey: string, reason: string) {
  const bucket = Math.floor(Date.now() / 20_000);
  await enqueue(db, { kind: "drive_changes", lane: "drive", priority: 30, payload: { connectionId, driveKey, reason }, idempotencyKey: `drive_changes:${connectionId}:${driveKey}:${bucket}` });
}

/** Register or renew push channels (needs a public HTTPS DRIVE_WEBHOOK_URL). Polling continues regardless. */
export async function ensureChannels(): Promise<{ created: number; skipped: string | null }> {
  const url = env().DRIVE_WEBHOOK_URL;
  if (!url || !/^https:\/\//.test(url)) return { created: 0, skipped: "DRIVE_WEBHOOK_URL not set: the changes feed is polled every few minutes instead" };
  const pairs = await withSystem((tx) => tx<{ connection_id: string; drive_key: string }[]>`select distinct connection_id, coalesce(drive_id, 'user') as drive_key from drive_mappings where status <> 'disabled'`);
  let created = 0;
  for (const p of pairs) {
    const [live] = await withSystem((tx) => tx<{ id: string }[]>`select id from drive_channels where connection_id = ${p.connection_id} and drive_key = ${p.drive_key} and status = 'active' and expires_at > now() + interval '1 day'`);
    if (live) continue;
    const client = await withSystem((tx) => driveClientFor(tx, p.connection_id));
    const [cur] = await withSystem((tx) => tx<{ page_token: string }[]>`select page_token from drive_cursors where connection_id = ${p.connection_id} and drive_key = ${p.drive_key}`);
    const id = randomUUID();
    const token = randomToken(24);
    const expiresAt = new Date(Date.now() + 6 * 86_400_000);
    const r = await client.watchChanges(cur?.page_token ?? (await client.startPageToken(p.drive_key === "user" ? null : p.drive_key)), p.drive_key === "user" ? null : p.drive_key, { id, token, address: url, expiresAt });
    const old = await withSystem(async (tx) => {
      await tx`insert into drive_channels (id, connection_id, drive_key, resource_id, token_hash, expires_at) values (${id}, ${p.connection_id}, ${p.drive_key}, ${r.resourceId}, ${sha256Hex(token)}, ${r.expiresAt})`;
      return tx<{ id: string; resource_id: string | null }[]>`update drive_channels set status = 'stopped' where connection_id = ${p.connection_id} and drive_key = ${p.drive_key} and id <> ${id} and status = 'active' returning id, resource_id`;
    });
    for (const o of old) if (o.resource_id) await client.stopChannel(o.id, o.resource_id).catch(() => undefined);
    created++;
  }
  return { created, skipped: null };
}

// ---------------------------------------------------------------------------- import

/** Worker: copy one Drive version into controlled storage, then process it like any upload. */
export async function importVersion(versionId: string): Promise<{ status: string; videoId?: string }> {
  const ctx = await withSystem(async (tx) => {
    const [v] = await tx<{ id: string; brand_id: string; drive_file_row_id: string; content_hash: string; status: string; video_id: string | null }[]>`select * from drive_file_versions where id = ${versionId}`;
    if (!v) return null;
    const [f] = await tx<{ drive_file_id: string; name: string; mime_type: string; size_bytes: bigint | null; mapping_id: string; status: string; current_version_id: string | null }[]>`select * from drive_files where id = ${v.drive_file_row_id}`;
    const [m] = await tx<MappingRow[]>`select * from drive_mappings where id = ${f.mapping_id}`;
    return { v, f, m };
  });
  if (!ctx) return { status: "missing" };
  const { v, f, m } = ctx;
  if (v.status !== "pending" && v.status !== "importing") return { status: v.status, videoId: v.video_id ?? undefined };
  if (f.current_version_id !== v.id) {
    await withSystem((tx) => tx`update drive_file_versions set status = 'superseded' where id = ${v.id} and status = 'pending'`);
    return { status: "superseded" };
  }
  await withSystem((tx) => tx`update drive_file_versions set status = 'importing' where id = ${v.id}`);
  const client = await withSystem((tx) => driveClientFor(tx, m.connection_id));
  const dir = await mkdtemp(path.join(tmpdir(), "mab-drive-"));
  try {
    const file = path.join(dir, "source");
    await client.download(f.drive_file_id, file);
    const md5 = await new Promise<string>((res, rej) => {
      const h = createHash("md5");
      createReadStream(file).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
    });
    if (md5 !== v.content_hash) throw new DriveError("The file changed while downloading; the newer version will be picked up", 409, true);
    const videoId = randomUUID();
    const key = brandKey(m.brand_id, "videos", `${videoId}${f.mime_type === "video/quicktime" ? ".mov" : ".mp4"}`);
    await putFile(key, file, f.mime_type);
    if (client instanceof FixtureDriveClient) {
      const side = await client.sidecarTranscript(f.drive_file_id);
      if (side) await putObject(`${key}.transcript.json`, side, "application/json");
    }
    await withSystem(async (tx) => {
      await tx`insert into videos (id, brand_id, offer_id, storage_key, original_filename, declared_size_bytes, mime, status, source, drive_file_version_id)
        values (${videoId}, ${m.brand_id}, ${m.offer_id}, ${key}, ${f.name}, ${f.size_bytes ?? 0}, ${f.mime_type}, 'uploaded', 'drive', ${v.id})`;
      await tx`update drive_file_versions set video_id = ${videoId} where id = ${v.id}`;
    });
    const r = await withSystem((tx) => processVideo(tx, videoId));
    await withSystem(async (tx) => {
      const ok = r.status === "ready" || r.status === "duplicate";
      await tx`update drive_file_versions set status = ${ok ? "imported" : "failed"}, status_detail = ${r.reason ?? (r.status === "duplicate" ? "Same bytes as an earlier video" : null)} where id = ${v.id}`;
      await tx`update drive_files set status = ${ok ? "imported" : "failed"}, status_detail = ${r.reason ?? null} where id = ${v.drive_file_row_id} and current_version_id = ${v.id}`;
      await audit(tx, { brandId: m.brand_id, actor: "system:drive", action: "drive.imported", target: videoId, detail: { file: f.name, status: r.status } });
      if (ok) await syncLocalAssets(tx, m.brand_id);
      if (r.status === "ready") {
        // collect files that arrive together into one batch after a short quiet period
        await enqueue(tx, { kind: "drive_autobatch", lane: "agent", brandId: m.brand_id, priority: 60, runAfter: new Date(Date.now() + 3 * 60_000), payload: { mappingId: m.id }, idempotencyKey: `drive_autobatch:${m.id}:${Math.floor(Date.now() / 180_000)}` });
      }
    });
    return { status: r.status, videoId };
  } catch (err) {
    const retryable = err instanceof DriveError ? err.retryable : true;
    await withSystem((tx) => tx`update drive_file_versions set status = ${retryable ? "pending" : "failed"}, status_detail = ${(err as Error).message.slice(0, 300)} where id = ${v.id}`);
    await withSystem((tx) => tx`update drive_files set status_detail = ${`Import ${retryable ? "will retry" : "failed"}: ${(err as Error).message.slice(0, 200)}`} where id = ${v.drive_file_row_id}`);
    throw err;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Ready Drive videos for a mapping that are not in any batch yet become one batch. */
export async function autoBatch(mappingId: string): Promise<{ batchId: string | null; videos: number }> {
  return withSystem(async (tx) => {
    const [m] = await tx<MappingRow[]>`select * from drive_mappings where id = ${mappingId}`;
    if (!m || m.status === "disabled") return { batchId: null, videos: 0 };
    const vids = await tx<{ id: string; drive_file_version_id: string }[]>`select v.id, v.drive_file_version_id from videos v
      join drive_file_versions dv on dv.id = v.drive_file_version_id join drive_files f on f.id = dv.drive_file_row_id
      where f.mapping_id = ${m.id} and v.status = 'ready' and dv.status = 'imported' and f.current_version_id = dv.id
        and not exists (select 1 from schedule_items si where si.video_id = v.id) order by v.created_at limit 20`;
    if (!vids.length) return { batchId: null, videos: 0 };
    const r = await createBatch(tx, { brandId: m.brand_id, templateId: m.template_id, videoIds: vids.map((v) => v.id), source: "drive", requestedBy: "system:drive", driveVersionIds: Object.fromEntries(vids.map((v) => [v.id, v.drive_file_version_id])) });
    return { batchId: r.batchId, videos: vids.length };
  });
}

// ---------------------------------------------------------------------------- dashboard uploads (resumable)

export async function startDashboardUpload(db: Db, i: { mappingId: string; brandId: string; userId: string; filename: string; mime: string; size: number }): Promise<{ uploadId: string; chunkBytes: number }> {
  const [m] = await db<MappingRow[]>`select * from drive_mappings where id = ${i.mappingId} and brand_id = ${i.brandId}`;
  if (!m || m.status === "disabled") throw new DriveError("Inbox folder not found");
  if (!SUPPORTED_VIDEO.includes(i.mime)) throw new DriveError("Use an MP4 or MOV video");
  if (!(i.size > 0) || i.size > env().MAX_VIDEO_BYTES) throw new DriveError(`File size must be between 1 byte and ${(env().MAX_VIDEO_BYTES / 1e9).toFixed(1)} GB`);
  const client = await driveClientFor(db, m.connection_id);
  const sessionUri = await client.startResumableUpload(m.folder_id, i.filename.replace(/[\\/]/g, "_").slice(0, 200), i.mime, i.size);
  const enc = encryptSecret(sessionUri); // the session address is a bearer credential: encrypted, never sent to the browser
  const [row] = await db<{ id: string }[]>`insert into drive_uploads (tenant_id, brand_id, mapping_id, user_id, filename, mime, size_bytes, session_ciphertext, session_key_version, status)
    values (${m.tenant_id}, ${m.brand_id}, ${m.id}, ${i.userId}, ${i.filename.slice(0, 200)}, ${i.mime}, ${i.size}, ${enc.ciphertext}, ${enc.keyVersion}, 'uploading') returning id`;
  return { uploadId: row.id, chunkBytes: 4 * 1024 * 1024 };
}

/**
 * Upload from "Launch from folder": the file goes into <Ads Pilot root>/Uploads/<Brand>/<date> in the
 * brand's Google Drive first, so Drive stays the one source of new creatives, then the batch reads it
 * from there like any other Drive file. Folders are private and inherit the root's sharing.
 */
export async function startLaunchUpload(db: Db, i: { batchId: string; brandId: string; userId: string; filename: string; mime: string; size: number }): Promise<{ uploadId: string; chunkBytes: number }> {
  const [b] = await db<{ id: string; status: string; brand_name: string; tenant_id: string }[]>`select s.id, s.status, br.name as brand_name, br.tenant_id from schedule_batches s join brands br on br.id = s.brand_id
    where s.id = ${i.batchId} and s.brand_id = ${i.brandId} and s.kind = 'folder'`;
  if (!b) throw new DriveError("Launch batch not found");
  if (!["preparing", "awaiting_approval"].includes(b.status)) throw new DriveError("This batch was already approved; start a new batch to add files");
  if (![...SUPPORTED_VIDEO, ...ALLOWED_IMAGE_MIME].includes(i.mime)) throw new DriveError("Use an MP4 or MOV video, or a JPG, PNG or WebP image");
  if (!(i.size > 0) || i.size > env().MAX_VIDEO_BYTES) throw new DriveError(`File size must be between 1 byte and ${(env().MAX_VIDEO_BYTES / 1e9).toFixed(1)} GB`);
  const [g] = await db<{ id: string; root_folder_id: string | null; upload_folders: Record<string, string> }[]>`select id, root_folder_id, upload_folders from google_connections
    where tenant_id = ${b.tenant_id} and status = 'active' and environment = ${env().APP_ENV} order by (kind = 'oauth_user') desc, created_at desc limit 1`;
  if (!g) throw new DriveError("Connect Google Drive first (Connections), so uploads have a place to go");
  if (!g.root_folder_id) throw new DriveError("Choose the Ads Pilot folder in Google Drive first (Connections)");
  const client = await driveClientFor(db, g.id);
  const date = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
  const cache = { ...g.upload_folders };
  const ensure = async (key: string, name: string, parent: string, role: string) => {
    const known = cache[key] ? await client.getFile(cache[key]).catch(() => null) : null;
    if (known && !known.trashed) return known.id;
    const f = await client.createFolder(name, parent, { adsPilotRole: role, adsPilotBrand: i.brandId });
    cache[key] = f.id;
    return f.id;
  };
  const uploads = await ensure("uploads", "Uploads", g.root_folder_id, "uploads");
  const brandFolder = await ensure(`brand:${i.brandId}`, b.brand_name.replace(/[\\/]/g, "_").slice(0, 100), uploads, "uploads_brand");
  const folder = await ensure(`brand:${i.brandId}:${date}`, date, brandFolder, "uploads_day");
  await db`update google_connections set upload_folders = ${db.json(cache as never)} where id = ${g.id}`;
  const sessionUri = await client.startResumableUpload(folder, i.filename.replace(/[\\/]/g, "_").slice(0, 200), i.mime, i.size);
  const enc = encryptSecret(sessionUri); // a bearer credential: encrypted, never sent to the browser
  const [row] = await db<{ id: string }[]>`insert into drive_uploads (tenant_id, brand_id, mapping_id, connection_id, folder_id, launch_batch_id, user_id, filename, mime, size_bytes, session_ciphertext, session_key_version, status)
    values (${b.tenant_id}, ${i.brandId}, null, ${g.id}, ${folder}, ${b.id}, ${i.userId}, ${i.filename.slice(0, 200)}, ${i.mime}, ${i.size}, ${enc.ciphertext}, ${enc.keyVersion}, 'uploading') returning id`;
  return { uploadId: row.id, chunkBytes: 4 * 1024 * 1024 };
}

export async function uploadDashboardChunk(db: Db, i: { uploadId: string; brandId: string; userId: string; offset: number; chunk: Buffer }): Promise<{ received: number; complete: boolean }> {
  const [u] = await db<{ id: string; mapping_id: string | null; connection_id: string | null; launch_batch_id: string | null; filename: string; user_id: string; size_bytes: bigint; session_ciphertext: string | null; session_key_version: number | null; status: string; bytes_confirmed: bigint }[]>`
    select * from drive_uploads where id = ${i.uploadId} and brand_id = ${i.brandId}`;
  if (!u || u.user_id !== i.userId) throw new DriveError("Upload not found");
  if (u.status === "complete") return { received: Number(u.size_bytes), complete: true };
  if (u.status !== "uploading" || !u.session_ciphertext) throw new DriveError(`Upload is ${u.status}`);
  const [m] = u.mapping_id ? await db<MappingRow[]>`select * from drive_mappings where id = ${u.mapping_id}` : [];
  const client = await driveClientFor(db, m?.connection_id ?? u.connection_id!);
  const uri = decryptSecret(u.session_ciphertext, u.session_key_version!);
  const total = Number(u.size_bytes);
  let p;
  try {
    p = i.offset === Number(u.bytes_confirmed) ? await client.uploadChunk(uri, i.chunk, i.offset, total) : await client.uploadStatus(uri, total);
  } catch (e) {
    await db`update drive_uploads set attempts = attempts + 1, error = ${(e as Error).message.slice(0, 300)}, status = ${e instanceof DriveError && (e.status === 404 || e.status === 410) ? "failed" : "uploading"}, updated_at = now() where id = ${u.id}`;
    throw e;
  }
  if (p.complete) {
    await db`update drive_uploads set status = 'complete', bytes_confirmed = ${total}, drive_file_id = ${p.fileId ?? null}, session_ciphertext = null, updated_at = now() where id = ${u.id}`;
    // pick the new file up right away (the changes feed would also find it)
    if (m) {
      const f = p.fileId ? await client.getFile(p.fileId) : null;
      if (f && p.fileId) await upsertFile(db, m, f, p.fileId, false);
    } else if (u.launch_batch_id && p.fileId) {
      // the uploaded Drive file becomes one more source of its launch batch, read like a pasted link
      await db`insert into launch_sources (brand_id, batch_id, kind, input, drive_item_id, label, created_by) values (${i.brandId}, ${u.launch_batch_id}, 'upload', ${u.filename}, ${p.fileId}, ${u.filename}, ${i.userId})`;
      await db`update schedule_batches set status = 'preparing', updated_at = now() where id = ${u.launch_batch_id} and status = 'awaiting_approval'`;
      await enqueue(db, { kind: "launch_scan", lane: "media", brandId: i.brandId, priority: 35, payload: { batchId: u.launch_batch_id }, idempotencyKey: `launch_scan:${u.launch_batch_id}:upload:${u.id}` });
    }
    return { received: total, complete: true };
  }
  await db`update drive_uploads set bytes_confirmed = ${p.received}, error = null, updated_at = now() where id = ${u.id}`;
  return { received: p.received, complete: false };
}
