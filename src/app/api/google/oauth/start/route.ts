import { NextResponse, type NextRequest } from "next/server";
import { userFromToken, SESSION_COOKIE, cookieOptions } from "@/server/auth";
import { GOOGLE_STATE_COOKIE, GoogleOAuthError, startGoogleOAuth } from "@/server/google-oauth";
import { sql } from "@/lib/db";
import { errorResponse } from "@/server/http";

export async function GET(req: NextRequest) {
  try {
    const user = await userFromToken(req.cookies.get(SESSION_COOKIE)?.value);
    if (!user) return NextResponse.redirect(new URL("/login", req.url));
    const ownsAny = Object.values(user.roles).includes("owner") || user.isTenantAdmin;
    if (!ownsAny) return NextResponse.json({ error: "Only owners can connect Google Drive" }, { status: 403 });
    const { url, state } = await startGoogleOAuth(sql(), user);
    const res = NextResponse.redirect(url);
    res.cookies.set(GOOGLE_STATE_COOKIE, state, { ...cookieOptions(new Date(Date.now() + 10 * 60_000)), path: "/api/google/oauth" });
    return res;
  } catch (e) {
    if (e instanceof GoogleOAuthError) {
      const back = new URL("/connections", req.url);
      back.searchParams.set("error", e.message);
      return NextResponse.redirect(back);
    }
    return errorResponse(e, "google.oauth.start");
  }
}
