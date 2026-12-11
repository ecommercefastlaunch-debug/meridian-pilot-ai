import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat, statfs, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { adapterForConnection } from "@/meta";
import { enqueue } from "@/jobs/queue";
import { audit } from "@/domain/audit";
import { accountContext } from "@/domain/guards";
import type { AdapterFactory } from "@/domain/executor";
import { brandKey, downloadToFile, putFile, putObject } from "@/media/storage";
import { driveClientFor } from "@/drive/inbox";
import { mergeIdenticalBytes } from "./sync";

const run = promisify(execFile);
const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

/** The worker's own folder for partial downloads, outside Google Drive so Drive never syncs half files. */
export function appDataDir(): string {
  const e = env();
  if (e.APP_DATA_DIR) return e.APP_DATA_DIR;
  if (process.platform === "darwin") return path.join(homedir(), "Library", "Application Support", "Ads Pilot", e.APP_ENV);
  return path.join(tmpdir(), `ads-pilot-${e.APP_ENV}`);
}

/** Free space where downloads are written, or null when the store has no fixed size (S3). */
export async function storageInfo(): Promise<{ store: "local" | "s3"; freeBytes: number | null; workFreeBytes: number | null }> {
  const e = env();
  const free = async (dir: string) => {
    try {
      await mkdir(dir, { recursive: true });
      const s = await statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  };
  return { store: e.STORAGE_DRIVER, freeBytes: e.STORAGE_DRIVER === "local" ? await free(e.STORAGE_LOCAL_DIR) : null, workFreeBytes: await free(appDataDir()) };
}

// ------------------------------------------------------------------------------- fetching media

/**
 * Meta serves media from its own CDN with signed URLs that carry no token. Only those hosts are
 * fetched, so a value stored from Meta can never make the worker call an arbitrary address.
 */
const ALLOWED_HOSTS = [/\.fbcdn\.net$/, /(^|\.)facebook\.com$/, /\.fbsbx\.com$/, /\.cdninstagram\.com$/];
export function allowedMediaUrl(url: string): boolean {
  if (url.startsWith("fixture://")) return env().APP_ENV === "demo";
  try {
    const u = new URL(url);
    return u.protocol === "https:" && ALLOWED_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

let fault: { failAfterBytes: number; times: number } | null = null;
/** Tests: make the next download(s) stop after N bytes, as a dropped connection or a restart would. */
export function setDownloadFaultForTests(f: { failAfterBytes: number; times?: number } | null) {
  fault = f ? { failAfterBytes: f.failAfterBytes, times: f.times ?? 1 } : null;
}

/** A solid-colour PNG, byte-for-byte the same for the same seed (fixtures only). */
export function fixturePng(seed: string, size = 64): Buffer {
  const h = createHash("sha256").update(seed).digest();
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: size }, () => Buffer.from([h[0], h[1], h[2]])))]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** A short MP4 that is the same bytes for the same seed (fixtures only). */
async function fixtureVideo(seed: string): Promise<Buffer> {
  const dir = path.join(tmpdir(), "ads-pilot-fixture-media");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${createHash("sha256").update(seed).digest("hex").slice(0, 16)}.mp4`);
  try {
    return await readFile(file);
  } catch {
    const color = createHash("sha256").update(seed).digest("hex").slice(0, 6);
    const tmp = `${file}.${process.pid}.tmp.mp4`;
    await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=0x${color}:s=320x568:d=2:r=10`, "-c:v", "mpeg4", "-q:v", "5", "-threads", "1",
      "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1", tmp]);
    const buf = await readFile(tmp);
    await writeFile(file, buf);
    await rm(tmp, { force: true });
    return buf;
  }
}

async function fixtureBytes(url: string): Promise<{ buf: Buffer; mime: string }> {
  const [, kind, seed] = url.match(/^fixture:\/\/(video|image|thumb)\/(.+)$/) ?? [];
  if (!kind) throw new Error("Unknown fixture media");
  return kind === "video" ? { buf: await fixtureVideo(seed), mime: "video/mp4" } : { buf: fixturePng(seed), mime: "image/png" };
}

/** Open a media URL from `start` bytes on. `ranged` says whether the server honoured the offset. */
export async function openMedia(url: string, start = 0): Promise<{ chunks: AsyncIterable<Uint8Array>; total: number | null; ranged: boolean; mime: string | null }> {
  if (!allowedMediaUrl(url)) throw new Error("Refused to download from an address that is not Meta's media CDN");
  if (url.startsWith("fixture://")) {
    const { buf, mime } = await fixtureBytes(url);
    const slice = buf.subarray(start);
    async function* gen() {
      for (let i = 0; i < slice.length; i += 4096) yield slice.subarray(i, i + 4096);
    }
    return { chunks: gen(), total: buf.length, ranged: true, mime };
  }
  const res = await fetch(url, { headers: start > 0 ? { Range: `bytes=${start}-` } : {}, redirect: "follow" });
  if (!res.ok || !res.body) throw Object.assign(new Error(`Meta's CDN answered ${res.status}`), { status: res.status });
  const ranged = res.status === 206;
  const len = Number(res.headers.get("content-length") ?? NaN);
  const total = Number.isFinite(len) ? (ranged ? start + len : len) : null;
  return { chunks: res.body as unknown as AsyncIterable<Uint8Array>, total, ranged, mime: res.headers.get("content-type") };
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const d of createReadStream(file)) h.update(d as Buffer);
  return h.digest("hex");
}

async function probeAny(file: string): Promise<{ width: number | null; height: number | null; durationMs: number | null; format: string | null }> {
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file], { maxBuffer: 10_000_000 });
    const j = JSON.parse(stdout) as { streams: Array<{ codec_type: string; width?: number; height?: number }>; format: { duration?: string; format_name?: string } };
    const v = j.streams.find((s) => s.codec_type === "video");
    const d = Number(j.format.duration ?? NaN);
    return { width: v?.width ?? null, height: v?.height ?? null, durationMs: Number.isFinite(d) && d > 0.05 ? Math.round(d * 1000) : null, format: j.format.format_name ?? null };
  } catch {
    return { width: null, height: null, durationMs: null, format: null };
  }
}

// ------------------------------------------------------------------------------- downloads

export type DownloadTarget = "cache" | "drive_archive";

/** Queue a download (or the Drive archive copy) of one library row. Returns why not, when it cannot. */
export async function requestDownload(tx: Db, brandId: string, assetId: string, target: DownloadTarget, userId: string | null): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const [a] = await tx<{ id: string; kind: string; availability: string; video_id: string | null; tenant_id: string }[]>`
    select a.id, a.kind, a.availability, a.video_id, b.tenant_id from library_assets a join brands b on b.id = a.brand_id
    where a.id = ${assetId} and a.brand_id = ${brandId} and a.merged_into is null`;
  if (!a) return { ok: false, reason: "Creative not found" };
  if (a.kind !== "video" && a.kind !== "image") return { ok: false, reason: "Only single videos and images can be downloaded. Open a multi-asset ad to see its cards." };
  if (a.availability === "unavailable") return { ok: false, reason: "Meta no longer serves this file; only its details are kept" };
  if (target === "drive_archive") {
    const [g] = await tx<{ id: string }[]>`select id from google_connections where tenant_id = ${a.tenant_id} and status = 'active' and kind = 'oauth_user' and root_folder_id is not null limit 1`;
    if (!g) return { ok: false, reason: "Sign in with Google under Connections first; the archive folder lives in your Drive" };
  }
  const [d] = await tx<{ id: string; status: string }[]>`insert into media_downloads (brand_id, asset_id, target, requested_by) values (${brandId}, ${assetId}, ${target}, ${userId})
    on conflict (asset_id, target) do update set status = case when media_downloads.status in ('failed','paused','unavailable') then 'queued' else media_downloads.status end,
      error = case when media_downloads.status in ('failed','paused','unavailable') then null else media_downloads.error end, updated_at = now()
    returning id, status`;
  if (d.status === "done") return { ok: true, id: d.id };
  await enqueue(tx, { kind: "media_download", lane: "media", brandId, tenantId: a.tenant_id, priority: 70, payload: { downloadId: d.id }, idempotencyKey: `media_download:${d.id}:${Date.now()}` });
  return { ok: true, id: d.id };
}

export async function pauseDownloads(tx: Db, brandId: string, ids: string[] | "all"): Promise<number> {
  const r = ids === "all"
    ? await tx`update media_downloads set status = 'paused', updated_at = now() where brand_id = ${brandId} and status in ('queued','downloading') returning id`
    : await tx`update media_downloads set status = 'paused', updated_at = now() where brand_id = ${brandId} and id = any(${ids}) and status in ('queued','downloading') returning id`;
  return r.length;
}

export async function resumeDownloads(tx: Db, brandId: string, ids: string[] | "all"): Promise<number> {
  const rows = ids === "all"
    ? await tx<{ id: string; asset_id: string; target: DownloadTarget; requested_by: string | null }[]>`select id, asset_id, target, requested_by from media_downloads where brand_id = ${brandId} and status = 'paused'`
    : await tx<{ id: string; asset_id: string; target: DownloadTarget; requested_by: string | null }[]>`select id, asset_id, target, requested_by from media_downloads where brand_id = ${brandId} and id = any(${ids}) and status in ('paused','failed')`;
  for (const r of rows) await requestDownload(tx, brandId, r.asset_id, r.target, r.requested_by);
  return rows.length;
}

const partPath = (id: string) => path.join(appDataDir(), "downloads", `${id}.part`);

/**
 * Download one file to the app's own data folder, resuming from the bytes already there, then
 * checksum, probe and store it. Pausing takes effect at the next chunk. A file Meta no longer serves is
 * marked unavailable and the row keeps its preview and details.
 */
export async function runDownload(downloadId: string, factory: AdapterFactory = defaultFactory): Promise<{ status: string; resumedFrom?: number; quality?: string; sha256?: string }> {
  const ctx = await withSystem(async (tx) => {
    const [d] = await tx<{ id: string; brand_id: string; asset_id: string; target: DownloadTarget; status: string }[]>`select id, brand_id, asset_id, target, status from media_downloads where id = ${downloadId}`;
    if (!d || d.status === "done" || d.status === "paused") return null;
    const [a] = await tx<{ id: string; kind: "video" | "image"; name: string; video_id: string | null; thumbnail_key: string | null; tenant_id: string }[]>`
      select a.id, a.kind, a.name, a.video_id, a.thumbnail_key, b.tenant_id from library_assets a join brands b on b.id = a.brand_id where a.id = ${d.asset_id}`;
    const keys = await tx<{ ad_account_meta_id: string; key_kind: "video" | "image"; meta_key: string }[]>`
      select ad_account_meta_id, key_kind, meta_key from library_asset_keys where asset_id = ${d.asset_id} and key_kind in ('video','image') order by ad_account_meta_id`;
    const [local] = a.video_id ? await tx<{ storage_key: string; mime: string; content_hash: string | null; width: number | null; height: number | null; duration_ms: number | null }[]>`
      select storage_key, mime, content_hash, width, height, duration_ms from videos where id = ${a.video_id} and status = 'ready'` : [];
    await tx`update media_downloads set status = 'downloading', attempts = attempts + 1, updated_at = now() where id = ${d.id}`;
    return { d, a, keys, local };
  });
  if (!ctx) return { status: "skipped" };
  const { d, a, keys, local } = ctx;
  const fail = async (status: "failed" | "unavailable", error: string) => {
    await withSystem(async (tx) => {
      await tx`update media_downloads set status = ${status}, error = ${error}, updated_at = now() where id = ${d.id}`;
      if (status === "unavailable") {
        await tx`update library_assets set availability = case when thumbnail_url is not null or thumbnail_key is not null then 'thumbnail_only' else 'unavailable' end,
            availability_detail = ${error}, updated_at = now() where id = ${a.id} and video_id is null`;
      }
    });
    return { status };
  };

  // We already hold the original (an upload or a Drive import): nothing to fetch for the cache.
  if (local && d.target === "cache") {
    await withSystem(async (tx) => {
      await tx`update media_downloads set status = 'done', quality = 'original', storage_key = ${local.storage_key}, mime = ${local.mime}, sha256 = ${local.content_hash},
          width = ${local.width}, height = ${local.height}, duration_ms = ${local.duration_ms}, error = null, updated_at = now() where id = ${d.id}`;
    });
    return { status: "done", quality: "original" };
  }

  const part = partPath(d.id);
  await mkdir(path.dirname(part), { recursive: true });
  let quality: "original" | "rendition" = "original";
  let mime = local?.mime ?? "application/octet-stream";
  let resumedFrom = 0;
  try {
    if (local) {
      await downloadToFile(local.storage_key, part);
    } else {
      const key = keys[0];
      if (!key) return await fail("unavailable", "No Meta media id is known for this creative");
      const acct = await withSystem((tx) => accountContext(tx, a.id ? d.brand_id : d.brand_id, key.ad_account_meta_id));
      if (!acct || acct.connectionStatus !== "active") return await fail("failed", "The Meta connection for this ad account is not active; reconnect Meta and try again");
      const adapter = await factory(acct.connectionId, "read");
      const src = await adapter.mediaSource(key.ad_account_meta_id, key.key_kind, key.meta_key);
      if (!src) return await fail("unavailable", "Meta no longer serves this file; only its preview and details are kept");
      quality = src.quality;
      mime = src.mime;
      resumedFrom = await stat(part).then((s) => s.size).catch(() => 0);
      let opened = await openMedia(src.url, resumedFrom);
      if (resumedFrom > 0 && !opened.ranged) {
        resumedFrom = 0;
        opened = await openMedia(src.url, 0);
      }
      if (opened.mime && !opened.mime.startsWith("application/")) mime = opened.mime.split(";")[0];
      await withSystem((tx) => tx`update media_downloads set bytes_total = ${opened.total}, bytes_done = ${resumedFrom}, updated_at = now() where id = ${d.id}`);
      const out = createWriteStream(part, { flags: resumedFrom > 0 ? "a" : "w" });
      let done = resumedFrom;
      let lastReport = done;
      try {
        for await (const chunk of opened.chunks) {
          if (fault && done - resumedFrom + chunk.length > fault.failAfterBytes && fault.times > 0) {
            const keep = Math.max(0, fault.failAfterBytes - (done - resumedFrom));
            if (keep) await new Promise<void>((res, rej) => out.write(Buffer.from(chunk).subarray(0, keep), (e) => (e ? rej(e) : res())));
            done += keep;
            fault.times -= 1;
            throw new Error("Connection dropped (test)");
          }
          await new Promise<void>((res, rej) => out.write(chunk, (e) => (e ? rej(e) : res())));
          done += chunk.length;
          if (done - lastReport >= 1_048_576) {
            lastReport = done;
            const [s] = await withSystem((tx) => tx<{ status: string }[]>`update media_downloads set bytes_done = ${done}, updated_at = now() where id = ${d.id} returning status`);
            if (s?.status === "paused") {
              out.end();
              return { status: "paused", resumedFrom };
            }
          }
        }
      } finally {
        await new Promise<void>((res) => out.end(() => res()));
        await withSystem((tx) => tx`update media_downloads set bytes_done = ${done}, updated_at = now() where id = ${d.id}`);
      }
    }

    const size = (await stat(part)).size;
    const sha = await sha256File(part);
    const meta = await probeAny(part);
    const ext = mime.includes("png") ? "png" : mime.startsWith("image/") ? "jpg" : mime.includes("quicktime") ? "mov" : "mp4";
    let storageKey: string | null = null;
    let driveFileId: string | null = null;
    if (d.target === "cache") {
      storageKey = brandKey(d.brand_id, "library", "media", `${a.id}.${ext}`);
      await putFile(storageKey, part, mime);
    } else {
      driveFileId = await archiveToDrive(d.brand_id, a.name, part, mime, size);
    }
    // a video without any preview gets a frame from its own bytes, labelled as generated
    let generatedThumb: string | null = null;
    if (a.kind === "video" && !a.thumbnail_key) {
      const frame = `${part}.jpg`;
      try {
        await run("ffmpeg", ["-v", "error", "-y", "-ss", "0.5", "-i", part, "-frames:v", "1", "-vf", "scale=480:-2", frame]);
        generatedThumb = brandKey(d.brand_id, "library", "thumbs", `${a.id}-frame.jpg`);
        await putFile(generatedThumb, frame, "image/jpeg");
      } catch {
        generatedThumb = null;
      } finally {
        await rm(frame, { force: true });
      }
    }
    await withSystem(async (tx) => {
      await tx`update media_downloads set status = 'done', quality = ${quality}, storage_key = ${storageKey}, drive_file_id = ${driveFileId}, bytes_total = ${size},
          bytes_done = ${size}, mime = ${mime}, width = ${meta.width}, height = ${meta.height}, duration_ms = ${meta.durationMs}, sha256 = ${sha}, error = null, updated_at = now()
        where id = ${d.id}`;
      await tx`update library_assets set content_sha256 = coalesce(content_sha256, ${sha}), width = coalesce(width, ${meta.width}), height = coalesce(height, ${meta.height}),
          duration_ms = coalesce(duration_ms, ${meta.durationMs}), availability = 'available', availability_detail = null,
          thumbnail_key = coalesce(thumbnail_key, ${generatedThumb}), thumbnail_kind = case when thumbnail_key is null and ${generatedThumb}::text is not null then 'generated' else thumbnail_kind end,
          updated_at = now()
        where id = ${a.id}`;
      await audit(tx, { brandId: d.brand_id, actor: "system:library", action: "library.downloaded", target: a.id, detail: { target: d.target, quality, bytes: size, resumed_from: resumedFrom } });
      await mergeIdenticalBytes(tx, d.brand_id);
    });
    await rm(part, { force: true });
    return { status: "done", resumedFrom, quality, sha256: sha };
  } catch (err) {
    // the partial file stays, so the retry continues from where this one stopped
    const message = (err as Error).message.slice(0, 300);
    await withSystem((tx) => tx`update media_downloads set status = case when status = 'paused' then 'paused' else 'queued' end, error = ${message}, updated_at = now() where id = ${d.id}`);
    log.warn("library download interrupted", { downloadId: d.id, error: message });
    throw err;
  }
}

/** Upload a finished download into "Ads Pilot/Archive" in the signed-in Drive. That folder is never watched. */
async function archiveToDrive(brandId: string, name: string, file: string, mime: string, size: number): Promise<string> {
  const conn = await withSystem(async (tx) => {
    const [g] = await tx<{ id: string; root_folder_id: string; archive_folder_id: string | null }[]>`
      select g.id, g.root_folder_id, g.archive_folder_id from google_connections g join brands b on b.tenant_id = g.tenant_id
      where b.id = ${brandId} and g.status = 'active' and g.kind = 'oauth_user' and g.root_folder_id is not null limit 1`;
    return g;
  });
  if (!conn) throw new Error("Sign in with Google under Connections first");
  const client = await withSystem((tx) => driveClientFor(tx, conn.id));
  let folder = conn.archive_folder_id;
  if (!folder) {
    folder = (await client.createFolder("Archive (downloads from Meta)", conn.root_folder_id, { adsPilotRole: "archive" })).id;
    await withSystem((tx) => tx`update google_connections set archive_folder_id = ${folder} where id = ${conn.id}`);
  }
  const session = await client.startResumableUpload(folder, name, mime, size);
  const CHUNK = 8 * 1024 * 1024;
  const fh = await readFile(file);
  let offset = 0;
  let id: string | undefined;
  while (offset < size) {
    const p = await client.uploadChunk(session, fh.subarray(offset, Math.min(size, offset + CHUNK)), offset, size);
    offset = p.received;
    id = p.fileId ?? id;
    if (p.complete) break;
  }
  if (!id) throw new Error("Drive did not confirm the archived file");
  return id;
}

// ------------------------------------------------------------------------------- thumbnails

/** Cache Meta's previews (their URLs expire) in storage, a batch at a time. */
export async function cacheThumbnails(brandId: string, limit = 30): Promise<{ cached: number; failed: number; more: boolean }> {
  const rows = await withSystem((tx) => tx<{ id: string; thumbnail_url: string }[]>`
    select id, thumbnail_url from library_assets
    where brand_id = ${brandId} and merged_into is null and thumbnail_url is not null
      and (thumbnail_key is null or (thumbnail_kind = 'cached' and thumbnail_fetched_at < now() - interval '30 days'))
      and coalesce((details->>'thumb_failures')::int, 0) < 3
    order by updated_at desc limit ${limit + 1}`);
  let cached = 0;
  let failed = 0;
  for (const r of rows.slice(0, limit)) {
    try {
      const m = await openMedia(r.thumbnail_url);
      const parts: Buffer[] = [];
      let size = 0;
      for await (const c of m.chunks) {
        parts.push(Buffer.from(c));
        size += c.length;
        if (size > 5_000_000) throw new Error("Preview larger than 5 MB");
      }
      const mime = m.mime?.split(";")[0] ?? "image/jpeg";
      const key = brandKey(brandId, "library", "thumbs", `${r.id}.${mime.includes("png") ? "png" : "jpg"}`);
      await putObject(key, Buffer.concat(parts), mime);
      await withSystem((tx) => tx`update library_assets set thumbnail_key = ${key}, thumbnail_kind = 'cached', thumbnail_fetched_at = now(), updated_at = now() where id = ${r.id}`);
      cached += 1;
    } catch (err) {
      failed += 1;
      await withSystem((tx) => tx`update library_assets set details = details || jsonb_build_object('thumb_failures', coalesce((details->>'thumb_failures')::int, 0) + 1, 'thumb_error', ${(err as Error).message.slice(0, 200)}::text) where id = ${r.id}`);
    }
  }
  return { cached, failed, more: rows.length > limit };
}
