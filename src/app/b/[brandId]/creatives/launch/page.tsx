import Link from "next/link";
import { createLaunchAction } from "@/app/actions-launch";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { BTN, Empty, FlashMessages, Tag, inputCls } from "@/ui/components";
import { SubmitButton } from "@/ui/submit-button";
import { ago } from "@/ui/format";
import { BATCH_LABEL } from "@/ui/schedule-labels";
import { recentBatches } from "@/launch/query";

/**
 * Launch from folder, step 1: say where the new creatives are. Files are read from Google Drive
 * (a pasted link, a Drive for desktop folder on this Mac, or files uploaded into Drive from here).
 * Nothing goes to Meta until the batch is reviewed and approved.
 */
export default async function LaunchStart({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const canEdit = ctx.role === "owner" || ctx.role === "operator";
  const data = await brandRead(brandId, async (tx) => ({
    offers: await tx<{ id: string; name: string }[]>`select id, name from offers where brand_id = ${brandId} and archived_at is null order by created_at desc`,
    batches: await recentBatches(tx, brandId),
    google: (await tx<{ n: number }[]>`select count(*)::int as n from google_connections g join brands b on b.tenant_id = g.tenant_id where b.id = ${brandId} and g.status = 'active'`)[0].n > 0,
  }));
  const base = `/b/${brandId}/creatives`;

  return (
    <>
      <header className="mb-5 max-w-3xl">
        <p className="text-[13px] text-ink-soft"><Link href={base} className="underline-offset-2 hover:underline">Creatives</Link> / Launch from folder</p>
        <h1 className="mt-1 text-[28px] font-semibold leading-tight tracking-[-0.01em]">Launch from folder</h1>
        <p className="mt-1.5 text-[15px] text-ink-soft">
          Point Ads Pilot at the new videos and images. It reads them from Google Drive, writes the captions, picks cover frames and shows you every ad before
          anything goes to Meta. One approval schedules the whole batch.
        </p>
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />
      {!data.google ? (
        <p role="alert" className="mb-4 rounded-[10px] border border-amber/60 bg-card px-4 py-3 text-[14px]">
          Google Drive is not connected, so links and uploads cannot be read yet. <Link className="font-medium text-steel underline" href="/connections">Sign in with Google</Link>. Drive for desktop folders on this Mac still need it to read each file&apos;s Drive version.
        </p>
      ) : null}

      {canEdit ? (
        <form action={createLaunchAction} className="mb-8 grid max-w-3xl gap-4 rounded-[10px] border border-rule bg-card p-4 md:p-5">
          <input type="hidden" name="brandId" value={brandId} />
          <label className="block text-sm">
            <span className="font-medium">Offer</span>
            <span className="mt-0.5 block text-xs text-ink-soft">The captions, landing page and claims check come from this offer.</span>
            <select name="offerId" required className={`${inputCls} mt-1`} defaultValue={data.offers[0]?.id}>
              {data.offers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
          <label className="block text-sm">
            <span className="font-medium">Google Drive links</span>
            <span className="mt-0.5 block text-xs text-ink-soft">One per line: a folder (its subfolders are read too) or single files. The files stay private; nothing is shared.</span>
            <textarea name="links" rows={3} className={`${inputCls} mt-1 font-[inherit]`} placeholder="https://drive.google.com/drive/folders/…" />
          </label>
          <label className="block text-sm">
            <span className="font-medium">Folders on this Mac (Google Drive for desktop)</span>
            <span className="mt-0.5 block text-xs text-ink-soft">One per line, inside your Google Drive folder, for example ~/Library/CloudStorage/GoogleDrive-…/My Drive/Ads/Week 50. Files that have not synced to Drive yet are listed as skipped.</span>
            <textarea name="paths" rows={2} className={`${inputCls} mt-1 font-[inherit]`} />
          </label>
          <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
            <label className="block text-sm">
              <span className="font-medium">Batch name</span>
              <span className="mt-0.5 block text-xs text-ink-soft">Optional. Used in the campaign and ad names.</span>
              <input name="name" maxLength={120} className={`${inputCls} mt-1`} placeholder="Week 50 hooks" />
            </label>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="remember" className="h-4 w-4" />
              <span>Remember these folders <span className="block text-xs text-ink-soft">New files become drafts for review, never ads on their own.</span></span>
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            <SubmitButton className={BTN.primary} pendingLabel="Reading files…">Find files</SubmitButton>
            <SubmitButton className={BTN.quiet} name="mode" value="upload" pendingLabel="Creating…">Upload files instead</SubmitButton>
          </div>
        </form>
      ) : (
        <p className="mb-8 text-[14px] text-ink-soft">Owners and operators can start a launch. You can open the batches below.</p>
      )}

      <section aria-labelledby="recent" className="max-w-4xl">
        <h2 id="recent" className="mb-2 text-[17px] font-semibold">Batches</h2>
        {data.batches.length === 0 ? (
          <Empty title="No launches from folders yet">Start one above. Each batch keeps the files it found, what it skipped and why, and every ad it sent.</Empty>
        ) : (
          <ul className="divide-y divide-rule rounded-[10px] border border-rule bg-card">
            {data.batches.map((b) => (
              <li key={b.id}>
                <Link href={`${base}/launch/${b.id}`} className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 hover:bg-raised">
                  <span className="min-w-0 flex-1 font-medium">{b.name ?? "Untitled batch"}{b.requested_by === "system:watched_folder" ? <span className="ml-2 text-xs font-normal text-ink-soft">from a remembered folder</span> : null}</span>
                  <span className="text-[13px] text-ink-soft">{b.items} ad{b.items === 1 ? "" : "s"}{b.ready ? `, ${b.ready} ready` : ""}{b.scheduled ? `, ${b.scheduled} on Meta` : ""}</span>
                  <Tag tone={b.status === "scheduled" ? "ok" : b.status === "awaiting_approval" ? "warn" : ["failed", "partially_failed"].includes(b.status) ? "stop" : "neutral"}>{BATCH_LABEL[b.status] ?? b.status}</Tag>
                  <span className="w-20 text-right text-[13px] text-ink-soft">{ago(b.created_at)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
