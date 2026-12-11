import Link from "next/link";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, Field, FlashMessages, inputCls, Notice, PageHead, Panel } from "@/ui/components";
import { money } from "@/ui/format";
import { loadAutopilot } from "@/ui/autopilot-data";
import { AutopilotStatus, BudgetSplit, DecisionLine, TestLine } from "@/ui/autopilot";
import {
  pauseAutopilotAction, resumeAutopilotAction, saveAutopilotSettingsAction, saveEconomicsAction, startAutopilotAction, startTestsAction, stopManagedDeliveryAction, suppressTestsAction, linkNotionAction, unlinkNotionAction, addStudyLinksAction, retryStudyAction,
} from "@/app/actions-autopilot";

const dec = (v: bigint | null | undefined) => (v === null || v === undefined ? "" : (Number(v) / 100).toFixed(2).replace(/\.00$/, ""));

export default async function AutopilotPage({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const { v, offers, videos, tactics } = await brandRead(brandId, async (tx) => ({
    v: await loadAutopilot(tx, brandId, 40),
    offers: await tx<{ id: string; name: string; markets: string[] }[]>`select id, name, markets from offers where brand_id = ${brandId} and archived_at is null order by name`,
    videos: await tx<StudyRow[]>`select v.id, v.url, v.title, v.channel, v.status, v.skip_reason, v.transcript_coverage::float as coverage, v.frames_analyzed, v.near_duplicate_of, v.reviewed_at,
      n.summary, n.limitations, n.applicability from study_videos v left join study_notes n on n.video_id = v.id where v.brand_id = ${brandId} order by v.created_at desc limit 40`,
    tactics: await tx<{ key: string; topic: string; claim: string; evidence_strength: string; status: string; n: number }[]>`
      select key, topic, claim, evidence_strength, status, jsonb_array_length(sources)::int as n from study_tactics where brand_id = ${brandId} and status <> 'retired' order by jsonb_array_length(sources) desc, updated_at desc limit 12`,
  }));
  const s = v.settings;
  const isOwner = ctx.role === "owner";
  const canAct = ctx.role !== "viewer";
  const base = `/b/${brandId}/autopilot`;
  const cur = s.currency ?? ctx.accounts[0]?.currency ?? "PHP";
  const maxCpp = v.offers.find((o) => s.offerIds.includes(o.id))?.thresholds?.maxCppMinor ?? null;
  const hidden = (
    <>
      <input type="hidden" name="brandId" value={brandId} />
      <input type="hidden" name="returnTo" value={base} />
    </>
  );
  const active = v.tests.filter((t) => ["launching", "testing", "awaiting_attribution", "ready_to_scale", "scaling", "queued"].includes(t.state));
  const done = v.tests.filter((t) => !active.includes(t));

  return (
    <>
      <PageHead
        title="Autopilot"
        intro="Tests new creatives inside a testing budget, scales the ones that make money and holds the ones that stop paying for themselves. It runs on your Mac worker, only inside the limits you agree here, and every change goes through the same checks as yours."
        actions={<AutopilotStatus v={v} />}
      />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {ctx.automationStopped && s.status === "running" ? <Notice tone="stop" title="Automation is stopped for this brand, so Autopilot makes no changes until it is resumed." /> : null}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <div className="space-y-5">
          <Panel title="Budget" aside={<span className="text-[13px] text-ink-soft">Meta daily budgets; one day can run up to 75% over, the week evens out</span>}>
            <BudgetSplit v={v} />
          </Panel>

          <Panel title="Tests and winners" aside={<span className="text-[13px] text-ink-soft">{v.candidates.eligible} ready to test{v.candidates.blocked ? `, ${v.candidates.blocked} blocked` : ""}</span>}>
            {v.tests.length === 0 ? (
              <p className="text-[14px] text-ink-soft">No tests yet. Each test is one campaign with one ad set and one ad, with its own daily budget, so creatives are compared on equal terms.</p>
            ) : (
              <>
                <ul>{active.map((t) => <TestLine key={t.id} t={t} maxCppMinor={maxCpp} />)}</ul>
                {done.length ? (
                  <details className="mt-2">
                    <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">Finished tests ({done.length})</summary>
                    <ul>{done.map((t) => <TestLine key={t.id} t={t} maxCppMinor={maxCpp} />)}</ul>
                  </details>
                ) : null}
              </>
            )}
            {v.slots.constraint ? <p className="mt-2 text-[13px] text-ink-soft">{v.slots.constraint}</p> : null}
            {canAct && s.status === "running" ? (
              <form action={startTestsAction} className="mt-3 flex flex-wrap items-end gap-2 border-t border-rule pt-3">
                {hidden}
                <input type="hidden" name="nonce" value={crypto.randomUUID()} />
                <Field label="Start tests now">
                  <input name="count" type="number" min={1} max={20} defaultValue={Math.max(1, v.slots.openSlots)} className={`${inputCls} w-24`} />
                </Field>
                <Button tone="quiet" pendingLabel="Starting">Start</Button>
                <p className="w-full text-[13px] text-ink-soft">{v.slots.openSlots} free slot(s) of {money(v.slots.perTestMinor, cur)} a day. Requests beyond that are queued for the next free slot.</p>
              </form>
            ) : null}
          </Panel>

          <Panel title="Decisions">
            {v.decisions.length ? <ul>{v.decisions.map((d) => <DecisionLine key={d.id} d={d} />)}</ul> : <p className="text-[14px] text-ink-soft">Nothing decided yet. Each decision is listed here with its reason, then checked again once the results are in.</p>}
            <p className="mt-2 text-[13px] text-ink-soft">
              Full history in <Link className="text-steel underline" href={`/b/${brandId}/settings/activity`}>Activity history</Link>
              {v.pendingNotion ? <>. {v.pendingNotion} entr{v.pendingNotion === 1 ? "y" : "ies"} waiting to copy to Notion{v.notionLinked ? "" : " once it is connected"}</> : null}.
            </p>
          </Panel>
        </div>

        <div className="space-y-5">
          <Panel title="Controls">
            {s.status === "running" ? (
              <form action={pauseAutopilotAction} className="flex flex-wrap gap-2">
                {hidden}
                <Button tone="quiet">Pause Autopilot</Button>
              </form>
            ) : s.status === "paused" && s.policyVersionId && (isOwner || ctx.role === "approver") ? (
              <form action={resumeAutopilotAction}>{hidden}<Button>Resume Autopilot</Button></form>
            ) : null}
            {isOwner && s.status !== "running" ? (
              <form action={startAutopilotAction} className="mt-2">
                {hidden}
                {v.problems.length ? (
                  <ul className="mb-2 list-disc pl-5 text-[13px] text-amber">{v.problems.map((p) => <li key={p}>{p}</li>)}</ul>
                ) : (
                  <p className="mb-2 text-[13px] text-ink-soft">Starting saves these limits as a new spending policy. Autopilot can then launch tests, pause, resume and change budgets inside them without asking.</p>
                )}
                <Button disabled={v.problems.length > 0}>Start Autopilot</Button>
              </form>
            ) : null}
            <p className="mt-3 text-[13px] text-ink-soft">Pausing cancels queued changes and leaves every ad running as it is.</p>

            {canAct ? (
              <form action={suppressTestsAction} className="mt-4 space-y-2 border-t border-rule pt-3">
                {hidden}
                <Field label="Stop testing until" hint="Running tests pause at the next check; winners keep scaling. Leave empty and save to resume testing.">
                  <input name="until" type="datetime-local" className={inputCls} />
                </Field>
                <Button tone="quiet">Save</Button>
              </form>
            ) : null}

            {isOwner || ctx.role === "operator" ? (
              <form action={stopManagedDeliveryAction} className="mt-4 space-y-2 border-t border-rule pt-3">
                {hidden}
                <Field label="Stop managed delivery" hint="Turns Autopilot off and pauses every managed campaign, reading each one back. Type STOP to confirm.">
                  <input name="confirm" autoComplete="off" className={inputCls} />
                </Field>
                <Button tone="stop">Stop delivery</Button>
              </form>
            ) : null}
          </Panel>

          <Panel title="Limits you agree">
            <form action={saveAutopilotSettingsAction} className="space-y-3">
              {hidden}
              <fieldset disabled={!isOwner} className="space-y-3">
                <fieldset>
                  <legend className="text-sm font-medium">Ad accounts</legend>
                  {ctx.accounts.map((a) => (
                    <label key={a.metaId} className="mt-1 flex min-h-11 items-center gap-2 text-[14px]">
                      <input type="checkbox" name="accountIds" value={a.metaId} defaultChecked={s.accountIds.includes(a.metaId)} />
                      {a.name ?? a.metaId} {a.currency ? <span className="text-ink-soft">({a.currency})</span> : null}
                    </label>
                  ))}
                </fieldset>
                <fieldset>
                  <legend className="text-sm font-medium">Offers</legend>
                  {offers.map((o) => (
                    <label key={o.id} className="mt-1 flex min-h-11 items-center gap-2 text-[14px]">
                      <input type="checkbox" name="offerIds" value={o.id} defaultChecked={s.offerIds.includes(o.id)} />
                      {o.name}
                    </label>
                  ))}
                </fieldset>
                <fieldset>
                  <legend className="text-sm font-medium">Creatives to test</legend>
                  <label className="mt-1 flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="creativeSources" value="drive" defaultChecked={s.creativeSources.includes("drive")} /> Approved files from Drive</label>
                  <label className="flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="creativeSources" value="posts" defaultChecked={s.creativeSources.includes("posts")} /> Existing Page posts</label>
                </fieldset>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Currency"><input name="currency" defaultValue={cur} className={inputCls} /></Field>
                  <Field label="Markets" hint="Country codes"><input name="markets" defaultValue={s.markets.join(", ")} placeholder="PH" className={inputCls} /></Field>
                  <Field label="Total a day"><input name="dailyBudget" inputMode="decimal" defaultValue={dec(s.dailyBudgetMinor)} className={inputCls} /></Field>
                  <Field label="Reserve a day" hint="Never assigned"><input name="reserve" inputMode="decimal" defaultValue={dec(s.reserveMinor)} className={inputCls} /></Field>
                  <Field label="Testing a day"><input name="testAllocation" inputMode="decimal" defaultValue={dec(s.testAllocationMinor)} className={inputCls} /></Field>
                  <Field label="Per test a day"><input name="testDaily" inputMode="decimal" defaultValue={dec(s.testDailyMinor)} className={inputCls} /></Field>
                  <Field label="Most one test spends"><input name="testMaxSpend" inputMode="decimal" defaultValue={dec(s.testMaxSpendMinor)} className={inputCls} /></Field>
                  <Field label="Days per test"><input name="testMaxDays" type="number" min={2} max={30} defaultValue={s.testMaxDays} className={inputCls} /></Field>
                  <Field label="Purchases to scale"><input name="minPurchases" type="number" min={1} max={50} defaultValue={s.minPurchases} className={inputCls} /></Field>
                  <Field label="Wait for late purchases" hint="Hours"><input name="lagHours" type="number" min={0} max={168} defaultValue={s.conversionLagHours} className={inputCls} /></Field>
                  <Field label="Increase per step" hint="%"><input name="scaleStep" type="number" min={5} max={50} defaultValue={s.scaleStepPct} className={inputCls} /></Field>
                  <Field label="Between increases" hint="Hours"><input name="cooldown" type="number" min={24} max={168} defaultValue={s.scaleCooldownHours} className={inputCls} /></Field>
                </div>
                <label className="flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="allowReverse" defaultChecked={s.allowReverse} /> Undo an increase that lost money (otherwise it only stops raising)</label>
                <Field label="Stop Autopilot on" hint="Optional"><input name="stopAt" type="date" defaultValue={s.stopAt ? s.stopAt.toISOString().slice(0, 10) : ""} className={inputCls} /></Field>
              </fieldset>
              {isOwner ? <Button tone="quiet">Save limits</Button> : <p className="text-[13px] text-ink-soft">Only the owner can change spending limits.</p>}
              {isOwner && s.status === "running" ? <p className="text-[13px] text-ink-soft">Changing a spending limit pauses Autopilot until you start it again.</p> : null}
            </form>
          </Panel>

          <Panel title="What an order is worth">
            <p className="mb-3 text-[13px] text-ink-soft">Sets the cost per purchase limit. Price minus refunds, product cost, fees and shipping is what one order leaves before ads; minus the profit you want per order is the most a purchase may cost.</p>
            {v.offers.map((o) => {
              const e = o.economics;
              return (
                <details key={o.id} className="border-t border-rule py-2 first:border-t-0">
                  <summary className="flex min-h-11 cursor-pointer flex-wrap items-baseline justify-between gap-2 text-[14px]">
                    <span className="font-medium">{o.name}</span>
                    <span className="text-ink-soft">{o.thresholds?.maxCppMinor != null ? `CPP limit ${money(o.thresholds.maxCppMinor, o.thresholds.currency)}${o.thresholds.basis === "targets" ? " (target, unverified)" : ""}` : "not set"}</span>
                  </summary>
                  <form action={saveEconomicsAction} className="mt-2 space-y-2">
                    {hidden}
                    <input type="hidden" name="offerId" value={o.id} />
                    <fieldset disabled={!isOwner} className="grid grid-cols-2 gap-3">
                      <Field label="Currency"><input name="currency" defaultValue={e?.currency ?? cur} className={inputCls} /></Field>
                      <Field label="Price paid"><input name="revenue" inputMode="decimal" defaultValue={dec(e?.revenueMinor)} className={inputCls} /></Field>
                      <Field label="Refunds" hint="%"><input name="refundPct" inputMode="decimal" defaultValue={e ? e.refundBp / 100 : ""} className={inputCls} /></Field>
                      <Field label="Product cost"><input name="cogs" inputMode="decimal" defaultValue={dec(e?.cogsMinor)} className={inputCls} /></Field>
                      <Field label="Payment fees"><input name="fees" inputMode="decimal" defaultValue={dec(e?.paymentFeeMinor)} className={inputCls} /></Field>
                      <Field label="Shipping"><input name="fulfillment" inputMode="decimal" defaultValue={dec(e?.fulfillmentMinor)} className={inputCls} /></Field>
                      <Field label="Profit wanted per order"><input name="desired" inputMode="decimal" defaultValue={dec(e?.desiredContributionMinor)} className={inputCls} /></Field>
                      <Field label="Or a target CPP" hint="Optional"><input name="targetCpp" inputMode="decimal" defaultValue={dec(e?.targetCppMinor)} className={inputCls} /></Field>
                      <Field label="Target ROAS" hint="Optional"><input name="targetRoas" inputMode="decimal" defaultValue={e?.targetRoas ?? ""} className={inputCls} /></Field>
                      <label className="col-span-2 flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="costsKnown" defaultChecked={e?.costsKnown ?? false} /> These costs are real (any may be zero)</label>
                    </fieldset>
                    {isOwner ? <Button tone="quiet">Save</Button> : null}
                    {o.thresholds?.note ? <p className="text-[13px] text-ink-soft">{o.thresholds.note}</p> : null}
                  </form>
                </details>
              );
            })}
          </Panel>

          <Panel title="Videos to study" aside={<span className="text-[13px] text-ink-soft">{studyCounts(videos)}</span>}>
            <p className="text-[14px] text-ink-soft">
              Paste YouTube links (here or in Ask Ads Pilot). The Mac worker opens each video like a viewer, reads YouTube&rsquo;s transcript and a few frames, and Claude writes the lesson. Nothing is downloaded; it never looks for other videos. Lessons are ideas to test inside your limits.
            </p>
            {canAct ? (
              <form action={addStudyLinksAction} className="mt-3 space-y-2">
                {hidden}
                <label htmlFor="study-links" className="sr-only">YouTube links</label>
                <textarea id="study-links" name="links" rows={3} required className={inputCls} placeholder="https://www.youtube.com/watch?v=…" />
                <Button tone="quiet">Add videos</Button>
              </form>
            ) : null}
            {videos.length ? (
              <ul className="mt-3 divide-y divide-rule">
                {videos.map((x) => (
                  <li key={x.id} className="py-2 text-[14px]">
                    <div className="flex items-baseline justify-between gap-2">
                      <a href={x.url} target="_blank" rel="noreferrer" className="min-w-0 truncate font-medium underline-offset-2 hover:underline">{x.title ?? x.url}</a>
                      <span className={`shrink-0 text-[13px] ${x.status === "reviewed" ? "text-ledger" : x.status === "skipped" || x.status === "failed" ? "text-amber" : "text-ink-soft"}`}>{STUDY_STATUS[x.status] ?? x.status}</span>
                    </div>
                    {x.channel ? <p className="text-[13px] text-ink-soft">{x.channel}</p> : null}
                    {x.status === "reviewed" ? <p className="text-[13px] text-ink-soft">Transcript {Math.round(x.coverage ?? 0)}% of the video · {x.frames_analyzed} frame(s){x.near_duplicate_of ? " · looks like a video already studied" : ""}</p> : null}
                    {x.skip_reason ? <p className="text-[13px] text-ink-soft">{x.skip_reason}</p> : null}
                    {x.summary ? (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-[13px]">Lesson</summary>
                        <p className="mt-1 whitespace-pre-wrap">{x.summary}</p>
                        {x.limitations?.length ? <p className="mt-1 text-[13px] text-ink-soft">What it does not prove: {x.limitations.join(" ")}</p> : null}
                      </details>
                    ) : null}
                    {canAct && (x.status === "skipped" || x.status === "failed") ? (
                      <form action={retryStudyAction} className="mt-1">{hidden}<input type="hidden" name="videoId" value={x.id} /><Button tone="quiet">Try again</Button></form>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {tactics.length ? (
              <div className="mt-3 border-t border-rule pt-3">
                <h3 className="text-[14px] font-semibold">Ideas to test</h3>
                <ul className="mt-1 space-y-1 text-[14px]">
                  {tactics.map((t) => <li key={t.key}>{t.claim} <span className="text-[13px] text-ink-soft">({t.topic}, {t.evidence_strength}{t.n > 1 ? `, ${t.n} videos` : ""})</span></li>)}
                </ul>
              </div>
            ) : null}
          </Panel>

          <Panel title="Notion Brain" aside={v.notion ? <span className="text-[13px] text-ink-soft">{NOTION_STATUS[v.notion.status] ?? v.notion.status}</span> : null}>
            <p className="text-[14px] text-ink-soft">
              A copy of decisions, daily summaries, offer numbers and research in your Notion. Notion is a notebook here: what is written there never changes budgets or limits.
            </p>
            {v.notion ? (
              <div className="mt-2 space-y-1 text-[14px]">
                <p>Page <a className="underline" href={`https://www.notion.so/${v.notion.pageId.replace(/-/g, "")}`} target="_blank" rel="noreferrer">{v.notion.pageId.slice(0, 8)}…</a>{v.notion.lastSyncAt ? <> · last copied {v.notion.lastSyncAt.toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short" })}</> : null}</p>
                <p className="text-ink-soft">{v.pendingNotion} waiting{v.notion.failed ? `, ${v.notion.failed} gave up after 8 tries` : ""}</p>
                {v.notion.lastError ? <Notice tone="warn" title="Notion">{v.notion.lastError}</Notice> : null}
              </div>
            ) : null}
            {isOwner ? (
              <>
                <form action={linkNotionAction} className="mt-3 space-y-2">
                  {hidden}
                  <Field label="Notion page link" hint="Make a page in Notion, open its ••• menu, Connections, and add the Ads Pilot integration. Then paste the page link here.">
                    <input name="page" required className={inputCls} placeholder="https://www.notion.so/Ads-Pilot-Brain-…" />
                  </Field>
                  <Button tone="quiet">{v.notion ? "Change page" : "Link page"}</Button>
                </form>
                {v.notion ? (
                  <form action={unlinkNotionAction} className="mt-2">
                    {hidden}
                    <Button tone="quiet">Stop copying to Notion</Button>
                  </form>
                ) : null}
              </>
            ) : null}
          </Panel>
        </div>
      </div>
    </>
  );
}

const NOTION_STATUS: Record<string, string> = { setup: "Waiting for the first copy", connected: "Copying", error: "Needs attention" };

interface StudyRow { id: string; url: string; title: string | null; channel: string | null; status: string; skip_reason: string | null; coverage: number | null; frames_analyzed: number; near_duplicate_of: string | null; reviewed_at: Date | null; summary: string | null; limitations: string[] | null; applicability: string | null }
const STUDY_STATUS: Record<string, string> = { queued: "Waiting for the Mac", reviewing: "Watching", reviewed: "Studied", skipped: "Skipped", failed: "Failed" };
function studyCounts(v: StudyRow[]): string {
  if (!v.length) return "";
  const c = (s: string) => v.filter((x) => x.status === s).length;
  return [`${c("reviewed")} studied`, c("skipped") && `${c("skipped")} skipped`, c("failed") && `${c("failed")} failed`, c("queued") + c("reviewing") && `${c("queued") + c("reviewing")} waiting`].filter(Boolean).join(", ");
}
