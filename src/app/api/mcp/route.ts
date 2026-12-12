import { NextResponse } from "next/server";
import { handleRpc } from "@/mcp/server";
import { principalFor, resourceUrl, SCOPES } from "@/mcp/oauth";
import { baseUrl } from "@/mcp/oauth";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // refresh and the 10 PM cutoff run inline (refresh stops itself at about 240 s)

const challenge = () => ({ "WWW-Authenticate": `Bearer resource_metadata="${baseUrl()}/.well-known/oauth-protected-resource/api/mcp", scope="${SCOPES.join(" ")}"` });

/** Streamable HTTP MCP endpoint: one JSON-RPC message (or a batch) per POST, JSON response. */
export async function POST(req: Request) {
  const startedAtMs = Date.now(); // the 10 PM cutoff's time limit counts from the request's start
  const p = await principalFor(req.headers.get("authorization"));
  if (!p) return NextResponse.json({ error: "invalid_token", resource: resourceUrl() }, { status: 401, headers: challenge() });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  const msgs = Array.isArray(body) ? body : [body];
  if (msgs.length > 20) return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Too many messages" } }, { status: 400 });
  const out = [];
  for (const m of msgs) {
    if (!m || typeof m !== "object" || (m as { jsonrpc?: string }).jsonrpc !== "2.0" || typeof (m as { method?: unknown }).method !== "string") {
      if ((m as { result?: unknown; error?: unknown })?.result !== undefined || (m as { error?: unknown })?.error !== undefined) continue; // responses from client: ignore
      out.push({ jsonrpc: "2.0", id: (m as { id?: unknown })?.id ?? null, error: { code: -32600, message: "Invalid request" } });
      continue;
    }
    const r = await handleRpc(m as never, p, startedAtMs);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202 });
  return NextResponse.json(Array.isArray(body) ? out : out[0], { headers: { "Cache-Control": "no-store" } });
}

export function GET() {
  return new Response("This server does not open a server-to-client stream; use POST.", { status: 405, headers: { Allow: "POST" } });
}

export function DELETE() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
