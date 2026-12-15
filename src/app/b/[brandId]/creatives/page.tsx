import Link from "next/link";
import { redirect } from "next/navigation";
import { startDraftFromCreativeAction } from "@/app/actions-draft";
import { downloadCreativeAction, downloadManyAction, pauseDownloadsAction, resumeDownloadsAction, syncLibraryAction } from "@/app/actions-library";
import { signedReadUrl } from "@/media/storage";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { BTN, FlashMessages, Tag } from "@/ui/components";
import { FocusReturn, ReviewTrigger, SidePanel } from "@/ui/dialog";
import { SubmitButton } from "@/ui/submit-button";
import { AutoRefresh } from "@/ui/auto-refresh";
import { ThumbImg } from "@/ui/thumb-img";
import { readScope } from "@/ui/scope";
import { ago, adsManagerUrl } from "@/ui/format";
import { formatMoney } from "@/lib/money";
import { libraryCoverage, libraryDetail, listLibrary, PURCHASE_LABEL, ratio, SORTS, sourcesNeedingAttention, TAB_LABEL, TABS, type LibraryRow, type Sort, type Tab } from "@/library/query";
import { ImportSourceStatus } from "@/ui/import-status";
import { storageInfo } from "@/library/media";
import { createReuseAction } from "@/app/actions-launch";
import { postSource } from "@/reuse/post";
import { appNow } from "@/lib/clock";
import { manilaDate } from "@/cycle/clock";
import { candidateSources, nextToTestView, sourceLine } from "@/ui/candidates-data";
import { NextToTest } from "@/ui/candidates";
import { posCreatives } from "@/ui/pos-data";
import { PosCreativeDetail } from "@/ui/pos-blocks";
import type { CreativeRow as PosCreativeRow } from "@/attribution/report";

const PAGE_SIZE = 50;
const MANILA = "Asia/Manila";

/** Columns. The two views pick a sensible set; "Columns" adds any of the rest. */
const COLS = {
  delivery: "Delivery",
  spend: "Spend",
  purchases: "Purchases",
  cpp: "Cost per purchase",
  ctr: "Link CTR",
  cpc: "CPC (link)",
  roas: "ROAS",
  impressions: "Impressions",
  reach: "Reach",
  link_clicks: "Link clicks",
  ctr_all: "CTR (all)",
  cpc_all: "CPC (all)",
  value: "Purchase value",
  frequency: "Frequency",
  leads: "Leads",
  cpl: "Cost per lead",
  plays3s: "3-second plays",
  thruplays: "ThruPlays",
  watch: "Watched 25/50/75/100%",
  file: "File",
  plan: "Ads Pilot plan",
  added: "Added",
} as const;
type Col = keyof typeof COLS;
const VIEWS: Record<"performance" | "preparation", Col[]> = {
  performance: ["delivery", "spend", "purchases", "cpp", "ctr", "cpc", "roas"],
  preparation: ["plan", "delivery", "file", "added"],
};
const SORT_OF: Partial<Record<Col, Sort>> = {
  spend: "spend", purchases: "purchases", cpp: "cpp", ctr: "ctr", cpc: "cpc", roas: "roas", impressions: "impressions", link_clicks: "link_clicks",
  value: "value", leads: "leads", cpl: "cpl", thruplays: "thruplays", added: "added",
};
const NUMERIC = new Set<Col>(["spend", "purchases", "cpp", "ctr", "cpc", "roas", "impressions", "reach", "link_clicks", "ctr_all", "cpc_all", "value", "frequency", "leads", "cpl", "plays3s", "thruplays"]);

const KINDS: Array<[string, string]> = [["", "All media"], ["video", "Videos"], ["image", "Images"], ["group", "Multi-asset ads"], ["post", "Page posts"], ["unknown", "Media unknown"]];
const SOURCES: Array<[string, string]> = [["", "All sources"], ["meta", "Meta ad account"], ["page_post", "Page posts"], ["drive", "Google Drive"], ["upload", "Uploaded here"]];
const KIND_LABEL: Record<string, string> = { video: "Video", image: "Image", group: "Multi-asset ad", post: "Page post", unknown: "Media unknown" };
const SOURCE_LABEL: Record<string, string> = { meta: "Meta", page_post: "Page post", drive: "Drive", upload: "Upload" };
const SOURCE_KIND_LABEL: Record<string, string> = {
  library_creatives: "Creatives", library_ads: "Ads (every status)", library_images: "Images", library_videos: "Videos", library_posts: "Page posts", library_history: "Older results",
  organic_facebook: "Published Page posts", organic_instagram: "Instagram posts",
};

const dash = <span className="text-ink-soft">—</span>;

/** Import order per ad account; Page posts run beside it. */
const ACCOUNT_STEPS = ["library_creatives", "library_ads", "library_images", "library_videos"];
const STEP_NOUN: Record<string, string> = { library_creatives: "creatives", library_ads: "ads", library_images: "images", library_videos: "videos", library_posts: "Page posts" };
/** "133/159" when Meta gave a total, otherwise "133 read". Never above the total (Meta's count can lag deletions). */
const progressText = (r: { read: number; total: number | null }) =>
  r.total !== null ? `${Math.min(r.read, r.total).toLocaleString("en-PH")}/${r.total.toLocaleString("en-PH")}` : r.read ? `${r.read.toLocaleString("en-PH")} read` : "starting";
const fmtMoney = (v: bigint | number | null, cur: string) => (v === null ? dash : formatMoney(typeof v === "number" ? BigInt(Math.round(v)) : v, cur));
const fmtNum = (v: bigint | number | null) => (v === null ? dash : Number(v).toLocaleString("en-PH", { maximumFractionDigits: 1 }));
const fmtPct = (v: number | null) => (v === null ? dash : `${v.toFixed(2)}%`);
const fmtX = (v: number | null) => (v === null ? dash : `${v.toFixed(2)}×`);

/** A time in the ad account's zone, with Manila beside it when they differ. */
function when(d: Date | string | null, tz: string | null) {
  if (!d) return "";
  const date = typeof d === "string" ? new Date(d) : d;
  const f = (zone: string) => new Intl.DateTimeFormat("en-PH", { timeZone: zone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
  const local = tz && tz !== MANILA ? `${f(tz)} ${tz.split("/").pop()?.replace(/_/g, " ")} · ` : "";
  return `${local}${f(MANILA)} Manila`;
}

function bytes(n: number | null) {
  if (n === null) return "";
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export default async function CreativeLibrary({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { brandId } = await params;
  const raw = await searchParams;
  const sp = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v])) as Record<string, string | undefined>;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const scope = await readScope(brandId, ctx.accounts, sp);
  const canEdit = (ctx.role === "owner" || ctx.role === "operator") && !ctx.disconnected;

  // ---- everything the page shows comes from the URL, so a view can be bookmarked and shared
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as Tab) : "all";
  const allHistory = sp.hist === "all";
  const sort: Sort = (SORTS as readonly string[]).includes(sp.sort ?? "") ? (sp.sort as Sort) : "spend";
  const dir: "asc" | "desc" = sp.dir === "asc" ? "asc" : "desc";
  const page = Math.max(1, Math.min(10_000, Number(sp.page) || 1));
  const view: "performance" | "preparation" = sp.view === "preparation" ? "preparation" : "performance";
  const grid = sp.layout === "grid";
  const extra = [...new Set((sp.cols ?? sp.col ?? "").split(",").filter((c): c is Col => c in COLS && !VIEWS[view].includes(c as Col)))];
  const cols: Col[] = [...VIEWS[view], ...extra];
  const q = (sp.q ?? "").trim().slice(0, 120);
  const kind = KINDS.some(([k]) => k && k === sp.kind) ? sp.kind! : "";
  const source = SOURCES.some(([k]) => k && k === sp.source) ? sp.source! : "";
  const campaign = (sp.campaign ?? "").slice(0, 40);
  const base = `/b/${brandId}/creatives`;
  const keep = (patch: Record<string, string | null>) => {
    const u = new URLSearchParams();
    const cur: Record<string, string | null> = {
      tab: tab === "all" ? null : tab, q: q || null, kind: kind || null, source: source || null, campaign: campaign || null, hist: allHistory ? "all" : null,
      sort: sort === "spend" ? null : sort, dir: dir === "desc" ? null : dir, page: page > 1 ? String(page) : null, view: view === "performance" ? null : view,
      layout: grid ? "grid" : null, cols: extra.length ? extra.join(",") : null, days: sp.days ?? null, acct: sp.acct ?? null, open: sp.open ?? null,
    };
    for (const [k, v] of Object.entries({ ...cur, ...patch })) if (v) u.set(k, v);
    const s = u.toString();
    return s ? `?${s}` : "";
  };
  const here = `${base}${keep({})}`;
  const hidden = (fields: Record<string, string>) => Object.entries(fields).filter(([, v]) => v).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />);

  const since = allHistory ? null : scope.w.since;
  const until = scope.w.until;
  const data = await brandRead(brandId, async (tx) => {
    const lib = await listLibrary(tx, brandId, { accountIds: scope.accountIds, since, until, tab, q, kind: kind || undefined, source: source || undefined, campaign: campaign || undefined, sort, dir, page, pageSize: PAGE_SIZE });
    const coverage = await libraryCoverage(tx, brandId);
    const campaigns = await tx<{ meta_id: string; name: string }[]>`select meta_id, name from meta_objects where brand_id = ${brandId} and level = 'campaign' and ad_account_meta_id = any(${scope.accountIds}) order by name limit 300`;
    const videoIds = lib.rows.map((r) => r.videoId).filter((v): v is string => !!v);
    const ready = videoIds.length
      ? await tx<{ video_id: string; n: number }[]>`select video_id, count(*)::int as n from variants where video_id = any(${videoIds}) and internal_screening = 'passed' and meta_review <> 'rejected' group by video_id`
      : [];
    const [dl] = await tx<{ active: number; paused: number }[]>`select count(*) filter (where status in ('queued','downloading'))::int as active, count(*) filter (where status = 'paused')::int as paused from media_downloads where brand_id = ${brandId}`;
    // "Next to test": the stored candidates as the noon plan reads them, read only (decision D20)
    const now = await appNow(tx);
    const next = { ...(await nextToTestView(tx, brandId, scope.accountIds, now)), source: sourceLine(await candidateSources(tx, brandId, manilaDate(now))) };
    return { lib, coverage, campaigns, ready: new Map(ready.map((r) => [r.video_id, r.n])), dl, next };
  });
  const { lib, coverage } = data;
  const cur = lib.currency;
  const tzOf = (acct: string | undefined) => ctx.accounts.find((a) => a.metaId === acct)?.timezone ?? null;

  // ---- detail panel
  const openId = sp.open && /^[0-9a-f-]{36}$/i.test(sp.open) ? sp.open : null;
  const detail = openId ? await brandRead(brandId, (tx) => libraryDetail(tx, brandId, openId, scope.accountIds, since, until)) : null;
  if (detail && "mergedInto" in detail && detail.mergedInto) redirect(`${base}${keep({ open: detail.mergedInto })}`);
  // Pancake POS (sales attribution): this creative's ads with the orders matched to them, for the selected dates; read only
  const posDetail = openId && detail && "asset" in detail && detail.asset
    ? await brandRead(brandId, async (tx) => {
      const p = await posCreatives(tx, brandId, { accountIds: scope.accountIds, from: scope.w.since, to: scope.w.until, assetId: openId }, await appNow(tx));
      return p.on ? { row: p.rows?.find((r) => r.assetId === openId) ?? null, error: p.error, rangeLabel: scope.rangeLabel } : null;
    })
    : null;
  // a post behind this creative can run again as it is (same post id, engagement kept)
  const reuse = openId && detail && "asset" in detail && detail.asset
    ? await brandRead(brandId, async (tx) => ({
      post: await postSource(tx, brandId, openId),
      offers: await tx<{ id: string; name: string }[]>`select id, name from offers where brand_id = ${brandId} and archived_at is null order by name`,
    }))
    : null;

  // previews: our stored copy first; otherwise Meta's preview link (it carries no token; it expires, so the worker caches it)
  const thumbFor = async (key: string | null, url: string | null) => (key ? await signedReadUrl(key, 900) : url && url.startsWith("https://") ? url : null);
  const thumbs = new Map(await Promise.all(lib.rows.map(async (r) => [r.id, await thumbFor(r.thumbnailKey, r.thumbnailUrl)] as const)));
  const store = openId || data.dl.active || data.dl.paused ? await storageInfo() : null;

  const busy = coverage.running || data.dl.active > 0;
  const noImportYet = coverage.rows.length === 0;
  const errors = sourcesNeedingAttention(coverage.rows);
  // what the import is reading right now: one line per account or Page still in progress
  const inProgress = coverage.running
    ? coverage.rows.filter((r) => !r.complete && !r.lastError && STEP_NOUN[r.kind]).map((r) => ({
      ...r, step: ACCOUNT_STEPS.indexOf(r.kind), pct: r.total ? Math.min(100, Math.round((r.read / Math.max(1, r.total)) * 100)) : null,
    }))
    : [];
  const adAccounts = new Set(coverage.rows.filter((r) => ACCOUNT_STEPS.includes(r.kind)).map((r) => r.key)).size;
  const historyRunning = coverage.running && !inProgress.length && coverage.rows.some((r) => r.kind === "library_history" && !r.complete);
  const accountName = (key: string) => ctx.accounts.find((a) => a.metaId === key)?.name ?? key;
  const pill = "inline-flex min-h-9 items-center whitespace-nowrap rounded-[8px] border border-rule px-2.5 text-[13px] text-ink-soft hover:border-steel hover:text-ink";

  const useInCampaign = (r: { id: string; videoId: string | null; kind?: string }, full = false) => {
    if (!canEdit) return null;
    // multi-asset ads, Page posts and ads with unknown media cannot be reused as one file: the panel says so
    if (!full && !r.videoId && r.kind !== "video" && r.kind !== "image") return null;
    const n = r.videoId ? (data.ready.get(r.videoId) ?? 0) : 0;
    if (r.videoId && n > 0)
      return (
        <form action={startDraftFromCreativeAction}>
          <input type="hidden" name="brandId" value={brandId} />
          <input type="hidden" name="videoId" value={r.videoId} />
          <SubmitButton className={full ? BTN.primary : "inline-flex min-h-9 items-center whitespace-nowrap rounded-[8px] bg-mint px-2.5 text-[13px] font-semibold text-navy hover:bg-[#c3f9ea] disabled:opacity-50"} pendingLabel="Starting…">
            Use in campaign
          </SubmitButton>
        </form>
      );
    // not possible yet: the panel says why and what to do
    return full ? null : <Link href={`${base}${keep({ open: r.id })}#use`} scroll={false} className={pill}>Use in campaign</Link>;
  };

  const downloadControl = (r: LibraryRow) => {
    if (r.kind !== "video" && r.kind !== "image") return null;
    const d = r.download;
    if (d?.status === "done") return <span className="text-[12px] text-ink-soft">Downloaded{d.quality === "rendition" ? " (Meta copy)" : ""}</span>;
    if (d && (d.status === "queued" || d.status === "downloading"))
      return <span className="text-[12px] text-ink-soft" aria-live="polite">{d.bytesTotal ? `Downloading ${Math.floor(((d.bytesDone ?? 0) * 100) / d.bytesTotal)}%` : "Queued"}</span>;
    if (r.availability === "unavailable" || !canEdit) return null;
    return (
      <form action={downloadCreativeAction}>
        {hidden({ brandId, assetId: r.id, back: here })}
        <SubmitButton className={pill} pendingLabel="Queuing…">{d?.status === "paused" ? "Resume" : d?.status === "failed" ? "Retry" : "Download"}</SubmitButton>
      </form>
    );
  };

  const delivery = (r: LibraryRow) => {
    const out: React.ReactNode[] = [];
    if (r.running) out.push(<Tag key="run" tone="ok">Running</Tag>);
    if (r.metaScheduled) out.push(<span key="ms" title={r.metaScheduledAt ? `Starts ${when(r.metaScheduledAt, tzOf(r.accounts[0]))}` : undefined}><Tag tone="neutral">Scheduled on Meta</Tag></span>);
    if (r.localScheduled) out.push(<span key="ls" title={r.localScheduledAt ? `${when(r.localScheduledAt, r.localTimezone)}. Not on Meta until Ads Pilot creates it and reads it back.` : undefined}><Tag tone="warn">Scheduled in Ads Pilot</Tag></span>);
    if (r.needsApproval) out.push(<Tag key="na" tone="warn">Needs approval</Tag>);
    if (!r.running && r.everDelivered) out.push(<span key="pr" className="text-[12px] text-ink-soft">Ran until {r.lastDeliveredOn}</span>);
    if (!r.everDelivered && !r.running && !r.inGroup && !r.metaScheduled && !r.localScheduled && !r.needsApproval) out.push(<span key="nr" className="text-[12px] text-ink-soft">Never run</span>);
    if (r.inGroup && !r.everDelivered) out.push(<span key="gr" className="text-[12px] text-ink-soft">Card in a multi-asset ad</span>);
    return <div className="flex flex-wrap items-center gap-1.5">{out}</div>;
  };

  const cell = (c: Col, r: LibraryRow) => {
    switch (c) {
      case "delivery": return delivery(r);
      case "spend": return fmtMoney(r.spendMinor, cur);
      case "purchases": return fmtNum(r.purchases);
      case "cpp": return fmtMoney(ratio.cpp(r), cur);
      case "ctr": return fmtPct(ratio.ctr(r));
      case "cpc": return fmtMoney(ratio.cpc(r), cur);
      case "roas": return fmtX(ratio.roas(r));
      case "impressions": return fmtNum(r.impressions);
      case "reach": return r.reach === null ? <span className="text-ink-soft" title="Reach cannot be added across ads or days. Open the creative to see each ad.">—</span> : fmtNum(r.reach);
      case "link_clicks": return fmtNum(r.linkClicks);
      case "ctr_all": return fmtPct(ratio.ctrAll(r));
      case "cpc_all": return fmtMoney(ratio.cpcAll(r), cur);
      case "value": return fmtMoney(r.valueMinor, cur);
      case "frequency": { const f = ratio.frequency(r); return f === null ? dash : f.toFixed(2); }
      case "leads": return fmtNum(r.leads);
      case "cpl": return fmtMoney(ratio.cpl(r), cur);
      case "plays3s": return fmtNum(r.video3s);
      case "thruplays": return fmtNum(r.thruplays);
      case "watch": return r.p25 === null ? dash : <span className="whitespace-nowrap">{[r.p25, r.p50, r.p75, r.p100].map((v) => Number(v ?? 0).toLocaleString("en-PH")).join(" / ")}</span>;
      case "file":
        return (
          <span className="text-[13px]">
            {r.availability === "available" ? (r.width && r.height ? `${r.width}×${r.height}` : "Available") : r.availability === "thumbnail_only" ? "Preview only" : "File not available"}
            {r.durationMs ? ` · ${Math.round(r.durationMs / 1000)}s` : ""}
            {r.download?.status === "done" ? <span className="block text-ink-soft">Downloaded{r.download.quality === "rendition" ? " (Meta copy)" : ""}</span> : null}
          </span>
        );
      case "plan": {
        const n = r.videoId ? (data.ready.get(r.videoId) ?? 0) : 0;
        return (
          <span className="text-[13px]">
            {r.videoId ? (n ? `${n} screened cop${n === 1 ? "y" : "ies"}` : "No screened copy yet") : r.kind === "video" || r.kind === "image" ? "Needs the original file" : "Not reusable as one file"}
            {r.localScheduledAt ? <span className="block text-ink-soft">{when(r.localScheduledAt, r.localTimezone)}</span> : null}
          </span>
        );
      }
      case "added": return r.addedAt ? <span className="text-[13px] text-ink-soft">{r.addedAt.toISOString().slice(0, 10)}</span> : dash;
    }
  };

  const sortHead = (c: Col) => {
    const k = SORT_OF[c];
    if (!k) return COLS[c];
    const on = sort === k;
    const cheapFirst = k === "cpp" || k === "cpc" || k === "cpl";
    const next = on ? (dir === "asc" ? "desc" : "asc") : cheapFirst ? "asc" : "desc";
    return (
      <Link href={`${base}${keep({ sort: k === "spend" ? null : k, dir: next === "desc" ? null : next, page: null })}`} scroll={false}
        aria-label={`${COLS[c]}: sort ${next === "asc" ? "lowest first" : "highest first"}`}
        className={`inline-flex min-h-8 items-center gap-1 ${on ? "font-semibold text-ink" : "hover:text-ink"}`}>
        {COLS[c]}
        <svg aria-hidden viewBox="0 0 12 16" className={`h-3.5 w-2.5 shrink-0 ${on ? "text-mint" : "text-ink-soft/50"}`}>
          <path d="M6 1 10.5 6h-9z" fill="currentColor" opacity={on && dir === "desc" ? 0.25 : 1} />
          <path d="M6 15 1.5 10h9z" fill="currentColor" opacity={on && dir === "asc" ? 0.25 : 1} />
        </svg>
      </Link>
    );
  };

  const thumb = (r: LibraryRow, className: string) => {
    const src = thumbs.get(r.id);
    return (
      <span className={`relative block shrink-0 overflow-hidden rounded-[8px] border border-rule bg-paper ${className}`}>
        {src ? (
          <ThumbImg src={src} fallback="Preview not available" />
        ) : (
          <span className="flex h-full items-center justify-center px-1 text-center text-[11px] leading-tight text-ink-soft">{r.kind === "unknown" ? "No media" : "No preview"}</span>
        )}
        {r.thumbnailKind === "generated" ? <span className="absolute bottom-0.5 left-0.5 rounded bg-navy/85 px-1 text-[10px]">frame</span> : null}
        {r.kind === "video" && r.durationMs ? <span className="absolute bottom-0.5 right-0.5 rounded bg-navy/85 px-1 text-[10px]">{Math.round(r.durationMs / 1000)}s</span> : null}
      </span>
    );
  };

  const first = (page - 1) * PAGE_SIZE + 1;
  const last = Math.min(lib.total, page * PAGE_SIZE);
  const optional = (Object.keys(COLS) as Col[]).filter((c) => !VIEWS[view].includes(c));
  const downloadableHere = lib.rows.filter((r) => (r.kind === "video" || r.kind === "image") && r.availability !== "unavailable" && r.download?.status !== "done" && !(r.download && ["queued", "downloading"].includes(r.download.status)));

  return (
    <>
      <AutoRefresh active={busy} />
      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.01em]">Creatives</h1>
          <p className="mt-1 text-[14px] text-ink-soft">
            {lib.uniqueCreatives.toLocaleString("en-PH")} unique creative{lib.uniqueCreatives === 1 ? "" : "s"} · results for {allHistory ? "all history" : scope.rangeLabel}
            {lib.converted ? ` · money combined in PHP (${lib.converted})` : ""}
            {lib.unconvertible.length ? ` · ${lib.unconvertible.join(", ")} left out: no rate set` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit ? (
            <form action={syncLibraryAction}>
              {hidden({ brandId, back: here })}
              <SubmitButton className={noImportYet ? BTN.primary : BTN.quiet} pendingLabel="Starting…" disabled={coverage.running}>
                {coverage.running ? "Importing…" : noImportYet ? "Import from Meta" : "Refresh from Meta"}
              </SubmitButton>
            </form>
          ) : null}
          {canEdit ? <Link href={`${base}/launch`} className={noImportYet ? BTN.quiet : BTN.primary}>Launch from folder</Link> : null}
        </div>
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />
      {ctx.disconnected ? (
        <p role="alert" className="mb-4 rounded-[10px] border border-stop/50 bg-card px-4 py-3 text-[14px]">
          Meta is disconnected. The library shows what was imported before; refreshing and new campaigns need Meta. <Link className="font-medium text-steel underline" href="/connections">Reconnect Meta</Link>
        </p>
      ) : null}

      <NextToTest rows={data.next.rows} source={data.next.source} hold={data.next.hold} notSetUp={data.next.notSetUp} />

      {/* import status: one line, details on demand */}
      <details className="mb-4 rounded-[10px] border border-rule bg-card text-[14px]" open={errors.length > 0 && !coverage.running ? undefined : undefined}>
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
          <span className={`h-2 w-2 shrink-0 rounded-full ${coverage.running ? "animate-pulse bg-mint" : errors.length ? "bg-amber" : noImportYet ? "bg-ink-soft" : "bg-ledger"}`} aria-hidden />
          <span className="min-w-0 flex-1">
            {coverage.running
              ? inProgress.length
                ? <>
                    Importing from Meta:{" "}
                    {inProgress.map((r, i) => (
                      <span key={`${r.key}:${r.kind}`} className="whitespace-nowrap">
                        {i ? "; " : ""}
                        {r.step >= 0 && adAccounts > 1 ? `${accountName(r.key)}: ` : null}
                        <span className="font-semibold tabular-nums">{progressText(r)}</span> {STEP_NOUN[r.kind]}
                        {r.step >= 0 ? <span className="text-ink-soft">, step {r.step + 1} of {ACCOUNT_STEPS.length}</span> : null}
                      </span>
                    ))}
                    . <span className="text-ink-soft">Rows appear as each page arrives.</span>
                    {inProgress[0].pct !== null ? (
                      <span className="mt-1.5 block h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-raised" role="progressbar" aria-label={`${STEP_NOUN[inProgress[0].kind]} imported`} aria-valuemin={0} aria-valuemax={inProgress[0].total ?? 0} aria-valuenow={Math.min(inProgress[0].read, inProgress[0].total ?? 0)}>
                        <span className="block h-full rounded-full bg-mint transition-[width] duration-500" style={{ width: `${inProgress[0].pct}%` }} />
                      </span>
                    ) : null}
                  </>
                : historyRunning
                  ? "Importing from Meta: every creative is listed; now reading older results, newest first."
                  : "Importing from Meta: saving previews."
              : noImportYet
                ? "Nothing imported from Meta yet. Import reads every ad, creative, image, video and Page post, including paused, archived and never-run ones. It changes nothing on Meta."
                : `Last full refresh ${coverage.lastRefresh ? ago(coverage.lastRefresh) : "not finished yet"}. Refreshes on its own every 6 hours.`}
          </span>
          {errors.length ? <span className="text-amber">{errors.length} source{errors.length === 1 ? "" : "s"} need attention</span> : null}
          {data.dl.active ? <span className="text-ink-soft">{data.dl.active} download{data.dl.active === 1 ? "" : "s"} running</span> : null}
          {coverage.rows.length ? <span className="text-[13px] text-steel">Details</span> : null}
        </summary>
        {coverage.rows.length ? (
          <div className="overflow-x-auto border-t border-rule px-4 py-3">
            <table className="w-full min-w-[520px] text-[13px]">
              <caption className="sr-only">What was imported from each ad account and Page</caption>
              <thead>
                <tr className="text-left text-ink-soft"><th scope="col" className="py-1 pr-3 font-medium">Account or Page</th><th scope="col" className="py-1 pr-3 font-medium">Source</th><th scope="col" className="py-1 pr-3 font-medium">Read</th><th scope="col" className="py-1 font-medium">Status</th></tr>
              </thead>
              <tbody>
                {coverage.rows.map((r) => (
                  <tr key={`${r.key}:${r.kind}`} className="border-t border-rule align-top">
                    <td className="py-1.5 pr-3">{accountName(r.key)}</td>
                    <td className="py-1.5 pr-3">{SOURCE_KIND_LABEL[r.kind] ?? r.kind}</td>
                    <td className="py-1.5 pr-3">{r.kind === "library_history" ? (r.historySince ? `back to ${r.historySince}${r.floor ? ` (earliest available ${r.floor})` : ""}` : "waiting") : r.total !== null ? progressText(r) : `${r.items.toLocaleString("en-PH")} in ${r.pages} page${r.pages === 1 ? "" : "s"}`}</td>
                    <td className="py-1.5">
                      <ImportSourceStatus row={r} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {store ? <p className="mt-2 text-[12px] text-ink-soft">Downloads are stored in {store.store === "s3" ? "cloud storage" : "this computer's storage"}{store.freeBytes !== null ? `, ${bytes(store.freeBytes)} free` : ""}.</p> : null}
          </div>
        ) : null}
      </details>

      <nav aria-label="Creative status" className="mb-3 flex flex-wrap gap-1 border-b border-rule">
        {TABS.map((t) => (
          <Link key={t} href={`${base}${keep({ tab: t === "all" ? null : t, page: null })}`} aria-current={tab === t ? "page" : undefined} scroll={false}
            className={`-mb-px inline-flex min-h-11 items-center gap-1.5 border-b-2 px-3 text-[14px] ${tab === t ? "border-mint font-semibold text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}>
            {TAB_LABEL[t]} <span className="text-[12px] font-normal text-ink-soft">{lib.counts[t].toLocaleString("en-PH")}</span>
          </Link>
        ))}
      </nav>

      <form method="get" role="search" className="mb-3 flex flex-wrap items-center gap-2 text-[14px]">
        {hidden({ tab: tab === "all" ? "" : tab, view: view === "performance" ? "" : view, layout: grid ? "grid" : "", cols: extra.join(","), days: sp.days ?? "", acct: sp.acct ?? "", sort: sort === "spend" ? "" : sort, dir: dir === "desc" ? "" : dir })}
        <label className="min-w-[14rem] flex-1">
          <span className="sr-only">Search by name, file name or ID</span>
          <input type="search" name="q" defaultValue={q} placeholder="Search by name, file name, or ad, creative or video ID" className="min-h-11 w-full rounded-[10px] border border-rule bg-paper px-3 text-[15px]" />
        </label>
        <label><span className="sr-only">Media type</span>
          <select name="kind" defaultValue={kind} className="min-h-11 rounded-[10px] border border-rule bg-paper px-2">{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </label>
        <label><span className="sr-only">Source</span>
          <select name="source" defaultValue={source} className="min-h-11 rounded-[10px] border border-rule bg-paper px-2">{SOURCES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </label>
        {data.campaigns.length ? (
          <label><span className="sr-only">Campaign</span>
            <select name="campaign" defaultValue={campaign} className="min-h-11 max-w-[14rem] rounded-[10px] border border-rule bg-paper px-2">
              <option value="">All campaigns</option>
              {data.campaigns.map((c) => <option key={c.meta_id} value={c.meta_id}>{c.name}</option>)}
            </select>
          </label>
        ) : null}
        <label className="inline-flex min-h-11 items-center gap-2 rounded-[10px] border border-rule px-3" title="Results from every day Meta still keeps, instead of the range in the top bar">
          <input type="checkbox" name="hist" value="all" defaultChecked={allHistory} className="h-4 w-4 accent-[var(--color-mint)]" />
          All history
        </label>
        <button className="inline-flex min-h-11 items-center rounded-[10px] border border-rule px-4 font-medium hover:border-steel">Apply</button>
        {q || kind || source || campaign || allHistory ? <Link href={`${base}${keep({ q: null, kind: null, source: null, campaign: null, hist: null, page: null })}`} className="text-steel underline">Clear</Link> : null}
      </form>

      <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
        <span className="text-ink-soft">View</span>
        {(["performance", "preparation"] as const).map((v) => (
          <Link key={v} href={`${base}${keep({ view: v === "performance" ? null : v, cols: null })}`} scroll={false} aria-current={view === v ? "true" : undefined}
            className={`inline-flex min-h-9 items-center rounded-[8px] border px-2.5 ${view === v ? "border-steel bg-steel/15 text-ink" : "border-rule text-ink-soft hover:text-ink"}`}>
            {v === "performance" ? "Performance" : "Preparation"}
          </Link>
        ))}
        <span className="ml-2 text-ink-soft">Layout</span>
        {([["table", "Table"], ["grid", "Grid"]] as const).map(([v, l]) => (
          <Link key={v} href={`${base}${keep({ layout: v === "table" ? null : v })}`} scroll={false} aria-current={(v === "grid") === grid ? "true" : undefined}
            className={`inline-flex min-h-9 items-center rounded-[8px] border px-2.5 ${(v === "grid") === grid ? "border-steel bg-steel/15 text-ink" : "border-rule text-ink-soft hover:text-ink"}`}>
            {l}
          </Link>
        ))}
        {!grid ? (
          <details className="relative">
            <summary className={`${pill} cursor-pointer list-none`}>Columns{extra.length ? ` (+${extra.length})` : ""}</summary>
            <form method="get" className="absolute left-0 z-20 mt-1 max-h-[60vh] w-64 overflow-y-auto rounded-[10px] border border-rule bg-raised p-3 shadow-lg">
              {hidden({ tab: tab === "all" ? "" : tab, view: view === "performance" ? "" : view, q, kind, source, campaign, hist: allHistory ? "all" : "", days: sp.days ?? "", acct: sp.acct ?? "" })}
              <fieldset>
                <legend className="mb-1 text-[12px] text-ink-soft">Add columns</legend>
                {optional.map((c) => (
                  <label key={c} className="flex min-h-8 items-center gap-2">
                    <input type="checkbox" name="col" value={c} defaultChecked={extra.includes(c)} className="h-4 w-4 accent-[var(--color-mint)]" /> {COLS[c]}
                  </label>
                ))}
              </fieldset>
              <button className="mt-2 inline-flex min-h-9 w-full items-center justify-center rounded-[8px] bg-mint font-semibold text-navy">Show columns</button>
            </form>
          </details>
        ) : null}
        <span className="ml-auto flex flex-wrap gap-2">
          {canEdit && downloadableHere.length ? (
            <form action={downloadManyAction}>
              {hidden({ brandId, back: here })}
              {downloadableHere.map((r) => <input key={r.id} type="hidden" name="assetIds" value={r.id} />)}
              <SubmitButton className={pill} pendingLabel="Queuing…">Download {downloadableHere.length} on this page</SubmitButton>
            </form>
          ) : null}
          {canEdit && data.dl.active ? (
            <form action={pauseDownloadsAction}>{hidden({ brandId, back: here })}<SubmitButton className={pill} pendingLabel="Pausing…">Pause downloads</SubmitButton></form>
          ) : null}
          {canEdit && data.dl.paused ? (
            <form action={resumeDownloadsAction}>{hidden({ brandId, back: here })}<SubmitButton className={pill} pendingLabel="Resuming…">Resume {data.dl.paused} paused</SubmitButton></form>
          ) : null}
        </span>
      </div>

      {lib.total === 0 ? (
        <p className="rounded-[10px] border border-dashed border-rule px-5 py-10 text-center text-[15px] text-ink-soft">
          {lib.counts.all === 0 && !q && !kind && !source && !campaign
            ? <>No creatives yet. Import your ads from Meta, <Link className="text-steel underline" href={`${base}/uploads`}>upload a video</Link> or add a <Link className="text-steel underline" href={`${base}/drive`}>Drive folder</Link>.</>
            : <>No creative matches this view. <Link className="text-steel underline" href={`${base}${keep({ tab: null, q: null, kind: null, source: null, campaign: null, page: null })}`}>Show all</Link></>}
        </p>
      ) : grid ? (
        <ul className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {lib.rows.map((r) => (
            <li key={r.id} className="min-w-0">
              <ReviewTrigger id={`lib-${r.id}`} href={`${base}${keep({ open: r.id })}`} label={`Open ${r.name}`} className="group block rounded-[10px]">
                {thumb(r, "aspect-[4/5] w-full")}
              </ReviewTrigger>
              <p className="mt-2 truncate text-[14px] font-medium" title={r.name}>{r.name}</p>
              <p className="text-[12px] text-ink-soft">{KIND_LABEL[r.kind]} · {SOURCE_LABEL[r.source]}{r.adCount ? ` · ${r.adCount} ad${r.adCount === 1 ? "" : "s"}` : ""}</p>
              <div className="mt-1">{delivery(r)}</div>
              <p className="mt-1 text-[13px]">{r.hasData ? <>{fmtMoney(r.spendMinor, cur)} · {fmtNum(r.purchases)} purchases</> : <span className="text-ink-soft">No results in this range</span>}</p>
              <div className="mt-2 flex flex-wrap gap-1.5">{useInCampaign(r)}{downloadControl(r)}</div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="overflow-x-auto rounded-[10px] border border-rule bg-card">
          <table className="w-full min-w-[820px] text-[14px]">
            <caption className="sr-only">Creatives: {TAB_LABEL[tab]}</caption>
            <thead>
              <tr className="text-left text-ink-soft">
                <th scope="col" className="sticky left-0 z-10 bg-card px-4 py-2.5 font-medium">Creative</th>
                {cols.map((c) => (
                  <th key={c} scope="col" aria-sort={SORT_OF[c] && sort === SORT_OF[c] ? (dir === "asc" ? "ascending" : "descending") : undefined}
                    title={c === "purchases" || c === "cpp" || c === "roas" || c === "value" ? PURCHASE_LABEL : undefined}
                    className={`px-3 py-2.5 font-medium ${NUMERIC.has(c) ? "text-right" : ""}`}>
                    {sortHead(c)}
                  </th>
                ))}
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {lib.rows.map((r) => (
                <tr key={r.id} className="border-t border-rule align-middle hover:bg-raised/40">
                  <th scope="row" className="sticky left-0 z-10 w-[19rem] min-w-[17rem] max-w-[22rem] bg-card px-4 py-2 text-left font-normal">
                    <ReviewTrigger id={`lib-${r.id}`} href={`${base}${keep({ open: r.id })}`} label={`Open ${r.name}`} className="flex items-center gap-3 rounded-[8px]">
                      {thumb(r, "h-14 w-11")}
                      <span className="min-w-0">
                        <span className="line-clamp-1 font-medium hover:text-steel">{r.name}</span>
                        <span className="block text-[12px] text-ink-soft">
                          {KIND_LABEL[r.kind]} · {SOURCE_LABEL[r.source]}{r.adCount ? ` · ${r.adCount} ad${r.adCount === 1 ? "" : "s"}` : ""}
                          {r.availability === "thumbnail_only" ? " · preview only" : r.availability === "unavailable" ? " · file not available" : ""}
                        </span>
                      </span>
                    </ReviewTrigger>
                  </th>
                  {cols.map((c) => <td key={c} className={`px-3 py-2 ${NUMERIC.has(c) ? "whitespace-nowrap text-right tabular-nums" : ""}`}>{cell(c, r)}</td>)}
                  <td className="px-4 py-2">
                    <div className="flex items-center justify-end gap-1.5">
                      <Link href={`${base}${keep({ open: r.id })}`} scroll={false} className="inline-flex min-h-9 items-center rounded-[8px] px-2 text-[13px] text-steel hover:underline">View</Link>
                      {useInCampaign(r)}
                      {downloadControl(r)}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {lib.total > 0 ? (
        <nav aria-label="Pages" className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[13px] text-ink-soft">
          <span>{first.toLocaleString("en-PH")}–{last.toLocaleString("en-PH")} of {lib.total.toLocaleString("en-PH")}. Purchases are Meta&rsquo;s purchase result with each account&rsquo;s attribution setting; ratios are totals divided by totals.</span>
          <span className="flex gap-2">
            {page > 1 ? <Link className={pill} href={`${base}${keep({ page: page - 1 > 1 ? String(page - 1) : null })}`}>Previous</Link> : null}
            {last < lib.total ? <Link className={pill} href={`${base}${keep({ page: String(page + 1) })}`}>Next</Link> : null}
          </span>
        </nav>
      ) : null}

      {detail && "asset" in detail && detail.asset ? (
        <DetailPanel
          brandId={brandId}
          base={base}
          closeHref={`${base}${keep({ open: null })}`}
          here={here}
          detail={detail as Detail}
          canEdit={canEdit}
          useButton={useInCampaign({ id: String(detail.asset.id), videoId: (detail.asset.video_id as string | null) ?? null }, true)}
          readyCopy={detail.asset.video_id ? (data.ready.get(detail.asset.video_id as string) ?? (await brandRead(brandId, (tx) => tx<{ n: number }[]>`select count(*)::int as n from variants where video_id = ${detail.asset.video_id as string} and internal_screening = 'passed' and meta_review <> 'rejected'`))[0].n) : 0}
          freeBytes={store?.freeBytes ?? null}
          rangeLabel={allHistory ? "all history" : scope.rangeLabel}
          reuse={reuse?.post ? { postId: reuse.post.postId, dark: reuse.post.dark, hidden: reuse.post.hidden, ctaLink: reuse.post.ctaLink, ads: reuse.post.ads, offers: reuse.offers } : null}
          pos={posDetail}
        />
      ) : null}
      <FocusReturn open={!!detail} />
    </>
  );
}

type Detail = NonNullable<Awaited<ReturnType<typeof libraryDetail>>> & { asset: Record<string, unknown> };

async function DetailPanel(props: { brandId: string; base: string; closeHref: string; here: string; detail: Detail; canEdit: boolean; useButton: React.ReactNode; readyCopy: number; freeBytes: number | null; rangeLabel: string;
  reuse: { postId: string; dark: boolean; hidden: boolean; ctaLink: string | null; ads: number; offers: Array<{ id: string; name: string }> } | null;
  pos: { row: PosCreativeRow | null; error: string | null; rangeLabel: string } | null }) {
  const { detail: d } = props;
  const a = d.asset;
  const name = String(a.name);
  const cache = d.downloads?.find((x) => x.target === "cache");
  const archive = d.downloads?.find((x) => x.target === "drive_archive");
  const isVideoFile = (m: string | null) => String(m ?? "").startsWith("video/");
  const videoSrc = a.storage_key && a.video_status === "ready" ? await signedReadUrl(String(a.storage_key), 900)
    : cache?.status === "done" && cache.storage_key && isVideoFile(cache.mime) ? await signedReadUrl(cache.storage_key, 900) : null;
  const imageSrc = !videoSrc && cache?.status === "done" && cache.storage_key && String(cache.mime ?? "").startsWith("image/") ? await signedReadUrl(cache.storage_key, 900) : null;
  const poster = a.thumbnail_key ? await signedReadUrl(String(a.thumbnail_key), 900) : typeof a.thumbnail_url === "string" && a.thumbnail_url.startsWith("https://") ? a.thumbnail_url : null;
  const kind = String(a.kind);
  const downloadable = (kind === "video" || kind === "image") && a.availability !== "unavailable";
  const money = (v: unknown, cur: string | null) => (v === null || v === undefined || !cur ? "—" : formatMoney(BigInt(String(v).split(".")[0]), cur));
  const hidden = (fields: Record<string, string>) => Object.entries(fields).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />);

  return (
    <SidePanel titleId="lib-title" closeHref={props.closeHref}>
      <div className="flex items-start gap-3 px-5 pb-3 pt-5 md:px-6">
        <div className="min-w-0 flex-1">
          <h2 id="lib-title" tabIndex={-1} className="break-words text-[20px] font-semibold leading-snug outline-none">{name}</h2>
          <p className="mt-1 text-[13px] text-ink-soft">
            {KIND_LABEL[kind] ?? kind} · {SOURCE_LABEL[String(a.source)] ?? String(a.source)}
            {a.width && a.height ? ` · ${a.width}×${a.height}` : ""}{a.duration_ms ? ` · ${Math.round(Number(a.duration_ms) / 1000)}s` : ""}
            {a.meta_created_at ? ` · added ${ago(a.meta_created_at as Date)}` : ""}
          </p>
        </div>
        <Link href={props.closeHref} scroll={false} aria-label="Close" className="-mr-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-ink-soft hover:bg-raised hover:text-ink">
          <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </Link>
      </div>
      <div className="flex-1 space-y-5 overflow-y-auto px-5 pb-5 text-[14px] md:px-6">
        {videoSrc ? (
          <video src={videoSrc} poster={poster ?? undefined} controls preload="none" playsInline className="mx-auto max-h-[46vh] rounded-[10px] bg-paper" aria-label={`Video ${name}`} />
        ) : imageSrc || poster ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={imageSrc ?? poster!} alt={`Preview of ${name}`} className="mx-auto max-h-[46vh] rounded-[10px] bg-paper object-contain" />
        ) : (
          <p className="rounded-[10px] border border-dashed border-rule px-4 py-6 text-center text-ink-soft">No preview available.</p>
        )}
        {a.thumbnail_kind === "generated" ? <p className="-mt-3 text-[12px] text-ink-soft">The preview is a frame taken from the downloaded file, not a cover chosen on Meta.</p> : null}
        {a.availability !== "available" && a.availability_detail ? <p className="rounded-[10px] border border-amber/40 bg-amber-soft px-3 py-2">{String(a.availability_detail)}</p> : null}

        {d.creatives?.length ? (
          <section>
            <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">Copy used on Meta</h3>
            <ul className="space-y-2">
              {d.creatives.slice(0, 4).map((c) => (
                <li key={c.creative_meta_id} className="rounded-[10px] border border-rule px-3 py-2.5">
                  {c.primary_text ? <p className="line-clamp-4 whitespace-pre-line">{c.primary_text}</p> : null}
                  {c.headline ? <p className="mt-1 font-medium">{c.headline}</p> : null}
                  <p className="mt-1 text-[12px] text-ink-soft">
                    {c.cta_type ? c.cta_type.replace(/_/g, " ").toLowerCase() : "no button"}{c.link_url ? ` · ${c.link_url.replace(/^https?:\/\//, "").slice(0, 48)}` : ""}
                    {c.is_multi_asset ? ` · ${c.child_keys.length} cards` : ""} · creative {c.creative_meta_id}
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section>
          <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">Ads using it ({props.rangeLabel})</h3>
          {d.ads?.length ? (
            <ul className="divide-y divide-rule rounded-[10px] border border-rule">
              {d.ads.map((x) => {
                const p = (x.perf ?? {}) as Record<string, unknown>;
                const cur = (x.currency as string | null) ?? null;
                const tz = (x.timezone_name as string | null) ?? null;
                const st = String(x.effective_status ?? (x.insights_only ? "deleted" : "unknown"));
                return (
                  <li key={String(x.ad_meta_id)} className="px-3 py-2.5">
                    <p className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{String(x.ad_name ?? `Ad ${x.ad_meta_id}`)}</span>
                      <Tag tone={st === "ACTIVE" ? "ok" : st === "DISAPPROVED" ? "stop" : "neutral"}>{st.toLowerCase().replace(/_/g, " ")}</Tag>
                    </p>
                    <p className="mt-0.5 text-[12px] text-ink-soft">
                      {x.campaign_name ? `${x.campaign_name} › ` : ""}{String(x.adset_name ?? "")}
                      {x.start_time ? ` · starts ${when(x.start_time as Date, tz)}` : ""}{x.end_time ? ` · ends ${when(x.end_time as Date, tz)}` : ""}
                    </p>
                    <p className="mt-1">
                      {p.days ? <>{money(p.spend, cur)} · {Number(p.purchases ?? 0).toLocaleString("en-PH")} purchases · {Number(p.impressions ?? 0).toLocaleString("en-PH")} impressions <span className="text-ink-soft">({String(p.first)} to {String(p.last)})</span></> : <span className="text-ink-soft">No results in this range</span>}
                    </p>
                    <a href={adsManagerUrl(String(x.ad_account_meta_id), (x.campaign_meta_id as string | null) ?? null)} target="_blank" rel="noreferrer" className="mt-1 inline-block text-[12px] text-steel underline">Open in Ads Manager</a>
                  </li>
                );
              })}
            </ul>
          ) : <p className="text-ink-soft">Not used in any ad in the selected accounts.</p>}
        </section>

        {props.pos ? <PosCreativeDetail row={props.pos.row} name={name} error={props.pos.error} rangeLabel={props.pos.rangeLabel} /> : null}

        {d.trend?.length ? (
          <section>
            <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">Weekly spend</h3>
            <WeeklyBars rows={d.trend} />
          </section>
        ) : null}

        {d.schedule?.length ? (
          <section>
            <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">Ads Pilot schedule</h3>
            <ul className="space-y-1">
              {d.schedule.map((s) => (
                <li key={s.id}>
                  <Tag tone={s.status === "meta_scheduled" || s.status === "eligible" ? "ok" : s.status === "failed" || s.status === "missed" ? "stop" : "warn"}>{s.status.replace(/_/g, " ")}</Tag>{" "}
                  {s.slot_start ? when(s.slot_start, s.timezone) : "no time yet"}
                  {s.status === "queued" || s.status === "awaiting_capacity" ? <span className="text-ink-soft"> · not on Meta yet</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {d.history?.length ? (
          <section>
            <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">Status changes seen</h3>
            <ul className="space-y-1 text-[13px]">
              {d.history.map((h, i) => <li key={i}>{when(h.at, null)} · {h.target.replace("ad:", "ad ")}: {String(h.from ?? "new").toLowerCase().replace(/_/g, " ")} → {String(h.to).toLowerCase().replace(/_/g, " ")}</li>)}
            </ul>
          </section>
        ) : null}

        {downloadable ? (
          <section>
            <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">File</h3>
            {cache ? (
              <p>
                {cache.status === "done" ? `Downloaded: ${cache.quality === "original" ? "the original file" : "Meta's copy (a rendition, not the original upload)"}`
                  : cache.status === "paused" ? "Download paused. The part already downloaded is kept."
                  : cache.status === "failed" || cache.status === "unavailable" ? (cache.error ?? "Download failed")
                  : `Downloading${cache.bytes_total ? ` ${Math.floor((Number(cache.bytes_done ?? 0) * 100) / Number(cache.bytes_total))}%` : "…"}`}
                {cache.status === "done" ? <span className="block text-[12px] text-ink-soft">{[cache.mime, cache.width && cache.height ? `${cache.width}×${cache.height}` : null, cache.duration_ms ? `${(cache.duration_ms / 1000).toFixed(1)}s` : null, cache.bytes_total ? bytes(Number(cache.bytes_total)) : null, cache.sha256 ? `SHA-256 ${cache.sha256.slice(0, 12)}…` : null].filter(Boolean).join(" · ")}</span> : null}
              </p>
            ) : <p className="text-ink-soft">Not downloaded. Only the details and preview are kept until you download it.</p>}
            {archive ? <p className="mt-1">{archive.status === "done" ? "Copied to the Drive archive folder. Archived files never become drafts." : `Drive archive: ${archive.status}${archive.error ? `, ${archive.error}` : ""}`}</p> : null}
            {props.canEdit ? (
              <div className="mt-2 flex flex-wrap gap-2">
                {cache?.status !== "done" && !(cache && ["queued", "downloading"].includes(cache.status)) ? (
                  <form action={downloadCreativeAction}>{hidden({ brandId: props.brandId, assetId: String(a.id), back: props.here })}<SubmitButton className={BTN.quiet} pendingLabel="Queuing…">{cache?.status === "paused" ? "Resume download" : "Download"}</SubmitButton></form>
                ) : null}
                {cache && ["queued", "downloading"].includes(cache.status) ? (
                  <form action={pauseDownloadsAction}>{hidden({ brandId: props.brandId, downloadId: cache.id, back: props.here })}<SubmitButton className={BTN.quiet} pendingLabel="Pausing…">Pause</SubmitButton></form>
                ) : null}
                {!archive || archive.status === "failed" ? (
                  <form action={downloadCreativeAction}>{hidden({ brandId: props.brandId, assetId: String(a.id), target: "drive_archive", back: props.here })}<SubmitButton className={BTN.quiet} pendingLabel="Queuing…">Copy to Drive archive</SubmitButton></form>
                ) : null}
              </div>
            ) : null}
            {props.freeBytes !== null ? <p className="mt-1 text-[12px] text-ink-soft">{bytes(props.freeBytes)} free for downloads.</p> : null}
          </section>
        ) : null}

        {props.reuse ? (
          <section id="reuse" className="scroll-mt-4" aria-labelledby="reuse-h">
            <h3 id="reuse-h" className="mb-1.5 text-[13px] font-semibold text-ink-soft">Run this post again</h3>
            <p>
              {props.reuse.dark ? "A dark post (made inside an ad)" : props.reuse.hidden ? "A post hidden from the Page" : "A Page post"} · {props.reuse.postId}{props.reuse.ads ? ` · in ${props.reuse.ads} earlier ad${props.reuse.ads === 1 ? "" : "s"}` : ""}.
              {" "}New ads point at the same post, so its likes and comments stay with it. Nothing is sent until you approve.
            </p>
            {props.canEdit && props.reuse.offers.length ? (
              <form action={createReuseAction} className="mt-2 grid gap-2">
                {hidden({ brandId: props.brandId, assetId: String(a.id), back: props.here })}
                <label className="block"><span className="text-[13px] font-medium">For the offer</span>
                  <select name="offerId" className="mt-1 block min-h-11 w-full rounded-[10px] border border-rule bg-paper px-3 text-[14px]">{props.reuse.offers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
                </label>
                <div className="flex flex-wrap gap-2">
                  <SubmitButton name="purpose" value="reuse_post" className={BTN.quiet} pendingLabel="Opening…">Use existing post</SubmitButton>
                  <SubmitButton name="purpose" value="audience_test" className={BTN.quiet} pendingLabel="Opening…">Test new audience</SubmitButton>
                </div>
                <p className="text-[12px] text-ink-soft">Either one goes into a new campaign or a campaign you pick, after its settings and a check with Meta. A different link, text or button needs a new variation from the original file.</p>
              </form>
            ) : !props.reuse.offers.length ? <p className="mt-1 text-[13px] text-ink-soft">Add an offer first; ads always run for an offer.</p> : null}
          </section>
        ) : null}

        <section id="use" className="scroll-mt-4">
          <h3 className="mb-1.5 text-[13px] font-semibold text-ink-soft">Use in a new campaign</h3>
          {a.video_id ? (
            props.readyCopy ? <p>Starts a campaign draft with this video and its {props.readyCopy} screened cop{props.readyCopy === 1 ? "y" : "ies"}. Nothing goes to Meta until you approve it.</p>
              : <p>The original is here but has no screened copy yet. Copy is drafted after processing; flagged copy is under <Link className="text-steel underline" href={`${props.base}/uploads`}>Uploads and copy</Link>.</p>
          ) : kind === "group" ? (
            <p>A multi-asset ad cannot be reused as one file. Put the card files you want in a Drive folder and launch them from there.</p>
          ) : kind === "post" ? (
            <p>{props.reuse ? "To build new ads with different copy or a different link, put the original file in your Drive folder and use Launch from folder." : "To build new ads from this content, put the original file in your Drive folder."}</p>
          ) : (
            <p>
              New campaigns are built from original files, so Ads Pilot needs this one from your Drive folder.
              {cache?.status === "done" && cache.quality === "rendition" ? " The downloaded copy is Meta's rendition and is not used for new ads." : ""} When the original&rsquo;s bytes match, it joins this row and keeps its history.
            </p>
          )}
        </section>
      </div>
      {props.useButton ? <div className="border-t border-rule px-5 py-4 md:px-6">{props.useButton}</div> : null}
    </SidePanel>
  );
}

function WeeklyBars({ rows }: { rows: Array<{ week: string; currency: string; spend: string }> }) {
  const byCur = new Map<string, Array<{ week: string; spend: number }>>();
  for (const r of rows) byCur.set(r.currency, [...(byCur.get(r.currency) ?? []), { week: r.week, spend: Number(r.spend) }]);
  return (
    <div className="space-y-3">
      {[...byCur.entries()].map(([cur, list]) => {
        const shown = list.slice(-26);
        const max = Math.max(...shown.map((x) => x.spend), 1);
        return (
          <figure key={cur}>
            <div className="flex h-16 items-end gap-[3px]" role="img" aria-label={`Weekly spend in ${cur} over ${shown.length} weeks, highest ${formatMoney(BigInt(Math.round(max)), cur)}`}>
              {shown.map((x) => <span key={x.week} title={`Week of ${x.week}: ${formatMoney(BigInt(Math.round(x.spend)), cur)}`} className="min-w-[4px] flex-1 rounded-t-[2px] bg-steel" style={{ height: `${Math.max(4, (x.spend / max) * 100)}%` }} />)}
            </div>
            <figcaption className="mt-1 flex justify-between text-[12px] text-ink-soft"><span>{shown[0]?.week}</span><span>{cur}</span><span>{shown[shown.length - 1]?.week}</span></figcaption>
          </figure>
        );
      })}
    </div>
  );
}
