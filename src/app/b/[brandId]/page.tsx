import Link from "next/link";
import { brandMetrics, derive, presetDef, type Preset } from "@/domain/measurement";
import { requireUser } from "@/server/session";
import { acknowledgeAlertAction } from "@/app/actions";
import { brandRead, envelopeFor, loadBrand } from "@/ui/data";
import { Empty, Envelope, FlashMessages, PageHead, Panel, Stat, Tag } from "@/ui/components";
import { money, num, pct, ago } from "@/ui/format";
import { windowFor } from "@/ui/period";

export default async function Overview({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string; days?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const days = sp.days === "30" ? 30 : 7;
  const w = windowFor(ctx.accounts[0]?.timezone ?? null, days);
  const preset = (ctx.brand.outcome_preset ?? "ecommerce") as Preset;

  const data = await brandRead(brandId, async (tx) => {
    const tracking = await tx<{ signal: string; status: string; detail: string | null; last_event_at: Date | null }[]>`select signal, status, detail, last_event_at from tracking_health where brand_id = ${brandId} order by signal`;
    const paymentTracking = tracking.find((t) => t.signal === "crm:paid_enrollment");
    const def = presetDef(preset, { paymentTracking: paymentTracking ? true : false, crmQualifiedLeads: tracking.some((t) => t.signal === "crm:qualified_lead") });
    const m = await brandMetrics(tx, brandId, w.since, w.until, { level: "account", primaryEvent: def.primary.source === "meta" ? def.primary.event : def.secondary[0]?.event });
    const reach = await tx<{ reach: bigint | null; frequency_milli: bigint | null }[]>`select sum(reach)::bigint as reach, null::bigint as frequency_milli from insights_window
      where brand_id = ${brandId} and level = 'account' and since = ${w.since} and until = ${w.until} having count(*) = 1`;
    const alerts = await tx<{ id: string; severity: string; title: string; body: string; suggested_action: string | null; link: string | null; created_at: Date }[]>`
      select id, severity, title, body, suggested_action, link, created_at from alerts where brand_id = ${brandId} and status = 'open'
      order by case severity when 'critical' then 0 when 'warning' then 1 else 2 end, created_at desc limit 6`;
    return { tracking, def, m, reach: reach[0] ?? null, alerts };
  });
  const { def, m } = data;
  const crmSignal = data.tracking.find((t) => t.signal === `crm:${def.primary.event}`);
  const primaryKnown = def.primary.source === "meta" || crmSignal?.status === "healthy";
  const envCurrency = ctx.policy.brand?.currency ?? null;
  const envelope = envCurrency ? await envelopeFor(brandId, envCurrency) : null;

  return (
    <>
      <PageHead
        title="Overview"
        intro={<>{w.label}. Judged on <strong>{def.primary.label.toLowerCase()}</strong> ({def.label} preset).</>}
        actions={
          <div className="flex gap-1 text-sm" role="group" aria-label="Period">
            {[7, 30].map((d) => (
              <Link key={d} href={`?days=${d}`} aria-current={days === d ? "true" : undefined} className={`rounded border px-2 py-1 ${days === d ? "border-ink bg-ink text-white" : "border-rule bg-card"}`}>{d} days</Link>
            ))}
          </div>
        }
      />
      <FlashMessages msg={sp.msg} error={sp.error} />

      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-4">
          {m.byCurrency.size === 0 ? (
            <Empty title="No delivery in this period">
              {ctx.accounts.length === 0 ? <>Map an ad account on <Link className="underline" href={`/b/${brandId}/setup`}>Brand setup</Link> to start reporting.</> : <>Nothing spent in the mapped accounts. Launch a test from <Link className="underline" href={`/b/${brandId}/launch`}>Launch</Link>.</>}
            </Empty>
          ) : (
            [...m.byCurrency.values()].map((t) => {
              const d = derive(t, def.primary.source === "meta" ? def.primary.event : (def.secondary[0]?.event ?? "purchase"));
              const crm = m.crm[def.primary.event];
              const primaryCount = def.primary.source === "crm" ? (primaryKnown ? (crm?.count ?? 0) : null) : d.conversions;
              const cost = primaryCount && primaryCount > 0 ? Number(t.spendMinor) / primaryCount : null;
              return (
                <Panel key={t.currency} title={`Spend in ${t.currency}`} aside={m.byCurrency.size > 1 ? <span className="text-xs text-ink-soft">Currencies are reported separately</span> : null}>
                  <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                    <Stat label="Spend" value={money(t.spendMinor, t.currency)} />
                    <Stat label={def.primary.label} value={primaryCount === null ? <span className="text-amber">Unknown</span> : num(primaryCount)} note={primaryCount === null ? "Tracking is not healthy. Unknown, not zero." : def.primary.source === "crm" ? `${crm?.matched ?? 0} of ${crm?.count ?? 0} matched to an ad` : "Meta-attributed"} />
                    <Stat label={def.primary.costLabel} value={cost === null ? "Unavailable" : money(Math.round(cost), t.currency)} />
                    <Stat label="Reach (deduplicated)" value={data.reach?.reach !== null && data.reach?.reach !== undefined ? num(data.reach.reach) : "Unavailable"} note="Meta's count for this exact window" />
                    <Stat label="Impressions" value={num(t.impressions)} />
                    <Stat label="Outbound clicks" value={num(t.outboundClicks)} note={`CTR ${pct(d.ctr)}`} />
                    <Stat label="CPM" value={d.cpm === null ? "Unavailable" : money(Math.round(d.cpm), t.currency)} />
                    <Stat label="Hook rate" value={pct(d.hookRate, 1)} note="3-second plays ÷ impressions" />
                    {def.secondary.map((s) => (
                      <Stat key={s.event} label={s.label} value={s.source === "crm" ? num(m.crm[s.event]?.count ?? 0) : num(derive(t, s.event).conversions)} />
                    ))}
                    {def.valueMetric ? <Stat label="Meta-attributed ROAS" value={d.roas === null ? "Unavailable" : d.roas.toFixed(2)} note="Not reconciled revenue" /> : null}
                  </dl>
                  {t.unavailable.size ? <p className="mt-3 text-xs text-ink-soft">Not returned by Meta for this period: {[...t.unavailable].join(", ")}.</p> : null}
                </Panel>
              );
            })
          )}

          <Panel title="Tracking">
            {data.tracking.length === 0 ? (
              <p className="text-sm text-ink-soft">No tracking signals yet. They appear after the first sync and CRM import.</p>
            ) : (
              <ul className="divide-y divide-rule text-sm">
                {data.tracking.map((t) => (
                  <li key={t.signal} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>{t.signal.replace("crm:", "CRM: ").replace(/_/g, " ")}</span>
                    <span className="flex items-center gap-2 text-ink-soft">
                      last event {ago(t.last_event_at)}
                      <Tag tone={t.status === "healthy" ? "ok" : t.status === "down" ? "stop" : "warn"}>{t.status}</Tag>
                    </span>
                    {t.detail && t.status !== "healthy" ? <span className="w-full text-xs text-ink-soft">{t.detail}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title="Daily spend envelope">
            {envelope && envCurrency ? (
              <Envelope label={`${ctx.brand.name}, ${envCurrency}`} currency={envCurrency} limitMinor={ctx.policy.brand?.daily_envelope_minor ?? null} {...envelope} />
            ) : (
              <p className="text-sm text-ink-soft">No limits set, so automation cannot increase spend. Set them on <Link className="underline" href={`/b/${brandId}/autopilot`}>Autopilot</Link>.</p>
            )}
            <p className="mt-3 text-xs text-ink-soft">Mode: <strong>{ctx.policy.mode}</strong>. Meta can spend up to 75% over a daily budget on a single day and settles billing on its own schedule, so the envelope is a planning limit, not a billing guarantee.</p>
          </Panel>

          <Panel title="Needs attention" aside={<Link className="text-sm underline" href={`/b/${brandId}/decisions`}>All decisions</Link>}>
            {data.alerts.length === 0 ? (
              <p className="text-sm text-ink-soft">Nothing open. Alerts appear here when tracking, delivery or a review needs you.</p>
            ) : (
              <ul className="space-y-3">
                {data.alerts.map((a) => (
                  <li key={a.id} className="text-sm">
                    <div className="flex items-start gap-2">
                      <Tag tone={a.severity === "critical" ? "stop" : a.severity === "warning" ? "warn" : "neutral"}>{a.severity}</Tag>
                      <p className="font-medium">{a.title}</p>
                    </div>
                    <p className="mt-1 text-ink-soft">{a.body}</p>
                    {a.suggested_action ? <p className="mt-1"><strong>Next step:</strong> {a.suggested_action}</p> : null}
                    {ctx.role !== "viewer" ? (
                      <form action={acknowledgeAlertAction} className="mt-1">
                        <input type="hidden" name="brandId" value={brandId} />
                        <input type="hidden" name="alertId" value={a.id} />
                        <button className="text-xs underline underline-offset-2">Acknowledge</button>
                      </form>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Ad accounts">
            <ul className="space-y-2 text-sm">
              {ctx.accounts.map((a) => (
                <li key={a.metaId} className="flex flex-wrap justify-between gap-2">
                  <span>{a.name ?? a.metaId} <span className="text-ink-soft">{a.currency}</span></span>
                  <span className="flex gap-1">
                    <Tag tone={a.connection === "active" ? "ok" : "stop"}>{a.connection === "active" ? "connected" : a.connection}</Tag>
                    <Tag tone={a.stale ? "warn" : "ok"}>synced {ago(a.lastSync)}</Tag>
                  </span>
                </li>
              ))}
              {ctx.accounts.length === 0 ? <li className="text-ink-soft">No ad account mapped yet.</li> : null}
            </ul>
          </Panel>
        </div>
      </div>
    </>
  );
}
