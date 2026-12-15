import Link from "next/link";
import { headers } from "next/headers";
import { usageFor } from "@/meta/guard";
import { sql, withBrandScope } from "@/lib/db";
import { env } from "@/lib/env";
import { createBrandAction, disconnectAction, logoutAction } from "@/app/actions";
import { requireUser } from "@/server/session";
import { SCOPE_SETS } from "@/server/meta-oauth";
import { brandsForUser } from "@/ui/data";
import { Button, Empty, Field, FlashMessages, inputCls, PageHead, Panel, Tag } from "@/ui/components";
import { ago, when } from "@/ui/format";
import { brandSetup, loadWorkspace } from "@/ui/asset-choices";
import { BrandAssetSetup } from "@/ui/brand-assets";
import { GoogleDrivePanel, MacWorkerPanel, type GoogleConnRow } from "@/ui/google-mac-panels";
import { googleSignInAvailable } from "@/server/google-oauth";
import { workerStatus } from "@/ui/worker-status";
import { connectionsLine } from "@/domain/activity";
import { untrustedText } from "@/lib/untrusted";
import { appNow } from "@/lib/clock";
import { log } from "@/lib/log";
import { posPanelData, posPanelSecret, type PosPanelData } from "@/ui/pos-panel-data";
import { PancakePanel } from "@/ui/pos-panels";

/** Rendered per request: the Pancake panel may take a webhook secret for its one showing (never from a cache or a prefetch). */
export const dynamic = "force-dynamic";

interface Conn {
  id: string; environment: string; adapter: string; meta_user_name: string | null; scopes: string[]; declined_scopes: string[]; token_type: string | null; access_tier: string | null;
  expires_at: Date | null; data_access_expires_at: Date | null; status: string; status_detail: string | null; last_checked_at: Date | null; created_at: Date; created_by: string | null;
  assets: bigint; ad_accounts: bigint;
}

/**
 * The Pancake POS panel's data for each brand this person owns, and the webhook secret of a shop that has one waiting: taken
 * (read and cleared) in the same transaction as the data, only by a real page request, never a prefetch, so a prefetch cannot
 * use up the one showing. A brand whose panel cannot be read shows that, and the rest of the page stands.
 */
async function pancakePanels(brandIds: string[], userId: string, prefetch: boolean): Promise<Map<string, { data: PosPanelData | null; secrets: Record<string, string> } | { failed: true }>> {
  const out = new Map<string, { data: PosPanelData | null; secrets: Record<string, string> } | { failed: true }>();
  for (const brandId of brandIds) {
    try {
      out.set(brandId, await withBrandScope([brandId], async (tx) => {
        const now = await appNow(tx);
        const before = await posPanelData(tx, brandId, now);
        const secrets: Record<string, string> = {};
        if (!before || prefetch) return { data: before, secrets };
        for (const shop of before.shops.filter((s) => s.secretPending)) {
          const secret = await posPanelSecret(tx, brandId, shop.id, { id: userId, role: "owner" });
          if (secret) secrets[shop.id] = secret;
        }
        return { data: Object.keys(secrets).length ? await posPanelData(tx, brandId, now) : before, secrets };
      }));
    } catch (err) {
      log.warn("pancake panel could not be read", { brandId, errorClass: err instanceof Error ? err.name : "error" });
      out.set(brandId, { failed: true });
    }
  }
  return out;
}

export default async function Connections({ searchParams }: { searchParams: Promise<{ msg?: string; error?: string; connected?: string; declined?: string; b?: string; edit?: string; pos?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const brands = await brandsForUser(user);
  const conns = await sql()<Conn[]>`select c.id, c.environment, c.adapter, c.meta_user_name, c.scopes, c.declined_scopes, c.token_type, c.access_tier, c.expires_at, c.data_access_expires_at,
      c.status, c.status_detail, c.last_checked_at, c.created_at, c.created_by,
      (select count(*) from meta_assets a where a.connection_id = c.id)::bigint as assets,
      (select count(*) from meta_assets a where a.connection_id = c.id and a.kind = 'ad_account')::bigint as ad_accounts
    from meta_connections c where c.tenant_id = ${user.tenantId} and c.status <> 'disconnected' order by c.created_at`;
  const usage = new Map(await Promise.all(conns.map(async (c) => [c.id, await usageFor(sql(), c.id)] as const)));
  // each brand ad account of each connection, with one plain line about Meta's activity log (no ids, never Meta's own text)
  const activityLines = brands.length ? await withBrandScope(brands.map((b) => b.id), async (tx) => {
    const rows = await tx<{ connection_id: string; brand_id: string; meta_id: string; name: string }[]>`
      select ma.connection_id, ag.brand_id, ag.meta_id, ma.name from asset_grants ag join meta_assets ma on ma.id = ag.asset_id
      where ag.kind = 'ad_account' and ma.tenant_id = ${user.tenantId} and ag.brand_id = any(${brands.map((b) => b.id)}) order by ma.name`;
    return Promise.all(rows.map(async (a) => {
      return { connectionId: a.connection_id, key: `${a.brand_id}:${a.meta_id}`, name: untrustedText(a.name, 80) || "Ad account", line: await connectionsLine(tx, a.brand_id, a.meta_id) };
    }));
  }) : [];
  const appEnv = env().APP_ENV;
  const isOwner = user.isTenantAdmin || Object.values(user.roles).includes("owner");
  const writeScopes: readonly string[] = SCOPE_SETS.manage;
  const organicScopes: readonly string[] = SCOPE_SETS.organic;
  // brands this person can set up: only a brand's owners may change its Meta assets
  const editable = brands.filter((b) => user.roles[b.id] === "owner");
  const brandNames = new Map(brands.map((b) => [b.id, b.name]));
  const ws = editable.length && conns.length ? await loadWorkspace(user.tenantId) : null;
  const googleConns = await sql()<GoogleConnRow[]>`select id, kind, identity_email, status, status_detail, root_folder_id, last_checked_at, created_at
    from google_connections where tenant_id = ${user.tenantId} and environment = ${appEnv} and status <> 'revoked' order by created_at`;
  const google = googleSignInAvailable();
  const mac = await workerStatus(sql(), appEnv);
  const h = await headers();
  const prefetch = h.get("next-router-prefetch") !== null || h.get("next-router-segment-prefetch") !== null || h.get("purpose") === "prefetch"
    || (h.get("sec-purpose") ?? "").includes("prefetch");
  const pancake = await pancakePanels(editable.map((b) => b.id), user.id, prefetch);
  const posFlash = (id: string) => (sp.pos === "1" && sp.b === id ? { msg: sp.msg, error: sp.error } : {});
  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <div className="mb-6 flex items-center justify-between text-sm">
        <Link href={brands[0] ? `/b/${brands[0].id}` : "/"} className="underline underline-offset-2">Back to brands</Link>
        <form action={logoutAction}><button className="underline underline-offset-2">Sign out</button></form>
      </div>
      <PageHead title="Connections" intro="Meta connections start read-only. Write permissions are asked for only when an owner turns on campaign management, and every brand must still be mapped to its own ad account." />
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
            const hasOrganicNumbers = organicScopes.every((s) => c.scopes.includes(s));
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
                  {(() => {
                    const u = usage.get(c.id)!;
                    const high = u.lastHour >= u.budget.connection * 0.8;
                    return (
                      <div className="sm:col-span-2">
                        <dt className="inline text-ink-soft">Meta calls in the last hour: </dt>
                        <dd className="inline">
                          <span className={high ? "text-amber" : undefined}>{u.lastHour} of {u.budget.connection} we allow ourselves</span>
                          {u.refused ? <span className="text-amber"> · {u.refused} refused by Meta</span> : null}
                          {u.throttled ? <span className="text-stop"> · {u.throttled} throttled</span> : null}
                          <span className="text-ink-soft"> · {u.tier === "standard_access" ? "standard" : "development"} tier limits</span>
                        </dd>
                        {u.paused.map((p) => (
                          <p key={p.lane} className="text-amber">Paused until {when(p.until)} for {p.lane.replace(/^meta:(app:)?/, "")}: {p.reason}</p>
                        ))}
                      </div>
                    );
                  })()}
                  {activityLines.filter((a) => a.connectionId === c.id).map((a) => (
                    <div key={a.key} className="sm:col-span-2"><dt className="inline text-ink-soft">{a.name}: </dt><dd className="inline">{a.line}</dd></div>
                  ))}
                </dl>
                <div className="mt-3 flex flex-wrap gap-3 border-t border-rule pt-3">
                  {c.adapter === "graph" && isOwner && c.status !== "active" ? <a className="underline underline-offset-2" href="/api/meta/oauth/start">Reconnect</a> : null}
                  {c.adapter === "graph" && isOwner && c.status === "active" && !canWrite ? <a className="underline underline-offset-2" href="/api/meta/oauth/start?features=manage">Allow campaign management</a> : null}
                  {c.adapter === "graph" && isOwner && c.status === "active" && !hasOrganicNumbers ? <a className="underline underline-offset-2" href="/api/meta/oauth/start?features=organic">Allow organic numbers</a> : null}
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

      <GoogleDrivePanel conns={googleConns} isOwner={isOwner} unavailable={google.ok ? null : google.reason} />
      <MacWorkerPanel status={mac} appEnv={appEnv} />
      {editable.map((b) => {
        const p = pancake.get(b.id);
        if (!p) return null;
        if ("failed" in p) return <p key={b.id} className="mt-10 text-sm text-stop">Pancake POS · {b.name}: could not be read. The rest of this page is unaffected.</p>;
        return p.data ? <PancakePanel key={b.id} brandName={b.name} data={p.data} secrets={p.secrets} {...posFlash(b.id)} /> : null;
      })}

      {ws ? (
        <section aria-labelledby="brand-assets" className="mt-10">
          <h2 id="brand-assets" className="text-lg font-semibold">Set up each brand</h2>
          <p className="mt-1 max-w-3xl text-sm text-ink-soft">A brand can have several accounts. Each account is one Business Manager, one ad account, one Facebook Page and one pixel, under a name you choose. Pick the Business Manager first; only its ad accounts are listed. An ad account belongs to one account only. A new ad account is checked with Meta, then its reports start syncing, and reports can be viewed per account.</p>
          <div className="mt-4 space-y-4">
            {editable.map((b) => (
              <BrandAssetSetup key={b.id} brandId={b.id} brandName={b.name} data={brandSetup(ws, b.id, brandNames)} canEdit base={`/connections?b=${b.id}`}
                editId={sp.b === b.id ? sp.edit : undefined}
                msg={sp.b === b.id && sp.pos !== "1" ? sp.msg : undefined} error={sp.b === b.id && sp.pos !== "1" ? sp.error : undefined} />
            ))}
          </div>
          <p className="mt-3 text-xs text-ink-soft">Business Managers you are not in still appear when they own an ad account you can use, under their ID. Missing something? Reconnect Meta above and it is looked up again.</p>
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
