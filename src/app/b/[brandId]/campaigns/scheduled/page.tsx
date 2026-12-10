import Link from "next/link";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, Empty, Field, FlashMessages, inputCls, Notice, PageHead, Panel, Tag } from "@/ui/components";
import { LocalTime } from "@/ui/local-time";
import { money, when } from "@/ui/format";
import { BATCH_LABEL, ITEM_LABEL, ITEM_TONE } from "@/ui/schedule-labels";
import { addDaysLocal, formatLocal, localDate, listSlots } from "@/domain/slots";
import { DELIVERY_NOTES, OCCUPYING, type TemplateRow } from "@/domain/schedule";
import { appNow } from "@/lib/clock";
import { createBatchAction, saveStandingAuthorizationAction, revokeStandingAuthorizationAction, saveTemplateAction } from "@/app/actions-schedule";

const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
type Item = { id: string; batch_id: string; status: string; status_reason: string | null; slot_start: Date | null; slot_end: Date | null; timezone: string; daily_budget_minor: bigint; currency: string; max_commitment_minor: bigint; template_id: string; template: string; video: string; headline: string | null; role: string };

export default async function Schedule({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string; view?: string; status?: string; template?: string; week?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const view = sp.view === "list" ? "list" : "week";
  const data = await brandRead(brandId, async (tx) => {
    const now = await appNow(tx);
    const templates = await tx<(TemplateRow & { offer: string })[]>`select t.*, o.name as offer from launch_templates t join offers o on o.id = t.offer_id where t.brand_id = ${brandId} and t.status = 'active' order by t.created_at`;
    const items = await tx<Item[]>`select i.id, i.batch_id, i.status, i.status_reason, i.slot_start, i.slot_end, i.timezone, i.daily_budget_minor, i.currency, i.max_commitment_minor, i.template_id, i.role,
        t.name as template, v.original_filename as video, va.headline
      from schedule_items i join launch_templates t on t.id = i.template_id join videos v on v.id = i.video_id left join variants va on va.id = i.variant_id
      where i.brand_id = ${brandId} ${sp.status ? tx`and i.status = ${sp.status}` : tx``} ${sp.template ? tx`and i.template_id = ${sp.template}` : tx``}
      order by i.slot_start nulls last limit 300`;
    const batches = await tx<{ id: string; status: string; source: string; created_at: Date; n: number; version: number }[]>`select b.id, b.status, b.source, b.created_at, b.version, (select count(*)::int from schedule_items i where i.batch_id = b.id) as n
      from schedule_batches b where b.brand_id = ${brandId} order by b.created_at desc limit 15`;
    const auths = await tx<{ id: string; template_id: string; template_version: number; max_daily_minor: bigint; max_items_per_week: number; currency: string; expires_at: Date }[]>`
      select id, template_id, template_version, max_daily_minor, max_items_per_week, currency, expires_at from standing_authorizations where brand_id = ${brandId} and revoked_at is null and expires_at > ${now}`;
    const ready = await tx<{ id: string; original_filename: string }[]>`select v.id, v.original_filename from videos v where v.brand_id = ${brandId} and v.status = 'ready' and v.offer_id is not null
      and not exists (select 1 from schedule_items si where si.video_id = v.id and si.status not in ('cancelled','excluded','failed','missed')) order by v.created_at desc limit 30`;
    const offers = await tx<{ id: string; name: string; approved_urls: string[]; default_page_meta_id: string | null; markets: string[] }[]>`select id, name, approved_urls, default_page_meta_id, markets from offers where brand_id = ${brandId} order by name`;
    const pages = await tx<{ meta_id: string }[]>`select meta_id from asset_grants where brand_id = ${brandId} and kind = 'page'`;
    const occupiedBy = (tid: string) => items.filter((i) => i.template_id === tid && OCCUPYING.includes(i.status as never) && i.slot_start && i.slot_end).map((i) => ({ start: i.slot_start!, end: i.slot_end! }));
    const slots = Object.fromEntries(templates.map((t) => [t.id, listSlots(t, occupiedBy(t.id), now, now, 14)]));
    return { now, templates, items, batches, auths, ready, offers, pages, slots };
  });
  const tz = data.templates[0]?.timezone ?? ctx.accounts[0]?.timezone ?? "UTC";
  const weekStart = sp.week && /^\d{4}-\d{2}-\d{2}$/.test(sp.week) ? sp.week : localDate(tz, data.now);
  const days = Array.from({ length: 7 }, (_, i) => addDaysLocal(weekStart, i));
  const q = (patch: Record<string, string | null>) => {
    const u = new URLSearchParams(Object.entries({ view, status: sp.status ?? null, template: sp.template ?? null, week: sp.week ?? null, ...patch }).filter(([, v]) => v) as [string, string][]);
    return `?${u}`;
  };
  const canOperate = ctx.role !== "viewer";
  const isOwner = ctx.role === "owner";

  return (
    <>
      <PageHead title="Scheduled tests" intro="Paid tests with a start and end time, prepared by Claude and sent to Meta only after approval (or a matching standing authorization). Times are shown in the ad account's zone, with your own below." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      <Notice tone="neutral" title="What to expect from Meta">{DELIVERY_NOTES.review} {DELIVERY_NOTES.minute} {DELIVERY_NOTES.insights}</Notice>

      <div className="mb-3 mt-4 flex flex-wrap items-center gap-2 text-sm">
        <Link className={`rounded border px-2 py-1 ${view === "week" ? "border-steel bg-steel/20 text-ink" : "border-rule bg-card"}`} href={q({ view: "week" })}>Week</Link>
        <Link className={`rounded border px-2 py-1 ${view === "list" ? "border-steel bg-steel/20 text-ink" : "border-rule bg-card"}`} href={q({ view: "list" })}>List</Link>
        <form className="ml-auto flex flex-wrap gap-2" action="">
          <input type="hidden" name="view" value={view} />
          <select name="status" defaultValue={sp.status ?? ""} className="rounded border border-rule bg-card px-2 py-1" aria-label="Filter by state"><option value="">All states</option>{Object.entries(ITEM_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <select name="template" defaultValue={sp.template ?? ""} className="rounded border border-rule bg-card px-2 py-1" aria-label="Filter by template"><option value="">All templates</option>{data.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <button className="rounded border border-rule bg-card px-2 py-1">Filter</button>
        </form>
      </div>

      {view === "week" ? (
        <section aria-label="Week calendar" className="mb-6">
          <div className="mb-2 flex items-center gap-3 text-sm">
            <Link className="underline" href={q({ week: addDaysLocal(weekStart, -7) })}>Previous week</Link>
            <span className="font-medium">{days[0]} to {days[6]} ({tz})</span>
            <Link className="underline" href={q({ week: addDaysLocal(weekStart, 7) })}>Next week</Link>
          </div>
          <div className="grid gap-px overflow-x-auto rounded-md border border-rule bg-rule md:grid-cols-7">
            {days.map((d) => {
              const dayItems = data.items.filter((i) => i.slot_start && localDate(i.timezone, i.slot_start) === d);
              const daySlots = Object.entries(data.slots).flatMap(([tid, ss]) => ss.filter((s) => s.status !== "nonexistent" && localDate(tz, s.start) === d).map((s) => ({ ...s, tid })));
              const byStart = new Map<string, number>();
              for (const i of dayItems) if (OCCUPYING.includes(i.status as never)) byStart.set(i.slot_start!.toISOString(), (byStart.get(i.slot_start!.toISOString()) ?? 0) + 1);
              return (
                <div key={d} className="min-h-40 bg-card p-2 text-xs">
                  <p className="mb-1 font-medium">{WD[new Date(`${d}T12:00:00Z`).getUTCDay()]} {d.slice(5)}</p>
                  {daySlots.filter((s) => s.status === "open").map((s) => <p key={`${s.tid}${s.start.toISOString()}`} className="mb-1 rounded border border-dashed border-rule px-1 text-ink-soft">{formatLocal(s.start, tz).slice(-5)} open ({s.freeCapacity} free)</p>)}
                  {dayItems.map((i) => {
                    const t = data.templates.find((x) => x.id === i.template_id);
                    const clash = t && (byStart.get(i.slot_start!.toISOString()) ?? 0) > t.max_simultaneous_tests;
                    return (
                      <Link key={i.id} href={`/b/${brandId}/campaigns/scheduled/${i.batch_id}#item-${i.id}`} className="mb-1 block rounded border border-rule bg-paper p-1 hover:border-steel">
                        <span className="block font-medium">{formatLocal(i.slot_start!, i.timezone).slice(-5)} {i.headline ?? i.video}</span>
                        <Tag tone={ITEM_TONE[i.status]}>{ITEM_LABEL[i.status]}</Tag>{clash ? <Tag tone="stop">Collision</Tag> : null}
                      </Link>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </section>
      ) : (
        <section aria-label="Scheduled tests" className="mb-6 overflow-x-auto rounded-md border border-rule bg-card">
          {data.items.length === 0 ? <Empty title="Nothing scheduled">Create a batch from ready videos below, or drop videos into a Drive inbox folder.</Empty> : (
            <table className="w-full text-left text-sm">
              <thead className="border-b border-rule text-xs text-ink-soft"><tr><th className="p-2">Start (account time)</th><th className="p-2">Test</th><th className="p-2">State</th><th className="p-2">Daily / max</th></tr></thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id} className="border-b border-rule align-top">
                    <td className="p-2">{i.slot_start ? formatLocal(i.slot_start, i.timezone) : "Not placed"}<br /><LocalTime iso={i.slot_start?.toISOString() ?? null} /></td>
                    <td className="p-2"><Link className="underline" href={`/b/${brandId}/campaigns/scheduled/${i.batch_id}#item-${i.id}`}>{i.headline ?? i.video}</Link><br /><span className="text-xs text-ink-soft">{i.template} · {i.role}</span></td>
                    <td className="p-2"><Tag tone={ITEM_TONE[i.status]}>{ITEM_LABEL[i.status]}</Tag>{i.status_reason ? <p className="text-xs text-ink-soft">{i.status_reason}</p> : null}</td>
                    <td className="p-2">{money(i.daily_budget_minor, i.currency)} / {money(i.max_commitment_minor, i.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Batches">
          {data.batches.length === 0 ? <p className="text-sm text-ink-soft">No batches yet.</p> : (
            <ul className="divide-y divide-rule text-sm">
              {data.batches.map((b) => <li key={b.id} className="flex justify-between gap-2 py-2"><Link className="underline" href={`/b/${brandId}/campaigns/scheduled/${b.id}`}>{b.n} video(s) from {b.source}, {when(b.created_at)}</Link><Tag tone={b.status === "awaiting_approval" ? "warn" : b.status.includes("fail") ? "stop" : "neutral"}>{BATCH_LABEL[b.status] ?? b.status}</Tag></li>)}
            </ul>
          )}
        </Panel>
        {canOperate ? (
          <Panel title="Schedule ready videos">
            {data.templates.length === 0 ? <p className="text-sm">Create a launch template first.</p> : data.ready.length === 0 ? <p className="text-sm text-ink-soft">No unscheduled ready videos with an offer.</p> : (
              <form action={createBatchAction} className="grid gap-2">
                <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/campaigns/scheduled`} />
                <fieldset className="grid max-h-40 gap-1 overflow-auto text-sm"><legend className="font-medium">Videos</legend>{data.ready.map((v) => <label key={v.id} className="flex gap-2"><input type="checkbox" name="videoId" value={v.id} />{v.original_filename}</label>)}</fieldset>
                <Field label="Template"><select className={inputCls} name="templateId">{data.templates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.offer})</option>)}</select></Field>
                <Field label="When" hint="“Next eligible slots” lets the Campaign Strategist place them. A specific slot applies to every selected video.">
                  <select className={inputCls} name="when"><option value="next">Next eligible slots</option>{data.templates.flatMap((t) => data.slots[t.id].filter((s) => s.status === "open").map((s) => <option key={`${t.id}${s.start.toISOString()}`} value={s.start.toISOString()}>{t.name}: {s.localLabel}</option>))}</select>
                </Field>
                <Button>Prepare batch</Button>
              </form>
            )}
          </Panel>
        ) : null}
      </div>

      <h2 className="mb-2 mt-8 text-lg font-semibold">Launch templates</h2>
      <div className="grid gap-4 lg:grid-cols-2">
        {data.templates.map((t) => {
          const auth = data.auths.find((a) => a.template_id === t.id);
          const blocked = data.slots[t.id].filter((s) => s.status !== "open" && s.status !== "full").slice(0, 3);
          return (
            <Panel key={t.id} title={`${t.name} · v${t.version}`} aside={<Tag>{t.offer}</Tag>}>
              <dl className="grid grid-cols-[10rem_1fr] gap-1 text-sm">
                <dt className="text-ink-soft">Account / Page</dt><dd>{t.ad_account_meta_id} · {t.page_meta_id}</dd>
                <dt className="text-ink-soft">Objective / event</dt><dd>{t.objective} · {t.conversion_event}</dd>
                <dt className="text-ink-soft">Destination</dt><dd className="break-all">{t.destination_url}</dd>
                <dt className="text-ink-soft">Slots</dt><dd>{t.slot_rules.map((r) => `${WD[r.weekday]} ${r.time}`).join(", ")} ({t.timezone})</dd>
                <dt className="text-ink-soft">Each test</dt><dd>{money(t.test_daily_budget_minor, t.currency)}/day for {t.duration_hours} h; up to {t.max_simultaneous_tests} at once</dd>
                <dt className="text-ink-soft">Review lead</dt><dd>{t.review_lead_hours} h before start</dd>
                <dt className="text-ink-soft">Missed slot</dt><dd>{t.missed_slot_behavior === "hold" ? "Hold and tell me" : "Deliver within the original window only"}</dd>
                <dt className="text-ink-soft">Ad set</dt><dd>{t.parent_campaign_meta_id ? `New isolated test ad set in campaign ${t.parent_campaign_meta_id}` : "New paused test campaign + ad set per test"}</dd>
                <dt className="text-ink-soft">Expires</dt><dd>{t.expires_at ? when(t.expires_at) : "No end date"}</dd>
                <dt className="text-ink-soft">Standing authorization</dt><dd>{auth ? `Up to ${money(auth.max_daily_minor, auth.currency)}/day, ${auth.max_items_per_week} tests/week, until ${when(auth.expires_at)}${auth.template_version !== t.version ? " (for an older version: inactive)" : ""}` : "None: every batch needs a person's approval"}</dd>
              </dl>
              {blocked.length ? <ul className="mt-2 text-xs text-ink-soft">{blocked.map((s) => <li key={s.localLabel}>{s.localLabel}: {s.reason}</li>)}</ul> : null}
              {isOwner ? (
                <details className="mt-3 text-sm">
                  <summary className="cursor-pointer underline">Standing authorization</summary>
                  <form action={saveStandingAuthorizationAction} className="mt-2 grid gap-2">
                    <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/campaigns/scheduled`} /><input type="hidden" name="templateId" value={t.id} />
                    <Field label={`Max daily budget per test (${t.currency})`}><input className={inputCls} name="maxDaily" inputMode="decimal" required /></Field>
                    <Field label="Max tests per 7 days"><input className={inputCls} name="perWeek" inputMode="numeric" defaultValue={2} /></Field>
                    <Field label="Valid for (days)"><input className={inputCls} name="days" inputMode="numeric" defaultValue={30} /></Field>
                    <p className="text-xs text-ink-soft">Applies only to this template version, only in Autopilot with “Schedule paid test” enabled, and never to items flagged for human review. Uploading a file or picking a slot never grants spend authority.</p>
                    <Button>Save authorization</Button>
                  </form>
                  {auth ? <form action={revokeStandingAuthorizationAction} className="mt-2"><input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/campaigns/scheduled`} /><input type="hidden" name="authId" value={auth.id} /><Button tone="stop">Revoke</Button></form> : null}
                </details>
              ) : null}
            </Panel>
          );
        })}
        {isOwner ? (
          <Panel title="New launch template">
            <form action={saveTemplateAction} className="grid gap-2">
              <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/campaigns/scheduled`} />
              <Field label="Name"><input className={inputCls} name="name" required /></Field>
              <Field label="Offer"><select className={inputCls} name="offerId">{data.offers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>
              <Field label="Ad account"><select className={inputCls} name="adAccountId">{ctx.accounts.map((a) => <option key={a.metaId} value={a.metaId}>{a.name ?? a.metaId} ({a.currency} · {a.timezone})</option>)}</select></Field>
              <Field label="Currency (must match the account)"><input className={inputCls} name="currency" defaultValue={ctx.accounts[0]?.currency ?? ""} required /></Field>
              <Field label="Page"><select className={inputCls} name="pageId">{data.pages.map((p) => <option key={p.meta_id} value={p.meta_id}>{p.meta_id}</option>)}</select></Field>
              <Field label="Destination URL" hint="Must be one of the offer's approved URLs."><select className={inputCls} name="destinationUrl">{data.offers.flatMap((o) => o.approved_urls.map((u) => <option key={`${o.id}${u}`} value={u}>{u}</option>))}</select></Field>
              <Field label="Countries" hint="Blank = the offer's markets."><input className={inputCls} name="countries" /></Field>
              <Field label="Test daily budget"><input className={inputCls} name="dailyBudget" inputMode="decimal" required /></Field>
              <Field label="Slots (account time)" hint="For example: Mon 19:00, Wed 19:00"><input className={inputCls} name="slots" required /></Field>
              <Field label="Duration (hours)"><input className={inputCls} name="durationHours" inputMode="numeric" defaultValue={72} /></Field>
              <Field label="Review lead (hours)"><input className={inputCls} name="reviewLeadHours" inputMode="numeric" defaultValue={24} /></Field>
              <Field label="Max simultaneous tests"><input className={inputCls} name="maxTests" inputMode="numeric" defaultValue={2} /></Field>
              <Field label="If a slot is missed"><select className={inputCls} name="missed"><option value="hold">Hold and tell me</option><option value="deliver_within_window">Start late, but end at the original end time</option></select></Field>
              <Field label="Existing ABO campaign id (optional)" hint="Test ad sets go inside it; its budget and schedule are never changed."><input className={inputCls} name="parentCampaignId" /></Field>
              <Field label="Template expires on (optional)"><input className={inputCls} type="date" name="expiresOn" /></Field>
              <Button>Save template</Button>
            </form>
          </Panel>
        ) : null}
      </div>
    </>
  );
}
