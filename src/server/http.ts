import { NextResponse } from "next/server";
import { log } from "@/lib/log";
import { AuthError } from "./auth";
import { InboundError } from "./inbound";
import { OAuthError } from "./meta-oauth";
import { UserError } from "@/lib/errors";

/** Map known errors to status codes; everything else is a logged 500 with no internal detail. */
export function errorResponse(e: unknown, where: string): NextResponse {
  if (e instanceof AuthError || e instanceof InboundError) return NextResponse.json({ error: e.message }, { status: e.status });
  if (e instanceof OAuthError) return NextResponse.json({ error: e.message }, { status: 400 });
  if (e instanceof UserError) return NextResponse.json({ error: e.message }, { status: 422 });
  log.error(`${where} failed`, { error: e });
  return NextResponse.json({ error: "Internal error" }, { status: 500 });
}
