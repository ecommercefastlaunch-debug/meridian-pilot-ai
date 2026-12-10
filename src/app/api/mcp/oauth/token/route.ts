import { NextResponse } from "next/server";
import { exchange, OAuthFlowError } from "@/mcp/oauth";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try {
    const ct = req.headers.get("content-type") ?? "";
    const form = ct.includes("application/json") ? new URLSearchParams((await req.json()) as Record<string, string>) : new URLSearchParams(await req.text());
    return NextResponse.json(await exchange(form), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof OAuthFlowError) return NextResponse.json({ error: e.code, error_description: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
    log.error("mcp token exchange failed", { error: e });
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
