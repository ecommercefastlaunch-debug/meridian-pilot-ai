import Link from "next/link";
import { Tag } from "@/ui/components";
import type { CreativeRow, PosFigures } from "@/attribution/report";
import {
  adCells, campaignCells, campaignNotes, CONNECT_SHOP, COUNTS_DIFFER, creativeLines, homeLines, MATCHED_CPP, MATCHED_ROAS, POS_GROUP, POS_TITLE, REVIEW_UNMATCHED,
  shopCountLine, WHOLE_SHOP,
  type AdReport, type posHome,
} from "@/ui/pos-data";

/**
 * The Pancake POS figures on Home, Campaigns and Creatives (sales attribution plan, Task 15; design §12.2 to §12.4). Every
 * text comes from `src/ui/pos-data.ts`, which takes every figure from the Task 11 and 12 readers: these components only lay
 * them out. A figure a reader withheld prints its reason in its place. Nothing here acts on Meta or the shop; campaigns and
 * ads made in Ads Manager show the same figures and stay read-only. The words are "matched to", never "caused by".
 */

type PosHome = Awaited<ReturnType<typeof posHome>>;

function Figure({ label, value }: { label: string; value: string }) {
  const missing = value.startsWith("Unavailable") || value.startsWith("Needs your costs");
  return (
    <div className="min-w-0 px-4 py-3">
      <dt className="text-[13px] text-ink-soft">{label}</dt>
      <dd className={missing ? "mt-1 break-words text-[14px] text-ink-soft" : "mt-0.5 break-words text-[20px] font-semibold leading-tight tabular-nums"}>{value}</dd>
    </div>
  );
}

/**
 * Home's block (§12.2), one per currency, under the account blocks. With the CRM import still the source for sales and
 * profit it is marked "from Pancake POS" and the verified line stands; `reviewHref` opens the Review unmatched drawer.
 * Contribution is a profit figure: owners only, as every profit figure on Home (ruling T15-R3); collected sales, the ratios,
 * counts and coverage are for every role. Switched on without any Pancake connection: at most one plain line for the owner,
 * nothing else (T15-R2).
 */
export function PosHomeBlock({ home, window, reviewHref, owner }: { home: PosHome; window: { from: string; to: string }; reviewHref: string; owner: boolean }) {
  // the line points to the owner's own step (Connections), so only an owner sees it
  if (!home.on) return home.noShop && owner ? <p className="rounded-[10px] border border-rule bg-card px-4 py-3 text-[14px] text-ink-soft">{CONNECT_SHOP}</p> : null;
  const mark = home.authority === "crm" ? <Tag tone="neutral">from Pancake POS</Tag> : null;
  if (home.error || !home.summaries) {
    return (
      <article aria-label={POS_TITLE} className="rounded-[10px] border border-rule bg-card">
        <h2 className="flex flex-wrap items-center gap-2 border-b border-rule px-4 py-2.5 text-[15px] font-semibold">{POS_TITLE} {mark}</h2>
        <p className="px-4 py-3 text-[14px] text-ink-soft">{home.error}</p>
      </article>
    );
  }
  if (home.summaries.length === 0) {
    return (
      <article aria-label={POS_TITLE} className="rounded-[10px] border border-rule bg-card">
        <h2 className="flex flex-wrap items-center gap-2 border-b border-rule px-4 py-2.5 text-[15px] font-semibold">{POS_TITLE} {mark}</h2>
        <p className="px-4 py-3 text-[14px] text-ink-soft">No orders and no Meta spend for these dates.</p>
      </article>
    );
  }
  return (
    <>
      {home.summaries.map((s) => {
        const l = homeLines(s, window);
        const total = home.shopTotals?.find((t) => t.currency === s.currency) ?? null;
        return (
          <article key={s.currency} aria-label={`${POS_TITLE} ${s.currency}`} className="rounded-[10px] border border-rule bg-card">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-rule px-4 py-2.5">
              <h2 className="min-w-0 break-words text-[15px] font-semibold">{l.title}</h2>
              {mark}
            </div>
            <dl className="grid grid-cols-2 md:grid-cols-3">
              <Figure label="Spend" value={l.spend} />
              <Figure label={MATCHED_CPP} value={l.cpp} />
              <Figure label={MATCHED_ROAS} value={l.roas} />
              <Figure label={`Net collected (${WHOLE_SHOP.toLowerCase()})`} value={l.net} />
              <Figure label={`Kept purchases (${WHOLE_SHOP.toLowerCase()})`} value={l.kept} />
              <Figure label={`Orders placed (${WHOLE_SHOP.toLowerCase()})`} value={l.placed} />
            </dl>
            <div className="space-y-2 border-t border-rule px-4 py-3 text-[14px]">
              <p className="break-words">{l.wholeShopRatios}</p>
              <dl className="space-y-2">
                {owner ? <Line label="Contribution">{l.contribution}</Line> : null}
                <Line label="Pending COD">{l.pendingCod}</Line>
              </dl>
              <p className="break-words">{l.stages}</p>
              {total ? (
                <p className="break-words text-[13px] text-ink-soft">{shopCountLine(total)}. {COUNTS_DIFFER}</p>
              ) : null}
              <p className="break-words">{l.coverage}</p>
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 break-words">{l.unmatched}</span>
                <Link href={reviewHref} scroll={false} className="inline-flex min-h-11 items-center rounded-[10px] border border-rule px-3 text-[14px] font-medium hover:border-steel">{REVIEW_UNMATCHED}</Link>
              </p>
              <p className="break-words text-[13px] text-ink-soft">{l.feeds}</p>
            </div>
          </article>
        );
      })}
    </>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
      <dt className="shrink-0 text-ink-soft sm:w-40">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

/** The four POS cells of one campaign row (§12.3), each with its label on a phone, under the group's own name. */
export function PosCampaignCells({ f, error = null }: { f: PosFigures | null; error?: string | null }) {
  const c = error ? { placed: error, kept: error, cpp: error, roas: error } : campaignCells(f);
  const cell = (label: string, v: string) => (
    <p className="flex items-baseline justify-between gap-3 text-[14px] md:block md:text-right">
      <span className="text-ink-soft md:hidden">{label}</span>
      <span className={/^(Unavailable|Not in the POS|Could not)/.test(v) ? "break-words text-[13px] text-ink-soft" : "tabular-nums"}>{v}</span>
    </p>
  );
  return (
    <div className="contents">
      <p className="mt-1 text-[12px] font-medium text-ink-soft md:hidden">{POS_GROUP}</p>
      {cell("Placed", c.placed)}
      {cell("Kept", c.kept)}
      {cell("Collected CPP", c.cpp)}
      {cell("Collected ROAS", c.roas)}
    </div>
  );
}

/**
 * The campaign page's ad-level table (§12.3): one row per ad with its audience, then the orders matched to the campaign but
 * not to one ad, the spend Meta does not break down by ad, the boundary note and each ad set's shadow line (as given).
 */
export function PosAdTable({ report, shadow, error, currency }: { report: AdReport | null; shadow: string[]; error: string | null; currency: string | null }) {
  return (
    <section aria-labelledby="c-pos" className="mb-7">
      <h2 id="c-pos" className="mb-1 text-[19px] font-semibold">{POS_GROUP}</h2>
      <p className="mb-2 text-[13px] text-ink-soft">Orders from Pancake POS matched to each ad, beside Meta&rsquo;s own numbers. Read only.</p>
      {error || !report ? (
        <p className="text-[14px] text-ink-soft">{error}</p>
      ) : (
        <>
          {report.rows.length === 0 ? <p className="text-[14px] text-ink-soft">No ad of this campaign spent or had orders matched to it on these dates.</p> : (
            <ul className="space-y-2">
              {report.rows.map((r) => {
                const c = adCells(r);
                return (
                  <li key={r.adMetaId} className="rounded-[10px] border border-rule bg-card px-4 py-3">
                    <p className="break-words text-[15px] font-medium">{c.name} <span className="font-normal text-ink-soft">· {c.audience}</span></p>
                    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[14px] sm:grid-cols-3 lg:grid-cols-5">
                      {([
                        ["Spend", c.spend], ["Meta purch.", c.metaPurchases], ["Placed", c.placed], ["Kept", c.kept], ["Cost/placed", c.costPerPlaced],
                        ["Collected CPP", c.cpp], ["Net collected", c.net], ["ROAS", c.roas], ["Settled", c.settled],
                      ] as const).map(([k, v]) => (
                        <div key={k} className="min-w-0">
                          <dt className="text-[12px] text-ink-soft">{k}</dt>
                          <dd className={`break-words ${v.startsWith("Unavailable") ? "text-[13px] text-ink-soft" : "tabular-nums"}`}>{v}</dd>
                        </div>
                      ))}
                    </dl>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="mt-2 space-y-1 text-[14px]">
            {campaignNotes(report, currency).map((n, i) => <p key={`note-${i}`} className="break-words text-ink-soft">{n}</p>)}
            {shadow.map((s, i) => <p key={`shadow-${i}`} className="break-words">{s}</p>)}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * A creative's POS lines in its detail (§12.4), once per currency the creative ran in: the head line, one line per ad with
 * its audience, and the two counts.
 */
export function PosCreativeDetail({ rows, name, error, rangeLabel }: { rows: CreativeRow[]; name: string; error: string | null; rangeLabel: string }) {
  return (
    <section aria-labelledby="lib-pos">
      <h3 id="lib-pos" className="mb-1.5 text-[13px] font-semibold text-ink-soft">{POS_GROUP} ({rangeLabel})</h3>
      {error ? <p className="text-ink-soft">{error}</p> : rows.length === 0 ? <p className="text-ink-soft">No spend and no orders matched to this creative on these dates.</p> : rows.map((row) => {
        const l = creativeLines(row, name);
        return (
          <div key={row.currency} className="space-y-2 [&+&]:mt-3">
            <p className="break-words font-medium">{l.head}</p>
            <ul className="divide-y divide-rule rounded-[10px] border border-rule">
              {l.ads.map((a) => (
                <li key={a.id} className="flex flex-wrap gap-x-3 gap-y-0.5 px-3 py-2">
                  <span className="font-medium">{a.audience}</span>
                  <span className="min-w-0 break-words">{a.name}</span>
                  <span>Kept {a.kept}</span>
                  <span className="break-words">CPP {a.cpp}</span>
                </li>
              ))}
            </ul>
            <p className="break-words text-[13px] text-ink-soft">{l.foot}</p>
          </div>
        );
      })}
    </section>
  );
}

/** The performance page's POS columns per creative (§12.4); each creative opens its detail in the library. */
export function PosCreativeTable({ rows, names, error, detailHref, rangeLabel }: { rows: CreativeRow[] | null; names: Map<string, string>; error: string | null; detailHref: (assetId: string) => string; rangeLabel: string }) {
  return (
    <section aria-labelledby="perf-pos" className="mb-6 rounded-[10px] border border-rule bg-card px-4 py-3">
      <h2 id="perf-pos" className="text-[17px] font-semibold">{POS_GROUP}</h2>
      <p className="mb-2 text-[13px] text-ink-soft">{rangeLabel} · spend summed over each creative&rsquo;s ads; orders matched to them, each order once.</p>
      {error || !rows ? <p className="text-[14px] text-ink-soft">{error}</p> : rows.length === 0 ? <p className="text-[14px] text-ink-soft">No creative spent or had orders matched to it on these dates.</p> : (
        <ul className="divide-y divide-rule text-[14px]">
          {rows.map((r) => {
            const l = creativeLines(r, names.get(r.assetId) ?? "Creative");
            return (
              <li key={`${r.assetId}|${r.currency}`} className="py-2">
                <Link href={detailHref(r.assetId)} className="break-words text-steel underline-offset-2 hover:underline">{l.head}</Link>
                <p className="break-words text-[13px] text-ink-soft">{l.foot}</p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
