import { NextResponse } from "next/server";
import { OAuthFlowError, registerClient } from "@/mcp/oauth";

export const dynamic = "force-dynamic";
/** RFC 7591 dynamic client registration (public clients only; redirect URIs must be https or localhost). */
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    return NextResponse.json(await registerClient(body), { status: 201 });
  } catch (e) {
    if (e instanceof OAuthFlowError) return NextResponse.json({ error: e.code, error_description: e.message }, { status: 400 });
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
