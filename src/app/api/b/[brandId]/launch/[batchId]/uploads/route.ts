import { NextResponse } from "next/server";
import { z } from "zod";
import { withSystem } from "@/lib/db";
import { assertSameOrigin, requireRole } from "@/server/auth";
import { currentUser } from "@/server/session";
import { errorResponse } from "@/server/http";
import { startLaunchUpload } from "@/drive/inbox";

export const dynamic = "force-dynamic";

const Body = z.object({ filename: z.string().min(1).max(200), mime: z.string().max(100), size: z.number().int().positive() });

/** Start a resumable upload into the brand's Ads Pilot Drive folder for one launch batch. Chunks go to /drive/uploads/[uploadId]. */
export async function POST(req: Request, { params }: { params: Promise<{ brandId: string; batchId: string }> }) {
  try {
    const { brandId, batchId } = await params;
    assertSameOrigin(req);
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in" }, { status: 401 });
    requireRole(user, brandId, ["owner", "operator"]);
    if (!/^[0-9a-f-]{36}$/i.test(batchId)) return NextResponse.json({ error: "Unknown batch" }, { status: 404 });
    const b = Body.parse(await req.json());
    const r = await withSystem((tx) => startLaunchUpload(tx, { ...b, batchId, brandId, userId: user.id }));
    return NextResponse.json(r);
  } catch (e) {
    if (e instanceof z.ZodError) return NextResponse.json({ error: "Invalid upload request" }, { status: 400 });
    return errorResponse(e, "launch upload start");
  }
}
