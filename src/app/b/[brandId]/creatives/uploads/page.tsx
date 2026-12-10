import { requireUser } from "@/server/session";
import { reviewScreeningAction } from "@/app/actions";
import { signedReadUrl } from "@/media/storage";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, FlashMessages, PageHead, Tag } from "@/ui/components";
import { VideoUpload } from "@/ui/upload";
import { when } from "@/ui/format";

interface VideoRow {
  id: string; original_filename: string; status: string; failure_reason: string | null; duplicate_of: string | null; duration_ms: number | null; width: number | null; height: number | null;
  thumbnail_key: string | null; opening_line: string | null; on_screen_text: string | null; first3s_description: string | null; tags: Record<string, string>; created_at: Date; offer_name: string | null;
}
interface VariantRow {
  id: string; video_id: string; label: string; primary_text: string; headline: string; cta_type: string; claim_ids: string[]; internal_screening: string; meta_review: string;
  screening: { findings?: Array<{ id: string; severity: string; detail: string; policyUrl: string }> } | null; created_by: string;
}

const STATUS: Record<string, { tone: "ok" | "warn" | "stop" | "neutral"; text: string }> = {
  awaiting_upload: { tone: "neutral", text: "waiting for upload" }, uploaded: { tone: "neutral", text: "queued" }, processing: { tone: "warn", text: "processing" },
  ready: { tone: "ok", text: "ready" }, failed: { tone: "stop", text: "failed" }, duplicate: { tone: "neutral", text: "duplicate" },
};

export default async function Videos({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const { videos, variants, offers } = await brandRead(brandId, async (tx) => ({
    videos: await tx<VideoRow[]>`select v.id, v.original_filename, v.status, v.failure_reason, v.duplicate_of, v.duration_ms, v.width, v.height, v.thumbnail_key, v.opening_line,
      v.on_screen_text, v.first3s_description, v.tags, v.created_at, o.name as offer_name from videos v left join offers o on o.id = v.offer_id where v.brand_id = ${brandId} order by v.created_at desc limit 60`,
    variants: await tx<VariantRow[]>`select id, video_id, label, primary_text, headline, cta_type, claim_ids, internal_screening, meta_review, screening, created_by from variants where brand_id = ${brandId} order by created_at`,
    offers: await tx<{ id: string; name: string }[]>`select id, name from offers where brand_id = ${brandId} and archived_at is null order by name`,
  }));
  const thumbs = new Map(await Promise.all(videos.filter((v) => v.thumbnail_key).map(async (v) => [v.id, await signedReadUrl(v.thumbnail_key!, 900)] as const)));
  const canUpload = ctx.role === "owner" || ctx.role === "operator";
  const canReview = ctx.role === "owner" || ctx.role === "approver";
  return (
    <>
      <PageHead title="Uploads and copy" intro="Each video is checked, thumbnailed, transcribed and tagged once. Copy is drafted only from the offer's approved claims; nothing is invented." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {canUpload ? <div className="mb-6"><VideoUpload brandId={brandId} offers={offers} /></div> : null}
      {videos.length === 0 ? (
        <Empty title="No videos yet">{canUpload ? "Upload a vertical video above to start." : "An operator or owner can upload videos."}</Empty>
      ) : (
        <ul className="space-y-4">
          {videos.map((v) => {
            const st = STATUS[v.status] ?? { tone: "neutral" as const, text: v.status };
            const vs = variants.filter((x) => x.video_id === v.id);
            return (
              <li key={v.id} className="rounded-md border border-rule bg-card p-4">
                <div className="grid gap-4 sm:grid-cols-[7rem_1fr]">
                  {thumbs.get(v.id) ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={thumbs.get(v.id)} alt={`First frame of ${v.original_filename}`} className="aspect-[9/16] w-28 rounded object-cover" />
                  ) : (
                    <div className="flex aspect-[9/16] w-28 items-center justify-center rounded bg-paper text-xs text-ink-soft">No thumbnail</div>
                  )}
                  <div className="min-w-0 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-semibold">{v.original_filename}</h2>
                      <Tag tone={st.tone}>{st.text}</Tag>
                      <span className="text-ink-soft">{v.offer_name ?? "no offer"} · {when(v.created_at)}{v.duration_ms ? ` · ${(v.duration_ms / 1000).toFixed(1)} s · ${v.width}×${v.height}` : ""}</span>
                    </div>
                    {v.failure_reason ? <p className="mt-1 text-stop">{v.failure_reason}</p> : null}
                    {v.status === "duplicate" ? <p className="mt-1 text-ink-soft">Same file as an earlier upload; the earlier one is used.</p> : null}
                    {v.opening_line ? <p className="mt-2"><span className="text-ink-soft">Opening line: </span>“{v.opening_line}”</p> : null}
                    {v.first3s_description ? <p><span className="text-ink-soft">First 3 seconds: </span>{v.first3s_description}</p> : null}
                    {v.on_screen_text ? <p><span className="text-ink-soft">On-screen text: </span>{v.on_screen_text}</p> : null}
                    {Object.keys(v.tags ?? {}).length ? (
                      <p className="mt-1 flex flex-wrap gap-1">{Object.entries(v.tags).map(([k, val]) => <Tag key={k}>{k.replace(/_/g, " ")}: {String(val)}</Tag>)}</p>
                    ) : null}
                  </div>
                </div>
                {vs.length ? (
                  <div className="mt-4 border-t border-rule pt-3">
                    <h3 className="mb-2 text-sm font-semibold">Copy drafts</h3>
                    <ul className="grid gap-3 md:grid-cols-2">
                      {vs.map((x) => (
                        <li key={x.id} className="rounded border border-rule p-3 text-sm">
                          <div className="mb-1 flex flex-wrap items-center gap-1">
                            <span className="font-medium">{x.label}</span>
                            <Tag tone={x.internal_screening === "passed" ? "ok" : x.internal_screening === "failed" ? "stop" : "warn"}>our check: {x.internal_screening.replace("_", " ")}</Tag>
                            <Tag tone={x.meta_review === "approved" ? "ok" : x.meta_review === "rejected" ? "stop" : "neutral"}>Meta review: {x.meta_review.replace("_", " ")}</Tag>
                          </div>
                          <p className="whitespace-pre-line">{x.primary_text}</p>
                          <p className="mt-1"><strong>{x.headline}</strong> · {x.cta_type.replace(/_/g, " ").toLowerCase()}</p>
                          <p className="mt-1 text-xs text-ink-soft">Claims used: {x.claim_ids.length ? x.claim_ids.join(", ") : "none"}</p>
                          {x.screening?.findings?.length ? (
                            <ul className="mt-2 space-y-1 text-xs">
                              {x.screening.findings.map((f, i) => (
                                <li key={i} className={f.severity === "block" ? "text-stop" : "text-amber"}>{f.detail} <a className="underline" href={f.policyUrl} target="_blank" rel="noreferrer">Policy</a></li>
                              ))}
                            </ul>
                          ) : null}
                          {x.internal_screening === "needs_review" && canReview && x.created_by !== `user:${user.id}` ? (
                            <form action={reviewScreeningAction} className="mt-2 flex flex-wrap gap-2">
                              <input type="hidden" name="brandId" value={brandId} />
                              <input type="hidden" name="returnTo" value={`/b/${brandId}/creatives/uploads`} />
                              <input type="hidden" name="variantId" value={x.id} />
                              <label className="flex-1 text-xs"><span className="sr-only">Review note</span>
                                <input name="note" required placeholder="What you checked (required)" className="w-full rounded border border-rule px-2 py-1" />
                              </label>
                              <button name="decision" value="passed" className="rounded bg-mint px-2 py-1 text-xs text-navy">OK to use</button>
                              <button name="decision" value="failed" className="rounded border border-rule px-2 py-1 text-xs">Do not use</button>
                            </form>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
