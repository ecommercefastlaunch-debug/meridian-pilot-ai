import { createSign } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { UserError } from "@/lib/errors";

/**
 * Google Drive access (Drive API v3 over HTTPS). Two identities are supported:
 *   - service_account: a Google Cloud service account the folder is shared with (recommended);
 *   - oauth_user: a Google account that granted offline access through the consent screen.
 * Scopes: drive.readonly to read the inbox folder, drive.file to create files uploaded from the
 * dashboard. Files are never made public and Drive links are never passed to Meta: the worker
 * downloads the bytes into our own storage first.
 */

export const DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive.readonly", "https://www.googleapis.com/auth/drive.file"];
export const FILE_FIELDS = "id,name,mimeType,size,md5Checksum,parents,trashed,driveId,createdTime,modifiedTime,owners(emailAddress),lastModifyingUser(emailAddress),capabilities(canDownload),appProperties,shortcutDetails(targetId,targetMimeType)";

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
  parents?: string[];
  trashed?: boolean;
  driveId?: string;
  createdTime?: string;
  modifiedTime?: string;
  owners?: Array<{ emailAddress?: string }>;
  lastModifyingUser?: { emailAddress?: string };
  capabilities?: { canDownload?: boolean };
  /** Set by Ads Pilot on folders it creates (e.g. adsPilotRole=archive). */
  appProperties?: Record<string, string>;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
}

export interface DriveChange {
  fileId: string;
  removed: boolean;
  file?: DriveFile;
  time?: string;
}

export interface ChangePage {
  changes: DriveChange[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

export interface UploadProgress {
  complete: boolean;
  received: number;
  fileId?: string;
}

export class DriveError extends UserError {
  constructor(message: string, readonly status = 0, readonly retryable = false) {
    super(message);
    this.name = "DriveError";
  }
}

export interface DriveClient {
  readonly identity: string;
  getFile(fileId: string): Promise<DriveFile | null>;
  listFolder(folderId: string, driveId: string | null, pageToken?: string): Promise<{ files: DriveFile[]; nextPageToken?: string }>;
  startPageToken(driveId: string | null): Promise<string>;
  listChanges(pageToken: string, driveId: string | null): Promise<ChangePage>;
  watchChanges(pageToken: string, driveId: string | null, channel: { id: string; token: string; address: string; expiresAt: Date }): Promise<{ resourceId: string; expiresAt: Date }>;
  stopChannel(channelId: string, resourceId: string): Promise<void>;
  download(fileId: string, dest: string): Promise<void>;
  startResumableUpload(folderId: string, name: string, mime: string, size: number): Promise<string>;
  uploadChunk(sessionUri: string, chunk: Buffer, offset: number, total: number): Promise<UploadProgress>;
  uploadStatus(sessionUri: string, total: number): Promise<UploadProgress>;
  listPermissions(fileId: string): Promise<Array<{ type: string; role: string; emailAddress?: string; domain?: string }>>;
  /** Create a private folder (inherits the parent's sharing; never shared publicly). */
  createFolder(name: string, parentId: string | null, appProperties?: Record<string, string>): Promise<DriveFile>;
}

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";

type TokenSource = () => Promise<string>;

export function serviceAccountTokens(keyJson: string): { email: string; token: TokenSource } {
  const key = JSON.parse(keyJson) as { client_email: string; private_key: string; token_uri?: string };
  if (!key.client_email || !key.private_key) throw new DriveError("Service account key JSON is missing client_email or private_key");
  let cached: { token: string; exp: number } | null = null;
  return {
    email: key.client_email,
    token: async () => {
      if (cached && cached.exp > Date.now() + 60_000) return cached.token;
      const now = Math.floor(Date.now() / 1000);
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: key.client_email, scope: DRIVE_SCOPES.join(" "), aud: key.token_uri ?? "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
      const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url");
      const res = await fetch(key.token_uri ?? "https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
      });
      if (!res.ok) throw new DriveError(`Google refused the service account sign-in (${res.status})`, res.status);
      const j = (await res.json()) as { access_token: string; expires_in: number };
      cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
      return j.access_token;
    },
  };
}

export function refreshTokenTokens(refreshToken: string, clientId: string, clientSecret: string): TokenSource {
  let cached: { token: string; exp: number } | null = null;
  return async () => {
    if (cached && cached.exp > Date.now() + 60_000) return cached.token;
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret }),
    });
    if (!res.ok) {
      const reason = String(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "");
      throw new DriveError(`Google refused the stored sign-in (${res.status}${reason ? ` ${reason}` : ""}); reconnect Google Drive`, res.status);
    }
    const j = (await res.json()) as { access_token: string; expires_in: number };
    cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  };
}

export class RestDriveClient implements DriveClient {
  constructor(readonly identity: string, private token: TokenSource) {}

  private async req(url: string, init: RequestInit = {}, okStatuses = [200]): Promise<Response> {
    let attempt = 0;
    for (;;) {
      const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${await this.token()}`, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(60_000) });
      if (okStatuses.includes(res.status)) return res;
      // quota and transient errors: exponential backoff, a few attempts, then a retryable error for the queue
      const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(await res.clone().text()));
      if (retryable && attempt < 3) {
        await new Promise((r) => setTimeout(r, 2 ** attempt * 1000 + Math.random() * 500));
        attempt++;
        continue;
      }
      const body = await res.text().catch(() => "");
      const reason = /"reason":\s*"([^"]+)"/.exec(body)?.[1] ?? "";
      throw new DriveError(`Google Drive ${res.status}${reason ? ` ${reason}` : ""}`, res.status, retryable);
    }
  }

  async getFile(fileId: string): Promise<DriveFile | null> {
    try {
      const r = await this.req(`${API}/files/${encodeURIComponent(fileId)}?fields=${FILE_FIELDS}&supportsAllDrives=true`);
      return (await r.json()) as DriveFile;
    } catch (e) {
      if (e instanceof DriveError && (e.status === 404 || e.status === 403)) return null;
      throw e;
    }
  }

  async listFolder(folderId: string, driveId: string | null, pageToken?: string) {
    const q = new URLSearchParams({ q: `'${folderId.replace(/'/g, "")}' in parents and trashed = false`, fields: `nextPageToken,files(${FILE_FIELDS})`, pageSize: "200", supportsAllDrives: "true", includeItemsFromAllDrives: "true" });
    if (driveId) {
      q.set("corpora", "drive");
      q.set("driveId", driveId);
    }
    if (pageToken) q.set("pageToken", pageToken);
    const r = await this.req(`${API}/files?${q}`);
    return (await r.json()) as { files: DriveFile[]; nextPageToken?: string };
  }

  async startPageToken(driveId: string | null): Promise<string> {
    const q = new URLSearchParams({ supportsAllDrives: "true" });
    if (driveId) q.set("driveId", driveId);
    const r = await this.req(`${API}/changes/startPageToken?${q}`);
    return ((await r.json()) as { startPageToken: string }).startPageToken;
  }

  async listChanges(pageToken: string, driveId: string | null): Promise<ChangePage> {
    const q = new URLSearchParams({ pageToken, pageSize: "200", includeRemoved: "true", supportsAllDrives: "true", includeItemsFromAllDrives: "true", fields: `nextPageToken,newStartPageToken,changes(fileId,removed,time,file(${FILE_FIELDS}))` });
    if (driveId) q.set("driveId", driveId);
    const r = await this.req(`${API}/changes?${q}`);
    return (await r.json()) as ChangePage;
  }

  async watchChanges(pageToken: string, driveId: string | null, ch: { id: string; token: string; address: string; expiresAt: Date }) {
    const q = new URLSearchParams({ pageToken, supportsAllDrives: "true", includeItemsFromAllDrives: "true" });
    if (driveId) q.set("driveId", driveId);
    const r = await this.req(`${API}/changes/watch?${q}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: ch.id, type: "web_hook", address: ch.address, token: ch.token, expiration: String(ch.expiresAt.getTime()) }) });
    const j = (await r.json()) as { resourceId: string; expiration?: string };
    return { resourceId: j.resourceId, expiresAt: j.expiration ? new Date(Number(j.expiration)) : ch.expiresAt };
  }

  async stopChannel(channelId: string, resourceId: string) {
    await this.req(`${API}/channels/stop`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: channelId, resourceId }) }, [200, 204, 404]);
  }

  async download(fileId: string, dest: string) {
    const r = await this.req(`${API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
    if (!r.body) throw new DriveError("Empty download");
    await pipeline(Readable.fromWeb(r.body as unknown as WebReadableStream), createWriteStream(dest));
  }

  async startResumableUpload(folderId: string, name: string, mime: string, size: number): Promise<string> {
    const r = await this.req(`${UPLOAD}?uploadType=resumable&supportsAllDrives=true&fields=id`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mime, "X-Upload-Content-Length": String(size) },
      body: JSON.stringify({ name, parents: [folderId] }),
    });
    const loc = r.headers.get("location");
    if (!loc) throw new DriveError("Google did not return an upload session");
    return loc;
  }

  private progress(res: Response, total: number): Promise<UploadProgress> | UploadProgress {
    if (res.status === 200 || res.status === 201) return res.json().then((j: { id: string }) => ({ complete: true, received: total, fileId: j.id }));
    const range = res.headers.get("range"); // "bytes=0-524287"
    const received = range ? Number(range.split("-")[1]) + 1 : 0;
    return { complete: false, received };
  }

  async uploadChunk(sessionUri: string, chunk: Buffer, offset: number, total: number): Promise<UploadProgress> {
    if (!sessionUri.startsWith("https://www.googleapis.com/upload/")) throw new DriveError("Unexpected upload session address");
    const end = offset + chunk.length - 1;
    const res = await fetch(sessionUri, { method: "PUT", headers: { "Content-Length": String(chunk.length), "Content-Range": `bytes ${offset}-${end}/${total}` }, body: new Uint8Array(chunk), signal: AbortSignal.timeout(120_000) });
    if (res.status === 308 || res.status === 200 || res.status === 201) return this.progress(res, total);
    if (res.status === 404 || res.status === 410) throw new DriveError("The upload session expired; start the upload again", res.status);
    throw new DriveError(`Upload chunk failed (${res.status})`, res.status, res.status >= 500 || res.status === 429);
  }

  async uploadStatus(sessionUri: string, total: number): Promise<UploadProgress> {
    if (!sessionUri.startsWith("https://www.googleapis.com/upload/")) throw new DriveError("Unexpected upload session address");
    const res = await fetch(sessionUri, { method: "PUT", headers: { "Content-Length": "0", "Content-Range": `bytes */${total}` }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 308 || res.status === 200 || res.status === 201) return this.progress(res, total);
    throw new DriveError(`Could not read upload progress (${res.status})`, res.status);
  }

  async createFolder(name: string, parentId: string | null, appProperties?: Record<string, string>): Promise<DriveFile> {
    const r = await this.req(`${API}/files?supportsAllDrives=true&fields=${FILE_FIELDS}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", ...(parentId ? { parents: [parentId] } : {}), ...(appProperties ? { appProperties } : {}) }),
    });
    return (await r.json()) as DriveFile;
  }

  async listPermissions(fileId: string) {
    const r = await this.req(`${API}/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true&fields=permissions(type,role,emailAddress,domain)`);
    return ((await r.json()) as { permissions: Array<{ type: string; role: string; emailAddress?: string; domain?: string }> }).permissions;
  }
}

export const SUPPORTED_VIDEO = ["video/mp4", "video/quicktime", "video/x-m4v"];
export const CHUNK_BYTES = 4 * 1024 * 1024; // multiple of 256 KiB, below typical request body limits
