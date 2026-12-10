import { NextResponse, type NextRequest } from "next/server";
import { userFromToken, SESSION_COOKIE, cookieOptions } from "@/server/auth";
import { OAUTH_STATE_COOKIE, startOAuth, type Feature } from "@/server/meta-oauth";
import { sql } from "@/lib/db";
import { errorResponse } from "@/server/http";

export async function GET(req: NextRequest) {
  try {
    const user = await userFromToken(req.cookies.get(SESSION_COOKIE)?.value);
    if (!user) return NextResponse.redirect(new URL("/login", req.url));
    // write permissions only for owners who asked for a feature that needs them
    const features = (req.nextUrl.searchParams.get("features") ?? "").split(",").filter((f): f is Feature => f === "manage" || f === "leads");
    const ownsAny = Object.values(user.roles).includes("owner") || user.isTenantAdmin;
    if (features.length && !ownsAny) return NextResponse.json({ error: "Only owners can request write permissions" }, { status: 403 });
    const { url, state } = await startOAuth(sql(), user, features);
    const res = NextResponse.redirect(url);
    res.cookies.set(OAUTH_STATE_COOKIE, state, { ...cookieOptions(new Date(Date.now() + 10 * 60_000)), path: "/api/meta/oauth" });
    return res;
  } catch (e) {
    return errorResponse(e, "oauth.start");
  }
}
