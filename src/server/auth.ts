import { hashPassword, randomToken, sha256Hex, verifyPassword } from "@/lib/crypto";
import { sql, withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";

/**
 * Password sessions. The cookie holds a random token; the database stores only its SHA-256.
 * Sessions expire after SESSION_HOURS and can be revoked. Membership lookups go through the
 * system scope because brand_memberships is protected by row-level security.
 */
export const SESSION_COOKIE = "mab_session";
export const SESSION_HOURS = 12;
const MAX_FAILURES = 8;
const FAILURE_WINDOW_MIN = 15;

export type Role = "owner" | "operator" | "approver" | "viewer";
export interface SessionUser {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  isTenantAdmin: boolean;
  roles: Record<string, Role>; // brandId -> role
}

export class AuthError extends Error {
  constructor(message: string, public readonly status = 401) {
    super(message);
  }
}

export function cookieOptions(expires: Date) {
  return {
    httpOnly: true,
    secure: env().APP_ENV !== "demo" || env().APP_URL.startsWith("https://"),
    sameSite: "lax" as const,
    path: "/",
    expires,
  };
}

export async function login(email: string, password: string, ipHint = ""): Promise<{ token: string; expires: Date; userId: string }> {
  const db = sql();
  const emailHash = sha256Hex(email.trim().toLowerCase());
  const [{ n }] = await db<{ n: bigint }[]>`select count(*)::bigint as n from login_attempts
    where email_hash = ${emailHash} and not succeeded and created_at > now() - make_interval(mins => ${FAILURE_WINDOW_MIN})`;
  if (n >= BigInt(MAX_FAILURES)) throw new AuthError(`Too many failed attempts. Try again in ${FAILURE_WINDOW_MIN} minutes.`, 429);
  const [u] = await db<{ id: string; password_hash: string; disabled_at: Date | null }[]>`
    select id, password_hash, disabled_at from users where lower(email) = ${email.trim().toLowerCase()}`;
  // always run a hash comparison so response time does not reveal whether the email exists
  const ok = await verifyPassword(password, u?.password_hash ?? "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAA");
  const success = !!u && ok && !u.disabled_at;
  await db`insert into login_attempts (email_hash, ip_hash, succeeded) values (${emailHash}, ${ipHint ? sha256Hex(ipHint) : null}, ${success})`;
  if (!success) throw new AuthError("Email or password is incorrect");
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_HOURS * 3_600_000);
  await db`insert into sessions (user_id, token_hash, expires_at) values (${u.id}, ${sha256Hex(token)}, ${expires})`;
  return { token, expires, userId: u.id };
}

export async function logout(token: string | undefined): Promise<void> {
  if (!token) return;
  await sql()`update sessions set revoked_at = now() where token_hash = ${sha256Hex(token)} and revoked_at is null`;
}

export async function userFromToken(token: string | undefined): Promise<SessionUser | null> {
  if (!token || token.length < 20) return null;
  return withSystem(async (tx) => {
    const [u] = await tx<{ id: string; tenant_id: string; email: string; name: string; is_tenant_admin: boolean }[]>`
      select u.id, u.tenant_id, u.email, u.name, u.is_tenant_admin from sessions s join users u on u.id = s.user_id
      where s.token_hash = ${sha256Hex(token)} and s.revoked_at is null and s.expires_at > now() and u.disabled_at is null`;
    if (!u) return null;
    const ms = await tx<{ brand_id: string; role: Role }[]>`select m.brand_id, m.role from brand_memberships m join brands b on b.id = m.brand_id
      where m.user_id = ${u.id} and b.status <> 'archived'`;
    return { id: u.id, tenantId: u.tenant_id, email: u.email, name: u.name, isTenantAdmin: u.is_tenant_admin, roles: Object.fromEntries(ms.map((m) => [m.brand_id, m.role])) };
  });
}

const RANK: Record<Role, number> = { viewer: 0, approver: 1, operator: 2, owner: 3 };

/** Throws unless the user holds one of the allowed roles on the brand. Returns the role held. */
export function requireRole(user: SessionUser, brandId: string, allowed: Role[]): Role {
  const role = user.roles[brandId];
  if (!role) throw new AuthError("You do not have access to this brand", 404); // do not reveal existence
  if (!allowed.includes(role)) throw new AuthError(`This needs the ${allowed.join(" or ")} role; you are ${role}`, 403);
  return role;
}

export function atLeast(role: Role | undefined, min: Role): boolean {
  return !!role && RANK[role] >= RANK[min];
}

export function actorFor(user: SessionUser, brandId: string): { id: string; role: Role } {
  return { id: user.id, role: requireRole(user, brandId, ["owner", "operator", "approver", "viewer"]) };
}

/** Mutating JSON endpoints that rely on the cookie also require a same-origin request. */
export function assertSameOrigin(req: Request): void {
  const origin = req.headers.get("origin");
  const allowed = new URL(env().APP_URL).origin;
  const self = new URL(req.url).origin;
  if (!origin || (origin !== allowed && origin !== self)) throw new AuthError("Cross-site request refused", 403);
}

export async function createUser(db: Db, tenantId: string, email: string, name: string, password: string, admin = false): Promise<string> {
  if (password.length < 12) throw new AuthError("Passwords need at least 12 characters", 400);
  const [u] = await db<{ id: string }[]>`insert into users (tenant_id, email, name, password_hash, is_tenant_admin)
    values (${tenantId}, ${email.trim().toLowerCase()}, ${name}, ${await hashPassword(password)}, ${admin}) returning id`;
  return u.id;
}
