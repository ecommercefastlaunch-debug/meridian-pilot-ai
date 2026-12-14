import Link from "next/link";
import {
  approveLaunchAction, coverFrameAction, coverUploadAction, excludeAction, redraftAction, rescanAction, saveCopyAction, saveSettingsAction,
} from "@/app/actions-launch";
import { signedReadUrl } from "@/media/storage";
import { formatMoney, minorUnitDigits } from "@/lib/money";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { BTN, FlashMessages, Tag, inputCls } from "@/ui/components";
import { SubmitButton } from "@/ui/submit-button";
import { AutoRefresh } from "@/ui/auto-refresh";
import { ThumbImg } from "@/ui/thumb-img";
import { LaunchUpload } from "@/ui/launch-upload";
import { ago } from "@/ui/format";
import { BATCH_LABEL, ITEM_LABEL, ITEM_TONE } from "@/ui/schedule-labels";
import { CTA_TYPES } from "@/launch/batch";
import { launchView, settingsChoices, type LaunchRowView } from "@/launch/query";
import { AudiencePanel, PostSection } from "@/ui/reuse-panels";

const MANILA = "Asia/Manila";
const CTA_LABEL: Record<string, string> = {
  LEARN_MORE: "Learn more", SHOP_NOW: "Shop now", SIGN_UP: "Sign up", ORDER_NOW: "Order now", GET_OFFER: "Get offer", BOOK_NOW: "Book now", CONTACT_US: "Contact us",
  DOWNLOAD: "Download", SUBSCRIBE: "Subscribe", APPLY_NOW: "Apply now", WATCH_MORE: "Watch more",
};
const ROW_LABEL: Record<string, string> = { ...ITEM_LABEL, draft: "Needs your input", review_pending: "Ready", queued: "Approved, sending to Meta", held: "Not sent" };

function at(d: Date | string | null | undefined, tz: string): string {
  if (!d) return "not set";
  return new Date(d).toLocaleString("en-PH", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
const localParts = (d: Date | string | null | undefined, tz: string) => {
  if (!d) return { date: "", time: "" };
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(d)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
};
const major = (minor: unknown, currency: string | null) => {
  if (minor === null || minor === undefined || !currency) return "";
  const digits = minorUnitDigits(currency);
  return (Number(minor) / 10 ** digits).toFixed(digits);
};

export default async function LaunchBatch({ params, searchParams }: { params: Promise<{ brandId: string; batchId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId, batchId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const canEdit = ctx.role === "owner" || ctx.role === "operator";
  const canApprove = ctx.role === "owner" || ctx.role === "approver";
  const { v, choices } = await brandRead(brandId, async (tx) => ({ v: await launchView(tx, brandId, batchId), choices: await settingsChoices(tx, brandId) }));
  const { batch, rows, summary, offer } = v;
  const t = v.template as null | {
    ad_account_meta_id: string; page_meta_id: string; ig_meta_id: string | null; destination_url: string; countries: string[]; age_min: number; age_max: number; placements: unknown;
    budget_basis: string; test_daily_budget_minor: bigint; lifetime_budget_minor: bigint | null; currency: string; timezone: string; start_at: Date; end_at: Date;
    existing_adset_meta_id: string | null; parent_campaign_meta_id: string | null; naming_pattern: string;
  };
  const editable = canEdit && ["preparing", "awaiting_approval", "failed"].includes(batch.status);
  const sent = ["scheduling", "scheduled", "partially_failed", "completed"].includes(batch.status);
  const approved = batch.status === "approved";
  const queued = rows.filter((r) => r.status === "queued").length;
  const busy = v.pendingJobs > 0 || ["preparing", "approved", "scheduling"].includes(batch.status);
  const base = `/b/${brandId}/creatives`;
  const hidden = (f: Record<string, string>) => Object.entries(f).map(([k, val]) => <input key={k} type="hidden" name={k} value={val} />);
  const ids = { brandId, batchId };

  const previews = new Map<string, string>();
  const frameUrls = new Map<string, string>();
  for (const r of rows) {
    const key = r.coverKey ?? r.thumbKey ?? (r.kind === "image" ? r.storageKey : null);
    if (key) previews.set(r.id, await signedReadUrl(key));
    if (editable && r.kind === "video") for (const f of r.frames) frameUrls.set(f.key, await signedReadUrl(f.key));
  }

  const isReuse = batch.kind === "reuse";
  const isTest = batch.purpose === "audience_test";
  const post = v.post;
  // a reused post prefills what is already verified: the account it ran in, its Page, its link if approved
  const postAccount = post?.creatives.map((c) => c.adAccountId).find((a) => ctx.accounts.some((x) => x.metaId === a)) ?? null;
  const postPreview = post ? (post.thumbnailKey ? await signedReadUrl(post.thumbnailKey) : post.thumbnailUrl?.startsWith("https://") ? post.thumbnailUrl : null) : null;
  const account = t?.ad_account_meta_id ?? postAccount ?? ctx.accounts[0]?.metaId ?? "";
  const tz = t?.timezone ?? ctx.accounts.find((a) => a.metaId === account)?.timezone ?? ctx.accounts[0]?.timezone ?? MANILA;
  const currency = t?.currency ?? ctx.accounts.find((a) => a.metaId === account)?.currency ?? null;
  const start = localParts(t?.start_at, tz);
  const end = localParts(t?.end_at, tz);
  const placements = t && t.placements !== "advantage" ? ((t.placements as { publisher_platforms?: string[] }).publisher_platforms ?? []) : null;
  const mode = t?.existing_adset_meta_id ? "existing_adset" : t?.parent_campaign_meta_id ? "existing_campaign" : "new";
  const skipped = v.scan.skipped ?? [];
  const errors = v.scan.errors ?? [];
  const n = summary.ready.length;

  return (
    <>
      <AutoRefresh active={busy} brandId={brandId} />
      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px] text-ink-soft">
            <Link href={base} className="underline-offset-2 hover:underline">Creatives</Link> / {isReuse ? (isTest ? "Audience test" : "Use existing post") : <Link href={`${base}/launch`} className="underline-offset-2 hover:underline">Launch from folder</Link>}
          </p>
          <h1 className="mt-1 flex flex-wrap items-center gap-3 text-[28px] font-semibold leading-tight tracking-[-0.01em]">
            {batch.name ?? "Untitled batch"}
            <Tag tone={batch.status === "scheduled" ? "ok" : batch.status === "awaiting_approval" ? "warn" : ["failed", "partially_failed"].includes(batch.status) ? "stop" : "neutral"}>{BATCH_LABEL[batch.status] ?? batch.status}</Tag>
          </h1>
          <p className="mt-1 text-[14px] text-ink-soft">
            {offer ? `For ${offer.name}. ` : ""}
            {batch.requested_by === "system:watched_folder" ? "New files from a remembered folder: nothing runs until you approve. " : ""}
            Version {batch.version}
          </p>
        </div>
        {editable && !isReuse ? (
          <form action={rescanAction}>
            {hidden(ids)}
            <SubmitButton className={BTN.quiet} pendingLabel="Starting…" disabled={batch.status === "preparing" && v.pendingJobs > 0}>Read folders again</SubmitButton>
          </form>
        ) : null}
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />

      {/* what was found */}
      {isReuse ? null : <details className="mb-4 rounded-[10px] border border-rule bg-card text-[14px]" open={errors.length > 0}>
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
          <span className={`h-2 w-2 shrink-0 rounded-full ${busy && batch.status === "preparing" ? "animate-pulse bg-mint" : errors.length ? "bg-amber" : "bg-ledger"}`} aria-hidden />
          <span className="min-w-0 flex-1">
            {batch.status === "preparing" && v.pendingJobs > 0
              ? `Reading files: ${rows.length} prepared so far${v.scan.pending ? `, ${v.scan.pending} still importing` : ""}.`
              : `Found ${v.scan.found ?? rows.length} file${(v.scan.found ?? rows.length) === 1 ? "" : "s"}${v.scan.reused ? ` (${v.scan.reused} already in Ads Pilot, reused)` : ""}.`}
            {v.scan.scanned_at ? <span className="text-ink-soft"> Read {ago(v.scan.scanned_at)}.</span> : null}
          </span>
          {skipped.length ? <span className="text-amber">{skipped.length} skipped</span> : null}
          {errors.length ? <span className="text-stop">{errors.length} source{errors.length === 1 ? "" : "s"} could not be read</span> : null}
          <span className="text-[13px] text-steel">Details</span>
        </summary>
        <div className="grid gap-3 border-t border-rule px-4 py-3">
          <ul className="grid gap-1">
            {v.sources.map((s) => (
              <li key={s.id} className="flex flex-wrap gap-x-2">
                <span className="text-ink-soft">{s.kind === "local_path" ? "Folder on this Mac" : s.kind === "upload" ? "Uploaded" : "Drive link"}:</span>
                <span className="min-w-0 break-all">{s.label ?? s.input}</span>
                <span className={s.status === "failed" ? "text-stop" : "text-ink-soft"}>{s.status === "done" ? "read" : s.status}{s.detail ? `: ${s.detail}` : ""}</span>
                {s.remember ? <Tag>remembered</Tag> : null}
              </li>
            ))}
          </ul>
          {errors.length ? (
            <ul className="grid gap-1 text-stop" role="alert">{errors.map((e, i) => <li key={i}>{e.source}: {e.detail}</li>)}</ul>
          ) : null}
          {skipped.length ? (
            <div>
              <p className="font-medium">Skipped</p>
              <ul className="mt-1 grid gap-0.5 text-[13px]">{skipped.map((x, i) => <li key={i}><span className="break-all">{x.name}</span> <span className="text-ink-soft">{x.reason}</span></li>)}</ul>
            </div>
          ) : null}
          {editable ? <LaunchUpload brandId={brandId} batchId={batchId} /> : null}
        </div>
      </details>}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start">
        {/* review rows */}
        {isReuse ? (
          <div className="min-w-0">
            <PostSection v={v} preview={postPreview} sent={sent} />
            {isTest ? <AudiencePanel v={v} ids={ids} currency={currency ?? "PHP"} editable={editable} sent={sent} /> : null}
          </div>
        ) : <section aria-labelledby="ads-h" className="min-w-0">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="ads-h" className="text-[17px] font-semibold">Ads <span className="font-normal text-ink-soft">{sent ? `${rows.filter((r) => r.result?.ad).length} on Meta` : approved ? `${queued} approved` : `${n} ready`} of {rows.length - summary.excluded}{summary.excluded ? `, ${summary.excluded} left out` : ""}</span></h2>
          </div>
          {rows.length === 0 ? (
            <p className="rounded-[10px] border border-dashed border-rule px-4 py-8 text-center text-[14px] text-ink-soft">
              {batch.status === "preparing" ? "Reading the files. Rows appear here as each one is ready." : "No usable files yet. Check what was skipped above, or upload files."}
            </p>
          ) : (
            <ol className="grid gap-3">
              {rows.map((r) => <AdRow key={r.id} r={r} preview={previews.get(r.id) ?? null} frameUrls={frameUrls} editable={editable && !["queued"].includes(r.status)} ids={ids} sent={sent} />)}
            </ol>
          )}
        </section>}

        {/* settings and approval */}
        <aside className="grid gap-4 xl:sticky xl:top-4">
          <section id="settings" aria-labelledby="settings-h" className="rounded-[10px] border border-rule bg-card p-4">
            <h2 id="settings-h" className="mb-3 text-[17px] font-semibold">{isTest ? "Test settings (the same for every audience)" : isReuse ? "Settings" : "Settings for the whole batch"}</h2>
            {editable ? (
              <form action={saveSettingsAction} className="grid gap-3 text-sm">
                {hidden(ids)}
                <label className="block"><span className="font-medium">Ad account</span>
                  <select name="adAccountId" defaultValue={account} className={`${inputCls} mt-1`} required>
                    {ctx.accounts.map((a) => <option key={a.metaId} value={a.metaId}>{a.name ?? a.metaId} ({a.currency ?? "?"}, {a.timezone ?? "?"})</option>)}
                  </select>
                </label>
                <label className="block"><span className="font-medium">Facebook Page</span>
                  <select name="pageId" defaultValue={t?.page_meta_id ?? post?.pageId ?? choices.named[0]?.page_meta_id ?? choices.pages[0]?.meta_id} className={`${inputCls} mt-1`} required>
                    {choices.pages.map((p) => <option key={p.meta_id} value={p.meta_id}>{p.name ?? p.meta_id}</option>)}
                  </select>
                </label>
                {choices.igs.length ? (
                  <label className="block"><span className="font-medium">Instagram account</span>
                    <select name="igId" defaultValue={t?.ig_meta_id ?? ""} className={`${inputCls} mt-1`}>
                      <option value="">Use the Page</option>
                      {choices.igs.map((p) => <option key={p.meta_id} value={p.meta_id}>{p.name ?? p.meta_id}</option>)}
                    </select>
                  </label>
                ) : null}
                <label className="block"><span className="font-medium">Landing page</span>
                  <select name="destinationUrl" defaultValue={t?.destination_url ?? (post?.ctaLink && offer?.approved_urls.includes(post.ctaLink) ? post.ctaLink : offer?.approved_urls[0])} className={`${inputCls} mt-1`} required>
                    {(offer?.approved_urls ?? []).map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                  <span className="mt-0.5 block text-xs text-ink-soft">Only the offer&apos;s approved links. The pixel and conversion event come from the offer too.</span>
                </label>
                <div className="grid grid-cols-[1fr_auto_auto] gap-2">
                  <label className="block"><span className="font-medium">Countries</span>
                    <input name="countries" defaultValue={(t?.countries ?? offer?.markets ?? []).join(", ")} className={`${inputCls} mt-1`} placeholder="PH" required />
                  </label>
                  <label className="block w-16"><span className="font-medium">Age</span><input name="ageMin" type="number" min={18} max={65} defaultValue={t?.age_min ?? 18} className={`${inputCls} mt-1`} /></label>
                  <label className="block w-16"><span className="font-medium">to</span><input name="ageMax" type="number" min={18} max={65} defaultValue={t?.age_max ?? 65} className={`${inputCls} mt-1`} /></label>
                </div>
                <fieldset>
                  <legend className="font-medium">Placements</legend>
                  <label className="mt-1 flex items-center gap-2"><input type="radio" name="placementMode" value="advantage" defaultChecked={!placements} /> Advantage+ placements (Meta chooses)</label>
                  <label className="flex items-center gap-2"><input type="radio" name="placementMode" value="manual" defaultChecked={!!placements} /> Only these:</label>
                  <span className="ml-6 flex flex-wrap gap-x-3">
                    {["facebook", "instagram", "messenger", "audience_network"].map((p) => (
                      <label key={p} className="flex items-center gap-1"><input type="checkbox" name="placements" value={p} defaultChecked={placements?.includes(p)} /> {p === "audience_network" ? "Audience Network" : p[0].toUpperCase() + p.slice(1)}</label>
                    ))}
                  </span>
                </fieldset>
                <fieldset>
                  <legend className="font-medium">{isTest ? "Daily budget for each audience's ad set" : "Budget for the one ad set"}{currency ? ` (${currency})` : ""}</legend>
                  <div className="mt-1 flex flex-wrap items-center gap-3">
                    {isTest ? <input type="hidden" name="budgetBasis" value="daily" /> : <>
                    <label className="flex items-center gap-1"><input type="radio" name="budgetBasis" value="daily" defaultChecked={t?.budget_basis !== "lifetime"} /> Per day</label>
                    <label className="flex items-center gap-1"><input type="radio" name="budgetBasis" value="lifetime" defaultChecked={t?.budget_basis === "lifetime"} /> Total</label></>}
                    <input name="budget" inputMode="decimal" required defaultValue={t ? major(t.budget_basis === "lifetime" ? t.lifetime_budget_minor : t.test_daily_budget_minor, t.currency) : ""} className={`${inputCls} w-32`} aria-label="Budget amount" />
                  </div>
                  <span className="mt-0.5 block text-xs text-ink-soft">{isTest ? "Every audience gets this amount per day in its own ad set, so the results compare fairly. You can change one audience's budget on its card." : isReuse ? "The ad set's budget." : "All ads in the batch share this budget; Meta decides how much each ad gets."}</span>
                </fieldset>
                {isTest ? (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block"><span className="font-medium">Target cost per result</span><input name="targetCpa" inputMode="decimal" defaultValue={batch.target_cpa_minor ? major(batch.target_cpa_minor, currency) : ""} placeholder="Optional" className={`${inputCls} mt-1`} /></label>
                    <label className="block"><span className="font-medium">Target ROAS</span><input name="targetRoas" inputMode="decimal" defaultValue={batch.target_roas ?? ""} placeholder="Optional, e.g. 2.5" className={`${inputCls} mt-1`} /></label>
                    <span className="col-span-2 -mt-1 text-xs text-ink-soft">Used to size the test and judge it. Never used to raise spend.</span>
                  </div>
                ) : null}
                <div className="grid grid-cols-2 gap-2">
                  <label className="block"><span className="font-medium">Start</span><input type="date" name="startDate" defaultValue={start.date} required className={`${inputCls} mt-1`} /></label>
                  <label className="block"><span className="font-medium">at</span><input type="time" name="startTime" defaultValue={start.time || "09:00"} required className={`${inputCls} mt-1`} /></label>
                  <label className="block"><span className="font-medium">End</span><input type="date" name="endDate" defaultValue={end.date} required className={`${inputCls} mt-1`} /></label>
                  <label className="block"><span className="font-medium">at</span><input type="time" name="endTime" defaultValue={end.time || "21:00"} required className={`${inputCls} mt-1`} /></label>
                </div>
                <p className="-mt-1 text-xs text-ink-soft">In the ad account&apos;s time zone ({tz}).{t && tz !== MANILA ? ` Manila: ${at(t.start_at, MANILA)} to ${at(t.end_at, MANILA)}.` : ""}</p>
                <fieldset>
                  <legend className="font-medium">Where the ads go</legend>
                  <label className="mt-1 flex items-center gap-2"><input type="radio" name="campaignMode" value="new" defaultChecked={mode === "new"} /> A new campaign and ad set</label>
                  <label className="flex items-center gap-2"><input type="radio" name="campaignMode" value="existing_campaign" defaultChecked={mode === "existing_campaign"} /> A new ad set in this campaign:</label>
                  <select name="campaignId" defaultValue={t?.parent_campaign_meta_id ?? ""} className={`${inputCls} ml-6 mt-1 w-[calc(100%-1.5rem)]`} aria-label="Existing campaign">
                    <option value="">Choose a campaign</option>
                    {choices.campaigns.filter((c) => !c.cbo).map((c) => <option key={c.meta_id} value={c.meta_id}>{c.name ?? c.meta_id}</option>)}
                  </select>
                  {isTest ? <p className="mt-1 text-xs text-ink-soft">Each audience gets its own new ad set, so an existing ad set cannot be used for a test.</p> : <>
                  <label className="mt-2 flex items-center gap-2"><input type="radio" name="campaignMode" value="existing_adset" defaultChecked={mode === "existing_adset"} /> This existing ad set (its budget is not changed):</label>
                  <select name="adsetId" defaultValue={t?.existing_adset_meta_id ?? ""} className={`${inputCls} ml-6 mt-1 w-[calc(100%-1.5rem)]`} aria-label="Existing ad set">
                    <option value="">Choose an ad set</option>
                    {choices.adsets.map((a) => <option key={a.meta_id} value={a.meta_id}>{a.name ?? a.meta_id}</option>)}
                  </select></>}
                </fieldset>
                <label className="block"><span className="font-medium">Naming</span>
                  <input name="namingPattern" defaultValue={t?.naming_pattern ?? "{offer} · {batch} · {date}"} className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">{isTest ? "{offer}, {batch} and {date} are filled in. Each ad set adds its audience name." : "{offer}, {batch} and {date} are filled in. Each ad adds its file name."}</span>
                </label>
                <SubmitButton className={BTN.quiet} pendingLabel="Saving…">Save settings</SubmitButton>
              </form>
            ) : t ? (
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[14px]">
                <dt className="text-ink-soft">Account</dt><dd>{t.ad_account_meta_id}</dd>
                <dt className="text-ink-soft">Budget</dt><dd>{t.existing_adset_meta_id ? "Existing ad set, budget unchanged" : `${formatMoney(t.budget_basis === "lifetime" ? t.lifetime_budget_minor : t.test_daily_budget_minor, t.currency)}${t.budget_basis === "lifetime" ? " total" : " per day"}`}</dd>
                <dt className="text-ink-soft">Runs</dt><dd>{at(t.start_at, tz)} to {at(t.end_at, tz)}</dd>
                <dt className="text-ink-soft">Landing page</dt><dd className="break-all">{t.destination_url}</dd>
              </dl>
            ) : <p className="text-[14px] text-ink-soft">Not set yet.</p>}
          </section>

          <section id="approve" aria-labelledby="approve-h" className="rounded-[10px] border border-rule bg-card p-4">
            <h2 id="approve-h" className="mb-2 text-[17px] font-semibold">{sent ? "Sent to Meta" : "Approve"}</h2>
            {t ? (
              <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[14px]">
                <dt className="text-ink-soft">Ads</dt><dd>{isReuse ? (sent ? v.postRows.filter((r) => r.result?.ad).length : approved ? v.postRows.filter((r) => r.status === "queued").length : n) : sent ? rows.filter((r) => r.result?.ad).length : approved ? queued : n}{isTest ? ` in ${n} ad set${n === 1 ? "" : "s"}, one per audience` : " in one ad set"}{summary.notReady ? <span className="text-ink-soft">, {summary.notReady} not ready (not included)</span> : null}</dd>
                <dt className="text-ink-soft">Most new spend</dt><dd className="font-medium">{t.existing_adset_meta_id ? "None: joins an existing ad set" : formatMoney(summary.maxCommitmentMinor, t.currency)}</dd>
                <dt className="text-ink-soft">Starts</dt><dd>{at(t.start_at, tz)} <span className="text-ink-soft">account time</span>{tz !== MANILA ? <><br /><span className="text-ink-soft">{at(t.start_at, MANILA)} Manila</span></> : null}</dd>
                <dt className="text-ink-soft">Ends</dt><dd>{at(t.end_at, tz)}{tz !== MANILA ? <><br /><span className="text-ink-soft">{at(t.end_at, MANILA)} Manila</span></> : null}</dd>
              </dl>
            ) : null}
            {approved ? (
              <p className="text-[14px] text-ink-soft">Approved. Waiting for this Mac&apos;s worker to create the ads paused on Meta and read them back. If the start time passes first, nothing is sent and you choose a new time.</p>
            ) : sent ? (
              <p className="text-[14px] text-ink-soft">
                {batch.status === "scheduling" ? "Creating the ads paused on Meta and reading them back. This page updates on its own." : "Each ad's result and its Ads Manager link are on its row."}
              </p>
            ) : summary.blockers.length ? (
              <ul className="grid gap-1 text-[14px]">{summary.blockers.map((b) => <li key={b} className="text-ink-soft">{b}</li>)}</ul>
            ) : canApprove ? (
              <form action={approveLaunchAction} className="grid gap-3 text-sm">
                {hidden({ ...ids, version: String(batch.version) })}
                <label className="flex items-start gap-2">
                  <input type="checkbox" name="confirm" className="mt-0.5 h-4 w-4" required />
                  <span>{isTest ? `I checked the post and the ${n} audiences, and approve` : isReuse ? "I checked the post and approve" : `I checked the ${n} ads, their copy and covers, and approve`} {t?.existing_adset_meta_id ? "adding them to the existing ad set" : `up to ${formatMoney(summary.maxCommitmentMinor, t!.currency)} of new spend`} on this schedule.</span>
                </label>
                <label className="block"><span className="font-medium">Note</span><input name="note" maxLength={300} className={`${inputCls} mt-1`} placeholder="Optional" /></label>
                <SubmitButton className={BTN.primary} pendingLabel="Approving…">{isTest ? `Approve and schedule the test (${n} ad set${n === 1 ? "" : "s"})` : `Approve and schedule ${n} ad${n === 1 ? "" : "s"}`}</SubmitButton>
                <p className="text-xs text-ink-soft">{isTest ? "Any new audience is made first and waited on; then the ad sets and ads are created paused, read back from Meta (targeting included), and only then scheduled. Any change after approval asks for approval again." : "Ads are created paused, read back from Meta, and only then scheduled. Any change after approval asks for approval again."}</p>
              </form>
            ) : (
              <p className="text-[14px] text-ink-soft">Ready for an owner or approver to approve.</p>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}

function AdRow({ r, preview, frameUrls, editable, ids, sent }: { r: LaunchRowView; preview: string | null; frameUrls: Map<string, string>; editable: boolean; ids: Record<string, string>; sent: boolean }) {
  const hidden = (f: Record<string, string>) => Object.entries(f).map(([k, val]) => <input key={k} type="hidden" name={k} value={val} />);
  const row = { ...ids, itemId: r.id };
  const out = r.status === "excluded";
  return (
    <li id={`row-${r.id}`} className={`scroll-mt-4 rounded-[10px] border bg-card p-3 md:p-4 ${r.status === "failed" || r.status === "held" ? "border-stop/60" : "border-rule"} ${out ? "opacity-60" : ""}`}>
      <div className="grid gap-4 sm:grid-cols-[132px_minmax(0,1fr)]">
        <div className="grid content-start gap-2">
          <span className="relative block aspect-[9/16] w-[132px] overflow-hidden rounded-md bg-raised">
            {preview ? <ThumbImg src={preview} fallback="Preview not available" /> : <span className="flex h-full items-center justify-center px-2 text-center text-[12px] text-ink-soft">{r.mediaStatus === "ready" ? "No preview" : "Preparing…"}</span>}
            <span className="absolute bottom-1 left-1 rounded bg-navy/85 px-1 text-[10px] text-paper">{r.kind === "image" ? "image" : r.coverKind === "upload" ? "your cover" : r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : "video"}</span>
          </span>
          {r.width && r.height ? <span className="text-[12px] text-ink-soft">{r.width}×{r.height}</span> : null}
        </div>
        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="break-all font-medium">{r.name}</p>
              {r.drivePath ? <p className="break-all text-[12px] text-ink-soft">{r.drivePath}</p> : null}
            </div>
            <Tag tone={r.status === "review_pending" ? "ok" : r.status === "draft" ? "warn" : ITEM_TONE[r.status] ?? "neutral"}>{ROW_LABEL[r.status] ?? r.status}</Tag>
          </div>
          {r.reason && (!["review_pending", "queued"].includes(r.status) || r.reason.startsWith("Not sent:")) ? <p className={`mb-2 text-[13px] ${["failed", "held", "missed"].includes(r.status) || r.reason.startsWith("Not sent:") ? "text-stop" : "text-ink-soft"}`}>{r.reason}</p> : null}
          {r.copy?.screening === "needs_review" && !sent ? <p className="mb-2 text-[13px] text-amber">The claims check asks a person to read this copy. Approving the batch records that you did.</p> : null}

          {sent && r.result ? (
            <div className="grid gap-1 text-[14px]">
              {r.copy ? <p className="whitespace-pre-line">{r.copy.primary}</p> : null}
              {r.result.ad ? (
                <p>Ad {r.result.ad}{r.result.ads_manager ? <> <a className="font-medium text-steel underline" href={r.result.ads_manager} target="_blank" rel="noreferrer">Open in Ads Manager</a></> : null}</p>
              ) : null}
              {r.result.error ? <p className="text-stop">{r.result.error}</p> : null}
            </div>
          ) : editable && !out ? (
            <>
              <form action={saveCopyAction} className="grid gap-2 text-sm">
                {hidden(row)}
                <label className="block"><span className="font-medium">Primary text</span>
                  <textarea name="primaryText" rows={4} maxLength={2000} defaultValue={r.copy?.primary ?? ""} className={`${inputCls} mt-1 font-[inherit]`} />
                </label>
                <div className="grid gap-2 sm:grid-cols-2 2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_160px]">
                  <label className="block"><span className="font-medium">Headline</span><input name="headline" maxLength={255} defaultValue={r.copy?.headline ?? ""} className={`${inputCls} mt-1`} /></label>
                  <label className="block"><span className="font-medium">Description</span><input name="description" maxLength={255} defaultValue={r.copy?.description ?? ""} className={`${inputCls} mt-1`} placeholder="Optional" /></label>
                  <label className="block"><span className="font-medium">Button</span>
                    <select name="ctaType" defaultValue={r.copy?.cta ?? "LEARN_MORE"} className={`${inputCls} mt-1`}>{CTA_TYPES.map((c) => <option key={c} value={c}>{CTA_LABEL[c]}</option>)}</select>
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <SubmitButton className={BTN.quiet} pendingLabel="Saving…">Save copy</SubmitButton>
                  <span className="text-[12px] text-ink-soft">{r.copy ? (r.copy.edited ? "Edited by you" : "Written by Claude from the offer and the video") : "No copy yet"}</span>
                </div>
              </form>
              <div className="mt-2 flex flex-wrap gap-2">
                <form action={redraftAction}>{hidden(row)}<SubmitButton className="text-[13px] text-steel underline-offset-2 hover:underline" pendingLabel="Asking…">New AI copy</SubmitButton></form>
              </div>
              {r.kind === "video" && r.frames.length ? (
                <div className="mt-3">
                  <p className="text-sm font-medium">Cover</p>
                  <ul className="mt-1 flex flex-wrap gap-1.5">
                    {r.frames.map((f) => {
                      const on = r.coverKey === f.key;
                      return (
                        <li key={f.key}>
                          <form action={coverFrameAction}>
                            {hidden({ ...row, ms: String(f.t_ms) })}
                            <button aria-pressed={on} aria-label={`Use the frame at ${(f.t_ms / 1000).toFixed(1)} seconds`} className={`relative block h-[72px] w-[41px] overflow-hidden rounded border-2 ${on ? "border-mint" : "border-transparent hover:border-rule"}`}>
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={frameUrls.get(f.key)} alt="" className="h-full w-full object-cover" />
                            </button>
                          </form>
                        </li>
                      );
                    })}
                  </ul>
                  <form action={coverUploadAction} className="mt-2 grid gap-1 text-[13px]">
                    {hidden(row)}
                    <label className="grid gap-1"><span className="text-ink-soft">Or your own cover image (JPG or PNG, at least 600 px)</span><input type="file" name="cover" accept="image/jpeg,image/png" className="max-w-full text-[13px]" /></label>
                    <SubmitButton className="justify-self-start text-steel underline-offset-2 hover:underline" pendingLabel="Uploading…">Use this cover</SubmitButton>
                  </form>
                </div>
              ) : null}
            </>
          ) : r.copy ? (
            <div className="text-[14px]"><p className="whitespace-pre-line">{r.copy.primary}</p><p className="mt-1 font-medium">{r.copy.headline}</p></div>
          ) : null}

          {editable && !sent ? (
            <form action={excludeAction} className="mt-3">
              {hidden({ ...row, excluded: out ? "0" : "1" })}
              <SubmitButton className="text-[13px] text-ink-soft underline-offset-2 hover:text-ink hover:underline" pendingLabel="…">{out ? "Include in this launch" : "Leave out of this launch"}</SubmitButton>
            </form>
          ) : null}
        </div>
      </div>
    </li>
  );
}
