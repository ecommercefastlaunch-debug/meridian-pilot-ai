import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createHmac } from "node:crypto";
import { env } from "@/lib/env";

/**
 * Private object storage. Browsers upload video directly to storage with a short-lived signed PUT
 * URL (Vercel functions have a ~4.5 MB request body limit, so video bytes never pass through them).
 * Keys are always brand-prefixed: brands/<brandId>/... so storage access is brand-isolated.
 * Signed URLs are never logged (see lib/log.ts redaction).
 */

export function brandKey(brandId: string, ...parts: string[]): string {
  const safe = parts.map((p) => p.replace(/[^A-Za-z0-9._-]/g, "_"));
  return ["brands", brandId, ...safe].join("/");
}

export function assertBrandKey(brandId: string, key: string) {
  if (!key.startsWith(`brands/${brandId}/`) || key.includes("..")) throw new Error("Storage key does not belong to this brand");
}

let s3: S3Client | null = null;
function client(): S3Client {
  if (!s3) {
    const e = env();
    s3 = new S3Client({
      region: e.S3_REGION,
      endpoint: e.S3_ENDPOINT,
      forcePathStyle: !!e.S3_ENDPOINT,
      credentials: e.S3_ACCESS_KEY_ID && e.S3_SECRET_ACCESS_KEY ? { accessKeyId: e.S3_ACCESS_KEY_ID, secretAccessKey: e.S3_SECRET_ACCESS_KEY } : undefined,
    });
  }
  return s3;
}

function localPath(key: string): string {
  return path.resolve(env().STORAGE_LOCAL_DIR, key);
}

function localSig(key: string, method: string, expires: number): string {
  return createHmac("sha256", env().SESSION_SECRET ?? "dev-session-secret").update(`${method}:${key}:${expires}`).digest("hex");
}

export function verifyLocalSignature(key: string, method: string, expires: number, sig: string): boolean {
  if (Date.now() / 1000 > expires) return false;
  return localSig(key, method, expires) === sig;
}

export async function signedUploadUrl(key: string, contentType: string, ttlSeconds = 900): Promise<string> {
  if (env().STORAGE_DRIVER === "s3") {
    return getSignedUrl(client(), new PutObjectCommand({ Bucket: env().S3_BUCKET, Key: key, ContentType: contentType }), { expiresIn: ttlSeconds });
  }
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `/api/storage/local?key=${encodeURIComponent(key)}&expires=${expires}&sig=${localSig(key, "PUT", expires)}`;
}

export async function signedReadUrl(key: string, ttlSeconds = 3600): Promise<string> {
  if (env().STORAGE_DRIVER === "s3") {
    return getSignedUrl(client(), new GetObjectCommand({ Bucket: env().S3_BUCKET, Key: key }), { expiresIn: ttlSeconds });
  }
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `/api/storage/local?key=${encodeURIComponent(key)}&expires=${expires}&sig=${localSig(key, "GET", expires)}`;
}

export async function putObject(key: string, body: Buffer, contentType: string): Promise<void> {
  if (env().STORAGE_DRIVER === "s3") {
    await client().send(new PutObjectCommand({ Bucket: env().S3_BUCKET, Key: key, Body: body, ContentType: contentType }));
    return;
  }
  const p = localPath(key);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, body);
}

/** Stream a local file (worker temp file) into storage without buffering it in memory. */
export async function putFile(key: string, file: string, contentType: string): Promise<void> {
  if (env().STORAGE_DRIVER === "s3") {
    const { size } = await stat(file);
    await client().send(new PutObjectCommand({ Bucket: env().S3_BUCKET, Key: key, Body: createReadStream(file), ContentLength: size, ContentType: contentType }));
    return;
  }
  const p = localPath(key);
  await mkdir(path.dirname(p), { recursive: true });
  const { copyFile } = await import("node:fs/promises");
  await copyFile(file, p);
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  if (env().STORAGE_DRIVER === "s3") {
    const res = await client().send(new GetObjectCommand({ Bucket: env().S3_BUCKET, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }
  return readFile(localPath(key));
}

/** Download to a local temp file for ffmpeg (worker only). */
export async function downloadToFile(key: string, dest: string): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true });
  if (env().STORAGE_DRIVER === "s3") {
    // stream to disk: videos can be gigabytes, never buffer them in memory
    const { createWriteStream } = await import("node:fs");
    const { pipeline } = await import("node:stream/promises");
    const res = await client().send(new GetObjectCommand({ Bucket: env().S3_BUCKET, Key: key }));
    await pipeline(res.Body as NodeJS.ReadableStream, createWriteStream(dest));
    return;
  }
  const { copyFile } = await import("node:fs/promises");
  await copyFile(localPath(key), dest);
}

export async function headObject(key: string): Promise<{ size: number } | null> {
  try {
    if (env().STORAGE_DRIVER === "s3") {
      const h = await client().send(new HeadObjectCommand({ Bucket: env().S3_BUCKET, Key: key }));
      return { size: Number(h.ContentLength ?? 0) };
    }
    const s = await stat(localPath(key));
    return { size: s.size };
  } catch {
    return null;
  }
}

export async function deleteObject(key: string): Promise<void> {
  if (env().STORAGE_DRIVER === "s3") {
    await client().send(new DeleteObjectCommand({ Bucket: env().S3_BUCKET, Key: key }));
    return;
  }
  const { rm } = await import("node:fs/promises");
  await rm(localPath(key), { force: true });
}

export function localReadStream(key: string) {
  return createReadStream(localPath(key));
}
export { localPath };
