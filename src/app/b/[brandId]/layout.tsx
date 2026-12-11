import Link from "next/link";
import { FloatingAssistant } from "@/ui/assistant/floating-assistant";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { logoutAction, stopAutomationAction } from "@/app/actions";
import { AuthError } from "@/server/auth";
import { requireUser } from "@/server/session";
import { brandsForUser, loadBrand } from "@/ui/data";
import { BrandMark } from "@/ui/brand-mark";
import { Icon, NavLinks, ScopeBar } from "@/ui/shell";
import { acctCookie, DAYS_COOKIE, parseSaved } from "@/ui/scope";
import { ago } from "@/ui/format";
import { sql } from "@/lib/db";
import { env } from "@/lib/env";
import { waitingJobs, workerStatus } from "@/ui/worker-status";

const ROLE_LABEL: Record<string, string> = { owner: "Owner", operator: "Operator", approver: "Approver", viewer: "Viewer" };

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
  const jar = await cookies();
  const saved = { days: parseSaved(jar.get(DAYS_COOKIE)?.value) ?? "7", acct: jar.get(acctCookie(brandId))?.value ?? null };
  const canStop = ctx.role === "owner" || ctx.role === "operator";
  const canLaunch = canStop && !ctx.disconnected;
  const base = `/b/${brandId}`;
  const badge = ctx.pendingDecisions + ctx.openAlerts.critical;
  const mac = await workerStatus(sql(), env().APP_ENV);
  const waiting = mac.state === "online" ? 0 : await waitingJobs(sql(), brandId);
  // a Mac that has checked in before and stopped is always worth saying; one that never has, only when work waits
  const macBanner = mac.state === "offline" || (mac.state === "never" && waiting > 0);

  const menuItem = "flex min-h-11 w-full items-center rounded-lg px-3 text-left text-[14px] hover:bg-raised";
  const AccountMenu = ({ placement }: { placement: "rail" | "sheet" }) => (
    <details className="group relative">
      <summary
        className={`flex min-h-11 cursor-pointer list-none flex-col items-center justify-center gap-1 rounded-[10px] text-[12px] font-medium text-ink-soft hover:bg-raised hover:text-ink ${placement === "rail" ? "w-[64px] py-2.5" : "py-1.5"}`}
        aria-label={`Account menu for ${user.name}`}
      >
        <Icon name="account" />
        Account
      </summary>
      <div
        className={`absolute z-40 w-72 rounded-[10px] border border-rule bg-card p-2 shadow-[0_12px_32px_rgba(0,0,0,0.45)] ${
          placement === "rail" ? "bottom-0 left-[76px]" : "bottom-[60px] right-0"
        }`}
      >
        <p className="px-3 pb-2 pt-1 text-[14px]">
          <span className="block font-medium">{user.name}</span>
          <span className="text-ink-soft">{ROLE_LABEL[ctx.role] ?? ctx.role} · {ctx.brand.name}</span>
          <span className="mt-1 flex items-center gap-1.5 text-[13px] text-ink-soft">
            <span aria-hidden className={`inline-block h-2 w-2 rounded-full ${mac.state === "online" ? "bg-ledger" : "bg-stop"}`} />
            {mac.state === "online" ? `Mac online, seen ${ago(mac.lastSeen)}` : mac.state === "offline" ? `Mac offline since ${ago(mac.lastSeen)}` : "No Mac has checked in yet"}
          </span>
        </p>
        <ul className="border-t border-rule pt-1">
          <li><Link className={menuItem} href={`${base}/settings`}>Settings</Link></li>
          <li><Link className={menuItem} href="/connections">Connections</Link></li>
          <li><Link className={menuItem} href={`${base}/settings/activity`}>Activity history</Link></li>
          {canStop && !ctx.automationStopped ? (
            <li>
              <form action={stopAutomationAction}>
                <input type="hidden" name="brandId" value={brandId} />
                <input type="hidden" name="returnTo" value={`${base}/settings/automation`} />
                <button className={`${menuItem} text-stop`} title="Cancel queued changes and block new ones. Ads keep running as they are.">Stop automation</button>
              </form>
            </li>
          ) : null}
          {canStop ? (
            <li><Link className={`${menuItem} text-stop`} href={`${base}/settings/automation#pause-delivery`} title="Ask Meta to pause every managed campaign and confirm each one">Pause managed delivery</Link></li>
          ) : null}
          <li className="mt-1 border-t border-rule pt-1">
            <form action={logoutAction}><button className={menuItem}>Sign out</button></form>
          </li>
        </ul>
      </div>
    </details>
  );

  return (
    <div className="min-h-screen md:pl-[84px]">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-mint focus:px-3 focus:py-2 focus:text-navy">Skip to content</a>
      {ctx.brand.is_demo ? (
        <div className="demo-band px-4 py-1 text-center text-[13px] font-semibold" role="note">
          DEMO DATA. This brand uses the simulated Meta adapter. Nothing here is real spend or real results.
        </div>
      ) : null}

      <nav aria-label="Main" className="fixed inset-y-0 left-0 z-30 hidden w-[84px] flex-col items-center border-r border-rule bg-paper py-4 md:flex">
        <ul className="mt-14 flex flex-col gap-1.5">
          <NavLinks brandId={brandId} badge={badge} variant="rail" />
        </ul>
        <div className="mt-auto">
          <AccountMenu placement="rail" />
        </div>
      </nav>

      <header className="sticky top-0 z-20 border-b border-rule bg-paper/95 backdrop-blur supports-[backdrop-filter]:bg-paper/85">
        <div className="mx-auto flex max-w-[1240px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 md:px-6">
          <Link href={base} className="shrink-0 rounded-lg" aria-label="Ads Pilot home">
            <BrandMark />
          </Link>
          <span aria-hidden className="hidden h-7 w-px bg-rule lg:block" />
          <div className="order-3 w-full min-w-0 lg:order-none lg:w-auto lg:flex-1">
            <Suspense fallback={<div className="h-11" />}>
              <ScopeBar brandId={brandId} brands={brands} accounts={ctx.accounts} saved={saved} acctCookieName={acctCookie(brandId)} />
            </Suspense>
          </div>
          {canLaunch ? (
            <Link href={`${base}/campaigns/new`} className="ml-auto inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-[10px] bg-mint px-4 text-[15px] font-semibold text-navy hover:bg-[#c3f9ea] lg:ml-0">
              <span aria-hidden className="text-lg leading-none">+</span><span>New<span className="hidden sm:inline"> campaign</span></span>
            </Link>
          ) : null}
        </div>
      </header>

      <div className="mx-auto max-w-[1240px] px-4 md:px-6">
        {ctx.automationStopped ? (
          <p role="status" className="mt-4 rounded-r-[10px] border-l-4 border-stop bg-card px-4 py-2.5 text-[14px]">
            <strong>Automation is stopped for this brand.</strong> No changes are sent to Meta. Ads keep delivering as they are. <Link className="text-steel underline" href={`${base}/settings/automation`}>Review automation settings</Link>
          </p>
        ) : null}
        {macBanner ? (
          <p role="status" className="mt-4 rounded-r-[10px] border-l-4 border-amber bg-card px-4 py-2.5 text-[14px]">
            <strong>{mac.state === "offline" ? `The Mac that runs Ads Pilot is offline (last seen ${ago(mac.lastSeen)}).` : "No Mac is running Ads Pilot yet."}</strong>{" "}
            Data refreshes, uploads and sending to Meta wait until it is back{waiting ? ` (${waiting} waiting)` : ""}. Keep it on and awake. <Link className="text-steel underline" href="/connections#mac-worker">Details</Link>
          </p>
        ) : null}
        {ctx.disconnected ? (
          <p role="alert" className="mt-4 rounded-r-[10px] border-l-4 border-stop bg-card px-4 py-2.5 text-[14px]">
            <strong>Meta is disconnected for {ctx.accounts.filter((a) => a.connection !== "active").map((a) => a.name ?? a.metaId).join(", ")}.</strong> Numbers are the last saved data and nothing can be changed. <Link className="text-steel underline" href="/connections">Reconnect</Link>
          </p>
        ) : ctx.anyStale ? (
          <p role="status" className="mt-4 rounded-r-[10px] border-l-4 border-amber bg-card px-4 py-2.5 text-[14px]">
            <strong>Data is out of date</strong> for {ctx.accounts.filter((a) => a.stale).map((a) => `${a.name ?? a.metaId} (last sync ${ago(a.lastSync)})`).join(", ")}. Budget increases wait for fresh data.
          </p>
        ) : null}
      </div>

      <main id="main" className="mx-auto max-w-[1240px] px-4 pb-28 pt-6 md:px-6 md:pb-12">{children}</main>

      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-paper/95 px-2 pb-[max(env(safe-area-inset-bottom),6px)] pt-1.5 backdrop-blur md:hidden">
        <ul className="flex items-stretch gap-1">
          <NavLinks brandId={brandId} badge={badge} variant="bottom" />
          <li className="flex-1"><AccountMenu placement="sheet" /></li>
        </ul>
      </nav>

      {/* one assistant for every brand page; it stays mounted across navigation, so the thread and pending results survive */}
      <Suspense fallback={null}>
        <FloatingAssistant brandId={brandId} userId={user.id} accounts={ctx.accounts.map((a) => ({ metaId: a.metaId, name: a.name }))} acctCookieName={acctCookie(brandId)} />
      </Suspense>
    </div>
  );
}
