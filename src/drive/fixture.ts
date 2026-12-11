import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { sql, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { getObjectBuffer, putObject } from "@/media/storage";
import { DriveError, type ChangePage, type DriveClient, type DriveFile, type UploadProgress } from "./client";

/**
 * Simulated Google Drive for demo mode and CI. State lives in demo_drive_state / demo_drive_changes
 * so the web app, the worker and tests share it. Refuses to run outside APP_ENV=demo.
 * Visibility is explicit per file (visible_to), which lets tests model a teammate upload that the
 * inbox identity cannot see, access being revoked, and files moved out of the folder.
 */
export class FixtureDriveClient implements DriveClient {
  constructor(readonly identity: string, private readonly db: () => Db = sql) {
    if (env().APP_ENV !== "demo") throw new Error("The simulated Drive runs only in demo mode");
  }

  private visible(row: { visible_to: string[] }): boolean {
    return row.visible_to.includes(this.identity) || row.visible_to.includes("*");
  }

  private toFile(r: DemoRow): DriveFile {
    return {
      id: r.file_id, name: r.name, mimeType: r.mime_type, size: r.size_bytes === null ? undefined : String(r.size_bytes), md5Checksum: r.md5 ?? undefined,
      parents: r.parent_id ? [r.parent_id] : [], trashed: r.trashed, driveId: r.drive_id ?? undefined, owners: [{ emailAddress: r.owner_email }],
      lastModifyingUser: { emailAddress: r.owner_email }, modifiedTime: r.updated_at.toISOString(), capabilities: { canDownload: true },
    };
  }

  async getFile(fileId: string) {
    const [r] = await this.db()<DemoRow[]>`select * from demo_drive_state where file_id = ${fileId}`;
    if (!r || !this.visible(r)) return null;
    return this.toFile(r);
  }

  async listFolder(folderId: string) {
    const rows = await this.db()<DemoRow[]>`select * from demo_drive_state where parent_id = ${folderId} and not trashed order by name`;
    return { files: rows.filter((r) => this.visible(r)).map((r) => this.toFile(r)) };
  }

  async startPageToken() {
    const [r] = await this.db()<{ s: bigint }[]>`select coalesce(max(seq), 0)::bigint + 1 as s from demo_drive_changes`;
    return String(r.s);
  }

  async listChanges(pageToken: string): Promise<ChangePage> {
    const rows = await this.db()<{ seq: bigint; file_id: string; removed: boolean }[]>`select seq, file_id, removed from demo_drive_changes where seq >= ${pageToken} order by seq limit 50`;
    const changes = [];
    for (const c of rows) {
      const [f] = await this.db()<DemoRow[]>`select * from demo_drive_state where file_id = ${c.file_id}`;
      // a file this identity can no longer see arrives as removed, as with the real changes feed
      if (!f || c.removed || !this.visible(f)) changes.push({ fileId: c.file_id, removed: true });
      else changes.push({ fileId: c.file_id, removed: false, file: this.toFile(f) });
    }
    const last = rows[rows.length - 1];
    if (rows.length === 50) return { changes, nextPageToken: String(Number(last.seq) + 1) };
    return { changes, newStartPageToken: String(last ? Number(last.seq) + 1 : Number(pageToken)) };
  }

  async watchChanges(_t: string, _d: string | null, ch: { expiresAt: Date }) {
    return { resourceId: `demo-resource-${randomUUID().slice(0, 8)}`, expiresAt: ch.expiresAt };
  }

  async stopChannel() {}

  async download(fileId: string, dest: string) {
    const [r] = await this.db()<DemoRow[]>`select * from demo_drive_state where file_id = ${fileId}`;
    if (!r || !this.visible(r)) throw new DriveError("File not found or no access", 404);
    if (!r.storage_key) throw new DriveError("File has no content yet", 409);
    await writeFile(dest, await getObjectBuffer(r.storage_key));
  }

  async startResumableUpload(folderId: string, name: string, mime: string, size: number) {
    const id = randomUUID();
    await this.db()`insert into demo_drive_state (file_id, parent_id, name, mime_type, size_bytes, owner_email, visible_to, storage_key)
      values (${`session:${id}`}, ${folderId}, ${name}, ${mime}, 0, ${this.identity}, ${[]}, ${`demo-drive/sessions/${id}`})`;
    await this.db()`update demo_drive_state set md5 = ${String(size)} where file_id = ${`session:${id}`}`; // total size kept in md5 column while uploading
    return `https://www.googleapis.com/upload/demo-session/${id}`;
  }

  private async session(uri: string) {
    const id = uri.split("/").pop()!;
    const [s] = await this.db()<DemoRow[]>`select * from demo_drive_state where file_id = ${`session:${id}`}`;
    if (!s) throw new DriveError("The upload session expired; start the upload again", 404);
    return { id, s };
  }

  async uploadChunk(uri: string, chunk: Buffer, offset: number, total: number): Promise<UploadProgress> {
    const { id, s } = await this.session(uri);
    const received = Number(s.size_bytes ?? 0);
    if (offset !== received) return { complete: false, received };
    await putObject(`${s.storage_key}/${String(offset).padStart(12, "0")}`, chunk, "application/octet-stream");
    const now = received + chunk.length;
    await this.db()`update demo_drive_state set size_bytes = ${now} where file_id = ${`session:${id}`}`;
    if (now < total) return { complete: false, received: now };
    // assemble
    const parts: Buffer[] = [];
    for (let o = 0; o < total; ) {
      const b = await getObjectBuffer(`${s.storage_key}/${String(o).padStart(12, "0")}`);
      parts.push(b);
      o += b.length;
    }
    const bytes = Buffer.concat(parts);
    const fileId = `demo_file_${id.slice(0, 12)}`;
    const key = `demo-drive/files/${fileId}`;
    await putObject(key, bytes, s.mime_type);
    const [folder] = await this.db()<DemoRow[]>`select * from demo_drive_state where file_id = ${s.parent_id}`;
    await this.db()`insert into demo_drive_state (file_id, parent_id, drive_id, name, mime_type, storage_key, size_bytes, md5, owner_email, visible_to)
      values (${fileId}, ${s.parent_id}, ${folder?.drive_id ?? null}, ${s.name}, ${s.mime_type}, ${key}, ${bytes.length}, ${createHash("md5").update(bytes).digest("hex")}, ${this.identity}, ${folder?.visible_to ?? [this.identity]})`;
    await this.db()`delete from demo_drive_state where file_id = ${`session:${id}`}`;
    await this.db()`insert into demo_drive_changes (file_id) values (${fileId})`;
    return { complete: true, received: total, fileId };
  }

  async uploadStatus(uri: string): Promise<UploadProgress> {
    const { s } = await this.session(uri);
    return { complete: false, received: Number(s.size_bytes ?? 0) };
  }

  /** Demo only: a transcript the simulated editor attached, standing in for speech-to-text. */
  async sidecarTranscript(fileId: string): Promise<Buffer | null> {
    try {
      return await getObjectBuffer(`demo-drive/sidecars/${fileId}.transcript.json`);
    } catch {
      return null;
    }
  }

  async listPermissions(fileId: string) {
    const [r] = await this.db()<DemoRow[]>`select * from demo_drive_state where file_id = ${fileId}`;
    return (r?.visible_to ?? []).map((e) => ({ type: e === "*" ? "anyone" : "user", role: "reader", emailAddress: e === "*" ? undefined : e }));
  }

  async createFolder(name: string, parentId: string | null): Promise<DriveFile> {
    const id = `fx-folder-${randomUUID()}`;
    await FixtureDriveClient.folder(this.db(), id, name, parentId, [this.identity]);
    return (await this.getFile(id))!;
  }

  // ------------------------------------------------------------------ simulation controls (demo / tests)
  static async folder(db: Db, folderId: string, name: string, parentId: string | null, visibleTo: string[], driveId: string | null = null) {
    await db`insert into demo_drive_state (file_id, parent_id, drive_id, name, mime_type, owner_email, visible_to, is_folder)
      values (${folderId}, ${parentId}, ${driveId}, ${name}, 'application/vnd.google-apps.folder', 'owner@demo.example', ${visibleTo}, true)
      on conflict (file_id) do update set name = excluded.name, visible_to = excluded.visible_to`;
    // Drive reports new folders in the changes feed too
    await db`insert into demo_drive_changes (file_id) values (${folderId})`;
  }
  /** A person puts a file in a folder (e.g. an editor uploading in the Drive app). */
  static async putFile(db: Db, f: { fileId: string; parentId: string; name: string; bytes: Buffer | null; mime?: string; owner: string; visibleTo: string[]; transcript?: Array<{ start_ms: number; end_ms: number; text: string }> }) {
    if (f.transcript) await putObject(`demo-drive/sidecars/${f.fileId}.transcript.json`, Buffer.from(JSON.stringify({ language: "tl", segments: f.transcript })), "application/json");
    const key = f.bytes ? `demo-drive/files/${f.fileId}-${createHash("sha1").update(f.bytes).digest("hex").slice(0, 8)}` : null;
    if (f.bytes && key) await putObject(key, f.bytes, f.mime ?? "video/mp4");
    await db`insert into demo_drive_state (file_id, parent_id, name, mime_type, storage_key, size_bytes, md5, owner_email, visible_to)
      values (${f.fileId}, ${f.parentId}, ${f.name}, ${f.mime ?? "video/mp4"}, ${key}, ${f.bytes?.length ?? null}, ${f.bytes ? createHash("md5").update(f.bytes).digest("hex") : null}, ${f.owner}, ${f.visibleTo})
      on conflict (file_id) do update set parent_id = excluded.parent_id, name = excluded.name, storage_key = excluded.storage_key, size_bytes = excluded.size_bytes, md5 = excluded.md5,
        visible_to = excluded.visible_to, trashed = false, updated_at = now()`;
    await db`insert into demo_drive_changes (file_id) values (${f.fileId})`;
  }
  static async patch(db: Db, fileId: string, patch: { name?: string; parentId?: string; trashed?: boolean; visibleTo?: string[] }) {
    if (patch.name !== undefined) await db`update demo_drive_state set name = ${patch.name}, updated_at = now() where file_id = ${fileId}`;
    if (patch.parentId !== undefined) await db`update demo_drive_state set parent_id = ${patch.parentId}, updated_at = now() where file_id = ${fileId}`;
    if (patch.trashed !== undefined) await db`update demo_drive_state set trashed = ${patch.trashed}, updated_at = now() where file_id = ${fileId}`;
    if (patch.visibleTo !== undefined) await db`update demo_drive_state set visible_to = ${patch.visibleTo}, updated_at = now() where file_id = ${fileId}`;
    await db`insert into demo_drive_changes (file_id, removed) values (${fileId}, ${patch.trashed === true})`;
  }
}

interface DemoRow {
  file_id: string;
  parent_id: string | null;
  drive_id: string | null;
  name: string;
  mime_type: string;
  storage_key: string | null;
  size_bytes: bigint | null;
  md5: string | null;
  owner_email: string;
  trashed: boolean;
  visible_to: string[];
  is_folder: boolean;
  updated_at: Date;
}
