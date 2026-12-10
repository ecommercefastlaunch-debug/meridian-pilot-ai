import { NextResponse } from "next/server";
import { withSystem } from "@/lib/db";
import { assertSameOrigin, requireRole } from "@/server/auth";
import { currentUser } from "@/server/session";
import { errorResponse } from "@/server/http";
import { uploadDashboardChunk } from "@/drive/inbox";

export const dynamic = "force-dynamic";
const MAX_CHUNK = 4 * 1024 * 1024;

/** Send one chunk (offset in the X-Upload-Offset header). Answers with the bytes Google has confirmed, so the browser can resume after a failure. */
export async function PUT(req: Request, { params }: { params: Promise<{ brandId: string; uploadId: string }> }) {
  try {
    const { brandId, uploadId } = await params;
    assertSameOrigin(req);
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in" }, { status: 401 });
    requireRole(user, brandId, ["owner", "operator"]);
    const offset = Number(req.headers.get("x-upload-offset"));
    if (!Number.isSafeInteger(offset) || offset < 0) return NextResponse.json({ error: "Missing offset" }, { status: 400 });
    const chunk = Buffer.from(await req.arrayBuffer());
    if (chunk.length === 0 || chunk.length > MAX_CHUNK) return NextResponse.json({ error: "Chunk must be 1 byte to 4 MiB" }, { status: 413 });
    const r = await withSystem((tx) => uploadDashboardChunk(tx, { uploadId, brandId, userId: user.id, offset, chunk }));
    return NextResponse.json(r);
  } catch (e) {
    return errorResponse(e, "drive upload chunk");
  }
}
