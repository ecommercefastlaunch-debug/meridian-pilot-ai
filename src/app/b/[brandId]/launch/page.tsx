import Link from "next/link";
import { requireUser } from "@/server/session";
import { proposeLaunchAction } from "@/app/actions";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, Empty, Field, FlashMessages, inputCls, PageHead, Panel, Tag } from "@/ui/components";
import { money, when } from "@/ui/format";

interface Offer { id: string; name: string; approved_urls: string[]; default_page_meta_id: string | null; conversion_event: string | null; dataset_meta_id: string | null; markets: string[]; currency: string | null }
interface Variant { id: string; label: string; headline: string; video_name: string; internal_screening: string }
interface Launch {
  id: string; status: string; missing_input: string | null; daily_budget_minor: bigint | null; currency: string | null; ad_account_meta_id: string | null; destination_url: string | null;
  check_results: Array<{ key: string; ok: boolean; detail: string }>; proposal_id: string | null; proposal_status: string | null; created_at: Date; experiment_name: string | null;
  steps: Array<{ step_key: string; status: string; error: string | null }> | null;
}

const LAUNCH_STATUS: Record<string, string> = {
  draft: "planned", needs_input: "needs your input", checking: "running checks", ready: "checks passed", creating: "building in Meta (paused)", created_paused: "built and paused, waiting for approval",
  activating: "turning on", active: "running", failed: "failed", blocked: "blocked",
};

export default async function LaunchPage({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const { offers, variants, launches } = await brandRead(brandId, async (tx) => ({
    offers: await tx<Offer[]>`select id, name, approved_urls, default_page_meta_id, conversion_event, dataset_meta_id, markets, currency from offers where brand_id = ${brandId} and archived_at is null order by name`,
    variants: await tx<Variant[]>`select x.id, x.label, x.headline, v.original_filename as video_name, x.internal_screening from variants x join videos v on v.id = x.video_id
      where x.brand_id = ${brandId} and v.status = 'ready' and x.internal_screening = 'passed' and x.meta_review <> 'rejected' order by v.created_at desc, x.label`,
    launches: await tx<Launch[]>`select l.id, l.status, l.missing_input, l.daily_budget_minor, l.currency, l.ad_account_meta_id, l.destination_url, l.check_results, l.proposal_id, p.status as proposal_status,
      l.created_at, e.name as experiment_name,
      (select json_agg(json_build_object('step_key', s.step_key, 'status', s.status, 'error', s.error) order by s.step_key) from launch_steps s where s.launch_id = l.id) as steps
      from launches l left join proposals p on p.id = l.proposal_id left join experiments e on e.id = l.experiment_id
      where l.brand_id = ${brandId} order by l.created_at desc limit 20`,
  }));
  const canLaunch = (ctx.role === "owner" || ctx.role === "operator") && !ctx.disconnected;
  const accounts = ctx.accounts.filter((a) => a.connection === "active");
  const allocation = ctx.policy.brand?.experiment_allocation_minor ?? null;
  const cur = ctx.policy.brand?.currency ?? accounts[0]?.currency ?? "PHP";
  return (
    <>
      <PageHead title="Launch a test" intro="Everything is created paused, read back from Meta and checked. It turns on only after the whole group passes and the launch is approved (or your Autopilot rules allow it)." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {!canLaunch ? (
        <Panel><p className="text-sm text-ink-soft">{ctx.disconnected ? "Reconnect Meta before launching." : "Only owners and operators can start a launch."}</p></Panel>
      ) : offers.length === 0 ? (
        <Empty title="Add an offer first">A launch needs an offer with approved claims, an approved landing page, a Page and a conversion event. Set them up on <Link className="underline" href={`/b/${brandId}/setup`}>Brand setup</Link>.</Empty>
      ) : (
        <form action={proposeLaunchAction} className="grid gap-4 rounded-md border border-rule bg-card p-4 lg:grid-cols-2">
          <input type="hidden" name="brandId" value={brandId} />
          <input type="hidden" name="returnTo" value={`/b/${brandId}/launch`} />
          <input type="hidden" name="currency" value={cur} />
          <fieldset className="space-y-4">
            <legend className="mb-2 font-semibold">1. What and where</legend>
            <Field label="Offer" hint="The Page, landing page, conversion event and market come from the offer's approved settings.">
              <select name="offerId" required className={inputCls}>{offers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
            </Field>
            <ul className="space-y-1 text-xs text-ink-soft">
              {offers.map((o) => (
                <li key={o.id}>
                  <strong className="text-ink">{o.name}:</strong> Page {o.default_page_meta_id ?? <span className="text-stop">not set</span>}, landing page {o.approved_urls.length === 1 ? o.approved_urls[0] : o.approved_urls.length ? `${o.approved_urls.length} approved (pick on setup)` : <span className="text-stop">none approved</span>}, event {o.conversion_event ?? <span className="text-stop">not set</span>}, market {o.markets.join(", ") || <span className="text-stop">not set</span>}
                </li>
              ))}
            </ul>
            <Field label="Ad account" hint={accounts.length > 1 ? "Required when the brand has more than one." : undefined}>
              <select name="adAccountId" className={inputCls}>
                {accounts.length !== 1 ? <option value="">Choose…</option> : null}
                {accounts.map((a) => <option key={a.metaId} value={a.metaId}>{a.name ?? a.metaId} ({a.currency})</option>)}
              </select>
            </Field>
          </fieldset>
          <fieldset className="space-y-4">
            <legend className="mb-2 font-semibold">2. Budget and variants</legend>
            <Field label={`Daily test budget (${cur})`} hint={allocation ? `Leave blank to use the experiment allocation of ${money(allocation, cur)} a day.` : "No experiment allocation is set, so enter a budget. It still has to fit the brand's limits."}>
              <input name="dailyBudget" inputMode="decimal" placeholder={allocation ? (Number(allocation) / 100).toFixed(2) : "1000.00"} className={inputCls} />
            </Field>
            <Field label="Test length (days)"><input name="durationDays" type="number" min={3} max={30} defaultValue={7} className={inputCls} /></Field>
            <div>
              <p className="text-sm font-medium">Variants (screened and ready)</p>
              {variants.length === 0 ? (
                <p className="text-sm text-ink-soft">No ready variants. Upload a video with an offer on <Link className="underline" href={`/b/${brandId}/videos`}>Videos</Link> and review any flagged copy.</p>
              ) : (
                <ul className="mt-1 space-y-1 text-sm">
                  {variants.map((v) => (
                    <li key={v.id}><label className="flex items-start gap-2"><input type="checkbox" name="variantIds" value={v.id} defaultChecked className="mt-1" /><span><strong>{v.label}</strong> “{v.headline}” <span className="text-ink-soft">from {v.video_name}</span></span></label></li>
                  ))}
                </ul>
              )}
              <p className="mt-1 text-xs text-ink-soft">Two or more variants make a directional comparison (Meta decides delivery, so it is not a randomised test).</p>
            </div>
          </fieldset>
          <div className="lg:col-span-2"><Button disabled={variants.length === 0}>Plan and check launch</Button></div>
        </form>
      )}

      <h2 className="mb-3 mt-8 text-lg font-semibold">Launches</h2>
      {launches.length === 0 ? <Empty title="No launches yet" /> : (
        <ul className="space-y-3">
          {launches.map((l) => {
            const steps = l.steps ?? [];
            const failedChecks = l.check_results.filter((c) => !c.ok);
            return (
              <li key={l.id} className="rounded-md border border-rule bg-card p-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium">{l.experiment_name ?? "Launch"} · {money(l.daily_budget_minor, l.currency)} a day · {when(l.created_at)}</p>
                  <Tag tone={l.status === "active" ? "ok" : ["failed", "blocked", "needs_input"].includes(l.status) ? "stop" : "warn"}>{LAUNCH_STATUS[l.status] ?? l.status}</Tag>
                </div>
                {l.missing_input ? <p className="mt-1 text-stop">{l.missing_input}</p> : null}
                {l.check_results.length ? (
                  <details className="mt-2" open={failedChecks.length > 0}>
                    <summary className="cursor-pointer">{l.check_results.length - failedChecks.length} of {l.check_results.length} checks passed</summary>
                    <ul className="mt-1 space-y-0.5">{l.check_results.map((c) => <li key={c.key} className={c.ok ? "text-ink-soft" : "text-stop"}>{c.ok ? "Passed" : "Failed"}: {c.detail}</li>)}</ul>
                  </details>
                ) : null}
                {steps.length ? (
                  <details className="mt-1">
                    <summary className="cursor-pointer">{steps.filter((s) => s.status === "done").length} of {steps.length} objects created and read back</summary>
                    <ul className="mt-1 space-y-0.5">{steps.map((s) => <li key={s.step_key} className={s.status === "done" ? "text-ink-soft" : "text-stop"}>{s.step_key.split(":")[0]}: {s.status}{s.error ? ` (${s.error})` : ""}</li>)}</ul>
                  </details>
                ) : null}
                {l.proposal_id ? <p className="mt-2">Activation: <Link className="underline" href={`/b/${brandId}/decisions`}>{l.proposal_status ?? "pending"}</Link></p> : null}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
