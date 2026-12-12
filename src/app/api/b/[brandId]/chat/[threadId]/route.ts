import { NextResponse } from "next/server";
import { withBrandScope } from "@/lib/db";
import { currentUser } from "@/server/session";
import { threadState } from "@/autopilot/chat";

export const dynamic = "force-dynamic";

/**
 * One Ask Ads Pilot thread, polled while the Mac answers a question. Read only: it never queues or changes
 * anything. Only the signed-in member's own thread in this brand; anything else is "Not found".
 */
export async function GET(_req: Request, { params }: { params: Promise<{ brandId: string; threadId: string }> }) {
  const { brandId, threadId } = await params;
  const user = await currentUser();
  if (!user || !user.roles[brandId] || !/^[0-9a-f-]{36}$/i.test(threadId)) return new Response("Not found", { status: 404 });
  const data = await withBrandScope([brandId], async (tx) => {
    const [t] = await tx<{ id: string }[]>`select id from chat_threads where id = ${threadId} and brand_id = ${brandId} and user_id = ${user.id}`;
    return t ? threadState(tx, brandId, t.id) : null;
  });
  if (!data) return new Response("Not found", { status: 404 });
  return NextResponse.json(data);
}
