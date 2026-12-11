import Link from "next/link";
import { sql } from "@/lib/db";
import { env } from "@/lib/env";
import { createBrandAction, disconnectAction, logoutAction } from "@/app/actions";
import { requireUser } from "@/server/session";
import { SCOPE_SETS } from "@/server/meta-oauth";
import { brandsForUser } from "@/ui/data";
import { Button, Empty, Field, FlashMessages, inputCls, PageHead, Panel, Tag } from "@/ui/components";
import { ago, when } from "@/ui/format";
import { brandAssets, loadWorkspace } from "@/ui/asset-choices";
import { BrandAssetSetup } from "@/ui/brand-assets";

interface Conn {
  id: string; environment: string; adapter: string; meta_user_name: string | null; scopes: string[]; declined_scopes: string[]; token_type: string | null; access_tier: string | null;
  expires_at: Date | null; data_access_expires_at: Date | null; status: string; status_detail: string | null; last_checked_at: Date | null; created_at: Date; created_by: string | null;
  assets: bigint; ad_accounts: bigint;
}

export default async function Connections({ searchParams }: { searchParams: Promise<{ msg?: string; error?: string; connected?: string; declined?: string; q?: string; b?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const brands = await brandsForUser(user);
  const conns = await sql()<Conn[]>`select c.id, c.environment, c.adapter, c.meta_user_name, c.scopes, c.declined_scopes, c.token_type, c.access_tier, c.expires_at, c.data_access_expires_at,
      c.status, c.status_detail, c.last_checked_at, c.created_at, c.created_by,
      (select count(*) from meta_assets a where a.connection_id = c.id)::bigint as assets,
      (select count(*) from meta_assets a where a.connection_id = c.id and a.kind = 'ad_account')::bigint as ad_accounts
    from meta_connections c where c.tenant_id = ${user.tenantId} and c.status <> 'disconnected' order by c.created_at`;
  const appEnv = env().APP_ENV;
  const isOwner = user.isTenantAdmin || Object.values(user.roles).includes("owner");
  const writeScopes: readonly string[] = SCOPE_SETS.manage;
  // brands this person can set up: only a brand's owners may change its Meta assets
  const q = (sp.q ?? "").trim().slice(0, 80);
  const editable = brands.filter((b) => user.roles[b.id] === "owner");
  const ws = editable.length && conns.length ? await loadWorkspace(user.tenantId) : null;
  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <div className="mb-6 flex items-center justify-between text-sm">
        <Link href={brands[0] ? `/b/${brands[0].id}` : "/"} className="underline underline-offset-2">Back to brands</Link>
        <form action={logoutAction}><button className="underline underline-offset-2">Sign out</button></form>
      </div>
      <PageHead title="Meta connections" intro="Connections start read-only. Write permissions are asked for only when an owner turns on campaign management, and every brand must still be mapped to its own ad account." />
      <FlashMessages msg={(sp.b ? undefined : sp.msg) ?? (sp.connected ? "Connected. Your Business Managers, ad accounts, Pages and pixels are being looked up; set them up for each brand below." : undefined)} error={sp.b ? undefined : sp.error} />
      {sp.declined ? <p className="mb-4 text-sm text-amber">Not granted: {sp.declined.split(",").join(", ")}. Features that need them stay off.</p> : null}

      {appEnv === "demo" ? (
        <Panel className="mb-6"><p className="text-sm">This deployment runs in <strong>demo mode</strong> with the simulated Meta adapter. Live connections are switched off so demo data can never be mixed with real accounts. Set APP_ENV to preview or production with your Meta app credentials to connect for real.</p></Panel>
      ) : isOwner ? (
        <div className="mb-6 flex flex-wrap gap-2">
          <a href="/api/meta/oauth/start" className="rounded bg-mint px-3 py-1.5 text-sm font-medium text-navy">Connect Meta (read-only)</a>
        </div>
      ) : null}

      {conns.length === 0 ? <Empty title="No Meta connection">{isOwner && appEnv !== "demo" ? "Connect Meta to discover your ad accounts, Pages and datasets." : "An owner needs to connect Meta."}</Empty> : (
        <ul className="space-y-4">
          {conns.map((c) => {
            const canWrite = writeScopes.every((s) => c.scopes.includes(s));
            const expiring = c.expires_at && c.expires_at.getTime() - Date.now() < 7 * 86_400_000;
            return (
              <li key={c.id} className="rounded-md border border-rule bg-card p-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-semibold">{c.adapter === "demo" ? "Demo connection (simulated)" : c.meta_user_name ?? "Meta user"} <span className="font-normal text-ink-soft">· {c.environment}</span></h2>
                  <span className="flex gap-1">
                    <Tag tone={c.status === "active" ? "ok" : "stop"}>{c.status}</Tag>
                    <Tag tone={canWrite ? "warn" : "neutral"}>{canWrite ? "can manage campaigns" : "read-only"}</Tag>
                  </span>
                </div>
                {c.status_detail && c.status !== "active" ? <p className="mt-1 text-stop">{c.status_detail}</p> : null}
                <dl className="mt-3 grid gap-x-6 gap-y-1 sm:grid-cols-2">
                  <div><dt className="inline text-ink-soft">Assets found: </dt><dd className="inline">{Number(c.assets)} ({Number(c.ad_accounts)} ad accounts)</dd></div>
                  <div><dt className="inline text-ink-soft">Last checked: </dt><dd className="inline">{ago(c.last_checked_at)}</dd></div>
                  <div><dt className="inline text-ink-soft">Token: </dt><dd className="inline">{c.token_type === "system_user" ? "business system user" : "personal"}, expires {c.expires_at ? when(c.expires_at) : "never"}{expiring ? <span className="text-amber"> (soon)</span> : null}</dd></div>
                  <div><dt className="inline text-ink-soft">Data access until: </dt><dd className="inline">{when(c.data_access_expires_at)}</dd></div>
                  <div className="sm:col-span-2"><dt className="inline text-ink-soft">Permissions: </dt><dd className="inline">{c.scopes.join(", ") || "none"}{c.declined_scopes.length ? <span className="text-amber"> · declined {c.declined_scopes.join(", ")}</span> : null}</dd></div>
                  {c.access_tier ? <div><dt className="inline text-ink-soft">Marketing API tier: </dt><dd className="inline">{c.access_tier}</dd></div> : null}
                </dl>
                <div className="mt-3 flex flex-wrap gap-3 border-t border-rule pt-3">
                  {c.adapter === "graph" && isOwner && c.status !== "active" ? <a className="underline underline-offset-2" href="/api/meta/oauth/start">Reconnect</a> : null}
                  {c.adapter === "graph" && isOwner && c.status === "active" && !canWrite ? <a className="underline underline-offset-2" href="/api/meta/oauth/start?features=manage">Allow campaign management</a> : null}
                  {c.adapter === "graph" && (user.isTenantAdmin || c.created_by === user.id) ? (
                    <form action={disconnectAction}>
                      <input type="hidden" name="connectionId" value={c.id} />
                      <button className="text-stop underline underline-offset-2">Disconnect and delete its data</button>
                    </form>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {ws ? (
        <section aria-labelledby="brand-assets" className="mt-10">
          <h2 id="brand-assets" className="text-lg font-semibold">Set up each brand</h2>
          <p className="mt-1 text-sm text-ink-soft">Choose the Business Managers, ad accounts, Facebook Pages and pixels that belong to each brand. A brand can have several of each; an ad account belongs to one brand only. Adding an ad account is checked with Meta, and its reports start syncing.</p>
          <form method="get" className="mb-4 mt-3 flex max-w-xl items-center gap-2">
            <input name="q" defaultValue={q} placeholder="Search by name, ID or Business Manager" aria-label="Search Meta assets" className={inputCls} />
            <button className="shrink-0 rounded border border-rule px-3 py-1.5 text-sm">Search</button>
            {q ? <a href="/connections" className="shrink-0 text-sm underline underline-offset-2">Clear</a> : null}
          </form>
          <div className="space-y-4">
            {editable.map((b) => (
              <BrandAssetSetup key={b.id} brandId={b.id} brandName={b.name} data={brandAssets(ws, b.id, q)} searching={q !== ""} canEdit
                returnTo={`/connections?b=${b.id}${q ? `&q=${encodeURIComponent(q)}` : ""}#brand-${b.id}`}
                msg={sp.b === b.id ? sp.msg : undefined} error={sp.b === b.id ? sp.error : undefined} />
            ))}
          </div>
          <p className="mt-3 text-xs text-ink-soft">Business Managers you are not a member of cannot be added, but their ad accounts, Pages and pixels are listed under their ID. Missing something? Reconnect Meta above and it is looked up again.</p>
        </section>
      ) : null}

      {user.isTenantAdmin ? (
        <section aria-labelledby="brands" className="mt-10">
          <h2 id="brands" className="text-lg font-semibold">Brands ({brands.length})</h2>
          {brands.length ? <p className="mt-1 text-sm text-ink-soft">{brands.map((b) => b.name).join(", ")}</p> : <p className="mt-1 text-sm text-ink-soft">No brands yet. Add one, then set up its Meta assets above.</p>}
          <form action={createBrandAction} className="mt-3 flex max-w-md items-end gap-2">
            <div className="flex-1"><Field label="New brand name"><input name="name" required minLength={2} maxLength={80} className={inputCls} /></Field></div>
            <Button>Add brand</Button>
          </form>
          <p className="mt-1 text-xs text-ink-soft">New brands start in Observe mode with no ad account and no spending limits.</p>
        </section>
      ) : null}
    </div>
  );
}
