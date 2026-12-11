import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, userFromToken } from "@/server/auth";
import { completeGoogleOAuth, GOOGLE_STATE_COOKIE, GoogleOAuthError } from "@/server/google-oauth";
import { log } from "@/lib/log";

export async function GET(req: NextRequest) {
  const user = await userFromToken(req.cookies.get(SESSION_COOKIE)?.value);
  if (!user) return NextResponse.redirect(new URL("/login", req.url));
  const p = req.nextUrl.searchParams;
  const back = new URL("/connections", req.url);
  try {
    const r = await completeGoogleOAuth({ code: p.get("code"), state: p.get("state"), cookieState: req.cookies.get(GOOGLE_STATE_COOKIE)?.value, error: p.get("error") }, user);
    back.searchParams.set("msg", r.folderReady
      ? `Google Drive connected. Uploads will go to the "Ads Pilot" folder in that Drive.`
      : `Google Drive connected. The "Ads Pilot" folder could not be created yet; it will be created on the first upload.`);
  } catch (e) {
    if (!(e instanceof GoogleOAuthError)) log.error("google.oauth.callback failed", { error: e });
    back.searchParams.set("error", e instanceof GoogleOAuthError ? e.message : "Google sign-in failed. Try again.");
  }
  const res = NextResponse.redirect(back);
  res.cookies.delete({ name: GOOGLE_STATE_COOKIE, path: "/api/google/oauth" });
  return res;
}
