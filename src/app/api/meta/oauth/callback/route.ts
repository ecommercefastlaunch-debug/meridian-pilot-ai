import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, userFromToken } from "@/server/auth";
import { completeOAuth, OAUTH_STATE_COOKIE, OAuthError } from "@/server/meta-oauth";
import { log } from "@/lib/log";

export async function GET(req: NextRequest) {
  const user = await userFromToken(req.cookies.get(SESSION_COOKIE)?.value);
  if (!user) return NextResponse.redirect(new URL("/login", req.url));
  const p = req.nextUrl.searchParams;
  const back = new URL("/connections", req.url);
  try {
    const r = await completeOAuth(
      { code: p.get("code"), state: p.get("state"), cookieState: req.cookies.get(OAUTH_STATE_COOKIE)?.value, error: p.get("error"), errorDescription: p.get("error_description") },
      user,
    );
    back.searchParams.set("connected", r.connectionId);
    if (r.declined.length) back.searchParams.set("declined", r.declined.join(","));
  } catch (e) {
    if (!(e instanceof OAuthError)) log.error("oauth.callback failed", { error: e });
    back.searchParams.set("error", e instanceof OAuthError ? e.message : "Connection failed. Try again.");
  }
  const res = NextResponse.redirect(back);
  res.cookies.delete({ name: OAUTH_STATE_COOKIE, path: "/api/meta/oauth" });
  return res;
}
