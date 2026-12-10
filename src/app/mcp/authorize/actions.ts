"use server";

import { redirect } from "next/navigation";
import { withSystem } from "@/lib/db";
import { currentUser } from "@/server/session";
import { getClient, issueCode, SCOPES, type Scope } from "@/mcp/oauth";

export async function approveMcpAction(fd: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login");
  const g = (k: string) => String(fd.get(k) ?? "");
  const client = await withSystem((tx) => getClient(tx, g("client_id")));
  if (!client || !client.redirect_uris.includes(g("redirect_uri"))) redirect("/");
  const back = new URL(g("redirect_uri"));
  if (g("state")) back.searchParams.set("state", g("state"));
  if (fd.get("deny")) {
    back.searchParams.set("error", "access_denied");
    redirect(back.toString());
  }
  // only brands the person actually holds a role on, whatever the form says
  const brands = fd.getAll("brand").map(String).filter((b) => user.roles[b]);
  const scopes = [...new Set(fd.getAll("scope").map(String))].filter((s): s is Scope => (SCOPES as readonly string[]).includes(s));
  if (!brands.length) {
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("error_description", "No brand selected");
    redirect(back.toString());
  }
  const code = await withSystem((tx) => issueCode(tx, { clientId: client.client_id, userId: user.id, tenantId: user.tenantId, brandIds: brands, scopes, codeChallenge: g("code_challenge"), redirectUri: g("redirect_uri"), resource: g("resource") || null }));
  back.searchParams.set("code", code);
  redirect(back.toString());
}
