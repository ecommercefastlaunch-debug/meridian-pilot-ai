import Link from "next/link";
import { notFound } from "next/navigation";
import { logoutAction, stopAutomationAction } from "@/app/actions";
import { AuthError } from "@/server/auth";
import { requireUser } from "@/server/session";
import { brandsForUser, loadBrand } from "@/ui/data";
import { BrandNav } from "@/ui/nav";
import { ago } from "@/ui/format";

export default async function BrandLayout({ children, params }: { children: React.ReactNode; params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const user = await requireUser();
  let ctx;
  try {
    ctx = await loadBrand(user, brandId);
  } catch (e) {
    if (e instanceof AuthError) notFound();
    throw e;
  }
  const brands = await brandsForUser(user);
  const canStop = ctx.role === "owner" || ctx.role === "operator";
  return (
    <div className="min-h-screen">
      {ctx.brand.is_demo ? (
        <div className="demo-band px-4 py-1 text-center text-sm font-semibold text-ink" role="note">
          DEMO DATA. This brand uses the simulated Meta adapter. Nothing here is real spend or real results.
        </div>
      ) : null}
      <header className="border-b border-rule bg-card">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <Link href="/" className="font-semibold">Ads Autopilot</Link>
          <details className="relative">
            <summary className="cursor-pointer list-none rounded border border-rule px-2 py-1 text-sm">
              {ctx.brand.name} <span className="text-ink-soft">({ctx.role})</span>
            </summary>
            <ul className="absolute z-10 mt-1 min-w-56 rounded border border-rule bg-card py-1 shadow-sm">
              {brands.map((b) => (
                <li key={b.id}><Link className="block px-3 py-1.5 text-sm hover:bg-paper" href={`/b/${b.id}`}>{b.name}{b.is_demo ? " (demo)" : ""}</Link></li>
              ))}
              <li className="border-t border-rule"><Link className="block px-3 py-1.5 text-sm hover:bg-paper" href="/connections">Meta connections</Link></li>
            </ul>
          </details>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {canStop && !ctx.automationStopped ? (
              <form action={stopAutomationAction}>
                <input type="hidden" name="brandId" value={brandId} />
                <input type="hidden" name="returnTo" value={`/b/${brandId}/autopilot`} />
                <button className="rounded border border-stop px-3 py-1.5 text-sm font-medium text-stop hover:bg-stop-soft" title="Cancel queued changes and block new ones. Ads keep running as they are.">
                  Stop automation
                </button>
              </form>
            ) : null}
            {canStop ? (
              <Link href={`/b/${brandId}/autopilot#pause-delivery`} className="rounded bg-stop px-3 py-1.5 text-sm font-medium text-white hover:opacity-90" title="Ask Meta to pause every managed campaign and confirm each one">
                Pause managed delivery
              </Link>
            ) : null}
            <span className="text-sm text-ink-soft">{user.name}</span>
            <form action={logoutAction}><button className="text-sm underline underline-offset-2">Sign out</button></form>
          </div>
        </div>
      </header>
      <div className="mx-auto max-w-7xl px-4">
        {ctx.automationStopped ? (
          <p role="status" className="mt-4 border-l-4 border-stop bg-card px-4 py-2 text-sm">
            <strong>Automation is stopped for this brand.</strong> No changes are sent to Meta. Ads keep delivering as they are. <Link className="underline" href={`/b/${brandId}/autopilot`}>Review on the Autopilot page</Link>
          </p>
        ) : null}
        {ctx.disconnected ? (
          <p role="alert" className="mt-4 border-l-4 border-stop bg-card px-4 py-2 text-sm">
            <strong>Meta is disconnected for {ctx.accounts.filter((a) => a.connection !== "active").map((a) => a.name ?? a.metaId).join(", ")}.</strong> Numbers below are the last saved data and nothing can be changed. <Link className="underline" href="/connections">Reconnect</Link>
          </p>
        ) : ctx.anyStale ? (
          <p role="status" className="mt-4 border-l-4 border-amber bg-card px-4 py-2 text-sm">
            <strong>Data is out of date</strong> for {ctx.accounts.filter((a) => a.stale).map((a) => `${a.name ?? a.metaId} (last sync ${ago(a.lastSync)})`).join(", ")}. Budget increases wait for fresh data.
          </p>
        ) : null}
      </div>
      <div className="mx-auto grid max-w-7xl gap-6 px-4 py-6 md:grid-cols-[11rem_1fr]">
        <aside className="min-w-0"><BrandNav brandId={brandId} pending={ctx.pendingDecisions} critical={ctx.openAlerts.critical} /></aside>
        <main id="main" className="min-w-0">{children}</main>
      </div>
    </div>
  );
}
