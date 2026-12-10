import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, Field, FlashMessages, inputCls, Notice, PageHead, Panel } from "@/ui/components";
import { money } from "@/ui/format";
import { maturedCpa, reconcile } from "@/domain/creative";
import { saveOfferCostsAction } from "@/app/actions-insights";
import { appNow } from "@/lib/clock";

export default async function Profit({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string; offer?: string; days?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const days = Math.min(90, Math.max(7, Number(sp.days ?? 30) || 30));
  const data = await brandRead(brandId, async (tx) => {
    const offers = await tx<{ id: string; name: string; currency: string | null }[]>`select id, name, currency from offers where brand_id = ${brandId} order by name`;
    const offerId = sp.offer && offers.some((o) => o.id === sp.offer) ? sp.offer : offers[0]?.id ?? null;
    const now = await appNow(tx);
    const until = now.toISOString().slice(0, 10);
    const since = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const rec = await reconcile(tx, brandId, offerId, since, until);
    const cpa = await maturedCpa(tx, brandId, since, until);
    const [costs] = offerId ? await tx<{ currency: string; payment_fee_bp: number | null; payment_fee_fixed_minor: bigint | null; variable_cost_minor: bigint | null }[]>`select * from offer_costs where offer_id = ${offerId}` : [];
    return { offers, offerId, rec, cpa, since, until, costs };
  });
  const offer = data.offers.find((o) => o.id === data.offerId);
  return (
    <>
      <PageHead title="Costs and margin" intro={`Spend against money actually collected, ${data.since} to ${data.until}. Meta-attributed revenue is shown separately and never mixed with CRM or payment revenue. Customer details stay in your CRM; Claude only sees totals.`} />
      <FlashMessages msg={sp.msg} error={sp.error} />
      <form className="mb-4 flex gap-2 text-sm"><select name="offer" defaultValue={data.offerId ?? ""} className={`${inputCls} w-64`} aria-label="Offer">{data.offers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select><button className="rounded border border-rule bg-card px-2">Show</button></form>
      {data.rec.length === 0 ? <Notice tone="neutral" title="No spend or sales in this period" /> : data.rec.map((r) => (
        <Panel key={r.currency} title={`Reconciliation in ${r.currency}`} className="mb-4">
          {r.missing.length ? <Notice tone="warn" title="Missing inputs">{r.missing.join(". ")}.</Notice> : null}
          <dl className="grid grid-cols-[16rem_1fr] gap-1 text-sm">
            <dt className="text-ink-soft">Ad spend (Meta)</dt><dd>{money(r.spendMinor, r.currency)}</dd>
            <dt className="text-ink-soft">Meta-attributed revenue</dt><dd>{r.metaRevenueMinor === null ? "Not reported" : money(r.metaRevenueMinor, r.currency)} <span className="text-xs text-ink-soft">(Meta's model; not cash)</span></dd>
            <dt className="text-ink-soft">CRM / payment revenue</dt><dd>{money(r.crmRevenueMinor, r.currency)} from {r.crmSales} sale(s)</dd>
            <dt className="text-ink-soft">Refunds</dt><dd>{money(r.refundsMinor, r.currency)} ({r.refunds})</dd>
            <dt className="text-ink-soft">Coverage</dt><dd>{r.coveragePct === null ? "No sales" : `${r.coveragePct}% of sales matched to an ad id (${r.matchedToAd} of ${r.crmSales})`}</dd>
            <dt className="text-ink-soft">Payment fees</dt><dd>{r.feesMinor === null ? "Not entered" : money(r.feesMinor, r.currency)}</dd>
            <dt className="text-ink-soft">Variable cost</dt><dd>{r.variableCostMinor === null ? "Not entered" : money(r.variableCostMinor, r.currency)}</dd>
            <dt className="font-medium">Contribution</dt><dd className="font-medium">{r.contributionMinor === null ? "Not shown until fees, costs and healthy payment tracking are in place" : money(r.contributionMinor, r.currency)}</dd>
            {r.otherCurrencies.length ? <><dt className="text-ink-soft">Other currencies</dt><dd>{r.otherCurrencies.join(", ")} are shown separately; nothing is converted without a dated rate.</dd></> : null}
          </dl>
        </Panel>
      ))}
      <Panel title="Cost per paid enrollment (matured days only)" className="mb-4">
        <p className="text-sm text-ink-soft">Days after {data.cpa.cutoff} are left out because payments for them may still arrive.</p>
        <ul className="mt-1 text-sm">{data.cpa.byCurrency.map((c) => <li key={c.currency}>{c.currency}: {c.cpa === null ? "no paid enrollments yet" : `${money(c.cpa, c.currency)} (${money(c.spend, c.currency)} / ${c.paid})`}</li>)}</ul>
        <p className="mt-2 text-xs text-ink-soft">Nothing is sent back to Meta from here (no conversion passback).</p>
      </Panel>
      {ctx.role === "owner" && offer ? (
        <Panel title={`Costs for ${offer.name}`}>
          <form action={saveOfferCostsAction} className="grid max-w-md gap-2">
            <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/settings/costs?offer=${offer.id}`} /><input type="hidden" name="offerId" value={offer.id} />
            <Field label="Currency"><input className={inputCls} name="currency" defaultValue={data.costs?.currency ?? offer.currency ?? ""} required /></Field>
            <Field label="Payment fee (%)"><input className={inputCls} name="feePct" inputMode="decimal" defaultValue={data.costs?.payment_fee_bp != null ? data.costs.payment_fee_bp / 100 : ""} /></Field>
            <Field label="Fixed fee per sale"><input className={inputCls} name="feeFixed" inputMode="decimal" /></Field>
            <Field label="Variable cost per sale"><input className={inputCls} name="variable" inputMode="decimal" /></Field>
            <Button>Save costs</Button>
          </form>
        </Panel>
      ) : null}
    </>
  );
}
