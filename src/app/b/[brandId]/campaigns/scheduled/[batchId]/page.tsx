import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, FlashMessages, inputCls, Notice, PageHead, Panel, Tag } from "@/ui/components";
import { LocalTime } from "@/ui/local-time";
import { adsManagerUrl, money, when } from "@/ui/format";
import { BATCH_LABEL, ITEM_LABEL, ITEM_TONE } from "@/ui/schedule-labels";
import { formatLocal } from "@/domain/slots";
import { DELIVERY_NOTES, TERMINAL, getTemplate, listSlotsForTemplate, type ItemRow } from "@/domain/schedule";
import { signedReadUrl } from "@/media/storage";
import { approveBatchAction, cancelBatchAction, cancelItemAction, regenerateHeadlineAction, rescheduleItemAction } from "@/app/actions-schedule";

type Row = ItemRow & { filename: string; thumbnail_key: string | null; hook_tag: string | null; primary_text: string | null; headline: string | null; cta_type: string | null; internal_screening: string | null; evidence: Array<{ claim?: string; start_ms?: number; end_ms?: number }> | null; first3s: string | null };

export default async function Batch({ params, searchParams }: { params: Promise<{ brandId: string; batchId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId, batchId } = await params;
  if (!/^[0-9a-f-]{36}$/.test(batchId)) notFound();
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const data = await brandRead(brandId, async (tx) => {
    const [batch] = await tx<{ id: string; status: string; version: number; source: string; requested_by: string; request_text: string | null; template_id: string; template_version: number; created_at: Date; approved_at: Date | null; approval_note: string | null }[]>`select * from schedule_batches where id = ${batchId} and brand_id = ${brandId}`;
    if (!batch) return null;
    const t = await getTemplate(tx, batch.template_id);
    const items = await tx<Row[]>`select i.*, v.original_filename as filename, v.thumbnail_key, v.first3s_description as first3s, va.hook_tag, va.primary_text, va.headline, va.cta_type, va.internal_screening, va.evidence
      from schedule_items i join videos v on v.id = i.video_id left join variants va on va.id = i.variant_id where i.batch_id = ${batchId} order by i.slot_start nulls last, i.created_at`;
    const events = await tx<{ item_id: string; to_status: string; reason: string; actor: string; created_at: Date; evidence: Record<string, unknown> }[]>`select item_id, to_status, reason, actor, created_at, evidence from schedule_events where item_id = any(${items.map((i) => i.id)}) order by id`;
    const runs = await tx<{ id: string; role: string; status: string; provider: string }[]>`select id, role, status, provider from agent_runs where batch_id = ${batchId} order by created_at`;
    const slots = (await listSlotsForTemplate(tx, t.id, 21)).filter((s) => s.status === "open");
    const [brief] = await tx<{ title: string; opening_line: string; variable_to_change: string; body: string; created_at: Date }[]>`select title, opening_line, variable_to_change, body, created_at from creative_briefs where brand_id = ${brandId} order by created_at desc limit 1`;
    const [page] = await tx<{ name: string }[]>`select name from meta_assets where kind = 'page' and meta_id = ${t.page_meta_id} limit 1`;
    return { batch, t, items, events, runs, slots, brief, pageName: page?.name ?? t.page_meta_id };
  });
  if (!data) notFound();
  const { batch, t, items } = data;
  const thumbs = new Map(await Promise.all(items.filter((i) => i.thumbnail_key).map(async (i) => [i.id, await signedReadUrl(i.thumbnail_key!, 900)] as const)));
  const pending = items.filter((i) => i.status === "review_pending");
  const totalMax = pending.reduce((s, i) => s + BigInt(i.max_commitment_minor), 0n);
  const totalDaily = pending.reduce((s, i) => s + BigInt(i.daily_budget_minor), 0n);
  const canApprove = ctx.role === "owner" || ctx.role === "approver";
  const canOperate = ctx.role !== "viewer";
  const back = `/b/${brandId}/campaigns/scheduled/${batchId}`;
  const simulated = data.runs.some((r) => r.provider === "fixture");
  const hidden = <><input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={back} /></>;

  return (
    <>
      <PageHead title={`Batch: ${items.length} test${items.length === 1 ? "" : "s"}`} intro={<>{t.name} (v{batch.template_version}) · from {batch.source} · {when(batch.created_at)}{batch.request_text ? <> · “{batch.request_text}”</> : null} · <Link className="underline" href={`/b/${brandId}/campaigns/scheduled`}>Schedule</Link></>} />
      <FlashMessages msg={sp.msg} error={sp.error} />
      <div className="mb-4 flex flex-wrap gap-2"><Tag tone={batch.status === "awaiting_approval" ? "warn" : "neutral"}>{BATCH_LABEL[batch.status] ?? batch.status}</Tag><Tag>version {batch.version}</Tag>{simulated ? <Tag tone="warn">Agent output simulated (demo)</Tag> : null}</div>
      {batch.template_version !== t.version ? <Notice tone="warn" title="The template changed">This batch was prepared with version {batch.template_version}; the template is now version {t.version}. Approving re-checks every item against the current template.</Notice> : null}

      <Panel title="What Claude did" className="mb-4">
        {data.runs.length === 0 ? <p className="text-sm text-ink-soft">Queued. Claude starts once the worker picks this batch up.</p> : (
          <ul className="flex flex-wrap gap-2 text-sm">{data.runs.map((r) => <li key={r.id}><Link className="underline" href={`/b/${brandId}/settings/agents/${r.id}`}>{r.role.replace("_", " ")}</Link> <Tag tone={r.status === "completed" ? "ok" : r.status === "failed" ? "stop" : "warn"}>{r.status}</Tag></li>)}</ul>
        )}
        <p className="mt-2 text-xs text-ink-soft">Policy review here is Claude's internal screening only; Meta runs its own ad review after submission. {DELIVERY_NOTES.review}</p>
      </Panel>

      <form id="approve" action={approveBatchAction}>{hidden}<input type="hidden" name="batchId" value={batchId} /><input type="hidden" name="version" value={batch.version} /></form>
      <div className="grid gap-4">
        {items.map((i) => {
          const ev = data.events.filter((e) => e.item_id === i.id);
          const placed = ev.filter((e) => e.to_status === "review_pending").pop();
          const policy = ev.filter((e) => e.reason.startsWith("Policy review")).pop();
          const live = !!i.ad_meta_id;
          return (
            <article key={i.id} id={`item-${i.id}`} className="grid gap-4 rounded-md border border-rule bg-card p-4 md:grid-cols-[16rem_1fr]">
              <div aria-label="Ad preview" className="rounded-lg border border-rule bg-paper p-3 text-sm">
                <p className="text-xs font-medium">{data.pageName} · Sponsored</p>
                <p className="mt-1 whitespace-pre-line text-xs">{i.primary_text ?? "Copy not drafted yet"}</p>
                {thumbs.get(i.id) ? <img src={thumbs.get(i.id)} alt={`First frame of ${i.filename}`} className="mt-2 aspect-[9/16] w-full rounded object-cover" /> : <div className="mt-2 aspect-[9/16] w-full rounded bg-rule" />}
                <div className="mt-2 flex items-center justify-between gap-2"><div><p className="text-[10px] text-ink-soft">{new URL(t.destination_url).host}</p><p className="font-medium">{i.headline ?? "—"}</p></div><span className="rounded bg-rule px-2 py-1 text-xs">{(i.cta_type ?? "LEARN_MORE").replace(/_/g, " ").toLowerCase()}</span></div>
                <p className="mt-2 text-[10px] text-ink-soft">Dashboard preview. Meta's own preview appears in Ads Manager once the paused draft exists.</p>
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2"><Tag tone={ITEM_TONE[i.status]}>{ITEM_LABEL[i.status]}</Tag><Tag>{i.role}</Tag>{i.hook_tag ? <Tag>hook: {i.hook_tag}</Tag> : null}{i.internal_screening ? <Tag tone={i.internal_screening === "passed" ? "ok" : i.internal_screening === "failed" ? "stop" : "warn"}>screening {i.internal_screening.replace("_", " ")}</Tag> : null}</div>
                {i.status_reason ? <p className="mt-1 text-sm">{i.status_reason}</p> : null}
                <dl className="mt-3 grid grid-cols-[10rem_1fr] gap-1 text-sm">
                  <dt className="text-ink-soft">Clip</dt><dd>{i.filename}{i.first3s ? <span className="block text-xs text-ink-soft">First 3 s: {i.first3s}</span> : null}</dd>
                  <dt className="text-ink-soft">Identity</dt><dd>Page {data.pageName} ({t.page_meta_id}){t.ig_meta_id ? ` · Instagram ${t.ig_meta_id}` : ""} · account {t.ad_account_meta_id}</dd>
                  <dt className="text-ink-soft">Destination</dt><dd className="break-all">{t.destination_url}</dd>
                  <dt className="text-ink-soft">Starts</dt><dd>{i.slot_start ? <>{formatLocal(i.slot_start, i.timezone)}<br /><LocalTime iso={i.slot_start.toISOString()} /></> : "Not placed yet"}</dd>
                  <dt className="text-ink-soft">Ends</dt><dd>{i.slot_end ? <>{formatLocal(i.slot_end, i.timezone)}<br /><LocalTime iso={i.slot_end.toISOString()} /></> : "—"}</dd>
                  <dt className="text-ink-soft">Commitment</dt><dd>{money(i.daily_budget_minor, i.currency)} a day; at most {money(i.max_commitment_minor, i.currency)} in total (Meta may spend up to 75% over the daily budget on a given day)</dd>
                  <dt className="text-ink-soft">Change</dt><dd>New isolated test ad set{t.parent_campaign_meta_id ? ` in campaign ${t.parent_campaign_meta_id}` : " and campaign"}, starting and ending on its own schedule. Nothing existing is edited.</dd>
                  <dt className="text-ink-soft">Why</dt><dd className="whitespace-pre-line">{placed?.reason ?? (i.status === "awaiting_capacity" ? "Every approved slot is taken or past the template's end date. It gets the next free slot automatically and comes back to you for approval." : i.status === "draft" ? "Waiting for the Campaign Strategist." : i.status_reason ?? "")}</dd>
                  {policy ? <><dt className="text-ink-soft">Internal policy review</dt><dd>{policy.reason.replace(/^Policy review: /, "")}</dd></> : null}
                  {i.evidence?.length ? <><dt className="text-ink-soft">Claims ↔ footage</dt><dd className="text-xs">{i.evidence.map((e, k) => <span key={k} className="block">{e.claim ?? "line"} @ {((e.start_ms ?? 0) / 1000).toFixed(1)}–{((e.end_ms ?? 0) / 1000).toFixed(1)} s</span>)}</dd></> : null}
                  {live ? <><dt className="text-ink-soft">In Meta</dt><dd>ad set {i.adset_meta_id} · ad {i.ad_meta_id}{i.meta_review ? ` · review: ${i.meta_review}` : ""} · <a className="underline" href={adsManagerUrl(t.ad_account_meta_id, i.campaign_meta_id)} target="_blank" rel="noreferrer">Open in Ads Manager</a></dd></> : null}
                  {i.first_delivery_at ? <><dt className="text-ink-soft">Delivery evidence</dt><dd>First impressions seen in Insights fetched {when(String((i.delivery_evidence as { fetched_at?: string } | null)?.fetched_at ?? i.first_delivery_at))}</dd></> : null}
                </dl>
                {canOperate && !TERMINAL.includes(i.status) ? (
                  <div className="mt-3 flex flex-wrap items-end gap-3 text-sm">
                    {i.status === "review_pending" && canApprove ? <label className="flex items-center gap-1"><input type="checkbox" name="exclude" value={i.id} form="approve" /> Leave this one out</label> : null}
                    {i.status !== "delivering" && !live ? (
                      <>
                        <form action={rescheduleItemAction} className="flex items-end gap-2">{hidden}<input type="hidden" name="itemId" value={i.id} />
                          <select className={`${inputCls} w-56`} name="slotStart" aria-label="Move to slot">{data.slots.map((s) => <option key={s.start.toISOString()} value={s.start.toISOString()}>{s.localLabel}</option>)}</select>
                          <Button tone="quiet">Move</Button>
                        </form>
                        {i.variant_id ? <form action={regenerateHeadlineAction} className="flex items-end gap-2">{hidden}<input type="hidden" name="itemId" value={i.id} /><input className={`${inputCls} w-40`} name="hint" placeholder="Hint (optional)" aria-label="Hint for the new headline" /><Button tone="quiet">New headline</Button></form> : null}
                      </>
                    ) : null}
                    <form action={cancelItemAction}>{hidden}<input type="hidden" name="itemId" value={i.id} /><Button tone="stop">{live ? "Cancel and pause in Meta" : "Cancel"}</Button></form>
                  </div>
                ) : null}
                <details className="mt-2 text-xs"><summary className="cursor-pointer underline">History</summary><ol className="mt-1">{ev.map((e, k) => <li key={k}>{when(e.created_at)} · {ITEM_LABEL[e.to_status] ?? e.to_status} · {e.reason.split("\n")[0]} · {e.actor}</li>)}</ol></details>
              </div>
            </article>
          );
        })}
      </div>

      {pending.length && canApprove ? (
        <Panel title="Approve this batch" className="mt-4">
          <p className="text-sm">{pending.length} test(s) · {money(totalDaily, t.currency)} a day combined · <strong>maximum {money(totalMax, t.currency)}</strong> in total if every test runs its full window.</p>
          <p className="mt-1 text-xs text-ink-soft">Approval is for batch version {batch.version}. Moving a test, changing copy or a new template version cancels this approval. Every test is re-checked before it is sent.</p>
          <div className="mt-2 flex flex-wrap items-end gap-2"><input className={`${inputCls} w-72`} name="note" form="approve" placeholder="Note (optional)" aria-label="Approval note" /><button form="approve" className="rounded bg-mint px-3 py-1.5 text-sm font-medium text-navy">Approve and schedule</button></div>
        </Panel>
      ) : null}
      {canOperate && items.some((i) => !TERMINAL.includes(i.status)) ? (
        <form action={cancelBatchAction} className="mt-4">{hidden}<input type="hidden" name="batchId" value={batchId} /><Button tone="stop">Cancel the whole batch</Button></form>
      ) : null}
      {data.brief ? (
        <Panel title="What to film next" className="mt-6">
          <p className="font-medium">{data.brief.title}</p>
          <p className="mt-1 text-sm">Open with: “{data.brief.opening_line}”. Change only: {data.brief.variable_to_change}.</p>
          <p className="mt-1 whitespace-pre-line text-sm text-ink-soft">{data.brief.body}</p>
        </Panel>
      ) : null}
    </>
  );
}
