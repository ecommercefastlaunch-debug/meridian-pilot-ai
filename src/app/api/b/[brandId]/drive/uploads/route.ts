import { NextResponse } from "next/server";
import { z } from "zod";
import { withSystem } from "@/lib/db";
import { assertSameOrigin, requireRole } from "@/server/auth";
import { currentUser } from "@/server/session";
import { errorResponse } from "@/server/http";
import { startDashboardUpload } from "@/drive/inbox";

export const dynamic = "force-dynamic";

const Body = z.object({ mappingId: z.string().uuid(), filename: z.string().min(1).max(200), mime: z.string().max(100), size: z.number().int().positive() });

/** Start a resumable upload into a mapped Drive inbox folder. The browser gets an upload id, never Google's session address. */
export async function POST(req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  try {
    const { brandId } = await params;
    assertSameOrigin(req);
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in" }, { status: 401 });
    requireRole(user, brandId, ["owner", "operator"]);
    const b = Body.parse(await req.json());
    const r = await withSystem((tx) => startDashboardUpload(tx, { ...b, brandId, userId: user.id }));
    return NextResponse.json(r);
  } catch (e) {
    if (e instanceof z.ZodError) return NextResponse.json({ error: "Invalid upload request" }, { status: 400 });
    return errorResponse(e, "drive upload start");
  }
}
