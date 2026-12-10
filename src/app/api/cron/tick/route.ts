import { NextResponse } from "next/server";
import { assertCron, runCronTick } from "@/server/inbound";
import { errorResponse } from "@/server/http";

// Vercel Cron calls GET with "Authorization: Bearer $CRON_SECRET". It only enqueues work.
export async function GET(req: Request) {
  try {
    assertCron(req.headers.get("authorization"));
    return NextResponse.json(await runCronTick());
  } catch (e) {
    return errorResponse(e, "cron.tick");
  }
}
