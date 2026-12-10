import Link from "next/link";
import { presetDef, type Preset } from "@/domain/measurement";
import { accountLocalDate } from "@/domain/executor";
import { draftContext, FIELD_STEP, openDraft, resolveDraft, type DraftField } from "@/domain/drafts";
import { createPausedFromDraftAction, discardDraftAction, saveDraftStepAction } from "@/app/actions-draft";
import { signedReadUrl } from "@/media/storage";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { BTN, FlashMessages, inputCls } from "@/ui/components";
import { SubmitButton } from "@/ui/submit-button";
import { ago, money } from "@/ui/format";

const STEPS = ["Goal and budget", "Ad", "Review"] as const;
const GOAL: Record<string, string> = { OUTCOME_SALES: "Sales", OUTCOME_LEADS: "Leads" };

interface CreativeCard {
  variant_id: string;
  video_id: string;
  label: string;
  headline: string;
  primary_text: string | null;
  original_filename: string;
  thumbnail_key: string | null;
  offer_id: string | null;
  duration_ms: number | null;
}

type SP = { draft?: string; step?: string; msg?: string; error?: string; check?: string; fresh?: string };

export default async function NewCampaign({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<SP> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const preset = presetDef((ctx.brand.outcome_preset ?? "ecommerce") as Preset);
  const canLaunch = (ctx.role === "owner" || ctx.role === "operator") && !ctx.disconnected;
  const base = `/b/${brandId}`;

  if (!canLaunch) {
    return (
      <>
        <h1 className="text-[28px] font-semibold">New campaign</h1>
        <p className="mt-3 rounded-[10px] border border-rule bg-card px-5 py-4 text-[15px]">
          {ctx.disconnected ? <>Meta is disconnected, so nothing can be created. <Link className="text-steel underline" href="/connections">Reconnect Meta</Link></> : "Only owners and operators can create campaigns. You can still read every campaign and review."}
        </p>
      </>
    );
  }

  const data = await brandRead(brandId, async (tx) => {
    const draft = sp.fresh ? null : await openDraft(tx, brandId, user.id, sp.draft ?? null);
    const dc = await draftContext(tx, brandId, { leadForm: preset.optimizationGoal === "LEAD_GENERATION" });
    const cards = await tx<CreativeCard[]>`select x.id as variant_id, v.id as video_id, x.label, x.headline, x.primary_text, v.original_filename, v.thumbnail_key, v.offer_id, v.duration_ms
      from variants x join videos v on v.id = x.video_id
      where x.brand_id = ${brandId} and v.status = 'ready' and x.internal_screening = 'passed' and x.meta_review <> 'rejected' order by v.created_at desc, x.label limit 60`;
    return { draft: draft && draft.status === "open" ? draft : null, submitted: draft && draft.status !== "open" ? draft : null, dc, cards };
  });
  const { draft, dc, cards, submitted } = data;
  const step = Math.min(3, Math.max(1, Number(sp.step) || draft?.step || 1));
  const d = draft?.data ?? {};
  const tz = ctx.accounts.find((a) => a.metaId === d.adAccountId)?.timezone ?? ctx.accounts[0]?.timezone ?? "UTC";
  const r = resolveDraft(d, { ...dc, accounts: ctx.accounts, today: accountLocalDate(tz) });
  const showErrors = step === 3 || sp.check === "1";
  const err = (f: DraftField) => (showErrors ? r.errors[f] : undefined);
  const thumbs = new Map(await Promise.all([...new Set(cards.filter((c) => c.thumbnail_key).map((c) => c.thumbnail_key!))].map(async (k) => [k, await signedReadUrl(k, 900)] as const)));
  const byVideo = new Map<string, CreativeCard[]>();
  for (const c of cards) byVideo.set(c.video_id, [...(byVideo.get(c.video_id) ?? []), c]);
  const activeAccounts = ctx.accounts.filter((a) => a.connection === "active");
  const errorCount = Object.keys(r.errors).length;
  const fieldsFor: Record<number, DraftField[]> = { 1: ["offerId", "adAccountId", "dailyBudget"], 2: ["variantIds"], 3: ["name", "durationDays", "destinationUrl"] };

  const Field = ({ id, label, hint, children }: { id: DraftField; label: string; hint?: React.ReactNode; children: React.ReactNode }) => (
    <div id={`f-${id}`} className="scroll-mt-28">
      <label htmlFor={`i-${id}`} className="block text-[15px] font-medium">{label}</label>
      <div className="mt-1.5">{children}</div>
      {err(id) ? <p id={`e-${id}`} className="mt-1.5 text-[14px] text-stop">{err(id)}</p> : hint ? <p className="mt-1.5 text-[13px] text-ink-soft">{hint}</p> : null}
    </div>
  );
  const aria = (f: DraftField) => (err(f) ? { "aria-invalid": true as const, "aria-describedby": `e-${f}` } : {});

  return (
    <>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.01em]">New campaign</h1>
          <p className="mt-1 text-[14px] text-ink-soft">
            {draft ? <>Draft saved {ago(draft.updated_at)}. You can leave and come back; it stays here.</> : "Three steps. Everything is created paused; nothing spends until someone activates it."}
          </p>
        </div>
        {draft ? (
          <form action={discardDraftAction}>
            <input type="hidden" name="brandId" value={brandId} />
            <input type="hidden" name="draftId" value={draft.id} />
            <SubmitButton className="inline-flex min-h-11 items-center text-[14px] text-ink-soft hover:text-ink hover:underline" pendingLabel="Discarding…">Start over</SubmitButton>
          </form>
        ) : null}
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />
      {submitted && !draft ? (
        <p role="status" className="mb-5 rounded-[10px] border border-rule bg-card px-4 py-3 text-[15px]">
          That draft was {submitted.status === "submitted" ? "already submitted" : "discarded"}{submitted.status === "submitted" ? "; nothing was created twice" : ""}. {submitted.status === "submitted" ? <Link className="text-steel underline" href={`${base}/campaigns`}>See it in Campaigns</Link> : null} This is a new, empty draft.
        </p>
      ) : null}

      {/* Enter in a field means "Next" (or "Save draft" on Review): the first submit button in the document is the default. */}
      <button form="draft-form" name="intent" value={step < 3 ? "next" : "save"} tabIndex={-1} aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">Continue</button>
      <ol className="mb-6 grid grid-cols-3 gap-2" aria-label="Steps">
        {STEPS.map((label, i) => {
          const n = i + 1;
          const here = n === step;
          const done = n < step;
          return (
            <li key={label}>
              <button
                form="draft-form"
                name="intent"
                value={`goto:${n}`}
                aria-current={here ? "step" : undefined}
                className={`flex min-h-12 w-full items-center gap-2.5 rounded-[10px] border px-3 text-left text-[14px] ${here ? "border-steel bg-steel/15 text-ink" : "border-rule text-ink-soft hover:border-steel hover:text-ink"}`}
              >
                <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold ${here ? "bg-steel text-navy" : done ? "bg-mint/80 text-navy" : "border border-rule"}`}>{done ? "✓" : n}</span>
                <span className="truncate font-medium">{label}</span>
              </button>
            </li>
          );
        })}
      </ol>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <form id="draft-form" action={saveDraftStepAction} className="min-w-0 space-y-6 rounded-[10px] border border-rule bg-card p-5 md:p-6" noValidate>
          <input type="hidden" name="brandId" value={brandId} />
          <input type="hidden" name="draftId" value={draft?.id ?? ""} />
          <input type="hidden" name="step" value={step} />
          <input type="hidden" name="fields" value={fieldsFor[step].join(",")} />

          {step === 1 ? (
            <>
              <h2 className="text-[19px] font-semibold">Goal and budget</h2>
              <Field id="offerId" label="What are you selling?" hint={r.offer ? `Goal: ${GOAL[preset.objective] ?? preset.objective}, judged on ${preset.primary.label.toLowerCase()}. Page, landing page, event and market come from the offer's approved settings.` : undefined}>
                {dc.offers.length ? (
                  <select id="i-offerId" name="offerId" defaultValue={r.offer?.id ?? ""} className={inputCls} {...aria("offerId")}>
                    {dc.offers.length > 1 ? <option value="">Choose an offer…</option> : null}
                    {dc.offers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                ) : (
                  <p className="text-[15px]">No offer yet. <Link className="text-steel underline" href={`${base}/settings/brand`}>Add one in Settings</Link>: a launch needs approved claims, a landing page, a Page and a conversion event.</p>
                )}
              </Field>
              <Field id="adAccountId" label="Ad account" hint={r.account ? `Budget in ${r.account.currency ?? "?"}, days follow ${r.account.timezone ?? "UTC"}.` : undefined}>
                <select id="i-adAccountId" name="adAccountId" defaultValue={r.account?.metaId ?? ""} className={inputCls} {...aria("adAccountId")}>
                  {activeAccounts.length !== 1 ? <option value="">Choose an account…</option> : null}
                  {activeAccounts.map((a) => <option key={a.metaId} value={a.metaId}>{a.name ?? a.metaId} · {a.currency ?? "?"} · {a.timezone ?? "UTC"}</option>)}
                </select>
              </Field>
              <Field
                id="dailyBudget"
                label={`Daily budget${r.currency ? ` (${r.currency})` : ""}`}
                hint={dc.allocationMinor ? `Leave blank to use the test allocation of ${money(dc.allocationMinor, r.currency)} a day. It still has to fit your limits.` : "Required: no test allocation is set, so no amount is assumed. It still has to fit your limits."}
              >
                <input id="i-dailyBudget" name="dailyBudget" inputMode="decimal" autoComplete="off" defaultValue={d.dailyBudget ?? ""} placeholder={dc.allocationMinor ? (Number(dc.allocationMinor) / 100).toFixed(2) : "e.g. 1500.00"} className={`${inputCls} max-w-xs`} {...aria("dailyBudget")} />
              </Field>
            </>
          ) : null}

          {step === 2 ? (
            <>
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <h2 className="text-[19px] font-semibold">Ad</h2>
                <p className="text-[14px] text-ink-soft">
                  <Link className="text-steel hover:underline" href={`${base}/creatives/uploads`}>Upload a video</Link> · <Link className="text-steel hover:underline" href={`${base}/creatives/drive`}>From Drive</Link>
                </p>
              </div>
              <fieldset id="f-variantIds" className="scroll-mt-28" aria-describedby={err("variantIds") ? "e-variantIds" : undefined}>
                <legend className="text-[15px] font-medium">Pick one or more ready creatives</legend>
                <p className="mt-1 text-[13px] text-ink-soft">Only screened copy on processed videos appears here. Two or more give a directional comparison; Meta decides delivery, so it is not a randomised test.</p>
                {err("variantIds") ? <p id="e-variantIds" className="mt-1.5 text-[14px] text-stop">{err("variantIds")}</p> : null}
                {byVideo.size === 0 ? (
                  <p className="mt-3 rounded-[10px] border border-dashed border-rule px-4 py-6 text-center text-[15px] text-ink-soft">No ready creatives. <Link className="text-steel underline" href={`${base}/creatives/uploads`}>Upload a video</Link> with an offer; it is checked, transcribed and given screened copy.</p>
                ) : (
                  <ul className="mt-3 grid gap-3 sm:grid-cols-2">
                    {[...byVideo.entries()].map(([vid, vs]) => (
                      <li key={vid} className="flex gap-3 rounded-[10px] border border-rule p-3">
                        {vs[0].thumbnail_key && thumbs.get(vs[0].thumbnail_key) ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={thumbs.get(vs[0].thumbnail_key)} alt="" className="h-28 w-[5.25rem] shrink-0 rounded-md bg-paper object-cover" />
                        ) : (
                          <span className="flex h-28 w-[5.25rem] shrink-0 items-center justify-center rounded-md border border-dashed border-rule text-[11px] text-ink-soft">No preview</span>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[13px] text-ink-soft">{vs[0].original_filename}{vs[0].duration_ms ? ` · ${Math.round(vs[0].duration_ms / 1000)}s` : ""}</p>
                          <ul className="mt-1 space-y-1">
                            {vs.map((v) => (
                              <li key={v.variant_id}>
                                <label className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-lg p-1.5 hover:bg-raised has-[:checked]:bg-steel/15">
                                  <input type="checkbox" name="variantIds" value={v.variant_id} defaultChecked={d.variantIds?.includes(v.variant_id)} className="mt-1 h-4 w-4 shrink-0 accent-[#A8F5DF]" />
                                  <span className="min-w-0 text-[14px]"><span className="font-medium">{v.label}</span> <span className="text-ink-soft">“{v.headline}”</span></span>
                                </label>
                              </li>
                            ))}
                          </ul>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </fieldset>
            </>
          ) : null}

          {step === 3 ? (
            <>
              <h2 className="text-[19px] font-semibold">Review</h2>
              {errorCount ? (
                <div role="alert" className="rounded-[10px] border border-stop/50 px-4 py-3">
                  <p className="text-[15px] font-medium text-stop">{errorCount === 1 ? "One thing" : `${errorCount} things`} to fix before creating</p>
                  <ul className="mt-1.5 space-y-1 text-[14px]">
                    {(Object.entries(r.errors) as Array<[DraftField, string]>).map(([f, m]) => (
                      <li key={f} className="flex flex-wrap items-baseline gap-x-2">
                        <span>{m}</span>
                        {FIELD_STEP[f] === 3 ? <a className="text-steel underline" href={`#f-${f}`}>Fix</a> : <button name="intent" value={`goto:${FIELD_STEP[f]}:${f}`} className="text-steel underline">Fix</button>}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <dl className="divide-y divide-rule rounded-[10px] border border-rule text-[15px]">
                {(
                  [
                    ["Offer", r.offer ? `${r.offer.name} · goal ${GOAL[preset.objective] ?? preset.objective}` : "Not chosen", 1, "offerId"],
                    ["Account", r.account ? `${r.account.name ?? r.account.metaId} · ${r.account.currency ?? "?"} · ${r.account.timezone ?? "UTC"}` : "Not chosen", 1, "adAccountId"],
                    ["Daily budget", r.budgetMinor ? `${money(r.budgetMinor, r.currency)} a day${r.usesAllocation ? " (test allocation)" : ""} · up to ${money(r.budgetMinor * BigInt(r.durationDays), r.currency)} over ${r.durationDays} days` : d.dailyBudget ? `${d.dailyBudget} a day, currency not known until an account is chosen` : "Not set", 1, "dailyBudget"],
                    ["Creatives", r.variants.length ? r.variants.map((v) => v.label).join(", ") : "None picked", 2, "variantIds"],
                    ["Where it runs", r.offer ? `${r.offer.markets.join(", ") || "no market"} · landing page ${r.destination ?? "not chosen"} · Advantage+ placements` : "From the offer", 3, "destinationUrl"],
                  ] as Array<[string, string, number, DraftField]>
                ).map(([k, v, n, f]) => (
                  <div key={k} className="grid grid-cols-[8rem_minmax(0,1fr)_auto] items-baseline gap-3 px-4 py-3">
                    <dt className="text-ink-soft">{k}</dt>
                    <dd className={`min-w-0 break-words ${r.errors[f] ? "text-stop" : ""}`}>{v}</dd>
                    <dd>{n === 3 ? <a href={`#f-${f}`} className="text-[14px] text-steel hover:underline">Edit</a> : <button name="intent" value={`goto:${n}:${f}`} className="min-h-9 text-[14px] text-steel hover:underline" aria-label={`Edit ${k.toLowerCase()}`}>Edit</button>}</dd>
                  </div>
                ))}
              </dl>
              <Field id="name" label="Campaign name" hint="Generated from the offer and creatives. Edit it if you like; the ads use it too.">
                <input id="i-name" name="name" defaultValue={r.name} maxLength={200} className={inputCls} {...aria("name")} />
              </Field>
              <details open={!!(r.errors.durationDays || r.errors.destinationUrl)} className="rounded-[10px] border border-rule">
                <summary className="flex min-h-11 cursor-pointer list-none items-center px-4 text-[15px] font-medium">Advanced</summary>
                <div className="space-y-5 border-t border-rule px-4 py-4">
                  <Field id="durationDays" label="Test length (days)" hint="The result is judged only at the end, after attribution has matured. No mid-test edits.">
                    <input id="i-durationDays" name="durationDays" type="number" min={3} max={30} defaultValue={d.durationDays ?? "7"} className={`${inputCls} max-w-[8rem]`} {...aria("durationDays")} />
                  </Field>
                  {r.offer && r.offer.approved_urls.length > 1 ? (
                    <Field id="destinationUrl" label="Landing page" hint="Only pages approved for this offer.">
                      <select id="i-destinationUrl" name="destinationUrl" defaultValue={r.destination ?? ""} className={inputCls} {...aria("destinationUrl")}>
                        <option value="">Choose…</option>
                        {r.offer.approved_urls.map((u) => <option key={u} value={u}>{u}</option>)}
                      </select>
                    </Field>
                  ) : (
                    <input type="hidden" name="destinationUrl" value={r.destination ?? ""} />
                  )}
                  <p className="text-[13px] text-ink-soft">Special ad category, Page, conversion event and markets come from the offer in Settings. They are never guessed here.</p>
                </div>
              </details>
              <p className="text-[13px] text-ink-soft">Create paused builds the campaign, ad sets and ads in Meta <strong className="font-medium text-ink">paused</strong>, reads each one back and runs the launch checks. Turning it on is a separate &ldquo;Activate&rdquo; decision in Review, inside your limits and automation mode.</p>
            </>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 border-t border-rule pt-5">
            {step > 1 ? <SubmitButton name="intent" value="back" className={BTN.quiet}>Back</SubmitButton> : null}
            <SubmitButton name="intent" value="save" className={BTN.quiet} pendingLabel="Saving…">Save draft</SubmitButton>
            <span className="flex-1" />
            {step < 3 ? (
              <SubmitButton name="intent" value="next" className={BTN.primary}>Next: {STEPS[step]}</SubmitButton>
            ) : (
              <SubmitButton formAction={createPausedFromDraftAction} disabled={!draft || errorCount > 0} className={BTN.primary} pendingLabel="Creating paused…" title={errorCount ? "Fix the listed fields first" : undefined}>
                Create paused
              </SubmitButton>
            )}
          </div>
          {step === 3 && !draft ? <p className="text-[13px] text-ink-soft">Save the draft first.</p> : null}
        </form>

        <aside aria-label="Summary" className="h-fit space-y-3 rounded-[10px] border border-rule p-5 text-[14px] lg:sticky lg:top-24">
          <p className="font-semibold">So far</p>
          <dl className="space-y-2">
            <div><dt className="text-ink-soft">Account</dt><dd>{r.account ? <>{r.account.name ?? r.account.metaId}<br /><span className="text-ink-soft">{r.account.currency ?? "?"} · {r.account.timezone ?? "UTC"}</span></> : "Not chosen"}</dd></div>
            <div><dt className="text-ink-soft">Budget</dt><dd>{r.budgetMinor ? `${money(r.budgetMinor, r.currency)} a day` : d.dailyBudget ? `${d.dailyBudget} a day (no currency yet)` : "Not set"}</dd></div>
            <div><dt className="text-ink-soft">Creatives</dt><dd>{r.variants.length || "None"}</dd></div>
            <div><dt className="text-ink-soft">Automation mode</dt><dd>{ctx.policy.mode}. Unchanged by this campaign.</dd></div>
          </dl>
        </aside>
      </div>
    </>
  );
}
