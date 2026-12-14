import type { Db } from "@/lib/db";
import { untrustedText } from "@/lib/untrusted";
import { CurrencyError, economicsVersion, thresholds, verdictWords, type BusinessVerdict } from "@/autopilot/economics";
import type { Role } from "@/server/auth";
import { adsManagerUrl } from "@/ui/format";
import { audienceName } from "@/cycle/audiences";
import { OBSERVED_LABEL } from "@/cycle/records";
import { editsLabel, waitingGap, waitingOnEdits, type EditsChecked } from "@/cycle/increases";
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

/**
 * The words for a stored verdict are Autopilot's own (`verdictWords`), so one verdict reads the same everywhere. The states it
 * has no word for are named here: an increase still being measured, one that was set back, and one with no figure to show.
 */
export const MEASURING = "Still measuring";
/**
 * An increase whose reverse ran, in words apart from Autopilot's "Reverse" (a reverse only proposed): "Set back to PHP 1,000/day
 * on Dec 8", with the record's own earlier budget and the day the reverse ran (the account's date; left out when not stored).
 */
export const reversedText = (previousMinor: bigint, currency: string, on: string | null) => `Set back to ${perDay(previousMinor, currency)}${on ? ` on ${shortDate(on)}` : ""}`;
/** An increase with no figure to show (its review expired, or it was held before it could be measured), with the stored reason. */
export const notMeasured = (reason: string | null) => `Not measured${reason ? `: ${untrustedText(reason, 160)}` : ""}`;
export const LIMIT_NOT_RECORDED = "limit not recorded";
const VERDICTS: BusinessVerdict[] = ["increase_allowed", "hold", "reverse", "no_further_increase", "profit_unverified"];
const isVerdict = (v: unknown): v is BusinessVerdict => typeof v === "string" && (VERDICTS as string[]).includes(v);

/** Who is looking: only an owner sees holds, moves not chosen or not run, and the cost per purchase limit (as Autopilot's "Held today"). */
export interface Viewer { role: Role; userId?: string | null }
const isOwner = (v: Viewer | undefined) => v?.role === "owner";

export interface CampaignLine { text: string; managed: boolean; evidenceHref: string | null }

const sign = (minor: bigint, currency: string) => (minor < 0n ? `-${amount(-minor, currency)}` : `+${amount(minor, currency)}`);
const count = (n: number) => (n < 0 ? `${n}` : `+${n}`);

/**
 * "Morning routine · Raised PHP 1,000/day → PHP 1,200/day on Dec 6 · +PHP 1,000 spend, +2 purchases · cost per extra purchase
 * PHP 500 (limit PHP 400) · Hold · Observed before and after": the record's own move and date, then its stored figures and
 * verdict. "now PHP X/day" follows the move only when the current budget differs from the record's new one. A figure that is
 * missing drops its part (never "null", never 0); "none" is said only when there were no extra purchases; the "Observed before
 * and after" label goes with a measured result only. `adsetName` names the ad set that owns the budget; `audienceName` a
 * second-audience or retargeting ad set's audience. `limit`: "hidden" leaves the limit out (not the owner), "not_recorded"
 * says it was not recorded with the increase.
 */
export function lineText(r: {
  budgetMinor: bigint; previousMinor: bigint; raisedOn: string; currency: string;
  extraSpendMinor: bigint | null; extraPurchases: number | null; incrementalCppMinor: bigint | null; maxCppMinor: bigint | null; verdict: string | null;
  audienceName?: string | null; adsetName?: string | null; currentMinor?: bigint | null; limit?: "hidden" | "not_recorded";
  /** How the review checked for edits outside Ads Pilot ("Edits checked by snapshots only"), shown with a measured result. */
  editsChecked?: string | null;
}): string {
  const c = r.currency;
  const parts: string[] = [];
  if (r.adsetName) parts.push(r.adsetName);
  if (r.audienceName) parts.push(r.audienceName);
  parts.push(`Raised ${perDay(r.previousMinor, c)} → ${perDay(r.budgetMinor, c)} on ${shortDate(r.raisedOn)}`);
  if (r.currentMinor !== undefined && r.currentMinor !== null && r.currentMinor !== r.budgetMinor) parts.push(`now ${perDay(r.currentMinor, c)}`);
  const measured = r.extraSpendMinor !== null;
  if (measured) parts.push(`${sign(r.extraSpendMinor!, c)} spend${r.extraPurchases !== null ? `, ${count(r.extraPurchases)} purchases` : ""}`);
  if (measured && r.extraPurchases !== null) {
    const limit = r.limit === "hidden" ? "" : r.maxCppMinor !== null ? ` (limit ${amount(r.maxCppMinor, c)})` : r.limit === "not_recorded" ? ` (${LIMIT_NOT_RECORDED})` : "";
    if (r.extraPurchases <= 0) parts.push(`cost per extra purchase: none${limit}`);
    else if (r.incrementalCppMinor !== null) parts.push(`cost per extra purchase ${amount(r.incrementalCppMinor, c)}${limit}`);
    // purchases above 0 with no stored cost: the part is left out, and the verdict says why
  }
  if (r.verdict) parts.push(r.verdict);
  if (measured) parts.push(OBSERVED_LABEL);
  if (measured && r.editsChecked) parts.push(r.editsChecked);
  return parts.join(" · ");
}

const big = (v: unknown): bigint | null => (v === null || v === undefined || v === "" || !/^-?\d+$/.test(String(v)) ? null : BigInt(String(v)));
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : null);

interface IncreaseRow {
  campaign: string; owner: string; owner_level: string; owner_name: string | null; current: bigint | null; previous_budget_minor: bigint; new_budget_minor: bigint; currency: string;
  effective_at: Date; account_timezone: string; status: string; status_reason: string | null; assessment: Record<string, unknown> | null; offer_id: string | null;
  economics_version: number | null; audience_ref: string | null; edits_checked: EditsChecked | null; resolved_at: Date | null;
  ad_account_meta_id: string; review_to: string; review_due_at: Date;
}

/** Memoized reads shared by every line of one call: a limit per (offer, version), an audience name per ref. */
function lookups(tx: Db, brandId: string) {
  const limits = new Map<string, Promise<bigint | null>>();
  const audiences = new Map<string, Promise<string | null>>();
  return {
    /** The cost per purchase limit of the economics version the record names; null when none was recorded or it cannot be read. */
    limit(r: Pick<IncreaseRow, "offer_id" | "economics_version" | "currency">): Promise<bigint | null> {
      if (!r.offer_id || r.economics_version === null) return Promise.resolve(null);
      const k = `${r.offer_id}:${r.economics_version}:${r.currency}`;
      if (!limits.has(k)) limits.set(k, (async () => {
        const econ = await economicsVersion(tx, r.offer_id!, r.economics_version!);
        if (!econ) return null;
        try { return thresholds(econ, r.currency).maxCppMinor; } catch (e) {
          if (e instanceof CurrencyError) return null;
          throw e;
        }
      })());
      return limits.get(k)!;
    },
    /** The stored name of an approved audience ("<strategy>:<key>"), labelled as retargeting when it is; null for broad. */
    audience(ref: string | null): Promise<string | null> {
      if (!ref || ref === "broad") return Promise.resolve(null);
      if (!audiences.has(ref)) audiences.set(ref, (async () => {
        const [strategy, key] = ref.split(":");
        const [a] = await tx<{ name: string; funnel: string }[]>`select name, funnel from launch_audiences where brand_id = ${brandId} and strategy = ${strategy} and key = ${key ?? ""}
          order by created_at desc limit 1`;
        return `${a?.funnel === "retargeting" ? "Retargeting audience" : "Audience"}: ${audienceName(a?.name)}`;
      })());
      return audiences.get(ref)!;
    },
  };
}

/** The verdict words and whether the stored figures may be shown (never for an expired review or an increase held unmeasured). */
function verdictOf(r: IncreaseRow, waiting: string[] | null = null): { words: string; figures: boolean } {
  const v = r.assessment?.verdict;
  switch (r.status) {
    // due but waiting on edits outside Ads Pilot that could not be checked: the dates, never "still measuring" past its date
    case "unresolved": return { words: waiting?.length ? waitingGap(waiting) : MEASURING, figures: false };
    case "expired": return { words: notMeasured(r.status_reason), figures: false };
    case "reversed": return {
      words: reversedText(BigInt(r.previous_budget_minor), r.currency, r.resolved_at ? localDate(r.account_timezone, new Date(r.resolved_at)) : null), figures: !!r.assessment,
    };
    default: // passed, held
      if (!r.assessment || !isVerdict(v)) return { words: notMeasured(r.status_reason), figures: false };
      return { words: verdictWords(v), figures: true };
  }
}

/**
 * One line per campaign of these accounts (or only `campaignMetaId`), keyed by campaign meta id: a managed campaign's last
 * increase (on the campaign or one of its ad sets) with the stored result, or that it has none yet; a monitor-only campaign
 * says it is not managed. Only an owner sees the cost per purchase limit.
 */
export async function campaignLines(tx: Db, brandId: string, accountIds: string[], now: Date, o: { viewer?: Viewer; campaignMetaId?: string } = {}): Promise<Map<string, CampaignLine>> {
  const out = new Map<string, CampaignLine>();
  if (!accountIds.length) return out;
  const only = o.campaignMetaId ?? null;
  const campaigns = await tx<{ meta_id: string; management: string; daily_budget_minor: bigint | null; is_budget_owner: boolean; currency: string | null }[]>`
    select o.meta_id, o.management, o.daily_budget_minor, o.is_budget_owner, a.currency
    from meta_objects o left join lateral (select ma.currency from asset_grants ag join meta_assets ma on ma.id = ag.asset_id
      where ag.brand_id = o.brand_id and ag.kind = 'ad_account' and ag.meta_id = o.ad_account_meta_id limit 1) a on true
    where o.brand_id = ${brandId} and o.level = 'campaign' and o.ad_account_meta_id = any(${accountIds}) and (${only}::text is null or o.meta_id = ${only})`;
  // the last increase of each campaign: on the campaign itself (campaign budget) or on one of its own ad sets
  const increases = await tx<IncreaseRow[]>`
    select distinct on (o.campaign_meta_id) o.campaign_meta_id as campaign, r.budget_owner_meta_id as owner, o.level as owner_level, o.name as owner_name, o.daily_budget_minor as current,
      r.previous_budget_minor, r.new_budget_minor, r.currency, r.effective_at, r.account_timezone, r.status, r.status_reason, r.assessment, r.offer_id, r.economics_version, r.audience_ref,
      r.edits_checked, r.resolved_at, r.ad_account_meta_id, to_char(r.review_to, 'YYYY-MM-DD') as review_to, r.review_due_at
    from increase_records r join meta_objects o on o.brand_id = r.brand_id and o.meta_id = r.budget_owner_meta_id and o.ad_account_meta_id = r.ad_account_meta_id
    where r.brand_id = ${brandId} and r.ad_account_meta_id = any(${accountIds}) and o.level in ('campaign', 'adset') and o.campaign_meta_id is not null
      and (${only}::text is null or o.campaign_meta_id = ${only})
    order by o.campaign_meta_id, r.effective_at desc, r.created_at desc, r.id desc`;
  const last = new Map(increases.map((r) => [r.campaign, r]));
  const look = lookups(tx, brandId);
  const owner = isOwner(o.viewer);
  for (const c of campaigns) {
    if (c.management !== "managed") { out.set(c.meta_id, { text: NOT_MANAGED, managed: false, evidenceHref: null }); continue; }
    const evidenceHref = `/b/${brandId}/campaigns/${encodeURIComponent(c.meta_id)}#evidence`;
    const r = last.get(c.meta_id);
    if (!r) {
      const budget = c.is_budget_owner && c.daily_budget_minor !== null && c.currency ? `${perDay(c.daily_budget_minor, c.currency)} · ` : "";
      out.set(c.meta_id, { text: `${budget}${NO_INCREASE}`, managed: true, evidenceHref });
      continue;
    }
    // the hour matters only for an unresolved increase whose review is due and waits on unchecked dates
    const waiting = r.status === "unresolved" ? await waitingOnEdits(tx, {
      brandId, adAccountMetaId: r.ad_account_meta_id, effectiveAt: new Date(r.effective_at), accountTimezone: r.account_timezone, reviewTo: r.review_to, reviewDueAt: new Date(r.review_due_at),
    }, now) : null;
    const v = verdictOf(r, waiting);
    const a = v.figures ? r.assessment ?? {} : {};
    const limit = v.figures && owner ? await look.limit(r) : null;
    out.set(c.meta_id, {
      managed: true, evidenceHref,
      text: lineText({
        budgetMinor: BigInt(r.new_budget_minor), previousMinor: BigInt(r.previous_budget_minor), currentMinor: r.current === null ? null : BigInt(r.current),
        raisedOn: localDate(r.account_timezone, new Date(r.effective_at)), currency: r.currency,
        extraSpendMinor: v.figures ? big(a.extraSpendMinor) : null, extraPurchases: v.figures ? numOrNull(a.extraPurchases) : null,
        incrementalCppMinor: v.figures ? big(a.marginalCppDisplayMinor) ?? big(a.incrementalCppMinor) : null,
        maxCppMinor: limit, limit: !owner ? "hidden" : limit === null ? "not_recorded" : undefined, verdict: v.words,
        adsetName: r.owner_level === "adset" ? untrustedText(r.owner_name, 60) || "An ad set" : null,
        audienceName: await look.audience(r.audience_ref), editsChecked: v.figures ? editsLabel(r.edits_checked) : null,
      }),
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ the evidence section

/** What became of each decision, in plain words (the record's disposition). A veto is worded by whose choice it was. */
export const DISPOSITION: Record<string, string> = {
  ran: "Ran", vetoed: "Not run: it was disapproved", removed: "Removed before it ran", skipped: "Skipped", cancelled: "Cancelled", expired: "Expired, not run",
  failed: "Failed", held: "Held", omitted: "Not chosen", refused: "Refused", judged: "Test judged", retired: "Test retired",
};
export const VETOED_BY_YOU = "Not run: you disapproved it";
/** A change that ran with no choice recorded: it ran on the standing authorization because nobody disapproved it. */
export const SILENCE = "No one disapproved it before the review closed";

export interface EvidenceItem {
  /** "Dec 6, 10:02 PM", Manila. */
  when: string;
  /** The ad set and the stored reason. */
  text: string;
  /** What became of it (DISPOSITION), with the stored reason when it did not run. */
  status: string;
  /** The stored figures in plain words, e.g. "Spend PHP 1,000 · Purchases 2". The limit is the owner's only. */
  figures: string | null;
  /** "Checks not passed: cost per extra purchase". */
  failedChecks: string | null;
  /** The choice as the record stored it: who ("You" for the viewer), what, where and when; or that nobody disapproved it. */
  choice: string | null;
  /** The receipt in plain words; Meta's ids are not shown as text. */
  receipt: string | null;
  /** "Open in Ads Manager", built from the stored account and object ids of the action. */
  adsManagerHref: string | null;
  /** A second-audience or retargeting ad set names its audience. */
  audience: string | null;
}

const FIGURES: Array<[string, string, "money" | "count" | "ratio", boolean]> = [
  ["spendMinor", "Spend", "money", false], ["purchases", "Purchases", "count", false], ["cppMinor", "Cost per purchase", "money", false], ["extraSpendMinor", "Extra spend", "money", false],
  ["extraPurchases", "Extra purchases", "count", false], ["incrementalCppMinor", "Cost per extra purchase", "money", false], ["maxCppMinor", "Cost per purchase limit", "money", true],
  ["minRoas", "ROAS floor", "ratio", true], ["amountMinor", "Amount", "money", false], ["spendImpactMinor", "Budget effect", "money", false],
];

/** The labels a stored result may carry for how its edits were checked (never free text). */
const EDITS_LABELS = new Set([editsLabel("activity"), editsLabel("snapshots")]);

const whenText = (d: Date) => `${shortDate(manilaDate(d))}, ${clock(d)}`;

/** The stored figures; `owner` false leaves out what comes from the offer's economics (the limit and the ROAS floor). */
function figuresText(e: Record<string, unknown>, currency: string | null, owner: boolean): string | null {
  const src: Record<string, unknown> = { ...e, ...(e.figures && typeof e.figures === "object" ? e.figures as Record<string, unknown> : {}) };
  const out: string[] = [];
  for (const [k, label, kind, economics] of FIGURES) {
    if (economics && !owner) continue;
    const v = src[k];
    if (kind === "money") {
      const m = big(v);
      if (m !== null && !(k === "spendImpactMinor" && m === 0n)) out.push(`${label} ${k === "spendImpactMinor" ? `${sign(m, currency ?? "PHP")}/day` : amount(m, currency)}`);
    } else if (kind === "count") { const n = numOrNull(v); if (n !== null) out.push(`${label} ${n}`); }
    else { const n = numOrNull(v); if (n !== null) out.push(`${label} ${n.toFixed(2)}`); }
  }
  // a measured result carries its fixed label
  if (isVerdict(src.verdict)) {
    const edits = typeof src.editsChecked === "string" && EDITS_LABELS.has(src.editsChecked) ? ` · ${src.editsChecked}` : "";
    out.push(`${verdictWords(src.verdict)} · ${OBSERVED_LABEL}${edits}`);
  }
  return out.length ? out.join(" · ") : null;
}

const CHOICE: Record<string, string> = { approve: "approved", disapprove: "disapproved" };
/** Only an owner sees holds, moves not chosen and actions that did not run; everyone else sees the changes that ran. */
const OWNER_KEYS = ["cycle:", "cycle-not:", "cycle-hold:", "cycle-omit:", "cycle-test:"];
const MEMBER_KEYS = ["cycle:"];

/**
 * The last decisions of the campaign's own ad sets (and the campaign itself, for a campaign budget), newest first, at most
 * `limit`. An owner sees changes that ran, holds, actions that did not run (vetoed, removed, skipped, cancelled, expired,
 * failed), moves not chosen and judged tests; anyone else only the changes that ran (what the plans on Autopilot show them),
 * without the limit. Each with its stored reason and figures, failed checks, the choice as recorded and the receipt.
 */
export async function campaignEvidence(tx: Db, brandId: string, campaignMetaId: string, o: { viewer: Viewer; limit?: number }): Promise<EvidenceItem[]> {
  const owner = isOwner(o.viewer);
  const limit = o.limit ?? 10;
  const [campaign] = await tx<{ meta_id: string; name: string }[]>`select meta_id, name from meta_objects where brand_id = ${brandId} and level = 'campaign' and meta_id = ${campaignMetaId}`;
  if (!campaign) return [];
  const adsets = await tx<{ meta_id: string; name: string }[]>`select meta_id, name from meta_objects where brand_id = ${brandId} and level = 'adset' and campaign_meta_id = ${campaignMetaId}`;
  const names = new Map<string, string>([[campaign.meta_id, campaign.name], ...adsets.map((a) => [a.meta_id, a.name] as [string, string])]);
  const ids = [...names.keys()];
  const prefixes = owner ? OWNER_KEYS : MEMBER_KEYS;
  const rows = await tx<{ key: string; status: string; status_reason: string | null; adset_meta_id: string | null; rationale: string; currency: string | null; evidence: Record<string, unknown>; created_at: Date }[]>`
    select key, status, status_reason, adset_meta_id, rationale, currency, evidence, created_at from autopilot_decisions
    where brand_id = ${brandId} and (adset_meta_id = any(${ids}) or (adset_meta_id is null and campaign_meta_id = ${campaignMetaId}))
      and exists (select 1 from unnest(${prefixes}::text[]) p where starts_with(key, p))
    order by created_at desc, key desc limit ${limit}`;
  if (!rows.length) return [];
  const linkOf = (e: Record<string, unknown>) => (e.links && typeof e.links === "object" ? e.links as Record<string, unknown> : {});
  const actionIds = [...new Set(rows.map((r) => linkOf(r.evidence).actionId).filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/.test(x)))];
  // the approve/disapprove events on each linked action (its own, or one for its whole plan), newest first: the record stores the
  // choice and its time, not who; who is read from the event behind the STORED choice (F17), never simply the latest one
  const choices = actionIds.length ? await tx<{ action: string; choice: string; via: string; at: Date; user_id: string | null; who: string | null }[]>`
    select a.id as action, e.choice, e.via, e.at, e.user_id, u.name as who
    from plan_actions a join plan_review_events e on e.plan_id = a.plan_id and e.brand_id = a.brand_id and (e.action_id = a.id or e.action_id is null)
      left join users u on u.id = e.user_id
    where a.brand_id = ${brandId} and a.id = any(${actionIds}) and e.choice in ('approve', 'disapprove')
    order by a.id, e.at desc, e.created_at desc` : [];
  const eventsOf = (actionId: string) => choices.filter((c) => c.action === actionId);
  /** The event behind a stored choice: the same choice at the stored time (to the second), else the latest of that choice before it. */
  const eventBehind = (actionId: string, choice: string, at: Date | null) => {
    const same = eventsOf(actionId).filter((c) => c.choice === choice);
    if (!at) return same[0];
    return same.find((c) => Math.abs(new Date(c.at).getTime() - at.getTime()) < 1000) ?? same.find((c) => new Date(c.at) <= at);
  };
  const actions = actionIds.length ? await tx<{ id: string; receipt: Record<string, unknown> | null; ad_account_meta_id: string; meta_id: string | null; campaign_meta_id: string | null }[]>`
    select id, receipt, ad_account_meta_id, meta_id, campaign_meta_id from plan_actions where brand_id = ${brandId} and id = any(${actionIds})` : [];
  const actionOf = new Map(actions.map((r) => [r.id, r]));
  // second-audience and retargeting test ad sets of this campaign, by their stored audience
  const tests = await tx<{ adset_meta_id: string; audience_ref: string }[]>`
    select distinct on (adset_meta_id) adset_meta_id, audience_ref from discovery_tests
    where brand_id = ${brandId} and adset_meta_id = any(${ids}) and audience_ref is not null and audience_ref <> 'broad' order by adset_meta_id, created_at desc`;
  const look = lookups(tx, brandId);
  const audience = new Map<string, string | null>();
  for (const t of tests) audience.set(t.adset_meta_id, await look.audience(t.audience_ref));

  return rows.map((r) => {
    const e = r.evidence ?? {};
    const links = linkOf(e);
    const disposition = typeof e.disposition === "string" ? e.disposition : r.key.startsWith("cycle:") ? "ran" : null;
    const target = untrustedText(names.get(r.adset_meta_id ?? campaign.meta_id), 80) || "An ad set";
    const reason = untrustedText(r.rationale, 300);
    const actionId = typeof links.actionId === "string" ? links.actionId : null;
    // the choice as the record stored it (its links), else, for an older record without one, the latest event
    const review = links.review && typeof links.review === "object" ? links.review as Record<string, unknown> : null;
    const storedChoice = review && (review.choice === "approve" || review.choice === "disapprove") ? review.choice as string : null;
    const storedAt = review && typeof review.at === "string" && !Number.isNaN(Date.parse(review.at)) ? new Date(review.at) : null;
    const ev = !actionId ? undefined : storedChoice ? eventBehind(actionId, storedChoice, storedAt) : review ? undefined : eventsOf(actionId)[0];
    const mine = !!ev && !!o.viewer.userId && ev.user_id === o.viewer.userId;
    const notRun = disposition && !["ran", "held", "judged", "retired"].includes(disposition);
    // a veto's label already says it was disapproved: its stored reason ("Disapproved") is not repeated
    const why = notRun && disposition !== "vetoed" && r.status_reason ? untrustedText(r.status_reason, 200) : "";
    const label = disposition === "vetoed" && mine && ev?.choice === "disapprove" ? VETOED_BY_YOU : DISPOSITION[disposition ?? ""] ?? (r.status === "held" ? DISPOSITION.held : "Recorded");
    const status = `${label}${why && why !== reason ? `: ${why}` : ""}`;
    const failed = Array.isArray(e.failedChecks) ? e.failedChecks.filter((x): x is string => typeof x === "string").map((x) => untrustedText(x, 60)).filter(Boolean) : [];
    // the choice as the record stored it; who made it from the event behind it ("You" for the viewer)
    const stored = storedChoice && review
      ? { choice: storedChoice, via: review.via === "chat" ? "chat" : "app", at: storedAt }
      : !review && ev ? { choice: ev.choice, via: ev.via === "chat" ? "chat" : "app", at: new Date(ev.at) } : null;
    const who = mine ? "You" : untrustedText(ev?.who, 60) || "Someone";
    const choice = stored
      ? `${who} ${CHOICE[stored.choice]} ${stored.via === "chat" ? "in chat" : "in the app"}${stored.at ? `, ${whenText(stored.at)}` : ""}`
      : disposition === "ran" && actionId ? SILENCE : null;
    const act = actionId ? actionOf.get(actionId) : undefined;
    const rc = act?.receipt ?? null;
    const receiptParts = rc ? [typeof rc.detail === "string" ? untrustedText(rc.detail, 200) : "", typeof rc.at === "string" && !Number.isNaN(Date.parse(rc.at)) ? `sent ${whenText(new Date(rc.at))}` : ""].filter(Boolean) : [];
    // Ads Manager opens on the change's campaign (the helper selects campaigns), from the stored ids only
    const adsManagerHref = act && rc ? adsManagerUrl(act.ad_account_meta_id, act.campaign_meta_id ?? campaign.meta_id) : null;
    return {
      when: whenText(new Date(r.created_at)),
      text: `${target}: ${reason || "no reason recorded"}`,
      status,
      figures: figuresText(e, r.currency, owner),
      failedChecks: failed.length ? `Checks not passed: ${failed.join(", ")}` : null,
      choice,
      receipt: receiptParts.length ? receiptParts.join(" · ") : null,
      adsManagerHref,
      audience: r.adset_meta_id ? audience.get(r.adset_meta_id) ?? null : null,
    };
  });
}
