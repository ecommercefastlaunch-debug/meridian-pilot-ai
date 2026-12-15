import Link from "next/link";
import { brandMetrics, EVENT_ACTION_TYPE, type Preset } from "@/domain/measurement";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { FlashMessages, Tag } from "@/ui/components";
import { FocusReturn } from "@/ui/dialog";
import { buildKpis, change, goalFor, homeTableLabels, outcomeEvent, type Kpi } from "@/ui/kpis";
import { loadReviewQueue, queuedCount, ReviewPanel, ReviewRow } from "@/ui/review";
import { readScope } from "@/ui/scope";
import { TrendChart } from "@/ui/trend";
import { canCombine, inPhp, rateLabel, REPORTING_CURRENCY } from "@/ui/fx";
import { bySpend, FIRST_DIR, SORT_KEYS, type SortDir, type SortKey } from "@/ui/campaign-data";
import { SORT_WORDS, SortHeader } from "@/ui/sort-header";
import { ago, money, num } from "@/ui/format";
import { refreshState } from "@/domain/refresh";
import { historyFrom } from "@/domain/sync";
import { HistoryNote } from "@/ui/history-note";
import { localToday } from "@/ui/range";
import { RefreshControl } from "@/ui/refresh-control";
import { appNow } from "@/lib/clock";
import { homeBlocks } from "@/ui/home-data";
import { HomeBlocks } from "@/ui/home-blocks";
import { FILTERS, posHome, posUnmatched } from "@/ui/pos-data";
import { PosHomeBlock } from "@/ui/pos-blocks";
import { UnmatchedDrawer } from "@/ui/unmatched-drawer";
import type { UnmatchedFilter } from "@/attribution/report";

interface TopCampaign {
  meta_id: string;
  name: string;
  status: string | null;
  effective_status: string | null;
  objective: string | null;
  currency: string | null;
  spend: bigint;
  results: bigint;
}

const OBJECTIVE_FOR_GOAL = { sales: "OUTCOME_SALES", leads: "OUTCOME_LEADS" } as const;

export default async function Home({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string; days?: string; acct?: string; review?: string; top?: string; tdir?: string; unmatched?: string; uf?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const scope = await readScope(brandId, ctx.accounts, sp);
  const preset = (ctx.brand.outcome_preset ?? "ecommerce") as Preset;
  const goal = goalFor(preset);
  const event = outcomeEvent(preset);
  const labels = homeTableLabels(preset);
  const actionType = EVENT_ACTION_TYPE[event] ?? event;
  const inScope = ctx.accounts.filter((a) => scope.accountIds.includes(a.metaId));

  // "Top campaigns" can be ranked by any of its columns; default is spend, highest first
  const topKey: SortKey = SORT_KEYS.find((k) => k === sp.top) ?? "spend";
  const topDir: SortDir = sp.tdir === "asc" || sp.tdir === "desc" ? sp.tdir : FIRST_DIR[topKey];
  // Review unmatched (sales attribution): a drawer over Home for the same accounts and dates
  const posWindow = { from: scope.w.since, to: scope.w.until };
  const uf: UnmatchedFilter = FILTERS.find((f) => f === sp.uf) ?? "all";
  const data = await brandRead(brandId, async (tx) => {
    const tracking = await tx<{ signal: string; status: string }[]>`select signal, status from tracking_health where brand_id = ${brandId}`;
    const opts = { level: "account", objectIds: scope.accountIds, primaryEvent: event };
    const cur = await brandMetrics(tx, brandId, scope.w.since, scope.w.until, opts);
    const prior = await brandMetrics(tx, brandId, scope.prev.since, scope.prev.until, opts);
    const queue = await loadReviewQueue(tx, brandId, scope.accountIds);
    const queued = await queuedCount(tx, brandId, scope.accountIds);
    const top = await tx<TopCampaign[]>`
      select o.meta_id, o.name, o.status, o.effective_status, o.objective, ma.currency, sum(d.spend_minor)::bigint as spend,
        sum(coalesce((d.actions->>${actionType})::bigint, 0))::bigint as results
      from meta_objects o
      join insights_daily d on d.brand_id = o.brand_id and d.level = 'campaign' and d.object_meta_id = o.meta_id and d.date between ${scope.w.since} and ${scope.w.until}
      left join meta_assets ma on ma.kind = 'ad_account' and ma.meta_id = o.ad_account_meta_id
      where o.brand_id = ${brandId} and o.level = 'campaign' and o.ad_account_meta_id = any(${scope.accountIds})
      group by o.meta_id, o.name, o.status, o.effective_status, o.objective, ma.currency
      order by sum(d.spend_minor) desc nulls last limit 50`;
    const refresh = await refreshState(tx, scope.accountIds);
    const from = await historyFrom(tx, brandId, scope.accountIds);
    // the answer first (D18): the owner-numbers reader's figures for the same accounts and dates as the rest of the page
    const now = await appNow(tx);
    const home = await homeBlocks(tx, brandId, scope.accountIds, now, { from: scope.w.since, to: scope.w.until });
    // collected sales from Pancake POS (only when the brand's switch is on; a failed read is contained)
    const pos = await posHome(tx, brandId, scope.accountIds, posWindow, now);
    const unmatched = pos.on && sp.unmatched === "1" ? await posUnmatched(tx, brandId, { accountIds: scope.accountIds, ...posWindow }, uf, now) : null;
    return { tracking, cur, prior, queue, queued, refresh, from, home, pos, unmatched, top: sortTop([...top].sort(bySpend), topKey, topDir, goal).slice(0, 5) };
  });

  const synced = inScope.length > 0 && inScope.every((a) => a.lastSync && a.connection === "active");
  const fresh = synced && inScope.every((a) => !a.stale);
  const lastSync = inScope.reduce<Date | null>((m, a) => (a.lastSync && (!m || a.lastSync < m) ? a.lastSync : m), null);
  const failed = inScope.filter((a) => a.lastError);
  // compare only against days that were actually downloaded; a half-downloaded prior period would mislead
  const priorOk = synced && data.from !== null && data.from <= scope.prev.since;
  const prior = priorOk ? data.prior : { ...data.prior, byCurrency: new Map(), crm: data.prior.crm };
  const rows = buildKpis(preset, data.cur, prior, data.tracking, {
    crmScopedToBrand: scope.accountIds.length < ctx.accounts.length,
    currencies: [...new Set(inScope.map((a) => a.currency).filter((c): c is string => !!c))],
    syncCovered: synced,
    priorCovered: priorOk,
  });
  // Mixed currencies: add one combined PHP row at the owner's fixed reporting rate (display only).
  const rowCurrencies = rows.map((r) => r.currency);
  const combined = canCombine(rowCurrencies)
    ? buildKpis(preset, inPhp(data.cur), inPhp(prior), data.tracking, { crmScopedToBrand: false, currencies: [REPORTING_CURRENCY], syncCovered: synced, priorCovered: priorOk })[0]
    : null;

  const qs = (extra: Record<string, string | undefined>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries({ days: sp.days, acct: sp.acct, ...extra })) if (v) u.set(k, v);
    const s = u.toString();
    return s ? `?${s}` : "";
  };
  const base = `/b/${brandId}`;
  const topHref = (k: SortKey, d: SortDir) => `${base}${qs({ top: k === "spend" && d === "desc" ? undefined : k, tdir: k === "spend" && d === "desc" ? undefined : d })}#top-campaigns`;
  const ariaSort = (k: SortKey) => (topKey === k ? (topDir === "asc" ? "ascending" : "descending") : undefined);
  const closeHref = `${base}${qs({})}`;
  const open = sp.review ? data.queue.find((i) => i.key === sp.review) ?? null : null;
  const top3 = data.queue.slice(0, 3);
  const series = [...data.cur.daily.values()];
  const oneCurrency = series.length === 1;

  return (
    <>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.01em]">Home</h1>
          <p className="mt-1 text-[14px] text-ink-soft">
            {scope.rangeLabel} <span className="text-ink-soft/70">vs</span> {scope.prevLabel} · {scope.tz ?? "UTC"}{scope.w.until === localToday(scope.tz) ? ", today is partial" : ""} · Meta-attributed with each ad set&rsquo;s attribution setting ·{" "}
            {lastSync ? <>synced {ago(lastSync)}</> : <span className="text-amber">not synced yet</span>}
          </p>
          {synced ? <HistoryNote from={data.from} since={scope.w.since} prevSince={scope.prev.since} /> : null}
        </div>
        <div className="flex flex-col items-end gap-1">
          <RefreshControl brandId={brandId} accountIds={scope.accountIds} returnTo={`${base}${qs({})}`} state={data.refresh} canRefresh={ctx.role !== "viewer"} tz={scope.tz} />
          {scope.portfolio ? <p className="text-[13px] text-ink-soft">{inScope.length === ctx.accounts.length ? `All ${inScope.length} accounts` : `${inScope.length} of ${ctx.accounts.length} accounts`} together, read-only. Tick one account in the top bar to make changes.</p> : null}
        </div>
      </header>
      <FlashMessages msg={sp.msg} error={sp.error} />

      <HomeBlocks blocks={data.home.blocks} verified={data.home.verified} verifiedError={data.home.verifiedError} verifiedNote={data.home.verifiedNote} button={data.home.button} brandId={brandId} owner={ctx.role === "owner"}
        pos={<PosHomeBlock home={data.pos} window={posWindow} reviewHref={`${base}${qs({ unmatched: "1" })}`} owner={ctx.role === "owner"} />} />

      <section aria-label="Headline numbers" className="space-y-3">
        {rows.length === 0 ? (
          <p className="rounded-[10px] border border-dashed border-rule px-5 py-6 text-[15px] text-ink-soft">
            {ctx.accounts.length === 0 ? (
              <>This brand has no account yet. <Link className="text-steel underline" href={`/connections#brand-${brandId}`}>Add an account on Connections</Link> to see spend and results.</>
            ) : (
              <>No data yet. Numbers appear after the first successful sync of {inScope.map((a) => a.name ?? a.metaId).join(", ")}.</>
            )}
          </p>
        ) : (
          [...(combined ? [{ ...combined, combined: true }] : []), ...rows.map((r) => ({ ...r, combined: false }))].map((r) => (
            <div key={`${r.currency}-${r.combined}`} className={`rounded-[10px] border bg-card ${r.combined ? "border-steel/60" : "border-rule"}`}>
              {r.combined ? (
                <p className="border-b border-rule px-5 py-2 text-[13px] text-ink-soft"><span className="font-medium text-ink">All accounts in PHP</span>, converted at your fixed rate ({rateLabel(rowCurrencies)}). For reporting only; budgets stay in each account&rsquo;s currency.</p>
              ) : rows.length > 1 ? (
                <p className="border-b border-rule px-5 py-2 text-[13px] text-ink-soft">In {r.currency}, as Meta reports it{combined ? "" : ". No conversion rate is set for every currency here, so they are not added together"}.</p>
              ) : null}
              <dl className="grid grid-cols-2 md:grid-cols-4">
                {r.kpis.map((k, i) => (
                  <KpiCell key={k.key} k={k} currency={r.currency} prevLabel={scope.prevLabel} edge={i} />
                ))}
              </dl>
            </div>
          ))
        )}
      </section>


      <section aria-labelledby="needs-review" className="mt-7">
        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="needs-review" className="text-[19px] font-semibold">
            Needs review {data.queue.length ? <span className="ml-1 text-[15px] font-normal text-ink-soft">{data.queue.length}</span> : null}
          </h2>
          {data.queue.length > 0 || data.queued > 0 ? (
            <Link href={`${base}/review${qs({})}`} className="inline-flex min-h-11 items-center text-[14px] text-steel underline-offset-2 hover:underline">
              Show all{data.queue.length > 3 ? ` ${data.queue.length}` : ""}{data.queued ? ` · ${data.queued} approved, waiting to run` : ""}
            </Link>
          ) : null}
        </div>
        {top3.length ? (
          <ul className="rounded-[10px] border border-rule bg-card px-5">
            {top3.map((item) => (
              <ReviewRow key={item.key} item={item} href={`${base}${qs({ review: item.key })}`} compact />
            ))}
          </ul>
        ) : fresh && failed.length === 0 ? (
          <p className="rounded-[10px] border border-rule bg-card px-5 py-4 text-[15px]">
            Nothing needs review. <span className="text-ink-soft">Checked against data synced {ago(lastSync)}.</span>
          </p>
        ) : (
          <p className="rounded-[10px] border border-amber/40 bg-card px-5 py-4 text-[15px]">
            No open items, but this cannot be confirmed: {failed.length ? `the last sync failed for ${failed.map((a) => a.name ?? a.metaId).join(", ")}` : !synced ? "an account in scope has not synced yet" : "the data is out of date"}.{" "}
            <Link className="text-steel underline" href="/connections">Check connections</Link>
          </p>
        )}
      </section>

      <section aria-labelledby="top-campaigns" className="mt-7">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="top-campaigns" className="text-[19px] font-semibold">Top campaigns {topKey !== "spend" || topDir !== "desc" ? <span className="text-[14px] font-normal text-ink-soft">by {({ spend: "spend", results: labels.sortCount, status: "status", cpr: labels.sortCost } as const)[topKey]}, {SORT_WORDS[topKey][topDir]}</span> : null}</h2>
          <Link href={`${base}/campaigns${qs({})}`} className="inline-flex min-h-11 items-center text-[14px] text-steel underline-offset-2 hover:underline">All campaigns</Link>
        </div>
        {data.top.length === 0 ? (
          <p className="rounded-[10px] border border-dashed border-rule px-5 py-4 text-[15px] text-ink-soft">No campaign spent in {scope.rangeLabel}.</p>
        ) : (
          <div className="overflow-x-auto rounded-[10px] border border-rule bg-card">
            <table className="w-full min-w-[560px] text-[14px]">
              <thead>
                <tr className="text-left text-ink-soft">
                  <th scope="col" className="px-5 py-2.5 font-medium">Campaign</th>
                  <th scope="col" aria-sort={ariaSort("status")} className="px-3 py-2.5 font-medium"><SortHeader label="Status" k="status" active={topKey} dir={topDir} href={topHref} /></th>
                  <th scope="col" aria-sort={ariaSort("spend")} className="px-3 py-2.5 text-right font-medium"><SortHeader label="Spend" k="spend" active={topKey} dir={topDir} href={topHref} /></th>
                  <th scope="col" aria-sort={ariaSort("results")} className="px-3 py-2.5 text-right font-medium"><SortHeader label={labels.count} k="results" active={topKey} dir={topDir} href={topHref} /></th>
                  <th scope="col" aria-sort={ariaSort("cpr")} className="px-5 py-2.5 text-right font-medium"><SortHeader label={labels.cost} k="cpr" active={topKey} dir={topDir} href={topHref} /></th>
                </tr>
              </thead>
              <tbody>
                {data.top.map((c) => {
                  const comparable = !c.objective || c.objective === OBJECTIVE_FOR_GOAL[goal];
                  const cpr = comparable && c.results > 0n ? c.spend / c.results : null;
                  return (
                    <tr key={c.meta_id} className="border-t border-rule">
                      <td className="max-w-[22rem] px-5 py-3">
                        <Link href={`${base}/campaigns/${encodeURIComponent(c.meta_id)}`} className="line-clamp-1 font-medium hover:text-steel hover:underline">{c.name}</Link>
                      </td>
                      <td className="px-3 py-3"><StatusTag status={c.effective_status ?? c.status} /></td>
                      <td className="px-3 py-3 text-right">{money(c.spend, c.currency)}</td>
                      <td className="px-3 py-3 text-right">{comparable ? num(c.results) : <span className="text-ink-soft" title={`Objective ${c.objective}: results are not comparable`}>other goal</span>}</td>
                      <td className="px-5 py-3 text-right">{cpr === null ? <span className="text-ink-soft">—</span> : money(cpr, c.currency)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {series.length ? (
        <details className="group mt-6">
          <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-[10px] border border-rule px-4 text-[14px] font-medium hover:border-steel">
            <span className="group-open:hidden">View trend</span>
            <span className="hidden group-open:inline">Hide trend</span>
          </summary>
          <div className="mt-3 grid gap-6 rounded-[10px] border border-rule bg-card p-5 md:grid-cols-2">
            {[...data.cur.daily.entries()].map(([currency, s]) => (
              <TrendChart key={`spend-${currency}`} title={`Spend per day${oneCurrency ? "" : ` (${currency})`}`} since={scope.w.since} until={scope.w.until} points={new Map(s.map((p) => [p.date, Number(p.spendMinor)]))} format={(v) => money(Math.round(v), currency)} />
            ))}
            {[...data.cur.daily.entries()].map(([currency, s]) => (
              <TrendChart key={`res-${currency}`} title={`${labels.perDay}${oneCurrency ? "" : ` (${currency})`}`} since={scope.w.since} until={scope.w.until} points={new Map(s.map((p) => [p.date, p.conversions]))} format={(v) => num(Math.round(v))} />
            ))}
          </div>
        </details>
      ) : null}

      {open ? <ReviewPanel item={open} ctx={ctx} brandId={brandId} userId={user.id} closeHref={closeHref} /> : null}
      {data.unmatched && !open ? (
        <UnmatchedDrawer data={data.unmatched} window={posWindow} filter={uf} closeHref={closeHref} brandId={brandId} canCorrect={ctx.role === "owner"}
          filterHref={(f) => `${base}${qs({ unmatched: "1", uf: f === "all" ? undefined : f })}`} returnTo={`${base}${qs({ unmatched: "1", uf: uf === "all" ? undefined : uf })}`} />
      ) : null}
      {sp.review && !open ? <p role="status" className="mt-4 text-[14px] text-ink-soft">That item is no longer open. It may have been decided already.</p> : null}
      <FocusReturn open={!!open || !!data.unmatched} />
    </>
  );
}

function KpiCell({ k, currency, prevLabel, edge }: { k: Kpi; currency: string; prevLabel: string; edge: number }) {
  const fmt = (v: number | null) => (v === null ? null : k.format === "money" ? money(Math.round(v), currency) : k.format === "ratio" ? `${v.toFixed(2)}×` : num(Math.round(v)));
  const value = fmt(k.value);
  const delta = change(k);
  const good = delta === null || k.key === "spend" ? null : k.lowerIsBetter ? delta < 0 : delta > 0;
  return (
    <div className={`min-w-0 px-5 py-4 ${edge % 2 ? "border-l border-rule" : ""} ${edge >= 2 ? "border-t border-rule md:border-t-0" : ""} ${edge === 2 ? "md:border-l" : ""}`}>
      <dt className="text-[14px] text-ink-soft">{k.label}</dt>
      <dd className="mt-1 text-[30px] font-semibold leading-tight tracking-[-0.01em]">
        {value ?? (
          <span className={`text-[20px] font-medium ${k.state === "unknown" ? "text-amber" : "text-ink-soft"}`}>
            {k.state === "not_tracked" ? "Not tracked" : k.state === "unknown" ? "Unknown" : k.state === "no_data" ? "No data" : k.key === "roas" ? "No revenue" : "—"}
          </span>
        )}
      </dd>
      <dd className="mt-1 text-[13px] text-ink-soft">
        {delta !== null ? (
          <span className={good === null ? "" : good ? "text-mint" : "text-stop"}>
            {delta >= 0 ? "▲" : "▼"} {Math.abs(delta * 100).toFixed(Math.abs(delta) < 0.1 ? 1 : 0)}%
          </span>
        ) : null}{" "}
        {k.prior !== null ? <>vs {fmt(k.prior)}</> : k.state === "ok" && k.value !== null ? <>no prior data ({prevLabel})</> : null}
      </dd>
      {k.note ? <dd className="mt-0.5 text-[12px] text-ink-soft/80">{k.note}</dd> : null}
    </div>
  );
}

function StatusTag({ status }: { status: string | null }) {
  const s = (status ?? "unknown").toUpperCase();
  return <Tag tone={s === "ACTIVE" ? "ok" : s === "DISAPPROVED" || s === "WITH_ISSUES" ? "stop" : "neutral"}>{s.toLowerCase().replace(/_/g, " ")}</Tag>;
}

/** Rank the window's campaigns by one column. Rows with nothing to compare go last; ties keep spend order. */
function sortTop(rows: TopCampaign[], key: SortKey, dir: SortDir, goal: "sales" | "leads"): TopCampaign[] {
  const val = (c: TopCampaign): bigint | number | null => {
    const comparable = !c.objective || c.objective === OBJECTIVE_FOR_GOAL[goal];
    const eff = (c.effective_status ?? c.status ?? "").toUpperCase();
    if (key === "status") return eff === "ACTIVE" ? 0 : eff === "DISAPPROVED" || eff === "WITH_ISSUES" ? 1 : 2;
    if (key === "spend") return c.spend;
    if (key === "results") return comparable ? c.results : null;
    return comparable && c.results > 0n ? (c.spend * 1000n) / c.results : null;
  };
  const order = new Map(rows.map((r, i) => [r.meta_id, i]));
  return [...rows].sort((a, b) => {
    const va = val(a);
    const vb = val(b);
    if (va === null || vb === null) return va === vb ? order.get(a.meta_id)! - order.get(b.meta_id)! : va === null ? 1 : -1;
    const d = va < vb ? -1 : va > vb ? 1 : 0;
    return (dir === "asc" ? d : -d) || order.get(a.meta_id)! - order.get(b.meta_id)!;
  });
}
