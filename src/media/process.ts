import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Db } from "@/lib/db";
import { env } from "@/lib/env";
import { audit } from "@/domain/audit";
import { brandKey, downloadToFile, getObjectBuffer, headObject, putObject } from "./storage";
import { transcribe, type Transcript } from "./transcribe";

const run = promisify(execFile);

export const ALLOWED_MIME = ["video/mp4", "video/quicktime", "video/x-m4v"];
/** Static ad images Meta accepts as an ad image. */
export const ALLOWED_IMAGE_MIME = ["image/jpeg", "image/png", "image/webp"];
export const MIN_IMAGE_SIDE_PX = 600;
/** Where candidate cover frames are taken, as fractions of the video's length. */
export const COVER_FRACTIONS = [0.04, 0.2, 0.36, 0.52, 0.68, 0.84];
export const MAX_DURATION_MS = 241 * 60_000; // Meta feed video limit
export const MIN_SIDE_PX = 120;

export class VideoValidationError extends Error {}

interface Probe {
  durationMs: number;
  width: number;
  height: number;
  codec: string;
  hasAudio: boolean;
}

export async function probe(file: string): Promise<Probe> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file], { maxBuffer: 10_000_000 });
  const j = JSON.parse(stdout) as { streams: Array<{ codec_type: string; codec_name: string; width?: number; height?: number }>; format: { duration?: string } };
  const v = j.streams.find((s) => s.codec_type === "video");
  if (!v || !v.width || !v.height) throw new VideoValidationError("File has no readable video stream");
  return { durationMs: Math.round(Number(j.format.duration ?? 0) * 1000), width: v.width, height: v.height, codec: v.codec_name, hasAudio: j.streams.some((s) => s.codec_type === "audio") };
}

/** Six candidate covers spread across the video; the person picks one in the launch review. */
async function coverFrames(file: string, dir: string, brandId: string, videoId: string, durationMs: number): Promise<Array<{ t_ms: number; key: string }>> {
  const covers: Array<{ t_ms: number; key: string }> = [];
  for (const f of COVER_FRACTIONS) {
    const t = Math.max(0, Math.round((durationMs / 1000) * f * 10) / 10);
    const buf = await frameAt(file, t, path.join(dir, `c${t}.jpg`), 1080);
    const key = brandKey(brandId, "covers", `${videoId}/${Math.round(t * 1000)}.jpg`);
    await putObject(key, buf, "image/jpeg");
    covers.push({ t_ms: Math.round(t * 1000), key });
  }
  return covers;
}

/** Videos processed before cover frames existed get them on first use in a launch. Idempotent. */
export async function ensureCoverFrames(db: Db, videoId: string): Promise<Array<{ t_ms: number; key: string }>> {
  const [v] = await db<{ brand_id: string; storage_key: string; status: string; media_kind: string; duration_ms: number | null; cover_candidates: Array<{ t_ms: number; key: string }> }[]>`
    select brand_id, storage_key, status, media_kind, duration_ms, cover_candidates from videos where id = ${videoId}`;
  if (!v || v.status !== "ready" || v.media_kind !== "video" || v.cover_candidates.length) return v?.cover_candidates ?? [];
  const dir = await mkdtemp(path.join(tmpdir(), "mab-covers-"));
  try {
    const file = path.join(dir, "source");
    await downloadToFile(v.storage_key, file);
    const covers = await coverFrames(file, dir, v.brand_id, videoId, v.duration_ms ?? (await probe(file)).durationMs);
    await db`update videos set cover_candidates = ${db.json(covers as never)} where id = ${videoId} and cover_candidates = '[]'::jsonb`;
    return covers;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Width and height of an image held in memory (cover uploads), read with ffprobe from a private temp file. */
export async function probeImage(bytes: Buffer): Promise<{ width: number; height: number }> {
  const dir = await mkdtemp(path.join(tmpdir(), "mab-cover-"));
  const file = path.join(dir, "cover");
  try {
    await writeFile(file, bytes, { mode: 0o600 });
    return await probe(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

async function frameAt(file: string, seconds: number, out: string, width = 480): Promise<Buffer> {
  await run("ffmpeg", ["-v", "error", "-y", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-vf", `scale=${width}:-2`, out]);
  return readFile(out);
}

/** Frame sample times (seconds): dense in the 0-3 s hook window, then spread across the video. */
export function frameTimes(durationMs: number): number[] {
  const d = durationMs / 1000;
  const hook = [0, 0.5, 1, 1.5, 2, 3].filter((t) => t < d);
  const rest = [0.25, 0.5, 0.75, 0.95].map((f) => Math.round(d * f * 10) / 10).filter((t) => t > 3.5 && t < d);
  return [...hook, ...rest];
}

export interface Cues {
  scene_cuts_ms: number[];
  silences: Array<{ start_ms: number; end_ms: number }>;
  has_audio: boolean;
  analysed_ms: number;
}

/** Scene cuts and silences in the first 90 s, from ffmpeg filters. Deterministic, no model. */
export async function extractCues(file: string, durationMs: number, hasAudio: boolean): Promise<Cues> {
  const limit = String(Math.min(90, Math.ceil(durationMs / 1000)));
  const cuts: number[] = [];
  const silences: Cues["silences"] = [];
  const scene = await run("ffmpeg", ["-v", "info", "-t", limit, "-i", file, "-vf", "select='gt(scene,0.3)',showinfo", "-an", "-f", "null", "-"], { maxBuffer: 20_000_000 }).catch((e) => ({ stderr: String(e.stderr ?? "") }));
  for (const m of String(scene.stderr).matchAll(/pts_time:([0-9.]+)/g)) cuts.push(Math.round(Number(m[1]) * 1000));
  if (hasAudio) {
    const sil = await run("ffmpeg", ["-v", "info", "-t", limit, "-i", file, "-af", "silencedetect=n=-35dB:d=0.4", "-vn", "-f", "null", "-"], { maxBuffer: 20_000_000 }).catch((e) => ({ stderr: String(e.stderr ?? "") }));
    let start: number | null = null;
    for (const line of String(sil.stderr).split("\n")) {
      const a = line.match(/silence_start: ([0-9.]+)/);
      const b = line.match(/silence_end: ([0-9.]+)/);
      if (a) start = Math.round(Number(a[1]) * 1000);
      if (b && start !== null) {
        silences.push({ start_ms: start, end_ms: Math.round(Number(b[1]) * 1000) });
        start = null;
      }
    }
  }
  return { scene_cuts_ms: cuts.slice(0, 60), silences: silences.slice(0, 60), has_audio: hasAudio, analysed_ms: Number(limit) * 1000 };
}

/** Keyword tags; clearly a heuristic. A person or the creative analyst can override them. */
export function heuristicTags(text: string): Record<string, string> {
  const t = text.toLowerCase();
  const pick = (pairs: Array<[RegExp, string]>, d: string) => pairs.find(([re]) => re.test(t))?.[1] ?? d;
  return {
    source: "heuristic",
    angle: pick([[/\b(mistake|mali|wrong|stop)\b/, "mistake"], [/\b(how to|paano|step)\b/, "how-to"], [/\b(story|kwento|noon|dati)\b/, "story"], [/\b(secret|sikreto)\b/, "secret"]], "direct"),
    proof: pick([[/\b(student|client|result|resulta)\b/, "mentions results (needs evidence)"], [/\b(years|taon|experience)\b/, "experience"]], "none"),
    objection: pick([[/\b(walang pera|no money|expensive|mahal)\b/, "price"], [/\b(no time|busy|walang oras)\b/, "time"], [/\b(beginner|baguhan|no experience)\b/, "experience"]], "none"),
    cta: pick([[/\b(register|mag-register|sign up)\b/, "register"], [/\b(enroll|mag-enroll)\b/, "enroll"], [/\b(buy|bili|order)\b/, "buy"], [/\b(comment|message)\b/, "message"]], "none"),
  };
}

/**
 * Validate, fingerprint, deduplicate, probe, thumbnail, transcribe and describe the opening.
 * Every failure is persisted with a plain reason; nothing is silently skipped.
 */
export async function processVideo(db: Db, videoId: string): Promise<{ status: string; reason?: string }> {
  const [v] = await db<{ id: string; brand_id: string; storage_key: string; mime: string; declared_size_bytes: bigint; status: string; original_filename: string }[]>`
    select id, brand_id, storage_key, mime, declared_size_bytes, status, original_filename from videos where id = ${videoId}`;
  if (!v) throw new Error("Video not found");
  if (v.status === "ready" || v.status === "duplicate") return { status: v.status };
  const fail = async (reason: string) => {
    await db`update videos set status = 'failed', failure_reason = ${reason}, processed_at = now() where id = ${videoId}`;
    await audit(db, { brandId: v.brand_id, actor: "system:media", action: "video.failed", target: videoId, detail: { reason } });
    return { status: "failed", reason };
  };
  const isImage = ALLOWED_IMAGE_MIME.includes(v.mime);
  if (!ALLOWED_MIME.includes(v.mime) && !isImage) return fail(`Unsupported type ${v.mime}. Use MP4 or MOV video, or a JPG, PNG or WebP image.`);
  const head = await headObject(v.storage_key);
  if (!head) return fail("Upload not found in storage. Upload the file again.");
  if (head.size > env().MAX_VIDEO_BYTES) return fail(`File is ${(head.size / 1e9).toFixed(1)} GB; the limit is ${(env().MAX_VIDEO_BYTES / 1e9).toFixed(1)} GB.`);
  await db`update videos set status = 'processing', size_bytes = ${head.size} where id = ${videoId}`;

  const dir = await mkdtemp(path.join(tmpdir(), "mab-video-"));
  try {
    const file = path.join(dir, "source");
    await downloadToFile(v.storage_key, file);
    const hash = await sha256File(file);
    const [dupe] = await db<{ id: string }[]>`select id from videos where brand_id = ${v.brand_id} and content_hash = ${hash} and id <> ${videoId} and status <> 'duplicate' limit 1`;
    if (dupe) {
      await db`update videos set status = 'duplicate', duplicate_of = ${dupe.id}, content_hash = ${hash}, processed_at = now() where id = ${videoId}`;
      await audit(db, { brandId: v.brand_id, actor: "system:media", action: "video.duplicate", target: videoId, detail: { duplicate_of: dupe.id } });
      return { status: "duplicate" };
    }

    if (isImage) return await finishImage(db, v.brand_id, videoId, file, dir, hash, fail);

    let p: Probe;
    try {
      p = await probe(file);
    } catch (err) {
      return fail(err instanceof VideoValidationError ? err.message : "Could not read the video file (corrupt or unsupported codec).");
    }
    if (p.durationMs < 1000) return fail("Video is shorter than 1 second.");
    if (p.durationMs > MAX_DURATION_MS) return fail("Video is longer than Meta's 241-minute limit.");
    if (Math.min(p.width, p.height) < MIN_SIDE_PX) return fail(`Resolution ${p.width}x${p.height} is too small.`);

    const thumb = await frameAt(file, Math.min(1, p.durationMs / 2000), path.join(dir, "thumb.jpg"));
    const thumbKey = brandKey(v.brand_id, "thumbs", `${videoId}.jpg`);
    await putObject(thumbKey, thumb, "image/jpeg");
    // sampled frames go to storage; the Creative Analyst sees these images, never the MP4 itself
    const frameKeys: Array<{ t_ms: number; key: string }> = [];
    for (const t of frameTimes(p.durationMs)) {
      const buf = await frameAt(file, t, path.join(dir, `f${t}.jpg`), 768);
      const key = brandKey(v.brand_id, "frames", `${videoId}/${Math.round(t * 1000)}.jpg`);
      await putObject(key, buf, "image/jpeg");
      frameKeys.push({ t_ms: Math.round(t * 1000), key });
    }
    const covers = await coverFrames(file, dir, v.brand_id, videoId, p.durationMs);
    const cues = await extractCues(file, p.durationMs, p.hasAudio);

    let transcript: Transcript | null = null;
    let transcriptNote: string | null = null;
    try {
      transcript = p.hasAudio ? await transcribe(file, v.storage_key) : null;
      if (!p.hasAudio) transcriptNote = "No audio track";
    } catch (err) {
      transcriptNote = `Transcription failed: ${(err as Error).message}`;
    }
    const text = (transcript?.segments ?? []).map((s) => s.text).join(" ");
    const opening = transcript?.segments.find((s) => s.start_ms < 3000)?.text ?? transcript?.segments[0]?.text ?? null;
    const orientation = p.height > p.width ? "vertical" : p.height === p.width ? "square" : "horizontal";

    await db`update videos set status = 'ready', content_hash = ${hash}, duration_ms = ${p.durationMs}, width = ${p.width}, height = ${p.height},
        thumbnail_key = ${thumbKey}, transcript = ${transcript ? db.json(transcript as never) : null}, opening_line = ${opening},
        first3s_description = coalesce(first3s_description, ${`${orientation} ${p.width}x${p.height}; opening line: ${opening ?? "none"}`}),
        frame_keys = ${db.json(frameKeys as never)}, cover_candidates = ${db.json(covers as never)}, cues = ${db.json(cues as never)},
        tags = ${db.json({ ...heuristicTags(text), orientation, ...(transcriptNote ? { transcript_note: transcriptNote } : {}) } as never)},
        failure_reason = null, processed_at = now()
      where id = ${videoId}`;
    await audit(db, { brandId: v.brand_id, actor: "system:media", action: "video.processed", target: videoId, detail: { duration_ms: p.durationMs, width: p.width, height: p.height, transcript: !!transcript } });
    return { status: "ready" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Images: read dimensions, make a preview, and the image is its own cover. */
async function finishImage(db: Db, brandId: string, id: string, file: string, dir: string, hash: string, fail: (r: string) => Promise<{ status: string; reason?: string }>) {
  let p: Probe;
  try {
    p = await probe(file);
  } catch {
    return fail("Could not read the image (corrupt or unsupported format).");
  }
  if (Math.min(p.width, p.height) < MIN_IMAGE_SIDE_PX) return fail(`Image is ${p.width}x${p.height}; Meta needs at least ${MIN_IMAGE_SIDE_PX} px on the short side for a feed image ad.`);
  const thumb = await frameAt(file, 0, path.join(dir, "thumb.jpg"), 480);
  const thumbKey = brandKey(brandId, "thumbs", `${id}.jpg`);
  await putObject(thumbKey, thumb, "image/jpeg");
  const orientation = p.height > p.width ? "vertical" : p.height === p.width ? "square" : "horizontal";
  await db`update videos set status = 'ready', media_kind = 'image', content_hash = ${hash}, duration_ms = null, width = ${p.width}, height = ${p.height}, thumbnail_key = ${thumbKey},
      first3s_description = coalesce(first3s_description, ${`${orientation} image ${p.width}x${p.height}`}), tags = ${db.json({ orientation, media: "image" } as never)},
      failure_reason = null, processed_at = now()
    where id = ${id}`;
  await audit(db, { brandId, actor: "system:media", action: "video.processed", target: id, detail: { image: true, width: p.width, height: p.height } });
  return { status: "ready" };
}

export { getObjectBuffer };
