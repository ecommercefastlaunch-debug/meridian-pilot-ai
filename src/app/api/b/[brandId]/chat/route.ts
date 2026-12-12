import { NextResponse } from "next/server";
import { withBrandScope } from "@/lib/db";
import { log } from "@/lib/log";
import { assertSameOrigin, AuthError } from "@/server/auth";
import { currentUser } from "@/server/session";
import { ask, ChatError, threadState } from "@/autopilot/chat";
import { loadBrand } from "@/ui/data";
import { readScope } from "@/ui/scope";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** The latest Ask Ads Pilot thread of the signed-in person for this brand. */
export async function GET(_req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const user = await currentUser();
  if (!user || !user.roles[brandId]) return new Response("Not found", { status: 404 });
  const data = await withBrandScope([brandId], async (tx) => {
    const [t] = await tx<{ id: string }[]>`select id from chat_threads where brand_id = ${brandId} and user_id = ${user.id} order by updated_at desc limit 1`;
    if (!t) return { threadId: null, messages: [], actions: [], pending: [] };
    return threadState(tx, brandId, t.id);
  });
  return NextResponse.json(data);
}

export async function POST(req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  try {
    assertSameOrigin(req);
    const user = await currentUser();
    if (!user || !user.roles[brandId]) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const b = (await req.json()) as { threadId?: string | null; clientId?: string; text?: string; path?: string; assetId?: string | null; acct?: string | null; days?: string | null };
    if (!b.clientId || !/^[\w-]{8,64}$/.test(b.clientId)) return NextResponse.json({ error: "Missing message id" }, { status: 400 });
    // the page's account and date range, resolved the same way the page resolves them; unknown accounts are ignored
    const ctx = await loadBrand(user, brandId);
    const scope = await readScope(brandId, ctx.accounts, { acct: typeof b.acct === "string" ? b.acct.slice(0, 64) : undefined, days: typeof b.days === "string" ? b.days.slice(0, 40) : undefined });
    const path = typeof b.path === "string" && b.path.startsWith(`/b/${brandId}`) ? b.path.slice(0, 200) : undefined;
    const turn = await ask(brandId, { id: user.id, role: user.roles[brandId] }, {
      threadId: b.threadId && /^[0-9a-f-]{36}$/i.test(b.threadId) ? b.threadId : null, clientId: b.clientId, text: String(b.text ?? ""),
      context: {
        path,
        assetId: typeof b.assetId === "string" && /^[0-9a-f-]{36}$/i.test(b.assetId) ? b.assetId : null,
        account: scope.account?.metaId ?? null,
        range: { since: scope.w.since, until: scope.w.until, label: scope.rangeLabel },
      },
    });
    return NextResponse.json(turn);
  } catch (e) {
    if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof ChatError) return NextResponse.json({ error: e.message }, { status: 400 });
    log.warn("chat failed", { error: e });
    return NextResponse.json({ error: "That did not work. Nothing was changed." }, { status: 500 });
  }
}
