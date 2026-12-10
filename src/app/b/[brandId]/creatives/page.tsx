import Link from "next/link";
import { EVENT_ACTION_TYPE, type Preset } from "@/domain/measurement";
import { startDraftFromCreativeAction } from "@/app/actions-draft";
import { signedReadUrl } from "@/media/storage";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { BTN, FlashMessages, Tag } from "@/ui/components";
import { FocusReturn, ReviewTrigger, SidePanel } from "@/ui/dialog";
import { SubmitButton } from "@/ui/submit-button";
import { goalFor, leadEvent } from "@/ui/kpis";
import { readScope } from "@/ui/scope";
import { ago, money, num } from "@/ui/format";

interface VideoRow {
  id: string;
  original_filename: string;
  status: string;
  failure_reason: string | null;
  duration_ms: number | null;
  thumbnail_key: string | null;
  storage_key: string;
  opening_line: string | null;
  first3s_description: string | null;
  angle: string | null;
  offer_name: string | null;
  created_at: Date;
  variants: Array<{ id: string; label: string; headline: string; primary_text: string | null; internal_screening: string; meta_review: string }> | null;
}

const STATUS: Record<string, { label: string; tone: "ok" | "warn" | "stop" | "neutral" }> = {
  ready: { label: "Ready", tone: "ok" }, processing: { label: "Processing", tone: "warn" }, uploaded: { label: "Processing", tone: "warn" }, awaiting_upload: { label: "Uploading", tone: "warn" },
  failed: { label: "Failed", tone: "stop" }, duplicate: { label: "Duplicate", tone: "neutral" },
};

type SP = { q?: string; status?: string; preview?: string; msg?: string; error?: string; days?: string; acct?: string };

export default async function CreativeLibrary({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<SP> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const scope = await readScope(brandId, ctx.accounts, sp);
  const preset = (ctx.brand.outcome_preset ?? "ecommerce") as Preset;
  const goal = goalFor(preset);
  const event = goal === "sales" ? "purchase" : leadEvent(preset).event;
  const actionType = EVENT_ACTION_TYPE[event] ?? event;
  const q = (sp.q ?? "").trim().slice(0, 100);
  const status = sp.status === "ready" || sp.status === "processing" || sp.status === "failed" ? sp.status : null;

  const data = await brandRead(brandId, async (tx) => {
    const videos = await tx<VideoRow[]>`
      select v.id, v.original_filename, v.status, v.failure_reason, v.duration_ms, v.thumbnail_key, v.storage_key, v.opening_line, v.first3s_description, v.angle, o.name as offer_name, v.created_at,
        (select json_agg(json_build_object('id', x.id, 'label', x.label, 'headline', x.headline, 'primary_text', x.primary_text, 'internal_screening', x.internal_screening, 'meta_review', x.meta_review) order by x.label)
          from variants x where x.video_id = v.id) as variants
      from videos v left join offers o on o.id = v.offer_id
      where v.brand_id = ${brandId} and v.status <> 'duplicate'
      order by v.created_at desc limit 120`;
    const perf = await tx<{ video_id: string; currency: string | null; spend: bigint; results: bigint; ads: number }[]>`
      select va.video_id, ma.currency, sum(d.spend_minor)::bigint as spend, sum(coalesce((d.actions->>${actionType})::bigint, 0))::bigint as results, count(distinct s.meta_id)::int as ads
      from launch_steps s
      join variants va on va.id = nullif(split_part(s.step_key, ':', 2), '')::uuid
      join meta_objects o on o.brand_id = s.brand_id and o.meta_id = s.meta_id
      join insights_daily d on d.brand_id = s.brand_id and d.level = 'ad' and d.object_meta_id = s.meta_id and d.date between ${scope.w.since} and ${scope.w.until}
      left join meta_assets ma on ma.kind = 'ad_account' and ma.meta_id = o.ad_account_meta_id
      where s.brand_id = ${brandId} and s.step_key like 'ad:%' and s.meta_id is not null and o.ad_account_meta_id = any(${scope.accountIds})
      group by va.video_id, ma.currency`;
    return { videos, perf };
  });

  const readyCopy = (v: VideoRow) => (v.variants ?? []).filter((x) => x.internal_screening === "passed" && x.meta_review !== "rejected");
  const matches = (v: VideoRow) => {
    if (!q) return true;
    const hay = [v.original_filename, v.opening_line, v.angle, v.offer_name, ...(v.variants ?? []).map((x) => `${x.label} ${x.headline}`)].join(" ").toLowerCase();
    return hay.includes(q.toLowerCase());
  };
  const statusKey = (v: VideoRow) => (v.status === "ready" ? "ready" : v.status === "failed" ? "failed" : "processing");
  const shown = data.videos.filter((v) => (!status || statusKey(v) === status) && matches(v));
  const counts = { all: data.videos.length, ready: 0, processing: 0, failed: 0 } as Record<string, number>;
  for (const v of data.videos) counts[statusKey(v)]++;
  const thumbs = new Map(await Promise.all(shown.filter((v) => v.thumbnail_key).map(async (v) => [v.id, await signedReadUrl(v.thumbnail_key!, 900)] as const)));
  const perfOf = (id: string) => data.perf.filter((p) => p.video_id === id);
  const canUse = (ctx.role === "owner" || ctx.role === "operator") && !ctx.disconnected;

  const base = `/b/${brandId}/creatives`;
  const keep = (patch: Record<string, string | null>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries({ q: q || null, status, days: sp.days ?? null, acct: sp.acct ?? null, ...patch })) if (v) u.set(k, v);
    const s = u.toString();
    return s ? `?${s}` : "";
  };
  const open = sp.preview ? data.videos.find((v) => v.id === sp.preview) ?? null : null;
  const openVideo = open && open.status === "ready" ? await signedReadUrl(open.storage_key, 900) : null;
  const openThumb = open?.thumbnail_key ? await signedReadUrl(open.thumbnail_key, 900) : null;

  const UseButton = ({ v, full = false }: { v: VideoRow; full?: boolean }) =>
    canUse && readyCopy(v).length ? (
      <form action={startDraftFromCreativeAction}>
        <input type="hidden" name="brandId" value={brandId} />
        <input type="hidden" name="videoId" value={v.id} />
        <SubmitButton className={full ? BTN.primary : "inline-flex min-h-11 w-full items-center justify-center rounded-[10px] bg-mint px-3 text-[14px] font-semibold text-navy hover:bg-[#c3f9ea] disabled:opacity-50"} pendingLabel="Starting draft…">
          Use in campaign
        </SubmitButton>
      </form>
    ) : null;

  return (
    <>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.01em]">Creatives</h1>
          <p className="mt-1 text-[14px] text-ink-soft">Every video once: checked, thumbnailed, transcribed and given screened copy. Spend and {goal === "sales" ? "purchases" : "leads"} for {scope.rangeLabel}.</p>
        </div>
        {canUse ? <Link href={`${base}/uploads`} className={BTN.quiet}>Upload video</Link> : null}
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />
      {ctx.disconnected ? (
        <p role="alert" className="mb-4 rounded-[10px] border border-stop/50 bg-card px-4 py-3 text-[14px]">
          Meta is disconnected, so creatives cannot be used in new campaigns. <Link className="font-medium text-steel underline" href="/connections">Reconnect Meta</Link>
        </p>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <form method="get" role="search" className="flex min-w-[16rem] flex-1 items-center gap-2">
          <label className="min-w-0 flex-1">
            <span className="sr-only">Search creatives</span>
            <input type="search" name="q" defaultValue={q} placeholder="Search by file, hook, angle or headline" className="min-h-11 w-full rounded-[10px] border border-rule bg-paper px-3 text-[15px]" />
          </label>
          {status ? <input type="hidden" name="status" value={status} /> : null}
          <button className="inline-flex min-h-11 items-center rounded-[10px] border border-rule px-4 text-[14px] font-medium hover:border-steel">Search</button>
        </form>
        <nav aria-label="Status filter" className="flex flex-wrap gap-1">
          {([[null, "All", "all"], ["ready", "Ready", "ready"], ["processing", "Processing", "processing"], ["failed", "Failed", "failed"]] as const).map(([k, label, c]) => (
            <Link key={label} href={`${base}${keep({ status: k })}`} aria-current={status === k ? "true" : undefined} className={`inline-flex min-h-11 items-center rounded-[10px] border px-3 text-[14px] ${status === k ? "border-steel bg-steel/15" : "border-rule text-ink-soft hover:text-ink"}`}>
              {label} <span className="ml-1.5 text-ink-soft">{counts[c]}</span>
            </Link>
          ))}
        </nav>
      </div>

      {data.videos.length === 0 ? (
        <p className="rounded-[10px] border border-dashed border-rule px-5 py-10 text-center text-[15px] text-ink-soft">
          No creatives yet. <Link className="text-steel underline" href={`${base}/uploads`}>Upload a video</Link> or add a <Link className="text-steel underline" href={`${base}/drive`}>Drive folder</Link>.
        </p>
      ) : shown.length === 0 ? (
        <p className="rounded-[10px] border border-dashed border-rule px-5 py-10 text-center text-[15px] text-ink-soft">No creative matches. <Link className="text-steel underline" href={`${base}${keep({ q: null, status: null })}`}>Clear filters</Link></p>
      ) : (
        <ul className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {shown.map((v) => {
            const st = STATUS[v.status] ?? { label: v.status, tone: "neutral" as const };
            const perf = perfOf(v.id);
            const copy = readyCopy(v);
            return (
              <li key={v.id} className="min-w-0">
                <ReviewTrigger id={`cv-${v.id}`} href={`${base}${keep({ preview: v.id })}`} label={`Preview ${v.original_filename}`} className="group block rounded-[10px]">
                  <span className="relative block aspect-[9/16] overflow-hidden rounded-[10px] border border-rule bg-paper">
                    {thumbs.get(v.id) ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumbs.get(v.id)} alt="" className="h-full w-full object-cover transition-opacity group-hover:opacity-85" />
                    ) : (
                      <span className="flex h-full items-center justify-center px-3 text-center text-[13px] text-ink-soft">{v.status === "failed" ? "Could not process" : "Preview not ready"}</span>
                    )}
                    <span className="absolute left-2 top-2"><Tag tone={st.tone}>{st.label}</Tag></span>
                    {v.duration_ms ? <span className="absolute bottom-2 right-2 rounded-md bg-navy/80 px-1.5 py-0.5 text-[12px]">{Math.round(v.duration_ms / 1000)}s</span> : null}
                  </span>
                </ReviewTrigger>
                <p className="mt-2 truncate text-[14px] font-medium" title={v.original_filename}>{v.original_filename}</p>
                <p className="truncate text-[13px] text-ink-soft">{v.angle ?? v.offer_name ?? "No angle tagged"}{copy.length ? ` · ${copy.length} ready cop${copy.length === 1 ? "y" : "ies"}` : ""}</p>
                <p className="text-[13px] text-ink-soft">
                  {perf.length ? perf.map((p) => `${money(p.spend, p.currency)} · ${num(p.results)} ${goal === "sales" ? "purchases" : "leads"}`).join(" / ") : "Not running in this range"}
                </p>
                <div className="mt-2"><UseButton v={v} /></div>
              </li>
            );
          })}
        </ul>
      )}

      {open ? (
        <SidePanel titleId="cv-title" closeHref={`${base}${keep({ preview: null })}`}>
          <div className="flex items-start gap-3 px-5 pb-4 pt-5 md:px-6">
            <div className="min-w-0 flex-1">
              <h2 id="cv-title" tabIndex={-1} className="break-words text-[20px] font-semibold leading-snug outline-none">{open.original_filename}</h2>
              <p className="mt-1 text-[13px] text-ink-soft">{STATUS[open.status]?.label ?? open.status} · added {ago(open.created_at)}{open.offer_name ? ` · ${open.offer_name}` : ""}</p>
            </div>
            <Link href={`${base}${keep({ preview: null })}`} scroll={false} aria-label="Close preview" className="-mr-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-ink-soft hover:bg-raised hover:text-ink">
              <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
            </Link>
          </div>
          <div className="flex-1 space-y-5 overflow-y-auto px-5 pb-5 md:px-6">
            {openVideo ? (
              <video src={openVideo} poster={openThumb ?? undefined} controls preload="none" playsInline className="mx-auto max-h-[52vh] rounded-[10px] bg-paper" aria-label={`Video ${open.original_filename}`} />
            ) : (
              <p className="rounded-[10px] border border-dashed border-rule px-4 py-6 text-center text-[14px] text-ink-soft">{open.status === "failed" ? `Could not process: ${open.failure_reason ?? "unknown reason"}` : "The preview appears once processing finishes."}</p>
            )}
            {open.opening_line || open.first3s_description ? (
              <div>
                <h3 className="mb-1 text-[13px] font-semibold text-ink-soft">First 3 seconds</h3>
                {open.opening_line ? <p className="text-[15px]">&ldquo;{open.opening_line}&rdquo;</p> : null}
                {open.first3s_description ? <p className="mt-1 text-[14px] text-ink-soft">{open.first3s_description}</p> : null}
              </div>
            ) : null}
            <div>
              <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">Copy</h3>
              {(open.variants ?? []).length ? (
                <ul className="divide-y divide-rule rounded-[10px] border border-rule">
                  {(open.variants ?? []).map((x) => (
                    <li key={x.id} className="px-4 py-3 text-[14px]">
                      <p className="flex flex-wrap items-center gap-2"><span className="font-medium">{x.label}</span><Tag tone={x.internal_screening === "passed" ? "ok" : x.internal_screening === "flagged" ? "warn" : "neutral"}>{x.internal_screening === "passed" ? "screened" : x.internal_screening}</Tag>{x.meta_review === "rejected" ? <Tag tone="stop">rejected by Meta</Tag> : null}</p>
                      <p className="mt-1">{x.headline}</p>
                      {x.primary_text ? <p className="mt-1 line-clamp-3 text-ink-soft">{x.primary_text}</p> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[14px] text-ink-soft">No copy yet. It is drafted from the offer&rsquo;s approved claims after processing.</p>
              )}
              {(open.variants ?? []).some((x) => x.internal_screening !== "passed") ? <p className="mt-2 text-[13px]"><Link className="text-steel underline" href={`${base}/uploads`}>Review flagged copy</Link></p> : null}
            </div>
          </div>
          <div className="border-t border-rule px-5 py-4 md:px-6">
            {readyCopy(open).length && canUse ? <UseButton v={open} full /> : <p className="text-[14px] text-ink-soft">{canUse ? "Needs screened copy before it can be used." : "Only owners and operators can start campaigns."}</p>}
          </div>
        </SidePanel>
      ) : null}
      <FocusReturn open={!!open} />
    </>
  );
}
