import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { log } from "@/lib/log";
import { UserError } from "@/lib/errors";
import { ApprovalError } from "@/domain/proposals";
import { AgentRunError } from "@/agents/runtime/runner";
import { AuthError, requireRole, type Role, type SessionUser } from "@/server/auth";
import { currentUser } from "@/server/session";

/** Shared plumbing for server actions: session + brand role check, plain-language result in the URL. */
export const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const back = (path: string, kind: "msg" | "error", text: string) => `${path}${path.includes("?") ? "&" : "?"}${kind}=${encodeURIComponent(text.slice(0, 300))}`;


export async function runAction(fd: FormData, roles: Role[], fn: (u: SessionUser, brandId: string) => Promise<string | { redirect: string }>): Promise<never> {
  const brandId = field(fd, "brandId");
  const path = field(fd, "returnTo") || `/b/${brandId}`;
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Bad return path");
  const user = await currentUser();
  if (!user) redirect("/login");
  let target: string;
  try {
    requireRole(user, brandId, roles);
    const r = await fn(user, brandId);
    target = typeof r === "string" ? back(path, "msg", r) : r.redirect;
  } catch (e) {
    const shown = e instanceof AuthError || e instanceof UserError || e instanceof ApprovalError || e instanceof AgentRunError;
    if (!(e instanceof AuthError)) log.warn("action refused or failed", { error: e });
    target = back(path, "error", shown ? (e as Error).message : "That did not work. Nothing was changed.");
  }
  if (/^[0-9a-f-]{36}$/i.test(brandId)) revalidatePath(`/b/${brandId}`, "layout");
  redirect(target);
}
