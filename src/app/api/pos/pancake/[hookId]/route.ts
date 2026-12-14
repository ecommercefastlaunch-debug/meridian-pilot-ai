import { NextResponse } from "next/server";
import { errorResponse } from "@/server/http";
import { InboundError } from "@/server/inbound";
import { POS_HOOK_MAX_BYTES, handlePosWebhook } from "@/server/pos-inbound";

/**
 * Pancake POS webhook (sales attribution design 7.3): POST only. A body over 256 KB is refused with 413 before it is read
 * (by its content-length) and while it is read (by counting bytes, whatever the header said). The only credential is the
 * header `X-Ads-Pilot-Secret`. Answers carry a status and nothing else from the request.
 */
async function readCapped(req: Request, max: number): Promise<string> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new InboundError("Payload too large", 413);
    }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

export async function POST(req: Request, ctx: { params: Promise<{ hookId: string }> }) {
  try {
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > POS_HOOK_MAX_BYTES) throw new InboundError("Payload too large", 413);
    const raw = await readCapped(req, POS_HOOK_MAX_BYTES);
    const { hookId } = await ctx.params;
    const r = await handlePosWebhook(hookId, raw, req.headers.get("x-ads-pilot-secret"));
    return NextResponse.json({ ok: true }, { status: r.status });
  } catch (e) {
    return errorResponse(e, "pos.webhook");
  }
}
