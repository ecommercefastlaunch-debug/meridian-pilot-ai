import { queueNotion } from "./notion-outbox";
import type { Db } from "@/lib/db";
import { bpOf, formatMoney, minorUnitDigits } from "@/lib/money";
import { audit } from "@/domain/audit";

/**
 * Profit maths for the media buyer. Everything is in minor units of one currency; mixing currencies
 * is refused, never converted silently.
 *
 *   contribution per order before ads = revenue - refunds - cost of goods - payment fees - fulfilment
 *   max cost per purchase (CPP)       = contribution before ads - desired contribution per order
 *   min ROAS                          = revenue / max CPP   (same revenue basis as the ROAS it is compared with)
 *   contribution after ads            = purchases x contribution before ads - ad spend
 *
 * Example (the brief's acceptance case): PHP 600 before ads, PHP 200 desired -> max CPP PHP 400.
 */

export interface Economics {
  offerId: string;
  version: number;
  currency: string;
  revenueMinor: bigint;
  refundBp: number;
  cogsMinor: bigint;
  paymentFeeMinor: bigint;
  fulfillmentMinor: bigint;
  desiredContributionMinor: bigint;
  /** RD gave the per-order costs (any may be zero). Without this, revenue alone says nothing about profit. */
  costsKnown: boolean;
  targetCppMinor: bigint | null;
  targetRoas: number | null;
  revenueBasis: "collected" | "meta_attributed";
  source: string;
  effectiveDate: string;
}

export interface Thresholds {
  currency: string;
  /** Contribution per order before ad spend, when costs are known. */
  contributionBeforeAdsMinor: bigint | null;
  maxCppMinor: bigint | null;
  minRoas: number | null;
  /** Exact ROAS floor (num/den): the larger of revenue / max CPP and the owner's target. Decides checks; `minRoas` is for display. */
  minRoasRatio: { num: bigint; den: bigint } | null;
  /** "verified" when derived from the offer's costs; "targets" when only RD's CPP/ROAS targets exist. */
  basis: "verified" | "targets" | "missing";
  note: string;
}

export class CurrencyError extends Error {}

export function contributionBeforeAds(e: Economics): bigint {
  const refunds = bpOf(e.revenueMinor, e.refundBp);
  return e.revenueMinor - refunds - e.cogsMinor - e.paymentFeeMinor - e.fulfillmentMinor;
}

/** Thresholds from economics, or from owner-approved targets when the costs are unknown. Never invented. */
export function thresholds(e: Economics | null, currency: string): Thresholds {
  if (!e) return { currency, contributionBeforeAdsMinor: null, maxCppMinor: null, minRoas: null, minRoasRatio: null, basis: "missing", note: "No economics or targets for this offer yet. Profitability unverified: tell Ads Pilot your revenue and costs per order, or a cost per purchase / ROAS target." };
  if (e.currency !== currency) throw new CurrencyError(`The offer's economics are in ${e.currency}; this account reports in ${currency}. Add economics in ${currency}; no conversion is assumed.`);
  if (e.costsKnown) {
    const before = contributionBeforeAds(e);
    const maxCpp = before - e.desiredContributionMinor;
    if (maxCpp <= 0n) return { currency, contributionBeforeAdsMinor: before, maxCppMinor: 0n, minRoas: null, minRoasRatio: null, basis: "verified", note: `At ${formatMoney(before, currency)} per order before ads, the desired ${formatMoney(e.desiredContributionMinor, currency)} leaves no room for ad spend.` };
    // owner targets can only make the bar stricter, never looser
    const cpp = e.targetCppMinor !== null && e.targetCppMinor < maxCpp ? e.targetCppMinor : maxCpp;
    const roasFromCpp = Number(e.revenueMinor) / Number(cpp);
    const minRoas = e.targetRoas !== null ? Math.max(e.targetRoas, roasFromCpp) : roasFromCpp;
    const fromCpp = { num: e.revenueMinor, den: cpp };
    const target = e.targetRoas !== null ? { num: BigInt(Math.round(e.targetRoas * 10_000)), den: 10_000n } : null;
    const minRoasRatio = target !== null && target.num * fromCpp.den > fromCpp.num * target.den ? target : fromCpp;
    return { currency, contributionBeforeAdsMinor: before, maxCppMinor: cpp, minRoas: round2(minRoas), minRoasRatio, basis: "verified", note: `Max cost per purchase ${formatMoney(cpp, currency)} = ${formatMoney(before, currency)} per order before ads - ${formatMoney(e.desiredContributionMinor, currency)} desired contribution.` };
  }
  if (e.targetCppMinor === null && e.targetRoas === null) return { currency, contributionBeforeAdsMinor: null, maxCppMinor: null, minRoas: null, minRoasRatio: null, basis: "missing", note: "Revenue is known but no costs or targets: profitability unverified." };
  const cpp = e.targetCppMinor ?? (e.targetRoas ? BigInt(Math.floor(Number(e.revenueMinor) / e.targetRoas)) : null);
  const roas = e.targetRoas ?? (cpp ? round2(Number(e.revenueMinor) / Number(cpp)) : null);
  return { currency, contributionBeforeAdsMinor: null, maxCppMinor: cpp, minRoas: roas, minRoasRatio: null, basis: "targets", note: "Using your approved targets; costs per order are not recorded, so profitability is unverified." };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface Window {
  spendMinor: bigint;
  purchases: number;
  valueMinor: bigint;
  /** Hours since the window ended; conversions younger than the lag may still arrive. */
  matured: boolean;
}

export interface Performance {
  cppMinor: bigint | null;
  roas: number | null;
  contributionMinor: bigint | null;
}

export function performance(w: Window, t: Thresholds): Performance {
  return {
    cppMinor: w.purchases > 0 ? w.spendMinor / BigInt(w.purchases) : null,
    roas: w.spendMinor > 0n ? round2(Number(w.valueMinor) / Number(w.spendMinor)) : null,
    contributionMinor: t.contributionBeforeAdsMinor !== null ? BigInt(w.purchases) * t.contributionBeforeAdsMinor - w.spendMinor : null,
  };
}

export interface MarginalResult {
  verdict: "expand" | "hold" | "reverse" | "insufficient_evidence";
  extraSpendMinor: bigint;
  extraPurchases: number;
  incrementalCppMinor: bigint | null;
  incrementalContributionMinor: bigint | null;
  explanation: string;
}

/**
 * Did the latest spend increase pay for itself? Compares a matured window after the increase with a
 * comparable matured window before it, scaled to the same number of days. Pooled ROAS can look fine
 * while the extra spend loses money; this looks only at the extra.
 */
export function marginal(before: Window & { days: number }, after: Window & { days: number }, t: Thresholds, opts: { minExtraSpendMinor: bigint; allowReverse: boolean }): MarginalResult {
  const c = t.currency;
  if (!before.matured || !after.matured) return { verdict: "insufficient_evidence", extraSpendMinor: 0n, extraPurchases: 0, incrementalCppMinor: null, incrementalContributionMinor: null, explanation: "Conversions are still maturing in one of the windows; revisit after the conversion lag." };
  if (before.days <= 0 || after.days <= 0) return { verdict: "insufficient_evidence", extraSpendMinor: 0n, extraPurchases: 0, incrementalCppMinor: null, incrementalContributionMinor: null, explanation: "Windows have no days." };
  // scale "before" to the length of "after"
  const scale = after.days / before.days;
  const baseSpend = BigInt(Math.round(Number(before.spendMinor) * scale));
  const basePurchases = before.purchases * scale;
  const extraSpend = after.spendMinor - baseSpend;
  const extraPurchases = round2(after.purchases - basePurchases);
  if (extraSpend < opts.minExtraSpendMinor) return { verdict: "insufficient_evidence", extraSpendMinor: extraSpend, extraPurchases, incrementalCppMinor: null, incrementalContributionMinor: null, explanation: `Only ${formatMoney(extraSpend > 0n ? extraSpend : 0n, c)} of extra spend so far; need at least ${formatMoney(opts.minExtraSpendMinor, c)} to judge the increase.` };
  const incCpp = extraPurchases > 0 ? BigInt(Math.round(Number(extraSpend) / extraPurchases)) : null;
  const incContribution = t.contributionBeforeAdsMinor !== null ? BigInt(Math.round(extraPurchases * Number(t.contributionBeforeAdsMinor))) - extraSpend : null;
  const cppText = incCpp !== null ? formatMoney(incCpp, c) : "no extra purchases";
  if (incContribution !== null) {
    if (incContribution < 0n) {
      return { verdict: opts.allowReverse ? "reverse" : "hold", extraSpendMinor: extraSpend, extraPurchases, incrementalCppMinor: incCpp, incrementalContributionMinor: incContribution,
        explanation: `The extra ${formatMoney(extraSpend, c)} brought ${extraPurchases} more purchase(s): incremental CPP ${cppText}, incremental contribution ${formatMoney(incContribution, c)}. ${opts.allowReverse ? "Reverse the increase." : "Hold: no further scaling."}` };
    }
    return { verdict: "expand", extraSpendMinor: extraSpend, extraPurchases, incrementalCppMinor: incCpp, incrementalContributionMinor: incContribution, explanation: `The extra ${formatMoney(extraSpend, c)} earned ${formatMoney(incContribution, c)} more contribution (incremental CPP ${cppText}).` };
  }
  // targets only: compare incremental CPP with the target
  if (t.maxCppMinor === null) return { verdict: "insufficient_evidence", extraSpendMinor: extraSpend, extraPurchases, incrementalCppMinor: incCpp, incrementalContributionMinor: null, explanation: "No cost per purchase limit to compare with; profitability unverified." };
  const ok = incCpp !== null && incCpp <= t.maxCppMinor;
  return { verdict: ok ? "expand" : opts.allowReverse ? "reverse" : "hold", extraSpendMinor: extraSpend, extraPurchases, incrementalCppMinor: incCpp, incrementalContributionMinor: null, explanation: `Incremental CPP ${cppText} vs the ${formatMoney(t.maxCppMinor, c)} limit (targets only; profitability unverified).` };
}

// ------------------------------------------------------------------------------- exact assessment

export const ASSESSMENT_VERSION = 1;
/** Days in an increase's frozen baseline and in its review window (the comparison is like for like). */
export const BASELINE_DAYS = 3;

export type BusinessVerdict = "increase_allowed" | "hold" | "reverse" | "no_further_increase" | "profit_unverified";
export type FailedCheck = "currency" | "costs_unknown" | "window" | "immature" | "coverage" | "no_spend_delta" | "min_evidence" | "no_lift" | "marginal_cpp" | "contribution" | "pooled_cpp" | "roas_floor" | "min_purchases";

export interface AssessWindow { days: number; spendMinor: bigint; purchases: number; valueMinor: bigint; matured: boolean; covered: boolean }

export interface IncreaseAssessment {
  version: number;
  verdict: BusinessVerdict;
  failed: FailedCheck[];
  extraSpendMinor: bigint | null;
  extraPurchases: number | null;
  marginalCpp: { spendMinor: bigint; purchases: number } | null;
  /** Display only; decides nothing. */
  marginalCppDisplayMinor: bigint | null;
  /** Display only; decides nothing. */
  pooledCppDisplayMinor: bigint | null;
  extraContributionMinor: bigint | null;
  explanation: string;
}

export function verdictWords(v: BusinessVerdict): string {
  return { increase_allowed: "Increase allowed", hold: "Hold", reverse: "Reverse", no_further_increase: "No further increase", profit_unverified: "Profit unverified" }[v];
}

/** n / d rounded half up, for display only. d > 0. */
const divRound = (n: bigint, d: bigint): bigint => (n >= 0n ? (2n * n + d) / (2n * d) : -((2n * -n + d) / (2n * d)));

/** Checks on the whole window after the increase, by integer cross-multiplication. */
export function pooledChecks(w: AssessWindow, t: Thresholds, minPurchases: number): FailedCheck[] {
  const failed: FailedCheck[] = [];
  if (t.maxCppMinor !== null && w.spendMinor > t.maxCppMinor * BigInt(w.purchases)) failed.push("pooled_cpp");
  if (t.minRoasRatio !== null && w.valueMinor * t.minRoasRatio.den < t.minRoasRatio.num * w.spendMinor) failed.push("roas_floor");
  if (w.purchases < minPurchases) failed.push("min_purchases");
  return failed;
}

const CHECK_WORDS: Record<FailedCheck, string> = {
  currency: "the offer economics are in another currency", costs_unknown: "per-order costs are not verified", window: "the two windows differ in length",
  immature: "conversions are still maturing", coverage: "the data does not cover the whole window", no_spend_delta: "spend did not rise", min_evidence: "the extra spend is too small to judge",
  no_lift: "the extra spend brought no extra purchases", marginal_cpp: "the extra purchases cost more than the limit", contribution: "the extra spend did not add contribution",
  pooled_cpp: "the whole window is over the cost per purchase limit", roas_floor: "ROAS is under the floor", min_purchases: "too few purchases in the window",
};

/**
 * One exact verdict on a spend increase: marginal (extra spend vs extra purchases against a comparable baseline), never the blended average.
 * Pure bigint arithmetic; nothing is rounded before a comparison.
 */
export function assessIncrease(i: { baseline: AssessWindow; after: AssessWindow; thresholds: Thresholds; currency: string; minPurchases: number; allowReverse: boolean }): IncreaseAssessment {
  const { baseline, after, thresholds: t, currency: c } = i;
  const extraSpend = after.spendMinor - baseline.spendMinor;
  const extraPurchases = after.purchases - baseline.purchases;
  const stop = (verdict: BusinessVerdict, check: FailedCheck, text: string): IncreaseAssessment => ({
    version: ASSESSMENT_VERSION, verdict, failed: [check], extraSpendMinor: extraSpend, extraPurchases, marginalCpp: null, marginalCppDisplayMinor: null,
    pooledCppDisplayMinor: null, extraContributionMinor: null, explanation: text,
  });
  if (t.currency !== c) return stop("profit_unverified", "currency", `Profit unverified: the offer economics are in ${t.currency} but this account reports in ${c}.`);
  if (t.basis !== "verified" || t.maxCppMinor === null || t.contributionBeforeAdsMinor === null) return stop("profit_unverified", "costs_unknown", "Profit unverified: the per-order costs are not verified, so no increase is judged.");
  const max = t.maxCppMinor;
  if (baseline.days !== after.days || baseline.days <= 0) return stop("hold", "window", "Hold: the windows compared are not the same length.");
  if (!baseline.matured || !after.matured) return stop("hold", "immature", "Hold: conversions are still maturing in one of the windows.");
  if (!baseline.covered || !after.covered) return stop("hold", "coverage", "Hold: the data does not cover the whole of both windows.");
  if (extraSpend <= 0n) return stop("hold", "no_spend_delta", "Hold: spend did not rise against the comparable baseline.");
  if (extraSpend < max) return stop("hold", "min_evidence", `Hold: only ${formatMoney(extraSpend, c)} of extra spend; at least ${formatMoney(max, c)} is needed to judge the increase.`);

  const failed: FailedCheck[] = [];
  const lift = extraPurchases > 0;
  const extraContribution = BigInt(extraPurchases) * t.contributionBeforeAdsMinor - extraSpend;
  if (!lift) failed.push("no_lift");
  if (lift && extraSpend > max * BigInt(extraPurchases)) failed.push("marginal_cpp");
  if (extraContribution <= 0n) failed.push("contribution");
  failed.push(...pooledChecks(after, t, i.minPurchases));

  const verdict: BusinessVerdict = !lift ? (i.allowReverse ? "reverse" : "no_further_increase")
    : extraContribution < 0n ? (i.allowReverse ? "reverse" : "hold")
    : failed.length > 0 ? "hold" : "increase_allowed";

  const marginalCppDisplayMinor = lift ? divRound(extraSpend, BigInt(extraPurchases)) : null;
  const pooledCppDisplayMinor = after.purchases > 0 ? divRound(after.spendMinor, BigInt(after.purchases)) : null;
  const head = lift
    ? `${formatMoney(extraSpend, c)} extra spend brought ${extraPurchases} extra purchase(s): marginal cost per purchase ${formatMoney(marginalCppDisplayMinor, c)} against a ${formatMoney(max, c)} limit, extra contribution ${formatMoney(extraContribution, c)}.`
    : `${formatMoney(extraSpend, c)} extra spend brought no extra purchases, so there is no marginal cost per purchase to report.`;
  const why = failed.length > 0 ? ` Failed: ${failed.map((f) => CHECK_WORDS[f]).join("; ")}.` : "";
  return {
    version: ASSESSMENT_VERSION, verdict, failed, extraSpendMinor: extraSpend, extraPurchases,
    marginalCpp: lift ? { spendMinor: extraSpend, purchases: extraPurchases } : null, marginalCppDisplayMinor, pooledCppDisplayMinor,
    extraContributionMinor: extraContribution, explanation: `${verdictWords(verdict)}: ${head}${why}`,
  };
}

// ------------------------------------------------------------------------------- storage

interface EconRow {
  offer_id: string; version: number; currency: string; revenue_minor: bigint; refund_bp: number; cogs_minor: bigint; payment_fee_minor: bigint;
  fulfillment_minor: bigint; desired_contribution_minor: bigint; costs_known: boolean; target_cpp_minor: bigint | null; target_roas: string | null; revenue_basis: "collected" | "meta_attributed";
  source: string; effective_date: string;
}

const toEcon = (r: EconRow): Economics => ({
  offerId: r.offer_id, version: r.version, currency: r.currency, revenueMinor: BigInt(r.revenue_minor), refundBp: r.refund_bp, cogsMinor: BigInt(r.cogs_minor),
  paymentFeeMinor: BigInt(r.payment_fee_minor), fulfillmentMinor: BigInt(r.fulfillment_minor), desiredContributionMinor: BigInt(r.desired_contribution_minor), costsKnown: r.costs_known,
  targetCppMinor: r.target_cpp_minor === null ? null : BigInt(r.target_cpp_minor), targetRoas: r.target_roas === null ? null : Number(r.target_roas),
  revenueBasis: r.revenue_basis, source: r.source, effectiveDate: String(r.effective_date),
});

export async function currentEconomics(db: Db, offerId: string): Promise<Economics | null> {
  const [r] = await db<EconRow[]>`select *, effective_date::text from offer_economics where offer_id = ${offerId} and superseded_at is null`;
  return r ? toEcon(r) : null;
}

/** One version of an offer's economics, superseded or not (kept so past decisions stay explainable). Null when it is not on record. */
export async function economicsVersion(db: Db, offerId: string, version: number): Promise<Economics | null> {
  const [r] = await db<EconRow[]>`select *, effective_date::text from offer_economics where offer_id = ${offerId} and version = ${version} order by created_at desc limit 1`;
  return r ? toEcon(r) : null;
}

export interface EconomicsInput {
  currency: string;
  market?: string | null;
  revenueMinor: bigint;
  refundBp?: number;
  cogsMinor?: bigint;
  paymentFeeMinor?: bigint;
  fulfillmentMinor?: bigint;
  desiredContributionMinor?: bigint;
  costsKnown: boolean;
  targetCppMinor?: bigint | null;
  targetRoas?: number | null;
  revenueBasis?: "collected" | "meta_attributed";
  source: string;
  effectiveDate?: string;
}

/** A new version; the previous one is kept (superseded) so past decisions stay explainable. */
export async function saveEconomics(db: Db, brandId: string, offerId: string, i: EconomicsInput, approvedBy: string): Promise<Economics> {
  minorUnitDigits(i.currency);
  const [offer] = await db<{ id: string }[]>`select id from offers where id = ${offerId} and brand_id = ${brandId}`;
  if (!offer) throw new Error("Offer not found for this brand");
  const [{ next }] = await db<{ next: number }[]>`select coalesce(max(version), 0) + 1 as next from offer_economics where offer_id = ${offerId}`;
  await db`update offer_economics set superseded_at = now() where offer_id = ${offerId} and superseded_at is null`;
  const [r] = await db<EconRow[]>`
    insert into offer_economics (brand_id, offer_id, version, currency, market, revenue_minor, refund_bp, cogs_minor, payment_fee_minor, fulfillment_minor,
      desired_contribution_minor, costs_known, target_cpp_minor, target_roas, revenue_basis, source, effective_date, approved_by)
    values (${brandId}, ${offerId}, ${next}, ${i.currency}, ${i.market ?? null}, ${i.revenueMinor}, ${i.refundBp ?? 0}, ${i.cogsMinor ?? 0n}, ${i.paymentFeeMinor ?? 0n},
      ${i.fulfillmentMinor ?? 0n}, ${i.desiredContributionMinor ?? 0n}, ${i.costsKnown}, ${i.targetCppMinor ?? null}, ${i.targetRoas ?? null}, ${i.revenueBasis ?? "collected"}, ${i.source},
      ${i.effectiveDate ?? new Date().toISOString().slice(0, 10)}, ${approvedBy})
    returning *, effective_date::text`;
  await audit(db, { brandId, actor: approvedBy, action: "economics.saved", target: offerId, detail: { version: next, currency: i.currency } });
  const e = toEcon(r);
  const [o] = await db<{ name: string }[]>`select name from offers where id = ${offerId}`;
  let th: Thresholds | null = null;
  try { th = thresholds(e, e.currency); } catch { th = null; }
  const m = (v: bigint | null | undefined) => (v === null || v === undefined ? "" : formatMoney(v, e.currency));
  await queueNotion(db, brandId, "offer_economics", `offer:${offerId}`, {
    title: o?.name ?? "Offer", version: next, price: m(e.revenueMinor), before_ads: th ? m(th.contributionBeforeAdsMinor) : "", profit_wanted: m(e.desiredContributionMinor),
    cpp_limit: th?.maxCppMinor != null ? m(th.maxCppMinor) : "not set", roas_floor: th?.minRoas ?? null, basis: th?.basis ?? "missing", source: e.source, effective_date: e.effectiveDate,
  });
  return e;
}
