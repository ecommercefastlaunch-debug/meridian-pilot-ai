import { NextResponse } from "next/server";
import { handleCrmImport } from "@/server/inbound";
import { errorResponse } from "@/server/http";

export async function POST(req: Request, ctx: { params: Promise<{ brandId: string }> }) {
  try {
    const { brandId } = await ctx.params;
    const raw = await req.text();
    if (raw.length > 5_000_000) return NextResponse.json({ error: "Payload too large; send batches of up to 5,000 events" }, { status: 413 });
    return NextResponse.json(await handleCrmImport(brandId, raw, req.headers.get("x-mab-signature")));
  } catch (e) {
    return errorResponse(e, "crm.import");
  }
}
