import { mkdir, writeFile, stat, readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { localPath, verifyLocalSignature } from "@/media/storage";

/** Development stand-in for signed S3 URLs. Disabled whenever STORAGE_DRIVER=s3 or in production. */
function check(req: NextRequest, method: "GET" | "PUT"): string | NextResponse {
  if (env().STORAGE_DRIVER !== "local" || env().APP_ENV === "production") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const p = req.nextUrl.searchParams;
  const key = p.get("key") ?? "";
  if (!key.startsWith("brands/") || key.includes("..")) return NextResponse.json({ error: "Bad key" }, { status: 400 });
  if (!verifyLocalSignature(key, method, Number(p.get("expires")), p.get("sig") ?? "")) return NextResponse.json({ error: "Signature invalid or expired" }, { status: 403 });
  return key;
}

export async function PUT(req: NextRequest) {
  const key = check(req, "PUT");
  if (typeof key !== "string") return key;
  const buf = Buffer.from(await req.arrayBuffer());
  if (buf.length > env().MAX_VIDEO_BYTES) return NextResponse.json({ error: "Too large" }, { status: 413 });
  const p = localPath(key);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, buf);
  return new NextResponse(null, { status: 200 });
}

export async function GET(req: NextRequest) {
  const key = check(req, "GET");
  if (typeof key !== "string") return key;
  try {
    await stat(localPath(key));
  } catch {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const type = key.endsWith(".jpg") ? "image/jpeg" : key.endsWith(".mp4") ? "video/mp4" : "application/octet-stream";
  return new NextResponse(new Uint8Array(await readFile(localPath(key))), { headers: { "content-type": type, "cache-control": "private, max-age=300" } });
}
