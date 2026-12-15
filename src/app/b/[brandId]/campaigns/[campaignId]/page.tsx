import Link from "next/link";
import { notFound } from "next/navigation";
import type { Preset } from "@/domain/measurement";
import { manualChangeAction, optInAction, optOutAction } from "@/app/actions";
import { signedReadUrl } from "@/media/storage";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { BTN, FlashMessages, Tag } from "@/ui/components";
import { BackToList, FocusReturn } from "@/ui/dialog";
import { loadCampaigns, resultOf, statusOf } from "@/ui/campaign-data";
import { loadReviewQueue, ReviewPanel, ReviewRow } from "@/ui/review";
import { readScope } from "@/ui/scope";
import { SubmitButton } from "@/ui/submit-button";
import { adsManagerUrl, ago, money, num, pct, when } from "@/ui/format";
import { attributionChoices, audienceTests } from "@/audience/monitor";
import { AudienceTests } from "@/ui/audience-tests";
import { appNow } from "@/lib/clock";
import { sourceLine } from "@/cycle/numbers";
import { campaignEvidence, campaignLines, EVIDENCE_HEADING, NO_EVIDENCE } from "@/ui/campaign-decisions";
import { posCampaignPage } from "@/ui/pos-data";
import { PosAdTable } from "@/ui/pos-blocks";

interface Child {
  meta_id: string;
  parent_meta_id: string | null;
  level: "adset" | "ad";
  name: string;
  status: string | null;
  effective_status: string | null;
  daily_budget_minor: bigint | null;
  lifetime_budget_minor: bigint | null;
  is_budget_owner: boolean;
  management: string;
  pause_reason: string | null;
  review_feedback: Record<string, unknown> | null;
  spend: bigint | null;
  purchases: bigint | null;
  leads: bigint | null;
  registrations: bigint | null;
  days: number;
  thumbnail_key: string | null;
  headline: string | null;
  variant_label: string | null;
  video_name: string | null;
}

const EXP_STATUS: Record<string, string> = { planned: "planned", running: "running", evaluating: "evaluating", concluded: "concluded", stopped: "stopped" };

type SP = { msg?: string; error?: string; review?: string; days?: string; acct?: string; q?: string; status?: string; col?: string; attr?: string };

export default async function CampaignDetail({ params, searchParams }: { params: Promise<{ brandId: string; campaignId: string }>; searchParams: Promise<SP> }) {
  const { brandId, campaignId: raw } = await params;
  const campaignId = decodeURIComponent(raw);
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const scope = await readScope(brandId, ctx.accounts, sp);
  const preset = (ctx.brand.outcome_preset ?? "ecommerce") as Preset;
  const allAccounts = ctx.accounts.map((a) => a.metaId);

  const data = await brandRead(brandId, async (tx) => {
    const [c] = await loadCampaigns(tx, brandId, allAccounts, scope.w.since, scope.w.until, campaignId);
    if (!c) return null;
    const children = await tx<Child[]>`
      select o.meta_id, o.parent_meta_id, o.level, o.name, o.status, o.effective_status, o.daily_budget_minor, o.lifetime_budget_minor, o.is_budget_owner, o.management,
        o.pause_reason, o.review_feedback, i.spend, i.purchases, i.leads, i.registrations, coalesce(i.days, 0)::int as days,
        cr.thumbnail_key, cr.headline, cr.label as variant_label, cr.original_filename as video_name
      from meta_objects o
      left join lateral (
        select sum(d.spend_minor)::bigint as spend, sum(coalesce((d.actions->>'purchase')::bigint, 0))::bigint as purchases, sum(coalesce((d.actions->>'lead')::bigint, 0))::bigint as leads,
          sum(coalesce((d.actions->>'complete_registration')::bigint, 0))::bigint as registrations, count(*) as days
        from insights_daily d where d.brand_id = o.brand_id and d.level = o.level and d.object_meta_id = o.meta_id and d.date between ${scope.w.since} and ${scope.w.until}
      ) i on true
      left join lateral (
        select v.thumbnail_key, va.headline, va.label, v.original_filename from launch_steps s
        join variants va on va.id = nullif(split_part(s.step_key, ':', 2), '')::uuid join videos v on v.id = va.video_id
        where o.level = 'ad' and s.brand_id = o.brand_id and s.meta_id = o.meta_id and s.step_key like 'ad:%' limit 1
      ) cr on true
      where o.brand_id = ${brandId} and o.campaign_meta_id = ${campaignId} and o.meta_id <> ${campaignId} and o.level in ('adset', 'ad')
        and coalesce(o.effective_status, '') not in ('DELETED', 'ARCHIVED')
      order by o.level, o.name`;
    const ids = [campaignId, ...children.map((x) => x.meta_id)];
    const queue = (await loadReviewQueue(tx, brandId, allAccounts)).filter((i) => i.kind === "decision" && i.d.target_meta_id && ids.includes(i.d.target_meta_id));
    const experiments = await tx<{ id: string; name: string; status: string; outcome: string | null; hypothesis: string; ends_at: Date | null }[]>`
      select distinct e.id, e.name, e.status, e.outcome, e.hypothesis, e.ends_at from experiments e
      join launches l on l.experiment_id = e.id join launch_steps s on s.launch_id = l.id and s.step_key = 'campaign' and s.meta_id = ${campaignId}
      where e.brand_id = ${brandId}`;
    const history = await tx<{ id: bigint; actor: string; action: string; target: string | null; created_at: Date; actor_name: string | null }[]>`
      select a.id, a.actor, a.action, a.target, a.created_at, u.name as actor_name from audit_log a
      left join users u on a.actor like 'user:%' and u.id::text = substring(a.actor from 6)
      where a.brand_id = ${brandId} and (a.target = any(${ids}) or a.detail->>'campaign_meta_id' = ${campaignId}) order by a.id desc limit 15`;
    const attrChoices = await attributionChoices(tx, brandId);
    const attribution = sp.attr && attrChoices.includes(sp.attr) ? sp.attr : attrChoices.includes("account_default") ? "account_default" : attrChoices[0];
    const tests = await audienceTests(tx, brandId, { campaignMetaId: campaignId, accountIds: scope.accountIds, since: scope.w.since, until: scope.w.until, attribution });
    const learnings = tests.length ? await tx<{ version: number; batch_id: string | null; finding: string; created_at: Date }[]>`select version, batch_id, finding, created_at from media_learnings where brand_id = ${brandId} and batch_id = any(${tests.map((g) => g.batchId)}) order by version` : [];
    // the evidence (D19): the last decision records of this campaign's ad sets, its last increase and where the figures come from
    const now = await appNow(tx);
    const evidence = {
      items: await campaignEvidence(tx, brandId, campaignId, { viewer: { role: ctx.role, userId: user.id } }),
      line: (await campaignLines(tx, brandId, [c.ad_account_meta_id], now, { viewer: { role: ctx.role, userId: user.id }, campaignMetaId: campaignId })).get(campaignId) ?? null,
      source: await sourceLine(tx, brandId, [c.ad_account_meta_id], now),
    };
    // Pancake POS (sales attribution): this campaign's ads with the orders matched to them, read only (also for campaigns made in Ads Manager)
    const pos = await posCampaignPage(tx, brandId, { accountIds: [c.ad_account_meta_id], from: scope.w.since, to: scope.w.until, campaignId }, now);
    return { c, children, queue, experiments, history, tests, attribution, attrChoices, learnings, evidence, pos };
  });
  if (!data) notFound();
  const { c, children, queue, experiments, history, tests, attribution, attrChoices, learnings, evidence, pos } = data;
  const thumbs = new Map(await Promise.all(children.filter((x) => x.thumbnail_key).map(async (x) => [x.meta_id, await signedReadUrl(x.thumbnail_key!, 900)] as const)));

  const acct = ctx.accounts.find((a) => a.metaId === c.ad_account_meta_id);
  const st = statusOf(c);
  const r = resultOf(c, preset);
  const cpr = r.count !== null && r.count > 0n && c.spend ? c.spend / r.count : null;
  const roleCanChange = (ctx.role === "owner" || ctx.role === "operator") && !ctx.disconnected;
  const accountSelected = ctx.accounts.length === 1 || scope.account?.metaId === c.ad_account_meta_id;
  const canChange = roleCanChange && accountSelected;
  const base = `/b/${brandId}/campaigns`;
  const listQs = (() => {
    const u = new URLSearchParams();
    for (const k of ["q", "status", "col", "days", "acct"] as const) if (sp[k]) u.set(k, sp[k]!);
    const s = u.toString();
    return s ? `?${s}` : "";
  })();
  const here = `${base}/${encodeURIComponent(campaignId)}${listQs}`;
  const withReview = (key: string) => `${here}${listQs ? "&" : "?"}review=${encodeURIComponent(key)}`;
  const open = sp.review ? queue.find((i) => i.key === sp.review) ?? null : null;
  const adsets = children.filter((x) => x.level === "adset");
  const adsOf = (id: string) => children.filter((x) => x.level === "ad" && x.parent_meta_id === id);

  const hidden = (o: { meta_id: string; level: string }) => (
    <>
      <input type="hidden" name="brandId" value={brandId} />
      <input type="hidden" name="returnTo" value={here} />
      <input type="hidden" name="metaId" value={o.meta_id} />
      <input type="hidden" name="level" value={o.level} />
      <input type="hidden" name="adAccountId" value={c.ad_account_meta_id} />
      <input type="hidden" name="currency" value={c.currency ?? ""} />
    </>
  );
  const small = "inline-flex min-h-11 items-center rounded-[10px] border border-rule px-3 text-[14px] hover:border-steel disabled:opacity-50";
  const Controls = ({ o }: { o: { meta_id: string; level: string; status: string | null; management: string; pause_reason: string | null; is_budget_owner: boolean; daily_budget_minor: bigint | null; name: string } }) => {
    if (!canChange) return null;
    const managed = o.management === "managed";
    return (
      <div className="flex flex-wrap items-center gap-2">
        {o.status === "ACTIVE" ? (
          <form action={manualChangeAction}>{hidden(o)}<input type="hidden" name="action" value="pause" /><SubmitButton className={small} pendingLabel="Pausing…">Pause</SubmitButton></form>
        ) : managed && !o.pause_reason?.match(/rejected|restricted/) ? (
          <form action={manualChangeAction}>{hidden(o)}<input type="hidden" name="action" value="resume" /><SubmitButton className={small} pendingLabel="Sending…">Resume</SubmitButton></form>
        ) : null}
        {o.is_budget_owner && o.daily_budget_minor !== null && managed ? (
          <form action={manualChangeAction} className="flex items-center gap-1.5">
            {hidden(o)}
            <input type="hidden" name="action" value="change_budget" />
            <label>
              <span className="sr-only">New daily budget for {o.name} in {c.currency}</span>
              <input name="newBudget" inputMode="decimal" placeholder={`New daily budget (${c.currency ?? ""})`} className="min-h-11 w-48 rounded-[10px] border border-rule bg-paper px-3 text-[14px]" />
            </label>
            <SubmitButton className={small} pendingLabel="Saving…">Set budget</SubmitButton>
          </form>
        ) : null}
      </div>
    );
  };
  const resultsFor = (x: Child) => {
    const rr = resultOf({ objective: c.objective, purchases: x.purchases, leads: x.leads, registrations: x.registrations, days: x.days }, preset);
    return rr.count === null ? "—" : `${num(rr.count)} ${rr.unit}`;
  };

  return (
    <>
      <BackToList fallback={`${base}${listQs}`} className="mb-3 inline-flex min-h-11 items-center gap-1.5 text-[14px] text-steel hover:underline">
        <span aria-hidden>←</span> Campaigns
      </BackToList>
      <header className="mb-4">
        <h1 className="break-words text-[28px] font-semibold leading-tight tracking-[-0.01em]">{c.name}</h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[14px] text-ink-soft">
          <Tag tone={st.key === "active" ? "ok" : st.key === "issues" ? "stop" : "neutral"}>{st.label}</Tag>
          <Tag tone={c.management === "managed" ? "ok" : "neutral"}>{c.management === "managed" ? "Managed" : "Monitor-only"}</Tag>
          <span>{acct?.name ?? c.ad_account_meta_id} · {c.currency ?? "currency unknown"} · {acct?.timezone ?? "time zone unknown"} · synced {ago(acct?.lastSync)}</span>
          <a className="text-steel underline-offset-2 hover:underline" target="_blank" rel="noreferrer" href={adsManagerUrl(c.ad_account_meta_id, c.meta_id)}>Open in Ads Manager</a>
        </p>
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />

      {roleCanChange && !accountSelected ? (
        <p role="status" className="mb-4 rounded-[10px] border border-rule bg-card px-4 py-3 text-[14px]">
          You are viewing all accounts, so this is read-only. <Link className="text-steel underline" href={`${here}${listQs ? "&" : "?"}acct=${encodeURIComponent(c.ad_account_meta_id)}`}>Work in {acct?.name ?? c.ad_account_meta_id}</Link> to make changes.
        </p>
      ) : null}

      <dl className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-[10px] border border-rule bg-rule md:grid-cols-5">
        {[
          ["Spend", c.days ? money(c.spend ?? 0n, c.currency) : "No data"],
          ["Results", r.count === null ? (c.days ? "Not comparable" : "No data") : `${num(r.count)} ${r.unit}`],
          ["Cost per result", cpr === null ? "—" : money(cpr, c.currency)],
          ["CTR", c.days && c.impressions ? pct(Number(c.clicks ?? 0n) / Number(c.impressions)) : "—"],
          ["Daily budget", c.is_budget_owner ? money(c.daily_budget_minor ?? c.lifetime_budget_minor, c.currency) : c.adset_daily_budget_minor !== null ? money(c.adset_daily_budget_minor, c.currency) : "—"],
        ].map(([k, v], i) => (
          <div key={k} className={`min-w-0 bg-card px-5 py-3.5 ${i === 4 ? "col-span-2 md:col-span-1" : ""}`}>
            <dt className="text-[13px] text-ink-soft">{k}</dt>
            <dd className="mt-0.5 text-[20px] font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="-mt-4 mb-6 text-[13px] text-ink-soft">{scope.rangeLabel} · stored data, Meta-attributed</p>

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <Controls o={{ ...c, level: "campaign" }} />
        {ctx.role === "owner" ? (
          <form action={c.management === "managed" ? optOutAction : optInAction}>
            <input type="hidden" name="brandId" value={brandId} />
            <input type="hidden" name="returnTo" value={here} />
            <input type="hidden" name="campaignId" value={c.meta_id} />
            <SubmitButton className={BTN.quiet} pendingLabel="Saving…">{c.management === "managed" ? "Make monitor-only" : "Let automation manage this campaign"}</SubmitButton>
          </form>
        ) : null}
      </div>

      {pos.on ? <PosAdTable report={pos.report} shadow={pos.shadow} error={pos.error} currency={c.currency} /> : null}

      <section id="review" aria-labelledby="c-review" className="mb-7 scroll-mt-24">
        <h2 id="c-review" className="mb-1 text-[19px] font-semibold">Needs review {queue.length ? <span className="text-[15px] font-normal text-ink-soft">{queue.length}</span> : null}</h2>
        {queue.length ? (
          <ul className="rounded-[10px] border border-rule bg-card px-5">{queue.map((item) => <ReviewRow key={item.key} item={item} href={withReview(item.key)} />)}</ul>
        ) : (
          <p className="text-[14px] text-ink-soft">Nothing open for this campaign.</p>
        )}
      </section>

      <section id="evidence" aria-labelledby="c-evidence" className="mb-7 scroll-mt-24">
        <h2 id="c-evidence" className="mb-1 text-[19px] font-semibold">{EVIDENCE_HEADING}</h2>
        <p className="mb-2 text-[13px] text-ink-soft">{evidence.source}</p>
        {evidence.line ? (
          <p className="mb-2 flex flex-col gap-0.5 text-[14px] md:block">
            {evidence.line.managed ? <span className="text-ink-soft md:mr-1.5">Last increase</span> : null}
            <span className="break-words">{evidence.line.text}</span>
          </p>
        ) : null}
        {evidence.items.length ? (
          <ol className="rounded-[10px] border border-rule bg-card px-4 text-[14px] md:px-5">
            {evidence.items.map((e, i) => (
              <li key={i} className="border-t border-rule py-3 first:border-t-0">
                <p className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="min-w-0 break-words font-medium">{e.status}</span>
                  <span className="text-[13px] text-ink-soft">{e.when}</span>
                </p>
                <p className="mt-0.5 break-words">{e.text}</p>
                <dl className="mt-1.5 grid gap-x-4 gap-y-1 text-[13px] sm:grid-cols-[8rem_1fr]">
                  {e.audience ? <EvidencePair label="Audience">{e.audience}</EvidencePair> : null}
                  {e.figures ? <EvidencePair label="Figures">{e.figures}</EvidencePair> : null}
                  {e.failedChecks ? <EvidencePair label="Checks">{e.failedChecks}</EvidencePair> : null}
                  {e.choice ? <EvidencePair label="Choice">{e.choice}</EvidencePair> : null}
                  {e.receipt ? (
                    <EvidencePair label="Receipt">
                      {e.receipt}
                      {e.adsManagerHref ? <> · <a className="text-steel underline-offset-2 hover:underline" target="_blank" rel="noreferrer" href={e.adsManagerHref}>Open in Ads Manager</a></> : null}
                    </EvidencePair>
                  ) : null}
                </dl>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-[14px] text-ink-soft">{NO_EVIDENCE}</p>
        )}
      </section>

      <AudienceTests groups={tests} attribution={attribution} choices={attrChoices} since={scope.w.since} until={scope.w.until} brandId={brandId} back={`${here}#audience-test`} canEdit={roleCanChange} learnings={learnings}
        filterHref={(a) => `${here}${listQs ? "&" : "?"}attr=${encodeURIComponent(a)}#audience-test`} />

      <section aria-labelledby="c-structure" className="mb-7">
        <h2 id="c-structure" className="mb-2 text-[19px] font-semibold">Ad sets and ads <span className="text-[15px] font-normal text-ink-soft">{adsets.length} ad sets · {children.length - adsets.length} ads</span></h2>
        {adsets.length === 0 ? (
          <p className="text-[14px] text-ink-soft">No ad sets synced for this campaign yet.</p>
        ) : (
          <ul className="space-y-2">
            {adsets.map((s) => {
              const sst = statusOf(s);
              return (
                <li key={s.meta_id}>
                  <details className="group rounded-[10px] border border-rule bg-card">
                    <summary className="grid cursor-pointer list-none gap-x-4 gap-y-1 px-5 py-3 md:grid-cols-[minmax(0,2fr)_8rem_8rem_9rem_1.5rem] md:items-center">
                      <span className="min-w-0 break-words text-[15px] font-medium">{s.name}</span>
                      <span><Tag tone={sst.key === "active" ? "ok" : sst.key === "issues" ? "stop" : "neutral"}>{sst.label}</Tag></span>
                      <span className="text-[14px] md:text-right">{s.days ? money(s.spend ?? 0n, c.currency) : <span className="text-ink-soft">No data</span>}</span>
                      <span className="text-[14px] md:text-right">{resultsFor(s)}</span>
                      <span aria-hidden className="hidden text-ink-soft transition-transform group-open:rotate-90 md:block">›</span>
                    </summary>
                    <div className="border-t border-rule px-5 py-3">
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[13px] text-ink-soft">
                        <span>{s.is_budget_owner ? `Budget ${money(s.daily_budget_minor ?? s.lifetime_budget_minor, c.currency)}${s.daily_budget_minor === null ? " lifetime" : " a day"}` : "Uses the campaign budget"}</span>
                        <Controls o={s} />
                      </div>
                      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {adsOf(s.meta_id).map((a) => {
                          const ast = statusOf(a);
                          const thumb = thumbs.get(a.meta_id);
                          return (
                            <li key={a.meta_id} className="flex gap-3 rounded-[10px] border border-rule p-2.5">
                              {thumb ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={thumb} alt={`Preview of ${a.variant_label ?? a.name}`} className="h-24 w-[4.5rem] shrink-0 rounded-md bg-paper object-cover" />
                              ) : (
                                <span className="flex h-24 w-[4.5rem] shrink-0 items-center justify-center rounded-md border border-dashed border-rule text-center text-[11px] text-ink-soft">No preview</span>
                              )}
                              <div className="min-w-0 text-[13px]">
                                <p className="line-clamp-2 font-medium">{a.headline ?? a.name}</p>
                                {a.video_name ? <p className="truncate text-ink-soft">{a.video_name}</p> : null}
                                <p className="mt-1"><Tag tone={ast.key === "active" ? "ok" : ast.key === "issues" ? "stop" : "neutral"}>{ast.label}</Tag></p>
                                <p className="mt-1 text-ink-soft">{a.days ? money(a.spend ?? 0n, c.currency) : "No data"} · {resultsFor(a)}</p>
                                {a.effective_status === "DISAPPROVED" && a.review_feedback ? <p className="mt-1 text-stop">Meta: {JSON.stringify(a.review_feedback).slice(0, 140)}</p> : null}
                                {canChange && a.status === "ACTIVE" ? (
                                  <form action={manualChangeAction} className="mt-1.5">{hidden(a)}<input type="hidden" name="action" value="pause" /><SubmitButton className="min-h-9 rounded-lg border border-rule px-2.5 text-[13px] hover:border-steel" pendingLabel="Pausing…">Pause ad</SubmitButton></form>
                                ) : null}
                              </div>
                            </li>
                          );
                        })}
                        {adsOf(s.meta_id).length === 0 ? <li className="text-[13px] text-ink-soft">No ads in this ad set.</li> : null}
                      </ul>
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {experiments.length ? (
        <section aria-labelledby="c-tests" className="mb-7">
          <h2 id="c-tests" className="mb-2 text-[19px] font-semibold">Test</h2>
          <ul className="space-y-2">
            {experiments.map((e) => (
              <li key={e.id} className="rounded-[10px] border border-rule bg-card px-5 py-3 text-[14px]">
                <p className="flex flex-wrap items-center gap-2"><span className="font-medium">{e.name}</span><Tag tone={e.outcome === "winner" ? "ok" : "neutral"}>{e.outcome ? e.outcome.replace(/_/g, " ") : EXP_STATUS[e.status] ?? e.status}</Tag></p>
                <p className="mt-1 text-ink-soft">{e.hypothesis}</p>
                <p className="mt-1.5"><Link className="text-steel underline-offset-2 hover:underline" href={`${base}/experiments#${e.id}`}>Evidence, evaluation history and result</Link>{e.ends_at ? <span className="text-ink-soft"> · ends {when(e.ends_at)}</span> : null}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="c-history">
        <h2 id="c-history" className="mb-2 text-[19px] font-semibold">History</h2>
        {history.length === 0 ? (
          <p className="text-[14px] text-ink-soft">No recorded changes for this campaign.</p>
        ) : (
          <ol className="rounded-[10px] border border-rule bg-card px-5 text-[14px]">
            {history.map((h) => (
              <li key={String(h.id)} className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 border-t border-rule py-2.5 first:border-t-0">
                <span>{h.action.replace(/[._]/g, " ")} <span className="text-ink-soft">by {h.actor_name ?? h.actor.replace(/^(\w+):/, "$1 ")}</span></span>
                <time className="text-ink-soft" dateTime={new Date(h.created_at).toISOString()}>{when(h.created_at)}</time>
              </li>
            ))}
          </ol>
        )}
        <p className="mt-2 text-[13px]"><Link className="text-steel underline-offset-2 hover:underline" href={`/b/${brandId}/settings/activity`}>All activity</Link></p>
      </section>

      {open ? <ReviewPanel item={open} ctx={ctx} brandId={brandId} userId={user.id} closeHref={here} /> : null}
      <FocusReturn open={!!open} />
    </>
  );
}

/** A label and its value, stacked on a phone and side by side from 640 px. */
function EvidencePair({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-ink-soft">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}
