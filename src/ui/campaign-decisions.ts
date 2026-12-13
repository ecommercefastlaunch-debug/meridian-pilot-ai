import type { Db } from "@/lib/db";
import { untrustedText } from "@/lib/untrusted";
import { CurrencyError, economicsVersion, thresholds } from "@/autopilot/economics";
import { audienceName } from "@/cycle/audiences";
import { OBSERVED_LABEL } from "@/cycle/records";
import { editsLabel, type EditsChecked } from "@/cycle/increases";
import { localDate } from "@/domain/slots";
import { amount, clock, perDay, shortDate } from "@/ui/cycle/labels";
import { manilaDate } from "@/cycle/clock";

/**
 * Campaigns (Part 3, decision D19), read only: under each managed campaign one line with its last budget increase and the
 * result the increase record stored, and on the campaign page an "Evidence" section with the last decision records of its
 * ad sets. Nothing here approves, changes, launches or stores anything, and no figure is worked out again from insights: the
 * line reads the increase record (its budgets, its stored assessment and status) and the limit of the economics version the
 * record names; the evidence reads `autopilot_decisions` and the plan action each record links to. Every query is scoped to
 * the brand and to the campaign's own ad sets. Names, reasons and receipt text are untrusted: cleaned, bounded, shown as text.
 */

export const NOT_MANAGED = "Not managed by Ads Pilot";
export const SEE_EVIDENCE = "See evidence";
export const EVIDENCE_HEADING = "Evidence";
/** A managed campaign Ads Pilot has not raised yet. */
export const NO_INCREASE = "No budget increase by Ads Pilot yet";
export const NO_EVIDENCE = "No decisions recorded for this campaign's ad sets yet.";

/** The stored verdict of an increase, in plain words. */
export const VERDICT = {
  hold: "Hold: no further increase",
  no_further_increase: "No further increase",
  reverse: "Reverse proposed",
  reversed: "Reversed",
  increase_allowed: "Raise allowed",
  profit_unverified: "Profit unverified",
  measuring: "Still measuring",
} as const;
/** An increase with no figure to show (its review expired, or it was held before it could be measured), with the stored reason. */
export const notMeasured = (reason: string | null) => `Not measured${reason ? `: ${untrustedText(reason, 160)}` : ""}`;

export interface CampaignLine { text: string; managed: boolean; evidenceHref: string | null }

const sign = (minor: bigint, currency: string) => (minor < 0n ? `-${amount(-minor, currency)}` : `+${amount(minor, currency)}`);
const count = (n: number) => (n < 0 ? `${n}` : `+${n}`);

/**
 * "PHP 1,200/day · raised from PHP 1,000 on Dec 6 · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit
 * PHP 400) · Hold: no further increase · Observed before and after". A figure that is missing drops its part (never "null",
 * never 0), and the "Observed before and after" label goes with a measured result only. `audienceName` names a second-audience
 * or retargeting ad set's audience first.
 */
export function lineText(r: {
  budgetMinor: bigint; previousMinor: bigint; raisedOn: string; currency: string;
  extraSpendMinor: bigint | null; extraPurchases: number | null; incrementalCppMinor: bigint | null; maxCppMinor: bigint | null; verdict: string | null;
  audienceName?: string | null;
  /** How the review checked for edits outside Ads Pilot ("Edits checked by snapshots only"), shown with a measured result. */
  editsChecked?: string | null;
}): string {
  const c = r.currency;
  const parts: string[] = [];
  if (r.audienceName) parts.push(r.audienceName);
  parts.push(perDay(r.budgetMinor, c), `raised from ${amount(r.previousMinor, c)} on ${shortDate(r.raisedOn)}`);
  const measured = r.extraSpendMinor !== null;
  if (measured) parts.push(`${sign(r.extraSpendMinor!, c)} spend${r.extraPurchases !== null ? `, ${count(r.extraPurchases)} purchases` : ""}`);
  if (measured && r.extraPurchases !== null) {
    const limit = r.maxCppMinor !== null ? ` (limit ${amount(r.maxCppMinor, c)})` : "";
    if (r.extraPurchases <= 0 || r.incrementalCppMinor === null) parts.push(`cost per extra purchase: none${limit}`);
    else parts.push(`cost per extra purchase ${amount(r.incrementalCppMinor, c)}${limit}`);
  }
  if (r.verdict) parts.push(r.verdict);
  if (measured) parts.push(OBSERVED_LABEL);
  if (measured && r.editsChecked) parts.push(r.editsChecked);
  return parts.join(" · ");
}

const big = (v: unknown): bigint | null => (v === null || v === undefined || v === "" || !/^-?\d+$/.test(String(v)) ? null : BigInt(String(v)));
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : null);

interface IncreaseRow {
  campaign: string; owner: string; current: bigint | null; previous_budget_minor: bigint; new_budget_minor: bigint; currency: string; effective_at: Date; account_timezone: string;
  status: string; status_reason: string | null; assessment: Record<string, unknown> | null; offer_id: string | null; economics_version: number | null; audience_ref: string | null;
  edits_checked: EditsChecked | null;
}

/** The limit the increase was judged against: the cost per purchase limit of the economics version the record names; null without one. */
async function storedLimit(tx: Db, r: IncreaseRow): Promise<bigint | null> {
  if (!r.offer_id || r.economics_version === null) return null;
  const econ = await economicsVersion(tx, r.offer_id, r.economics_version);
  if (!econ) return null;
  try { return thresholds(econ, r.currency).maxCppMinor; } catch (e) {
    if (e instanceof CurrencyError) return null;
    throw e;
  }
}

/** The stored name of an approved audience ("<strategy>:<key>"), labelled as retargeting when it is; null for broad. */
async function audienceLabel(tx: Db, brandId: string, ref: string | null): Promise<string | null> {
  if (!ref || ref === "broad") return null;
  const [strategy, key] = ref.split(":");
  const [a] = await tx<{ name: string; funnel: string }[]>`select name, funnel from launch_audiences where brand_id = ${brandId} and strategy = ${strategy} and key = ${key ?? ""}
    order by created_at desc limit 1`;
  const name = audienceName(a?.name);
  return `${a?.funnel === "retargeting" ? "Retargeting audience" : "Audience"}: ${name}`;
}

/** The verdict words and whether the stored figures may be shown (never for an expired review or an increase held unmeasured). */
function verdictOf(r: IncreaseRow): { words: string; figures: boolean } {
  const v = typeof r.assessment?.verdict === "string" ? r.assessment.verdict : null;
  switch (r.status) {
    case "unresolved": return { words: VERDICT.measuring, figures: false };
    case "expired": return { words: notMeasured(r.status_reason), figures: false };
    case "reversed": return { words: VERDICT.reversed, figures: !!r.assessment };
    case "passed": return { words: VERDICT.increase_allowed, figures: !!r.assessment };
    default: // held
      if (!r.assessment || !v || !(v in VERDICT)) return { words: notMeasured(r.status_reason), figures: false };
      return { words: VERDICT[v as keyof typeof VERDICT], figures: true };
  }
}

/**
 * One line per campaign of these accounts, keyed by campaign meta id: a managed campaign's last increase (on the campaign or one
 * of its ad sets) with the stored result, or that it has none yet; a monitor-only campaign says it is not managed.
 */
export async function campaignLines(tx: Db, brandId: string, accountIds: string[], now: Date): Promise<Map<string, CampaignLine>> {
  void now; // the line is what the records say; nothing here depends on the hour
  const out = new Map<string, CampaignLine>();
  if (!accountIds.length) return out;
  const campaigns = await tx<{ meta_id: string; management: string; daily_budget_minor: bigint | null; is_budget_owner: boolean; currency: string | null }[]>`
    select o.meta_id, o.management, o.daily_budget_minor, o.is_budget_owner, a.currency
    from meta_objects o left join lateral (select ma.currency from asset_grants ag join meta_assets ma on ma.id = ag.asset_id
      where ag.brand_id = o.brand_id and ag.kind = 'ad_account' and ag.meta_id = o.ad_account_meta_id limit 1) a on true
    where o.brand_id = ${brandId} and o.level = 'campaign' and o.ad_account_meta_id = any(${accountIds})`;
  // the last increase of each campaign: on the campaign itself (campaign budget) or on one of its own ad sets
  const increases = await tx<IncreaseRow[]>`
    select distinct on (o.campaign_meta_id) o.campaign_meta_id as campaign, r.budget_owner_meta_id as owner, o.daily_budget_minor as current,
      r.previous_budget_minor, r.new_budget_minor, r.currency, r.effective_at, r.account_timezone, r.status, r.status_reason, r.assessment, r.offer_id, r.economics_version, r.audience_ref, r.edits_checked
    from increase_records r join meta_objects o on o.brand_id = r.brand_id and o.meta_id = r.budget_owner_meta_id and o.ad_account_meta_id = r.ad_account_meta_id
    where r.brand_id = ${brandId} and r.ad_account_meta_id = any(${accountIds}) and o.level in ('campaign', 'adset') and o.campaign_meta_id is not null
    order by o.campaign_meta_id, r.effective_at desc, r.created_at desc, r.id desc`;
  const last = new Map(increases.map((r) => [r.campaign, r]));
  for (const c of campaigns) {
    if (c.management !== "managed") { out.set(c.meta_id, { text: NOT_MANAGED, managed: false, evidenceHref: null }); continue; }
    const evidenceHref = `/b/${brandId}/campaigns/${encodeURIComponent(c.meta_id)}#evidence`;
    const r = last.get(c.meta_id);
    if (!r) {
      const budget = c.is_budget_owner && c.daily_budget_minor !== null && c.currency ? `${perDay(c.daily_budget_minor, c.currency)} · ` : "";
      out.set(c.meta_id, { text: `${budget}${NO_INCREASE}`, managed: true, evidenceHref });
      continue;
    }
    const v = verdictOf(r);
    const a = v.figures ? r.assessment ?? {} : {};
    out.set(c.meta_id, {
      managed: true, evidenceHref,
      text: lineText({
        budgetMinor: r.current !== null ? BigInt(r.current) : BigInt(r.new_budget_minor), previousMinor: BigInt(r.previous_budget_minor),
        raisedOn: localDate(r.account_timezone, new Date(r.effective_at)), currency: r.currency,
        extraSpendMinor: v.figures ? big(a.extraSpendMinor) : null, extraPurchases: v.figures ? numOrNull(a.extraPurchases) : null,
        incrementalCppMinor: v.figures ? big(a.marginalCppDisplayMinor) ?? big(a.incrementalCppMinor) : null,
        maxCppMinor: v.figures ? await storedLimit(tx, r) : null, verdict: v.words,
        audienceName: await audienceLabel(tx, brandId, r.audience_ref), editsChecked: v.figures ? editsLabel(r.edits_checked) : null,
      }),
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ the evidence section

/** What became of each decision, in plain words (the record's disposition). */
export const DISPOSITION: Record<string, string> = {
  ran: "Ran", vetoed: "Not run: you disapproved it", removed: "Removed before it ran", skipped: "Skipped", cancelled: "Cancelled", expired: "Expired, not run",
  failed: "Failed", held: "Held", omitted: "Not chosen", refused: "Refused", judged: "Test judged", retired: "Test retired",
};

export interface EvidenceItem {
  /** "Dec 6, 10:02 PM", Manila. */
  when: string;
  /** The ad set and the stored reason. */
  text: string;
  /** What became of it (DISPOSITION), with the stored reason when it did not run. */
  status: string;
  /** The stored figures in plain words, e.g. "Spend PHP 1,000 · Purchases 2 · Cost per purchase limit PHP 400". */
  figures: string | null;
  /** "Checks not passed: cost per extra purchase". */
  failedChecks: string | null;
  /** Who chose what, when and where ("RD approved in the app, Dec 6, 9:10 PM"), or that nobody disapproved it. */
  choice: string | null;
  /** The receipt in plain words; Meta's ids are not shown here. */
  receipt: string | null;
  /** A second-audience or retargeting ad set names its audience. */
  audience: string | null;
}

const FIGURES: Array<[string, string, "money" | "count" | "ratio"]> = [
  ["spendMinor", "Spend", "money"], ["purchases", "Purchases", "count"], ["cppMinor", "Cost per purchase", "money"], ["extraSpendMinor", "Extra spend", "money"],
  ["extraPurchases", "Extra purchases", "count"], ["incrementalCppMinor", "Cost per extra purchase", "money"], ["maxCppMinor", "Cost per purchase limit", "money"],
  ["minRoas", "ROAS floor", "ratio"], ["amountMinor", "Amount", "money"], ["spendImpactMinor", "Budget effect", "money"],
];

/** The labels a stored result may carry for how its edits were checked (never free text). */
const EDITS_LABELS = new Set([editsLabel("activity"), editsLabel("snapshots")]);

const whenText = (d: Date) => `${shortDate(manilaDate(d))}, ${clock(d)}`;

function figuresText(e: Record<string, unknown>, currency: string | null): string | null {
  const src: Record<string, unknown> = { ...e, ...(e.figures && typeof e.figures === "object" ? e.figures as Record<string, unknown> : {}) };
  const out: string[] = [];
  const verdict = typeof src.verdict === "string" && src.verdict in VERDICT ? VERDICT[src.verdict as keyof typeof VERDICT] : null;
  for (const [k, label, kind] of FIGURES) {
    const v = src[k];
    if (kind === "money") {
      const m = big(v);
      if (m !== null && !(k === "spendImpactMinor" && m === 0n)) out.push(`${label} ${k === "spendImpactMinor" ? `${sign(m, currency ?? "PHP")}/day` : amount(m, currency)}`);
    } else if (kind === "count") { const n = numOrNull(v); if (n !== null) out.push(`${label} ${n}`); }
    else { const n = numOrNull(v); if (n !== null) out.push(`${label} ${n.toFixed(2)}`); }
  }
  // a measured result carries its fixed label
  if (verdict) out.push(`${verdict} · ${OBSERVED_LABEL}${typeof src.editsChecked === "string" && EDITS_LABELS.has(src.editsChecked) ? ` · ${src.editsChecked}` : ""}`);
  return out.length ? out.join(" · ") : null;
}

const CHOICE: Record<string, string> = { approve: "approved", disapprove: "disapproved" };

/**
 * The last decisions of the campaign's own ad sets (and the campaign itself, for a campaign budget), newest first, at most
 * `limit`: changes that ran, holds, actions that did not run (vetoed, removed, skipped, cancelled, expired, failed), moves not
 * chosen and judged tests. Each with its stored reason and figures, failed checks, the owner's choice and the receipt.
 */
export async function campaignEvidence(tx: Db, brandId: string, campaignMetaId: string, limit = 10): Promise<EvidenceItem[]> {
  const [campaign] = await tx<{ meta_id: string; name: string }[]>`select meta_id, name from meta_objects where brand_id = ${brandId} and level = 'campaign' and meta_id = ${campaignMetaId}`;
  if (!campaign) return [];
  const adsets = await tx<{ meta_id: string; name: string }[]>`select meta_id, name from meta_objects where brand_id = ${brandId} and level = 'adset' and campaign_meta_id = ${campaignMetaId}`;
  const names = new Map<string, string>([[campaign.meta_id, campaign.name], ...adsets.map((a) => [a.meta_id, a.name] as [string, string])]);
  const ids = [...names.keys()];
  const rows = await tx<{ key: string; status: string; status_reason: string | null; adset_meta_id: string | null; rationale: string; currency: string | null; evidence: Record<string, unknown>; created_at: Date }[]>`
    select key, status, status_reason, adset_meta_id, rationale, currency, evidence, created_at from autopilot_decisions
    where brand_id = ${brandId} and (adset_meta_id = any(${ids}) or (adset_meta_id is null and campaign_meta_id = ${campaignMetaId}))
      and (starts_with(key, 'cycle:') or starts_with(key, 'cycle-not:') or starts_with(key, 'cycle-hold:') or starts_with(key, 'cycle-omit:') or starts_with(key, 'cycle-test:'))
    order by created_at desc, key desc limit ${limit}`;
  if (!rows.length) return [];
  const linkOf = (e: Record<string, unknown>) => (e.links && typeof e.links === "object" ? e.links as Record<string, unknown> : {});
  const actionIds = [...new Set(rows.map((r) => linkOf(r.evidence).actionId).filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/.test(x)))];
  // the owner's last choice on each linked action (its own event, or one for its whole plan), with who made it
  const choices = actionIds.length ? await tx<{ action: string; choice: string; via: string; at: Date; who: string | null }[]>`
    select distinct on (a.id) a.id as action, e.choice, e.via, e.at, u.name as who
    from plan_actions a join plan_review_events e on e.plan_id = a.plan_id and e.brand_id = a.brand_id and (e.action_id = a.id or e.action_id is null)
      left join users u on u.id = e.user_id
    where a.brand_id = ${brandId} and a.id = any(${actionIds}) and e.choice in ('approve', 'disapprove')
    order by a.id, e.at desc, e.created_at desc` : [];
  const choiceOf = new Map(choices.map((c) => [c.action, c]));
  const receipts = actionIds.length ? await tx<{ id: string; receipt: Record<string, unknown> | null }[]>`
    select id, receipt from plan_actions where brand_id = ${brandId} and id = any(${actionIds})` : [];
  const receiptOf = new Map(receipts.map((r) => [r.id, r.receipt]));
  // second-audience and retargeting test ad sets of this campaign, by their stored audience
  const tests = await tx<{ adset_meta_id: string; audience_ref: string }[]>`
    select distinct on (adset_meta_id) adset_meta_id, audience_ref from discovery_tests
    where brand_id = ${brandId} and adset_meta_id = any(${ids}) and audience_ref is not null and audience_ref <> 'broad' order by adset_meta_id, created_at desc`;
  const audience = new Map<string, string | null>();
  for (const t of tests) audience.set(t.adset_meta_id, await audienceLabel(tx, brandId, t.audience_ref));

  return rows.map((r) => {
    const e = r.evidence ?? {};
    const links = linkOf(e);
    const disposition = typeof e.disposition === "string" ? e.disposition : r.key.startsWith("cycle:") ? "ran" : null;
    const target = untrustedText(names.get(r.adset_meta_id ?? campaign.meta_id), 80) || "An ad set";
    const reason = untrustedText(r.rationale, 300);
    const notRun = disposition && !["ran", "held", "judged", "retired"].includes(disposition);
    const why = notRun && r.status_reason ? untrustedText(r.status_reason, 200) : "";
    const status = `${DISPOSITION[disposition ?? ""] ?? (r.status === "held" ? DISPOSITION.held : "Recorded")}${why && why !== reason ? `: ${why}` : ""}`;
    const failed = Array.isArray(e.failedChecks) ? e.failedChecks.filter((x): x is string => typeof x === "string").map((x) => untrustedText(x, 60)).filter(Boolean) : [];
    const actionId = typeof links.actionId === "string" ? links.actionId : null;
    const ch = actionId ? choiceOf.get(actionId) : undefined;
    const review = links.review && typeof links.review === "object" ? links.review as Record<string, unknown> : null;
    const choice = ch
      ? `${untrustedText(ch.who, 60) || "Someone"} ${CHOICE[ch.choice] ?? ch.choice} ${ch.via === "chat" ? "in chat" : "in the app"}, ${whenText(new Date(ch.at))}`
      : actionId || review ? "No one disapproved it before the review closed" : null;
    const rc = actionId ? receiptOf.get(actionId) : null;
    const receiptParts = rc ? [typeof rc.detail === "string" ? untrustedText(rc.detail, 200) : "", typeof rc.at === "string" && !Number.isNaN(Date.parse(rc.at)) ? `sent ${whenText(new Date(rc.at))}` : ""].filter(Boolean) : [];
    return {
      when: whenText(new Date(r.created_at)),
      text: `${target}: ${reason || "no reason recorded"}`,
      status,
      figures: figuresText(e, r.currency),
      failedChecks: failed.length ? `Checks not passed: ${failed.join(", ")}` : null,
      choice,
      receipt: receiptParts.length ? receiptParts.join(" · ") : null,
      audience: r.adset_meta_id ? audience.get(r.adset_meta_id) ?? null : null,
    };
  });
}
