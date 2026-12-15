import Link from "next/link";
import { refreshState } from "@/domain/refresh";
import { historyFrom } from "@/domain/sync";
import { HistoryNote } from "@/ui/history-note";
import { RefreshControl } from "@/ui/refresh-control";
import type { Preset } from "@/domain/measurement";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { FlashMessages, Tag } from "@/ui/components";
import { ListLink } from "@/ui/dialog";
import { SortHeader } from "@/ui/sort-header";
import { FIRST_DIR, loadCampaigns, resultOf, SORT_KEYS, sortCampaigns, statusOf, type CampaignRow, type SortDir, type SortKey, type StatusKey } from "@/ui/campaign-data";
import { readScope } from "@/ui/scope";
import { money, num, pct, when } from "@/ui/format";
import { appNow } from "@/lib/clock";
import type { Db } from "@/lib/db";
import { sourceLine } from "@/cycle/numbers";
import { campaignLines, SEE_EVIDENCE, type CampaignLine, type Viewer } from "@/ui/campaign-decisions";
import { FILTERS, POS_GROUP, REVIEW_UNMATCHED, posCampaigns, posUnmatched, resultHeader, resultLabel } from "@/ui/pos-data";
import { PosCampaignCells } from "@/ui/pos-blocks";
import { UnmatchedDrawer } from "@/ui/unmatched-drawer";
import type { PosFigures, UnmatchedFilter } from "@/attribution/report";

const EXTRA = {
  budget: "Daily budget",
  impressions: "Impressions",
  ctr: "CTR",
  cpm: "CPM",
  roas: "ROAS",
} as const;
type Extra = keyof typeof EXTRA;

const LAUNCH_STATUS: Record<string, string> = {
  draft: "planned", needs_input: "needs your input", checking: "running checks", ready: "checks passed", creating: "building in Meta, paused", created_paused: "built paused, waiting for activation",
  activating: "turning on", failed: "failed", blocked: "blocked",
};

type SP = { msg?: string; error?: string; q?: string; status?: string; col?: string | string[]; days?: string; acct?: string; sort?: string; dir?: string; unmatched?: string; uf?: string };

export default async function Campaigns({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<SP> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const scope = await readScope(brandId, ctx.accounts, sp);
  const preset = (ctx.brand.outcome_preset ?? "ecommerce") as Preset;
  const q = (sp.q ?? "").trim().slice(0, 100);
  const status = (["active", "paused", "issues"] as const).find((s) => s === sp.status) ?? null;
  const cols = new Set((Array.isArray(sp.col) ? sp.col : sp.col ? sp.col.split(",") : []).filter((c): c is Extra => c in EXTRA));
  // Pancake POS columns and the Review unmatched drawer (sales attribution), for the same accounts and dates
  const posScope = { accountIds: scope.accountIds, from: scope.w.since, to: scope.w.until };
  const uf: UnmatchedFilter = FILTERS.find((f) => f === sp.uf) ?? "all";

  const { rows, launches, refresh, from, lines, source, pos, unmatched } = await brandRead(brandId, async (tx) => ({
    ...(await posReads(tx, brandId, posScope, sp.unmatched === "1" ? uf : null)),
    from: await historyFrom(tx, brandId, scope.accountIds),
    // each campaign's last increase and its stored result (read only), and where the figures come from
    ...(await increaseLines(tx, brandId, scope.accountIds, { role: ctx.role, userId: user.id })),
    rows: await loadCampaigns(tx, brandId, scope.accountIds, scope.w.since, scope.w.until),
    refresh: await refreshState(tx, scope.accountIds),
    launches: await tx<{ id: string; status: string; missing_input: string | null; daily_budget_minor: bigint | null; currency: string | null; created_at: Date; name: string | null; proposal_id: string | null; proposal_status: string | null }[]>`
      select l.id, l.status, l.missing_input, l.daily_budget_minor, l.currency, l.created_at, coalesce(e.name, l.plan->>'campaign_name') as name, l.proposal_id, p.status as proposal_status
      from launches l left join experiments e on e.id = l.experiment_id left join proposals p on p.id = l.proposal_id
      where l.brand_id = ${brandId} and l.status not in ('active') and l.created_at > now() - interval '30 days'
        and (l.ad_account_meta_id is null or l.ad_account_meta_id = any(${scope.accountIds}))
      order by l.created_at desc limit 5`,
  }));
  const counts: Record<StatusKey | "all", number> = { all: rows.length, active: 0, paused: 0, issues: 0 };
  for (const r of rows) counts[statusOf(r).key]++;
  // no sort chosen: spend, highest first (the order campaigns load in)
  const sortKey: SortKey = SORT_KEYS.find((k) => k === sp.sort) ?? "spend";
  const sortDir: SortDir = sp.dir === "asc" || sp.dir === "desc" ? sp.dir : FIRST_DIR[sortKey];
  const sorted = sp.sort ? sortCampaigns(rows, sortKey, sortDir, preset) : rows;
  const shown = sorted.filter((r) => (!status || statusOf(r).key === status) && (!q || r.name.toLowerCase().includes(q.toLowerCase())));

  const base = `/b/${brandId}/campaigns`;
  const keep = (patch: Record<string, string | null>) => {
    const u = new URLSearchParams();
    const cur: Record<string, string | null> = { q: q || null, status, col: cols.size ? [...cols].join(",") : null, days: sp.days ?? null, acct: sp.acct ?? null, sort: sp.sort ? sortKey : null, dir: sp.sort ? sortDir : null, unmatched: null, uf: null, ...patch };
    for (const [k, v] of Object.entries(cur)) if (v) u.set(k, v);
    const s = u.toString();
    return s ? `?${s}` : "";
  };
  const listQs = keep({});

  return (
    <>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.01em]">Campaigns</h1>
          <p className="mt-1 text-[14px] text-ink-soft">
            {scope.rangeLabel} · {scope.tz ?? "UTC"} · stored data, Meta-attributed. Imported campaigns stay monitor-only until an owner opts them in.
          </p>
          <p className="mt-1 text-[13px] text-ink-soft">{source}</p>
          {pos.on ? (
            <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
              <span>{POS_GROUP}: orders from Pancake POS matched to each campaign&rsquo;s ads, beside Meta&rsquo;s own purchases.{pos.error ? ` ${pos.error}.` : ""}</span>
              <Link href={`${base}${keep({ unmatched: "1" })}`} scroll={false} className="inline-flex min-h-11 items-center text-[14px] text-steel underline-offset-2 hover:underline">{REVIEW_UNMATCHED}</Link>
            </p>
          ) : null}
          <HistoryNote from={from} since={scope.w.since} />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <RefreshControl brandId={brandId} accountIds={scope.accountIds} returnTo={`${base}${listQs}`} state={refresh} canRefresh={ctx.role !== "viewer"} tz={scope.tz} />
          <a href={`${base}/export${listQs}`} className="inline-flex min-h-11 items-center rounded-[10px] border border-rule px-4 text-[14px] font-medium hover:border-steel" download>
            Export CSV
          </a>
        </div>
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />

      {launches.length ? (
        <section aria-labelledby="launches" className="mb-5 rounded-[10px] border border-rule bg-card px-5 py-3">
          <h2 id="launches" className="text-[14px] font-semibold">Launches in progress</h2>
          <ul className="mt-1 divide-y divide-rule text-[14px]">
            {launches.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
                <span className="min-w-0">
                  <span className="font-medium">{l.name ?? "New launch"}</span>
                  <span className="text-ink-soft"> · {money(l.daily_budget_minor, l.currency)} a day · {when(l.created_at)}</span>
                  {l.missing_input ? <span className="block text-stop">Needs: {l.missing_input}</span> : null}
                </span>
                <span className="flex items-center gap-3">
                  <Tag tone={["failed", "blocked", "needs_input"].includes(l.status) ? "stop" : "warn"}>{LAUNCH_STATUS[l.status] ?? l.status}</Tag>
                  {l.proposal_id && l.proposal_status === "pending" ? <Link className="text-steel underline-offset-2 hover:underline" href={`/b/${brandId}/review?review=p:${l.proposal_id}`}>Review activation</Link> : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <form method="get" role="search" className="flex min-w-[16rem] flex-1 items-center gap-2">
          <label className="min-w-0 flex-1">
            <span className="sr-only">Search campaigns</span>
            <input type="search" name="q" defaultValue={q} placeholder="Search campaigns" className="min-h-11 w-full rounded-[10px] border border-rule bg-paper px-3 text-[15px]" />
          </label>
          {status ? <input type="hidden" name="status" value={status} /> : null}
          {cols.size ? <input type="hidden" name="col" value={[...cols].join(",")} /> : null}
          {sp.days ? <input type="hidden" name="days" value={sp.days} /> : null}
          {sp.acct ? <input type="hidden" name="acct" value={sp.acct} /> : null}
          {sp.sort ? <><input type="hidden" name="sort" value={sortKey} /><input type="hidden" name="dir" value={sortDir} /></> : null}
          <button className="inline-flex min-h-11 items-center rounded-[10px] border border-rule px-4 text-[14px] font-medium hover:border-steel">Search</button>
        </form>
        <nav aria-label="Status filter" className="flex flex-wrap gap-1">
          {([[null, "All"], ["active", "Active"], ["paused", "Paused"], ["issues", "Issues"]] as const).map(([k, label]) => (
            <Link key={label} href={`${base}${keep({ status: k })}`} aria-current={status === k ? "true" : undefined} className={`inline-flex min-h-11 items-center rounded-[10px] border px-3 text-[14px] ${status === k ? "border-steel bg-steel/15" : "border-rule text-ink-soft hover:text-ink"}`}>
              {label} <span className="ml-1.5 text-ink-soft">{counts[k ?? "all"]}</span>
            </Link>
          ))}
        </nav>
        <details className="relative">
          <summary className="inline-flex min-h-11 cursor-pointer list-none items-center rounded-[10px] border border-rule px-3 text-[14px] hover:border-steel">Columns{cols.size ? ` +${cols.size}` : ""}</summary>
          <form method="get" className="absolute right-0 z-30 mt-1 w-60 rounded-[10px] border border-rule bg-card p-3 shadow-[0_12px_32px_rgba(0,0,0,0.45)]">
            {q ? <input type="hidden" name="q" value={q} /> : null}
            {status ? <input type="hidden" name="status" value={status} /> : null}
            {sp.days ? <input type="hidden" name="days" value={sp.days} /> : null}
            {sp.acct ? <input type="hidden" name="acct" value={sp.acct} /> : null}
            {sp.sort ? <><input type="hidden" name="sort" value={sortKey} /><input type="hidden" name="dir" value={sortDir} /></> : null}
            <fieldset>
              <legend className="mb-1 text-[13px] text-ink-soft">More metrics</legend>
              {(Object.keys(EXTRA) as Extra[]).map((k) => (
                <label key={k} className="flex min-h-10 items-center gap-2 text-[14px]">
                  <input type="checkbox" name="col" value={k} defaultChecked={cols.has(k)} className="h-4 w-4 accent-[#719EBB]" /> {EXTRA[k]}
                </label>
              ))}
            </fieldset>
            <button className="mt-2 inline-flex min-h-10 w-full items-center justify-center rounded-[10px] bg-mint text-[14px] font-semibold text-navy">Apply</button>
          </form>
        </details>
      </div>

      {rows.length === 0 ? (
        <p className="rounded-[10px] border border-dashed border-rule px-5 py-8 text-center text-[15px] text-ink-soft">
          {ctx.accounts.length === 0 ? <>This brand has no account yet. <Link className="text-steel underline" href={`/connections#brand-${brandId}`}>Add one on Connections</Link>.</> : <>No campaigns synced for the accounts in scope. They appear after the first structure sync, or after you <Link className="text-steel underline" href={`${base}/new`}>create one</Link>.</>}
        </p>
      ) : shown.length === 0 ? (
        <p className="rounded-[10px] border border-dashed border-rule px-5 py-8 text-center text-[15px] text-ink-soft">No campaign matches these filters. <Link className="text-steel underline" href={`${base}${keep({ q: null, status: null })}`}>Clear filters</Link></p>
      ) : (
        <div className="rounded-[10px] border border-rule bg-card">
          <div className={`hidden gap-x-4 border-b border-rule px-5 py-2.5 text-[14px] text-ink-soft md:grid ${pos.on ? "[&>*]:[grid-row:2]" : ""}`} style={{ gridTemplateColumns: gridCols(cols, pos.on) }}>
            {pos.on ? <span className="border-b border-rule pb-1 text-center text-[13px] font-medium text-ink" style={{ gridRow: 1, gridColumn: `${6 + cols.size} / span 4` }}>{POS_GROUP}</span> : null}
            <span>Campaign</span>
            <SortHeader label="Status" k="status" active={sortKey} dir={sortDir} href={(k, d) => `${base}${keep({ sort: k, dir: d })}`} />
            <SortHeader label="Spend" k="spend" active={sortKey} dir={sortDir} href={(k, d) => `${base}${keep({ sort: k, dir: d })}`} right />
            <SortHeader label={resultHeader(shown, preset, pos.on)} k="results" active={sortKey} dir={sortDir} href={(k, d) => `${base}${keep({ sort: k, dir: d })}`} right />
            <SortHeader label="Cost per result" k="cpr" active={sortKey} dir={sortDir} href={(k, d) => `${base}${keep({ sort: k, dir: d })}`} right />
            {[...cols].map((c) => <span key={c} className="text-right">{EXTRA[c]}</span>)}
            {pos.on ? ["Placed", "Kept", "Collected CPP", "Collected ROAS"].map((h) => <span key={h} className="text-right">{h}</span>) : null}
            <span className="text-right">Review</span>
          </div>
          <ul>
            {shown.map((c) => (
              <Row key={c.meta_id} c={c} preset={preset} cols={cols} href={`${base}/${encodeURIComponent(c.meta_id)}${listQs}`} reviewHref={`${base}/${encodeURIComponent(c.meta_id)}${listQs}#review`}
                line={lines.get(c.meta_id) ?? null} listQs={listQs} pos={pos.on ? { figures: pos.columns?.get(c.meta_id) ?? null, error: pos.error } : null} />
            ))}
          </ul>
        </div>
      )}
      <p className="mt-3 text-[13px] text-ink-soft">Results follow each campaign&rsquo;s own objective. Campaigns with different goals are never added together.</p>
      {unmatched ? (
        <UnmatchedDrawer data={unmatched} window={{ from: posScope.from, to: posScope.to }} filter={uf} closeHref={`${base}${listQs}`} brandId={brandId} canCorrect={ctx.role === "owner"}
          filterHref={(f) => `${base}${keep({ unmatched: "1", uf: f === "all" ? null : f })}`} returnTo={`${base}${keep({ unmatched: "1", uf: uf === "all" ? null : uf })}`} />
      ) : null}
    </>
  );
}

/** The POS columns of the list and, when asked for, the Review unmatched drawer: nothing at all while the brand's switch is off. */
async function posReads(tx: Db, brandId: string, scope: { accountIds: string[]; from: string; to: string }, uf: UnmatchedFilter | null) {
  const now = await appNow(tx);
  const pos = await posCampaigns(tx, brandId, scope, now);
  return { pos, unmatched: pos.on && uf ? await posUnmatched(tx, brandId, scope, uf, now) : null };
}

async function increaseLines(tx: Db, brandId: string, accountIds: string[], viewer: Viewer) {
  const now = await appNow(tx);
  return { lines: await campaignLines(tx, brandId, accountIds, now, { viewer }), source: await sourceLine(tx, brandId, accountIds, now) };
}

function gridCols(cols: Set<string>, pos = false) {
  return `minmax(0,2.4fr) minmax(7rem,0.9fr) repeat(${3 + cols.size + (pos ? 4 : 0)}, minmax(6.5rem,1fr)) 6.5rem`;
}

function Row({ c, preset, cols, href, reviewHref, line, listQs, pos }: { c: CampaignRow; preset: Preset; cols: Set<Extra>; href: string; reviewHref: string; line: CampaignLine | null; listQs: string; pos: { figures: PosFigures | null; error: string | null } | null }) {
  const st = statusOf(c);
  const r = resultOf(c, preset);
  const cpr = r.count !== null && r.count > 0n && c.spend ? c.spend / r.count : null;
  const budget = c.is_budget_owner ? (c.daily_budget_minor ?? c.lifetime_budget_minor) : c.adset_daily_budget_minor;
  const extra: Record<Extra, string> = {
    budget: budget === null ? "—" : `${money(budget, c.currency)}${c.is_budget_owner && c.daily_budget_minor === null && c.lifetime_budget_minor !== null ? " lifetime" : ""}`,
    impressions: c.days ? num(c.impressions ?? 0n) : "—",
    ctr: c.days && c.impressions ? pct(Number(c.clicks ?? 0n) / Number(c.impressions)) : "—",
    cpm: c.days && c.impressions ? money(Math.round((Number(c.spend ?? 0n) * 1000) / Number(c.impressions)), c.currency) : "—",
    roas: c.objective === "OUTCOME_SALES" && c.days && c.spend ? (c.revenue === null ? "No revenue" : `${(Number(c.revenue) / Number(c.spend)).toFixed(2)}×`) : "—",
  };
  return (
    <li className="grid grid-cols-1 gap-x-4 gap-y-1 border-t border-rule px-5 py-3 first:border-t-0 md:items-center md:[grid-template-columns:var(--cols)]" style={{ ["--cols" as string]: gridCols(cols, pos !== null) }}>
      <div className="min-w-0">
        <ListLink href={href} className="line-clamp-2 text-[15px] font-medium hover:text-steel hover:underline">{c.name}</ListLink>
        <p className="mt-0.5 text-[12px] text-ink-soft">{c.management === "managed" ? "Managed" : "Monitor-only"}{c.objective ? ` · ${c.objective.replace(/^OUTCOME_/, "").toLowerCase()}` : ""}</p>
      </div>
      <p className="text-[14px]"><span className="sr-only">Status </span><Tag tone={st.key === "active" ? "ok" : st.key === "issues" ? "stop" : "neutral"}>{st.label}</Tag></p>
      <Cell label="Spend">{c.days ? money(c.spend ?? 0n, c.currency) : <span className="text-ink-soft">No data</span>}</Cell>
      <Cell label={resultLabel(c, preset, pos !== null)}>{r.count === null ? <span className="text-ink-soft">{c.days ? "Not comparable" : "No data"}</span> : <>{num(r.count)} <span className="text-ink-soft">{r.unit}</span></>}</Cell>
      <Cell label="Cost per result">{cpr === null ? <span className="text-ink-soft">—</span> : money(cpr, c.currency)}</Cell>
      {[...cols].map((k) => <Cell key={k} label={EXTRA[k]}>{extra[k]}</Cell>)}
      {pos ? <PosCampaignCells f={pos.figures} error={pos.error} /> : null}
      <div className="text-[14px] md:text-right">
        {c.reviews ? <Link href={reviewHref} className="inline-flex min-h-11 items-center rounded-[10px] border border-steel/60 px-3 font-medium hover:bg-steel/15">{c.reviews} to review</Link> : <span className="text-ink-soft"><span className="md:hidden">Review: </span>—</span>}
      </div>
      {line ? <IncreaseLine line={line} listQs={listQs} /> : null}
    </li>
  );
}

/**
 * The campaign's last increase and its stored result, under the row and across its full width (D19); a link to the evidence on
 * the campaign page. On a phone the label sits above the text, like the row's other pairs; it wraps and never scrolls sideways.
 */
function IncreaseLine({ line, listQs }: { line: CampaignLine; listQs: string }) {
  return (
    <div className="min-w-0 text-[13px] md:col-span-full">
      <p className="flex flex-col gap-0.5 md:block">
        {line.managed ? <span className="text-ink-soft md:mr-1.5">Last increase</span> : null}
        <span className={`break-words ${line.managed ? "" : "text-ink-soft"}`}>{line.text}</span>
      </p>
      {line.evidenceHref ? (
        <Link href={line.evidenceHref.replace(/#evidence$/, `${listQs}#evidence`)} className="inline-flex min-h-11 items-center text-[14px] text-steel underline-offset-2 hover:underline md:min-h-0 md:pt-1">{SEE_EVIDENCE}</Link>
      ) : null}
    </div>
  );
}

function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <p className="flex items-baseline justify-between gap-3 text-[14px] md:block md:text-right">
      <span className="text-ink-soft md:hidden">{label}</span>
      <span>{children}</span>
    </p>
  );
}
