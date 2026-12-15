import Link from "next/link";
import { BTN } from "@/ui/components";
import { amount } from "@/ui/cycle/labels";
import { countLabels, EST_NOTE, estLabel, matchedLine, PROFIT_UNVERIFIED, roasShown, untiedLine, VERIFIED_LABEL, type OwnerNumbers } from "@/cycle/numbers";
import { LAST_CHANGE_LABEL, lastChangeText, ROOM_LEFT_LABEL, roomLeftShown, type HomeBlock, type HomeVerified } from "./home-data";

/** A figure, or the reason it is missing, in words (never 0, never blank). */
function Cell({ label, value, missing }: { label: string; value: string | null; missing: string }) {
  return (
    <div className="min-w-0 px-4 py-3">
      <dt className="text-[13px] text-ink-soft">{label}</dt>
      <dd className={value === null ? "mt-1 text-[14px] text-ink-soft" : "mt-0.5 break-words text-[22px] font-semibold leading-tight tabular-nums"}>{value ?? missing}</dd>
    </div>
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

function Estimate({ n, setupHref }: { n: OwnerNumbers; setupHref: string }) {
  const e = n.est;
  if (e.kind === "estimate" && e.minor !== null) {
    return <><span className="font-semibold tabular-nums">{amount(e.minor, n.currency)}</span> <span className="text-[13px] text-ink-soft">{EST_NOTE}</span>{n.estFrom ? <> <span className="text-[13px] text-ink-soft">{n.estFrom}</span></> : null}</>;
  }
  const text = e.kind === "missing" ? e.text : PROFIT_UNVERIFIED;
  return text.startsWith("Profit unverified") ? <Link href={setupHref} className="text-steel underline">{text}</Link> : <span className="text-ink-soft">{text}</span>;
}

/**
 * Home's answer first (D18): per selected account (labelled as that account's whole total) the spend, purchases, cost per purchase
 * and ROAS, then (owner only, as no other part of Home shows them) the estimate, the last change and the room left, and the source
 * line; under all blocks, verified net profit once per currency, titled for what it covers (owner only), and the page's ONE
 * primary button. A block that could not be read says so. Every figure is the reader's; this component only formats.
 * `pos` (sales attribution) sits under the account blocks; with Pancake POS the source for sales and profit, `verifiedNote`
 * replaces the verified line.
 */
export function HomeBlocks({ blocks, verified, verifiedError = null, verifiedNote = null, pos = null, button, brandId, owner }: { blocks: HomeBlock[]; verified: HomeVerified[]; verifiedError?: string | null; verifiedNote?: string | null; pos?: React.ReactNode; button: { label: string; href: string }; brandId: string; owner: boolean }) {
  if (blocks.length === 0) return null;
  const setupHref = `/b/${brandId}/autopilot#setup`;
  const many = new Set(verified.map((v) => v.row.currency)).size > 1;
  return (
    <section aria-label="How your ads are doing" className="mb-6 space-y-3">
      {blocks.map((b) => {
        const n = b.numbers;
        if (!n) {
          return (
            <article key={b.accountId} className="rounded-[10px] border border-rule bg-card">
              <h2 className="border-b border-rule px-4 py-2.5 text-[15px] font-semibold">{b.accountName}</h2>
              <p className="px-4 py-3 text-[14px] text-ink-soft">{b.error}</p>
            </article>
          );
        }
        const gone = n.noData ?? "No figures yet";
        return (
          <article key={b.accountId} className="rounded-[10px] border border-rule bg-card">
            <div className="border-b border-rule px-4 py-2.5">
              <h2 className="text-[15px] font-semibold">{b.accountName}</h2>
              <p className="text-[13px] text-ink-soft">{b.scope}</p>
            </div>
            <dl className="grid grid-cols-2 md:grid-cols-4">
              <Cell label="Spend" value={n.spendMinor !== null ? amount(n.spendMinor, n.currency) : null} missing={gone} />
              <Cell label={countLabels(n.event).count} value={n.purchases !== null ? String(n.purchases) : null} missing={gone} />
              <Cell label={countLabels(n.event).cost} value={n.cppMinor !== null ? amount(n.cppMinor, n.currency) : null} missing={n.purchases === 0 ? countLabels(n.event).none : gone} />
              <Cell label="ROAS" value={n.roas !== null ? roasShown(n.roas).toFixed(2) : null} missing={n.spendMinor === 0n ? "No spend yet" : gone} />
            </dl>
            <div className="space-y-3 border-t border-rule px-4 py-3 text-[14px]">
              {n.partial ? <p className="text-[13px] text-amber">{n.partial}</p> : null}
              {owner ? (
                <dl className="space-y-2">
                  <Line label={estLabel(n.window)}><Estimate n={n} setupHref={setupHref} /></Line>
                  {n.untiedPurchases > 0 ? <p className="text-[13px] text-ink-soft">{untiedLine(n.untiedPurchases)}</p> : null}
                  <Line label={LAST_CHANGE_LABEL}>{lastChangeText(n.lastChange)}</Line>
                  <Line label={ROOM_LEFT_LABEL}><span className="tabular-nums">{roomLeftShown(n)}</span></Line>
                </dl>
              ) : null}
              <p className="text-[13px] text-ink-soft">{n.source}</p>
            </div>
          </article>
        );
      })}
      {pos}
      {owner && verifiedNote ? (
        <p className="rounded-[10px] border border-rule bg-card px-4 py-3 text-[14px]">{verifiedNote}</p>
      ) : owner && verified.length ? (
        <dl className="space-y-2 rounded-[10px] border border-rule bg-card px-4 py-3 text-[14px]">
          {verified.map(({ row: v, title }) => (
            <Line key={v.currency} label={many && !title.includes(`all ${v.currency}`) ? `${title} (${v.currency})` : title}>
              {v.minor !== null ? (
                <>
                  <span className="font-semibold tabular-nums">{amount(v.minor, v.currency)}</span>{v.matched ? <span className="text-[13px] text-ink-soft"> · {matchedLine(v.matched.matched, v.matched.total)}</span> : null}
                  {v.notFinal ? <span className="block text-[13px] text-ink-soft">{v.notFinal}</span> : null}
                </>
              ) : (
                <span className="text-ink-soft">{v.needs}</span>
              )}
            </Line>
          ))}
        </dl>
      ) : owner && verifiedError ? (
        <dl className="space-y-2 rounded-[10px] border border-rule bg-card px-4 py-3 text-[14px]">
          <Line label={VERIFIED_LABEL}><span className="text-ink-soft">{verifiedError}</span></Line>
        </dl>
      ) : null}
      <Link href={button.href} className={`${BTN.primary} w-full sm:w-auto`}>{button.label}</Link>
    </section>
  );
}
