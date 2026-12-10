import { NextResponse } from "next/server";
import { authServerMetadata } from "@/mcp/oauth";

export const dynamic = "force-dynamic";
/** RFC 8414 authorization server metadata. */
export function GET() {
  return NextResponse.json(authServerMetadata(), { headers: { "Access-Control-Allow-Origin": "*" } });
}
