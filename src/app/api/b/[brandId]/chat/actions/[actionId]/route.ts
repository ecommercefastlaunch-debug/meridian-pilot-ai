import { NextResponse } from "next/server";
import { log } from "@/lib/log";
import { assertSameOrigin, AuthError } from "@/server/auth";
import { currentUser } from "@/server/session";
import { cancelAction, ChatError, confirmAction } from "@/autopilot/chat";

export const dynamic = "force-dynamic";
// "Run the approved actions now" runs tonight's cutoff in this request
export const maxDuration = 300;

/** Confirm or cancel an action Ask Ads Pilot proposed. The role is checked again here, not taken from the chat. */
export async function POST(req: Request, { params }: { params: Promise<{ brandId: string; actionId: string }> }) {
  const { brandId, actionId } = await params;
  try {
    assertSameOrigin(req);
    const user = await currentUser();
    if (!user || !user.roles[brandId]) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!/^[0-9a-f-]{36}$/i.test(actionId)) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const { op } = (await req.json()) as { op?: string };
    const who = { id: user.id, role: user.roles[brandId] };
    if (op === "cancel") {
      await cancelAction(brandId, who, actionId);
      return NextResponse.json({ status: "cancelled" });
    }
    if (op !== "confirm") return NextResponse.json({ error: "Unknown operation" }, { status: 400 });
    return NextResponse.json(await confirmAction(brandId, who, actionId));
  } catch (e) {
    if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof ChatError) return NextResponse.json({ error: e.message }, { status: 400 });
    log.warn("chat action failed", { error: e });
    return NextResponse.json({ error: "That did not work. Nothing was changed." }, { status: 500 });
  }
}
