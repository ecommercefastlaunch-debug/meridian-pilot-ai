import { requireUser } from "@/server/session";
import { emergencyPauseAction, resumeAutomationAction, savePolicyAction, stopAutomationAction } from "@/app/actions";
import { AUTOPILOT_SELECTABLE } from "@/domain/policy";
import type { EmergencyResult } from "@/domain/emergency";
import { brandRead, envelopeFor, loadBrand } from "@/ui/data";
import { Button, Envelope, Field, FlashMessages, inputCls, Notice, PageHead, Panel, Tag } from "@/ui/components";
import { ACTION_LABEL, money, when } from "@/ui/format";

const MODES = [
  { id: "observe", title: "Observe", text: "Reports and suggestions only. Nothing is ever sent to Meta automatically. Default." },
  { id: "approval", title: "Approval required", text: "Agents propose; an approver or owner approves each exact change before it runs." },
  { id: "autopilot", title: "Autopilot", text: "Only the actions you tick below may run without approval, and only inside every limit on this page." },
];
const dec = (v: bigint | null | undefined) => (v === null || v === undefined ? "" : (Number(v) / 100).toFixed(2));

export default async function Autopilot({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const v = ctx.policy.brand;
  const { versions, runs, managed } = await brandRead(brandId, async (tx) => ({
    versions: await tx<{ version: number; mode: string; created_at: Date; daily_envelope_minor: bigint | null; currency: string | null; autopilot_actions: string[]; name: string | null }[]>`
      select pv.version, pv.mode, pv.created_at, pv.daily_envelope_minor, pv.currency, pv.autopilot_actions, u.name from policy_versions pv join policies p on p.id = pv.policy_id
      left join users u on u.id = pv.created_by where p.brand_id = ${brandId} and p.scope = 'brand' order by pv.version desc limit 10`,
    runs: await tx<{ id: string; status: string; results: EmergencyResult[]; created_at: Date; finished_at: Date | null }[]>`select id, status, results, created_at, finished_at from emergency_runs where brand_id = ${brandId} order by created_at desc limit 3`,
    managed: await tx<{ n: bigint }[]>`select count(*)::bigint as n from meta_objects where brand_id = ${brandId} and level = 'campaign' and management = 'managed'`,
  }));
  const isOwner = ctx.role === "owner";
  const canStop = isOwner || ctx.role === "operator";
  const cur = v?.currency ?? ctx.accounts[0]?.currency ?? "PHP";
  const ro = !isOwner;
  const envCurrency = v?.currency ?? null;
  const envelope = envCurrency ? await envelopeFor(brandId, envCurrency) : null;
  return (
    <>
      <PageHead title="Automation and limits" intro="Spending authority for this brand. Blank limits grant nothing: without a daily envelope, no change can raise spend. Every save creates a new version and voids approvals given under the old one." />
      <FlashMessages msg={sp.msg} error={sp.error} />

      <section aria-label="Daily spend envelope" className="mb-6">
        <Panel title="Daily spend envelope">
          {envelope && envCurrency ? (
            <Envelope label={`${ctx.brand.name}, ${envCurrency}`} currency={envCurrency} limitMinor={v?.daily_envelope_minor ?? null} {...envelope} />
          ) : (
            <p className="text-sm text-ink-soft">No daily envelope is set, so automation cannot raise spend. Set one below.</p>
          )}
          <p className="mt-3 text-xs text-ink-soft">Mode: <strong>{ctx.policy.mode}</strong>. Meta can spend up to 75% over a daily budget on a single day and settles billing on its own schedule, so the envelope is a planning limit, not a billing guarantee.</p>
        </Panel>
      </section>

      <section id="emergency" className="mb-6 grid gap-4 md:grid-cols-2">
        <Panel title="Stop automation">
          <p className="text-sm text-ink-soft">Cancels queued changes and blocks new ones from agents and Autopilot. Ads keep running exactly as they are. People can still make changes by hand.</p>
          {ctx.automationStopped ? (
            <div className="mt-3">
              <Tag tone="stop">stopped</Tag>
              {isOwner ? (
                <form action={resumeAutomationAction} className="mt-2">
                  <input type="hidden" name="brandId" value={brandId} />
                  <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/automation`} />
                  <Button tone="quiet">Resume automation</Button>
                </form>
              ) : <p className="mt-2 text-xs text-ink-soft">Only an owner can resume.</p>}
            </div>
          ) : canStop ? (
            <form action={stopAutomationAction} className="mt-3 flex flex-wrap gap-2">
              <input type="hidden" name="brandId" value={brandId} />
              <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/automation`} />
              <label className="flex-1 text-sm"><span className="sr-only">Reason</span><input name="reason" placeholder="Reason (optional)" className={inputCls} /></label>
              <Button tone="stop">Stop automation</Button>
            </form>
          ) : null}
        </Panel>
        <Panel title="Pause managed delivery">
          <div id="pause-delivery" />
          <p className="text-sm text-ink-soft">Stops automation, then asks Meta to pause each of the {Number(managed[0]?.n ?? 0n)} managed campaign(s) and reads each one back. Monitor-only campaigns are not touched. Anything Meta does not confirm is listed with a link to pause it in Ads Manager.</p>
          {canStop ? (
            <form action={emergencyPauseAction} className="mt-3 flex flex-wrap items-end gap-2">
              <input type="hidden" name="brandId" value={brandId} />
              <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/automation`} />
              <label className="text-sm">Type PAUSE to confirm<input name="confirm" autoComplete="off" className={`${inputCls} mt-1`} /></label>
              <Button tone="stop">Pause managed delivery</Button>
            </form>
          ) : null}
          {runs.map((r) => (
            <div key={r.id} className="mt-4 border-t border-rule pt-3 text-sm">
              <p className="flex items-center gap-2">Run {when(r.created_at)} <Tag tone={r.status === "confirmed" ? "ok" : r.status === "running" ? "warn" : "stop"}>{r.status === "partial" ? "some not confirmed" : r.status}</Tag></p>
              <ul className="mt-1 space-y-0.5">
                {r.results.map((x) => (
                  <li key={x.metaId} className={x.confirmed ? "text-ink-soft" : "text-stop"}>
                    {x.name}: {x.confirmed ? "paused, confirmed by Meta" : <>not confirmed ({x.confirmedStatus ?? "unknown"}{x.error ? `, ${x.error}` : ""}). <a className="underline" href={x.adsManagerUrl} target="_blank" rel="noreferrer">Pause it in Ads Manager</a></>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </Panel>
      </section>

      {ro ? <Notice tone="neutral" title="Only owners can change these settings.">You can see the limits that apply.</Notice> : null}
      {v?.expires_at && v.expires_at < new Date() ? <Notice tone="warn" title="These settings have expired">The brand runs in Observe mode until an owner saves them again.</Notice> : null}

      <form action={savePolicyAction} className="space-y-6">
        <input type="hidden" name="brandId" value={brandId} />
        <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/automation`} />
        <fieldset disabled={ro} className="space-y-6">
          <Panel title={`Mode${v ? ` (version ${v.version})` : ""}`}>
            <div className="grid gap-3 md:grid-cols-3">
              {MODES.map((m) => (
                <label key={m.id} className="flex gap-2 rounded border border-rule p-3 text-sm has-[:checked]:border-steel">
                  <input type="radio" name="mode" value={m.id} defaultChecked={(v?.mode ?? "observe") === m.id} className="mt-1" />
                  <span><strong>{m.title}</strong><span className="block text-ink-soft">{m.text}</span></span>
                </label>
              ))}
            </div>
            <fieldset className="mt-4">
              <legend className="text-sm font-medium">Actions Autopilot may take without approval</legend>
              <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2 text-sm">
                {AUTOPILOT_SELECTABLE.map((a) => (
                  <label key={a} className="flex items-center gap-2"><input type="checkbox" name="autopilotActions" value={a} defaultChecked={v?.autopilot_actions.includes(a)} />{ACTION_LABEL[a]}</label>
                ))}
              </div>
              <p className="mt-1 text-xs text-ink-soft">Ads paused by a person, rejected by Meta, restricted, or emergency-paused are never turned back on automatically, whatever is ticked.</p>
            </fieldset>
          </Panel>

          <Panel title="Money limits">
            <div className="grid gap-4 md:grid-cols-3">
              <Field label="Currency"><input name="currency" defaultValue={cur} maxLength={3} className={inputCls} /></Field>
              <Field label="Daily envelope" hint="Most this brand may spend per day across managed and unmanaged campaigns."><input name="dailyEnvelope" inputMode="decimal" defaultValue={dec(v?.daily_envelope_minor)} className={inputCls} /></Field>
              <Field label="Reserve" hint="Kept free under the envelope for scheduled spend and reporting lag."><input name="reserve" inputMode="decimal" defaultValue={dec(v?.reserve_minor)} className={inputCls} /></Field>
              <Field label="Experiment allocation (per day)"><input name="experimentAllocation" inputMode="decimal" defaultValue={dec(v?.experiment_allocation_minor)} className={inputCls} /></Field>
              <Field label="Largest single increase (amount)"><input name="maxIncrease" inputMode="decimal" defaultValue={dec(v?.max_increase_minor)} className={inputCls} /></Field>
              <Field label="Largest single increase (%)"><input name="maxIncreasePct" inputMode="decimal" defaultValue={v?.max_increase_pct_bp ? (v.max_increase_pct_bp / 100).toString() : ""} className={inputCls} /></Field>
              <Field label={`Target cost per result`}><input name="targetCost" inputMode="decimal" defaultValue={dec(v?.target_cost_minor)} className={inputCls} /></Field>
              <Field label="Minimum spend before judging"><input name="minSpend" inputMode="decimal" defaultValue={dec(v?.min_spend_minor)} className={inputCls} /></Field>
              <Field label="Minimum results before scaling"><input name="minConversions" type="number" min={0} defaultValue={v?.min_conversions ?? ""} className={inputCls} /></Field>
            </div>
          </Panel>

          <Panel title="Timing and allow-lists">
            <div className="grid gap-4 md:grid-cols-3">
              <Field label="Cooldown between changes (hours)"><input name="cooldownHours" type="number" min={1} defaultValue={v?.cooldown_hours ?? 24} className={inputCls} /></Field>
              <Field label="Conversion maturity (hours)" hint="Recent days are not judged until results settle."><input name="maturityHours" type="number" min={24} defaultValue={v?.attribution_maturity_hours ?? 72} className={inputCls} /></Field>
              <Field label="Oldest usable data (minutes)" hint="Older data blocks spend increases."><input name="maxDataAge" type="number" min={30} defaultValue={v?.max_data_age_minutes ?? 120} className={inputCls} /></Field>
              <Field label="Allowed Facebook Page IDs" hint="One per line."><textarea name="allowedPages" rows={2} defaultValue={v?.allowed_page_ids.join("\n")} className={inputCls} /></Field>
              <Field label="Allowed landing page URLs" hint="One per line."><textarea name="allowedDestinations" rows={2} defaultValue={v?.allowed_destinations.join("\n")} className={inputCls} /></Field>
              <Field label="Settings expire on" hint="After this date the brand drops to Observe."><input name="expiresAt" type="date" defaultValue={v?.expires_at ? v.expires_at.toISOString().slice(0, 10) : ""} className={inputCls} /></Field>
            </div>
            <Field label="Note for this version"><input name="notes" className={inputCls} /></Field>
          </Panel>
          {!ro ? <Button>Save as new version</Button> : null}
        </fieldset>
      </form>

      <Panel title="Versions" className="mt-6">
        <ol className="space-y-1 text-sm">
          {versions.map((x) => (
            <li key={x.version}>Version {x.version}: {x.mode}, envelope {money(x.daily_envelope_minor, x.currency)}, autopilot {x.autopilot_actions.length ? x.autopilot_actions.map((a) => ACTION_LABEL[a]?.toLowerCase() ?? a).join(", ") : "none"} · {x.name ?? "system"}, {when(x.created_at)}</li>
          ))}
          {versions.length === 0 ? <li className="text-ink-soft">No settings saved; the brand is in Observe mode.</li> : null}
        </ol>
      </Panel>
    </>
  );
}
