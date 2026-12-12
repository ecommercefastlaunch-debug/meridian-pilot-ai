import { redirect } from "next/navigation";
import { currentUser } from "@/server/session";
import { sql } from "@/lib/db";
import { getClient, SCOPES } from "@/mcp/oauth";
import { Button, Notice } from "@/ui/components";
import { approveMcpAction } from "./actions";

/** Consent screen: the signed-in person chooses which of their brands the chat connector may use. */
export default async function Authorize({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const qs = new URLSearchParams(Object.entries(sp).filter((e): e is [string, string] => typeof e[1] === "string")).toString();
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/mcp/authorize?${qs}`)}`);
  const client = sp.client_id ? await getClient(sql(), sp.client_id) : null;
  const problem = !client ? "Unknown application. Remove the connector and add it again."
    : sp.response_type !== "code" ? "Unsupported response type."
    : !sp.redirect_uri || !client.redirect_uris.includes(sp.redirect_uri) ? "The return address does not match the registered application."
    : sp.code_challenge_method !== "S256" || !sp.code_challenge ? "This application must use PKCE (S256)."
    : null;
  const brands = await sql()<{ id: string; name: string; role: string }[]>`select b.id, b.name, m.role from brand_memberships m join brands b on b.id = m.brand_id where m.user_id = ${user.id} and b.status <> 'archived' order by b.name`;
  const requested = (sp.scope ?? SCOPES.join(" ")).split(" ").filter((s) => (SCOPES as readonly string[]).includes(s));
  return (
    <main className="mx-auto max-w-lg px-4 py-10">
      <h1 className="text-2xl font-semibold">Connect {client?.client_name ?? "an application"}</h1>
      {problem ? <Notice tone="stop" title={problem} /> : (
        <form action={approveMcpAction} className="mt-4 grid gap-4 rounded-md border border-rule bg-card p-5 text-sm">
          {["client_id", "redirect_uri", "state", "code_challenge", "resource"].map((k) => <input key={k} type="hidden" name={k} value={sp[k] ?? ""} />)}
          <p>Signed in as {user.email}. This lets the chat read schedules and agent runs, and ask the dashboard to prepare scheduled tests, for the brands you tick. It cannot approve spend or change limits; approvals and plan review stay in the dashboard. Only if you tick &quot;Run the daily cycle&quot; can it start the 10 PM run, which changes ads on Meta only within your standing authorization and only for actions you didn&apos;t disapprove.</p>
          <fieldset className="grid gap-1"><legend className="font-medium">Brands</legend>
            {brands.map((b) => <label key={b.id} className="flex gap-2"><input type="checkbox" name="brand" value={b.id} defaultChecked={brands.length === 1} /> {b.name} <span className="text-ink-soft">({b.role})</span></label>)}
          </fieldset>
          <fieldset className="grid gap-1"><legend className="font-medium">Permissions</legend>
            <label className="flex gap-2"><input type="checkbox" name="scope" value="schedule:read" defaultChecked disabled /> Read schedules, videos and agent runs</label>
            <input type="hidden" name="scope" value="schedule:read" />
            {requested.includes("schedule:request") ? <label className="flex gap-2"><input type="checkbox" name="scope" value="schedule:request" defaultChecked /> Ask for batches to be prepared (owner or operator role needed)</label> : null}
            {requested.includes("cycle:operate") ? <label className="flex gap-2"><input type="checkbox" name="scope" value="cycle:operate" /> Run the daily cycle: refresh data, make the noon plan, publish it for your review, and run what you didn&apos;t disapprove at 10 PM (owner role needed)</label> : null}
          </fieldset>
          <p className="text-xs text-ink-soft">Will return to {sp.redirect_uri ? new URL(sp.redirect_uri).host : ""}. You can disconnect it anytime from Connections.</p>
          <div className="flex gap-2"><Button>Allow</Button><button name="deny" value="1" className="rounded border border-rule px-3 py-1.5">Deny</button></div>
        </form>
      )}
    </main>
  );
}
