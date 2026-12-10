import { revoke } from "@/mcp/oauth";

export const dynamic = "force-dynamic";
/** RFC 7009: always 200, whether or not the token existed. */
export async function POST(req: Request) {
  const form = new URLSearchParams(await req.text());
  const t = form.get("token");
  if (t) await revoke(t).catch(() => undefined);
  return new Response(null, { status: 200 });
}
