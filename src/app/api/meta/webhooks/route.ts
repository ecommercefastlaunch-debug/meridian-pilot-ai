import { NextResponse, type NextRequest } from "next/server";
import { handleMetaWebhook, verifyWebhookSubscription } from "@/server/inbound";
import { errorResponse } from "@/server/http";

export async function GET(req: NextRequest) {
  try {
    return new NextResponse(verifyWebhookSubscription(req.nextUrl.searchParams), { headers: { "content-type": "text/plain" } });
  } catch (e) {
    return errorResponse(e, "webhook.verify");
  }
}

export async function POST(req: Request) {
  try {
    const raw = await req.text(); // signature is over the exact bytes received
    return NextResponse.json(await handleMetaWebhook(raw, req.headers.get("x-hub-signature-256")));
  } catch (e) {
    return errorResponse(e, "webhook.receive");
  }
}
