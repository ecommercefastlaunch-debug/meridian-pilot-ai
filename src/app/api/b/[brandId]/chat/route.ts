import { NextResponse } from "next/server";
import { withBrandScope } from "@/lib/db";
import { log } from "@/lib/log";
import { assertSameOrigin, AuthError } from "@/server/auth";
import { currentUser } from "@/server/session";
import { ask, ChatError } from "@/autopilot/chat";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** The latest Ask Ads Pilot thread of the signed-in person for this brand. */
export async function GET(_req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const user = await currentUser();
  if (!user || !user.roles[brandId]) return new Response("Not found", { status: 404 });
  const data = await withBrandScope([brandId], async (tx) => {
    const [t] = await tx<{ id: string }[]>`select id from chat_threads where brand_id = ${brandId} and user_id = ${user.id} order by updated_at desc limit 1`;
    if (!t) return { threadId: null, messages: [] };
    const messages = await tx<{ id: string; role: string; body: string; facts: { provider?: string; actions?: string[] } | null; created_at: Date }[]>`
      select id, role, body, facts, created_at from chat_messages where thread_id = ${t.id} order by created_at desc limit 40`;
    const actions = await tx<{ id: string; message_id: string; kind: string; status: string; status_reason: string | null; receipt: Record<string, unknown> }[]>`
      select id, message_id, kind, status, status_reason, receipt from chat_actions where thread_id = ${t.id} order by created_at`;
    return { threadId: t.id, messages: messages.reverse(), actions };
  });
  return NextResponse.json(data);
}

export async function POST(req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  try {
    assertSameOrigin(req);
    const user = await currentUser();
    if (!user || !user.roles[brandId]) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const b = (await req.json()) as { threadId?: string | null; clientId?: string; text?: string; path?: string };
    if (!b.clientId || !/^[\w-]{8,64}$/.test(b.clientId)) return NextResponse.json({ error: "Missing message id" }, { status: 400 });
    const turn = await ask(brandId, { id: user.id, role: user.roles[brandId] }, {
      threadId: b.threadId && /^[0-9a-f-]{36}$/i.test(b.threadId) ? b.threadId : null, clientId: b.clientId, text: String(b.text ?? ""),
      selection: typeof b.path === "string" && b.path.startsWith(`/b/${brandId}`) ? { path: b.path.slice(0, 200) } : null,
    });
    return NextResponse.json(turn);
  } catch (e) {
    if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof ChatError) return NextResponse.json({ error: e.message }, { status: 400 });
    log.warn("chat failed", { error: e });
    return NextResponse.json({ error: "That did not work. Nothing was changed." }, { status: 500 });
  }
}
