import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, userFromToken, type SessionUser } from "./auth";

/** Next.js request helpers. Pages call requireUser(); unauthenticated visitors go to /login. */
export async function currentUser(): Promise<SessionUser | null> {
  const c = await cookies();
  return userFromToken(c.get(SESSION_COOKIE)?.value);
}

export async function requireUser(): Promise<SessionUser> {
  const u = await currentUser();
  if (!u) redirect("/login");
  return u;
}
