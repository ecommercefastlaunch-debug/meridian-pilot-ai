import { NextResponse } from "next/server";
import { protectedResourceMetadata } from "@/mcp/oauth";

export const dynamic = "force-dynamic";
/** RFC 9728 metadata for the MCP endpoint (served at the root and at /api/mcp suffix). */
export function GET() {
  return NextResponse.json(protectedResourceMetadata(), { headers: { "Access-Control-Allow-Origin": "*" } });
}
