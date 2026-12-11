import { audienceEditAction, audienceIncludeAction, audienceRegenerateAction, audienceRemoveAction } from "@/app/actions-launch";
import { formatMoney, minorUnitDigits } from "@/lib/money";
import type { AudienceView, LaunchView } from "@/launch/query";
import { BTN, Tag, inputCls } from "@/ui/components";
import { SubmitButton } from "@/ui/submit-button";
import { ThumbImg } from "@/ui/thumb-img";
import { ITEM_LABEL, ITEM_TONE } from "@/ui/schedule-labels";

const STRATEGY_LABEL: Record<string, string> = { broad: "Broad", interest: "Interests", lookalike: "Lookalike", retargeting: "Retargeting" };
const ROW_LABEL: Record<string, string> = { ...ITEM_LABEL, draft: "Needs a fix", review_pending: "Ready", queued: "Approved, sending to Meta", excluded: "Left out" };
const hidden = (f: Record<string, string>) => Object.entries(f).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />);
const people = (n: number | null | undefined) => (n === null || n === undefined ? null : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}K` : String(n));
const major = (minor: bigint | null, currency: string) => (minor === null ? "" : (Number(minor) / 10 ** minorUnitDigits(currency)).toFixed(minorUnitDigits(currency)));

/** The existing post being reused: what it is, and whether it can run with the saved settings. */
export function PostSection({ v, preview, sent }: { v: LaunchView; preview: string | null; sent: boolean }) {
  const p = v.post;
  if (!p) return <p className="rounded-[10px] border border-dashed border-rule px-4 py-8 text-center text-[14px] text-ink-soft">The post behind this batch is no longer in the library.</p>;
  const first = v.postRows[0];
  const e = first?.eligibility ?? null;
  const single = v.batch.purpose !== "audience_test";
  return (
    <article className="rounded-[10px] border border-rule bg-card p-3 md:p-4" aria-labelledby="post-h">
      <div className="grid gap-4 sm:grid-cols-[132px_minmax(0,1fr)]">
        <span className="relative block aspect-[4/5] w-[132px] overflow-hidden rounded-md bg-raised">
          {preview ? <ThumbImg src={preview} fallback="Preview not available" /> : <span className="flex h-full items-center justify-center px-2 text-center text-[12px] text-ink-soft">No preview</span>}
          <span className="absolute bottom-1 left-1 rounded bg-navy/85 px-1 text-[10px] text-paper">{p.mediaType === "video" ? "video post" : p.mediaType === "image" ? "image post" : "post"}</span>
        </span>
        <div className="min-w-0">
          <div className="mb-1 flex flex-wrap items-start justify-between gap-2">
            <h2 id="post-h" className="text-[17px] font-semibold">The existing post</h2>
            {single && first ? <Tag tone={first.status === "review_pending" ? "ok" : first.status === "draft" ? "warn" : ITEM_TONE[first.status] ?? "neutral"}>{ROW_LABEL[first.status] ?? first.status}</Tag> : null}
          </div>
          <p className="text-[13px] text-ink-soft">
            {p.dark ? "Dark post (made inside an ad, never on the Page timeline)" : p.hidden ? "Hidden from the Page" : "Published on the Page"}
            {" · "}post {p.postId}{p.ads ? ` · in ${p.ads} earlier ad${p.ads === 1 ? "" : "s"}` : ""}
            {p.permalink ? <> · <a href={p.permalink} target="_blank" rel="noreferrer" className="text-steel underline">View on Facebook</a></> : null}
          </p>
          {p.message ? <p className="mt-2 line-clamp-5 whitespace-pre-line text-[14px]">{p.message}</p> : null}
          <p className="mt-1 text-[13px] text-ink-soft">{p.ctaType ? p.ctaType.replace(/_/g, " ").toLowerCase() : "No link button"}{p.ctaLink ? ` · ${p.ctaLink}` : ""}</p>
          <p className="mt-2 text-[13px] text-ink-soft">The ads point at this same post, so its likes, comments and shares stay with it. Its media, text and link cannot be changed here; a different link or text needs a new variation.</p>

          {e ? (
            <div className={`mt-3 rounded-[10px] border px-3 py-2 text-[14px] ${e.ok ? "border-rule" : "border-amber/50 bg-amber-soft"}`} role={e.ok ? undefined : "alert"}>
              <p className="font-medium">{e.ok ? (e.live ? "Can run with these settings (checked with Meta)" : "Checks so far pass; checking with Meta…") : "Can't run with these settings"}</p>
              {e.reasons.length ? <ul className="mt-1 list-disc pl-5">{e.reasons.map((r) => <li key={r}>{r}</li>)}</ul> : null}
              {e.notes.length ? <ul className="mt-1 grid gap-0.5 text-[13px] text-ink-soft">{e.notes.map((r) => <li key={r}>{r}</li>)}</ul> : null}
              {e.variationSuggested ? <p className="mt-1 text-[13px]">Use <span className="font-medium">Launch from folder</span> with the original file to make a new variation with the right link.</p> : null}
            </div>
          ) : <p className="mt-3 text-[14px] text-ink-soft">Save the settings; the post is then checked against them and live with Meta.</p>}

          {sent && single && first?.result ? (
            <p className="mt-3 text-[14px]">
              {first.result.ad ? <>Ad {first.result.ad} · creative {first.result.creative}{first.result.ads_manager ? <> · <a className="font-medium text-steel underline" href={first.result.ads_manager} target="_blank" rel="noreferrer">Open in Ads Manager</a></> : null}</> : null}
              {first.result.error ? <span className="text-stop">{first.result.error}</span> : null}
            </p>
          ) : null}
          {single && first?.reason && !["review_pending", "queued"].includes(first.status) && !e?.reasons.length ? <p className="mt-2 text-[13px] text-stop">{first.reason}</p> : null}
        </div>
      </div>
    </article>
  );
}

function describeTargeting(t: Record<string, unknown>, names: Map<string, string>): string[] {
  const out: string[] = [];
  const geo = (t.geo_locations as { countries?: string[] } | undefined)?.countries;
  if (geo?.length) out.push(`Location ${geo.join(", ")}`);
  out.push(`Age ${t.age_min ?? 18}–${t.age_max === 65 || !t.age_max ? "65+" : t.age_max}`);
  const ints = ((t.flexible_spec as Array<{ interests?: Array<{ id: string }> }>) ?? []).flatMap((f) => f.interests ?? []);
  if (ints.length) out.push(`Interests (any): ${ints.map((i) => names.get(i.id) ?? i.id).join(", ")}`);
  const inc = (t.custom_audiences as Array<{ id: string }>) ?? [];
  if (inc.length) out.push(`Audiences: ${inc.map((a) => (a.id.startsWith("$requires") ? "the audience made after approval" : names.get(a.id) ?? a.id)).join(", ")}`);
  const exc = (t.excluded_custom_audiences as Array<{ id: string }>) ?? [];
  if (exc.length) out.push(`Excluding ${exc.map((a) => names.get(a.id) ?? a.id).join(", ")}`);
  const adv = (t.targeting_automation as { advantage_audience?: number } | undefined)?.advantage_audience;
  out.push(adv === 1 ? "Advantage+ audience on" : "Advantage+ audience off");
  return out;
}

function AudienceCard({ a, ids, currency, editable, sent, row }: { a: AudienceView; ids: Record<string, string>; currency: string; editable: boolean; sent: boolean; row: LaunchView["postRows"][number] | undefined }) {
  const names = new Map(a.resolved.map((r) => [r.id, r.name]));
  const before = describeTargeting(a.targeting_before, names);
  const after = describeTargeting(a.targeting, names);
  const changed = after.filter((x) => !before.includes(x));
  const est = a.estimate;
  const f = { ...ids, audienceId: a.id };
  return (
    <li id={`aud-${a.id}`} className={`scroll-mt-4 rounded-[10px] border bg-card p-3 md:p-4 ${a.status === "failed" ? "border-stop/60" : a.included ? "border-rule" : "border-dashed border-rule"}`}>
      <div className="flex flex-wrap items-start gap-3">
        {editable ? (
          <form action={audienceIncludeAction} className="pt-0.5">
            {hidden({ ...f, include: a.included ? "0" : "1" })}
            <button aria-pressed={a.included} aria-label={a.included ? `Leave ${a.name} out of the test` : `Add ${a.name} to the test`}
              className={`flex h-6 w-6 items-center justify-center rounded border-2 ${a.included ? "border-mint bg-mint text-navy" : "border-rule bg-paper"}`}>
              {a.included ? <svg viewBox="0 0 20 20" className="h-4 w-4" aria-hidden><path d="M5 10.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" /></svg> : null}
            </button>
          </form>
        ) : null}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-semibold">{a.name}</h4>
            <Tag>{STRATEGY_LABEL[a.strategy] ?? a.strategy}</Tag>
            {!a.included ? <span className="text-[13px] text-ink-soft">not in this test</span> : null}
            {row && a.included ? <Tag tone={row.status === "review_pending" ? "ok" : row.status === "draft" ? "warn" : ITEM_TONE[row.status] ?? "neutral"}>{ROW_LABEL[row.status] ?? row.status}</Tag> : null}
          </div>
          <p className="mt-0.5 text-[13px] text-ink-soft">{formatMoney(a.budget_minor ?? 0n, currency)} per day · own ad set{a.adset_meta_id ? ` ${a.adset_meta_id}` : ""}</p>
          <p className="mt-2 text-[14px]">{a.reasoning}</p>

          <dl className="mt-2 grid gap-x-3 gap-y-1 text-[13px] sm:grid-cols-[auto_1fr]">
            <dt className="text-ink-soft">Batch settings</dt><dd>{before.join(" · ")}</dd>
            <dt className="text-ink-soft">This ad set</dt><dd>{changed.length ? changed.join(" · ") : "Same as the batch settings"}</dd>
            <dt className="text-ink-soft">Meta estimate</dt>
            <dd>{est && (est.lower || est.mau) ? `${est.lower && est.upper ? `${people(est.lower)}–${people(est.upper)}` : people(est.mau)} people a month${est.dau ? `, about ${people(est.dau)} a day` : ""} (Meta's estimate, not a promise)` : a.requires.length ? "None yet: the audience is made after approval" : "Meta gave no estimate for this targeting"}</dd>
            <dt className="text-ink-soft">Strict</dt><dd>{(a.controls.strict ?? []).join(", ") || "—"}</dd>
            {a.controls.suggestions?.length ? <><dt className="text-ink-soft">Suggestions</dt><dd>{a.controls.suggestions.join(", ")} (Meta may go beyond these)</dd></> : null}
            <dt className="text-ink-soft">Expansion</dt><dd>{a.controls.expansion ?? "—"}</dd>
          </dl>
          {a.requires.length ? <p className="mt-2 text-[13px]">Made on Meta only after you approve: {a.requires.map((r) => r.name).join(", ")}. A new lookalike can take up to 6 hours to fill; the test waits for it and never starts late.</p> : null}
          {a.unresolved.length ? <ul className="mt-2 grid gap-0.5 text-[13px] text-amber">{a.unresolved.map((u) => <li key={u}>{u}</li>)}</ul> : null}
          {a.status_reason && ["failed", "waiting_audience", "created"].includes(a.status) ? <p className={`mt-2 text-[13px] ${a.status === "failed" ? "text-stop" : "text-ink-soft"}`}>{a.status_reason}</p> : null}
          {sent && a.readback?.lines.length ? (
            <div className="mt-2 rounded-[10px] bg-raised px-3 py-2 text-[13px]">
              <p className="font-medium">Targeting Meta applied (read back)</p>
              <ul className="mt-0.5">{a.readback.lines.map((l) => <li key={l}>{l}</li>)}</ul>
            </div>
          ) : null}
          {sent && row?.result?.ad ? <p className="mt-2 text-[13px]">Ad {row.result.ad}{row.result.ads_manager ? <> · <a className="font-medium text-steel underline" href={row.result.ads_manager} target="_blank" rel="noreferrer">Open in Ads Manager</a></> : null}</p> : null}
          {sent && row?.result?.error ? <p className="mt-2 text-[13px] text-stop">{row.result.error}</p> : null}

          {editable ? (
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer text-[13px] text-steel">Edit name, budget or targeting</summary>
              <form action={audienceEditAction} className="mt-2 grid gap-2">
                {hidden({ ...f, currency })}
                <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_140px]">
                  <label className="block"><span className="font-medium">Ad set name</span><input name="name" maxLength={80} defaultValue={a.name} className={`${inputCls} mt-1`} /></label>
                  <label className="block"><span className="font-medium">Per day ({currency})</span><input name="budget" inputMode="decimal" defaultValue={major(a.budget_minor, currency)} className={`${inputCls} mt-1`} /></label>
                </div>
                {a.resolved.length ? (
                  <fieldset>
                    <legend className="font-medium">Keep</legend>
                    <ul className="mt-1 grid gap-1">
                      {a.resolved.map((r) => (
                        <li key={`${r.kind}-${r.id}`}>
                          <input type="hidden" name="ids" value={r.id} />
                          <label className="flex items-start gap-2"><input type="checkbox" name="keep" value={r.id} defaultChecked className="mt-0.5" /> <span>{r.kind === "exclude" ? "Exclude " : ""}{r.name} <span className="text-ink-soft">({r.source}, {r.id})</span></span></label>
                        </li>
                      ))}
                    </ul>
                    <span className="mt-0.5 block text-xs text-ink-soft">You can remove what was found. New interests or audiences come from &ldquo;Propose again&rdquo;, so every id is one Meta returned.</span>
                  </fieldset>
                ) : null}
                <div className="flex flex-wrap gap-3">
                  <SubmitButton className={BTN.quiet} pendingLabel="Saving…">Save audience</SubmitButton>
                </div>
              </form>
              <form action={audienceRemoveAction} className="mt-2">{hidden(f)}<SubmitButton className="text-[13px] text-ink-soft underline-offset-2 hover:text-ink hover:underline" pendingLabel="…">Remove from the proposal</SubmitButton></form>
            </details>
          ) : null}
        </div>
      </div>
    </li>
  );
}

/** Audience test review: every proposal in one place, approved together with the rest of the batch. */
export function AudiencePanel({ v, ids, currency, editable, sent }: { v: LaunchView; ids: Record<string, string>; currency: string; editable: boolean; sent: boolean }) {
  const p = v.plan;
  const prospecting = v.audiences.filter((a) => a.funnel === "prospecting");
  const retargeting = v.audiences.filter((a) => a.funnel === "retargeting");
  const rowFor = (id: string) => v.postRows.find((r) => r.audienceRowId === id);
  const included = v.audiences.filter((a) => a.included);
  const days = v.template ? Math.ceil((new Date(String(v.template.end_at)).getTime() - new Date(String(v.template.start_at)).getTime()) / 86_400_000) : 0;
  const exposure = included.reduce((s, a) => s + (a.budget_minor ?? 0n), 0n) * BigInt(days);
  const busy = v.pendingJobs > 0;
  return (
    <section id="audiences" aria-labelledby="aud-h" className="mt-4 scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="aud-h" className="text-[17px] font-semibold">Audiences to test <span className="font-normal text-ink-soft">{included.length} chosen of {v.audiences.length}</span></h2>
        {editable && v.template ? <form action={audienceRegenerateAction}>{hidden(ids)}<SubmitButton className={BTN.quiet} pendingLabel="Asking…" disabled={busy}>Propose again</SubmitButton></form> : null}
      </div>
      {!v.template ? (
        <p className="rounded-[10px] border border-dashed border-rule px-4 py-8 text-center text-[14px] text-ink-soft">Save the settings first. Audiences are then proposed from your ad account&apos;s own audiences and Meta Targeting Search.</p>
      ) : !v.audiences.length ? (
        <p className="rounded-[10px] border border-dashed border-rule px-4 py-8 text-center text-[14px] text-ink-soft">{busy ? "Reading your ad account's audiences and Meta Targeting Search…" : "No audience could be proposed. See the notes below, or propose again."}</p>
      ) : (
        <>
          <div className="mb-3 rounded-[10px] border border-rule bg-card px-4 py-3 text-[14px]">
            <p>
              <span className="font-medium">Only the audience changes.</span> Same post, objective, conversion event, placements, schedule and {currency} daily budget per ad set; each ad set owns its budget (no campaign budget), split equally.
              {included.length ? <> At most <span className="font-medium">{formatMoney(exposure, currency)}</span> over {days} days for {included.length} ad set{included.length === 1 ? "" : "s"}.</> : null}
            </p>
            {p?.plan.decision_rules?.length ? <ul className="mt-2 list-disc pl-5 text-[13px] text-ink-soft">{p.plan.decision_rules.map((r) => <li key={r}>{r}</li>)}</ul> : null}
            {p?.plan.assumptions?.length ? <p className="mt-2 text-[13px] text-ink-soft">{p.plan.assumptions.join(" ")}</p> : null}
            {p?.plan.flags?.includes("insufficient_budget") ? <p className="mt-2 text-[13px] text-amber">The budget per ad set is low for the target cost per result: expect few results per audience, so treat any winner as a hint.</p> : null}
          </div>
          <h3 className="mb-1.5 text-[14px] font-semibold text-ink-soft">New people (compared with each other)</h3>
          <ol className="grid gap-3">{prospecting.map((a) => <AudienceCard key={a.id} a={a} ids={ids} currency={currency} editable={editable} sent={sent} row={rowFor(a.id)} />)}</ol>
          {retargeting.length ? (
            <>
              <h3 className="mb-1.5 mt-4 text-[14px] font-semibold text-ink-soft">People who already know you (read on their own, never against the ones above)</h3>
              <ol className="grid gap-3">{retargeting.map((a) => <AudienceCard key={a.id} a={a} ids={ids} currency={currency} editable={editable} sent={sent} row={rowFor(a.id)} />)}</ol>
            </>
          ) : null}
        </>
      )}
      {p ? (
        <details className="mt-3 rounded-[10px] border border-rule bg-card text-[13px]">
          <summary className="flex min-h-11 cursor-pointer list-none items-center px-4 py-2">
            <span className="flex-1">Proposed by {p.source === "model" ? "Claude" : "Ads Pilot's rules (Claude not used)"} with the media-buyer skill {p.skill_version}{p.plan.omitted?.length ? ` · ${p.plan.omitted.length} not proposed` : ""}{p.validation.length ? ` · ${p.validation.length} check note${p.validation.length === 1 ? "" : "s"}` : ""}</span>
            <span className="text-steel">Evidence</span>
          </summary>
          <div className="grid gap-2 border-t border-rule px-4 py-3">
            {p.plan.omitted?.length ? <div><p className="font-medium">Not proposed</p><ul className="mt-0.5">{p.plan.omitted.map((o) => <li key={o.strategy}>{STRATEGY_LABEL[o.strategy] ?? o.strategy}: {o.reason}</li>)}</ul></div> : null}
            {p.validation.length ? <div><p className="font-medium">Server checks</p><ul className="mt-0.5">{p.validation.map((i, n) => <li key={n} className={i.severity === "error" ? "text-stop" : ""}>{i.message}</li>)}</ul></div> : null}
            <p className="text-ink-soft">Skill files: skills/media-buyer (SHA-256 {p.skill_sha256.slice(0, 12)}…). Only ids Meta returned are used; customer lists are never used without approval, and no customer data is sent to Claude.</p>
          </div>
        </details>
      ) : null}
    </section>
  );
}
