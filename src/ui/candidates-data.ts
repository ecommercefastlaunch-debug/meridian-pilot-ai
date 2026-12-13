import type { Db } from "@/lib/db";
import { untrustedText } from "@/lib/untrusted";
import { signedReadUrl } from "@/media/storage";
import { accountSlots, hypothesisFor, sourceOff, BROAD_AUDIENCE, type Candidate } from "@/autopilot/discovery";
import { getSettings } from "@/autopilot/settings";
import { activeAuthorization } from "@/cycle/authorization";
import { organicLine } from "@/cycle/evidence";
import { manilaDate } from "@/cycle/clock";
import { amount, clock, dayLabel, when } from "@/ui/cycle/labels";
import { neutralAssetName, ownAssetName } from "@/library/names";
import { landingHost } from "@/reuse/instagram";

/**
 * "Next to test" on Creatives (Part 3, decision D20): what the noon plan would try next and why, read only. Every row is a
 * stored candidate (discovery_candidates) in the order the plan reads them (best rank first, ties by key), with its stored
 * route, organic sentence and blocked reason: nothing here ranks, scores, creates, approves, launches or reserves anything.
 * A post's, caption's, file's or Meta's words go through the one cleaner (lib/untrusted.ts) and are bounded; no internal id
 * or candidate key is ever a name. An Instagram picture is Meta's own address, returned for the owner's browser only: never
 * fetched, proxied or stored here, and never handed to the planner, a connector or the chat.
 */

export const NEXT_TO_TEST = "Next to test";
export const RETIRED_LABEL = "Retired, not retried automatically";
export const STATUS = { eligible: "Eligible", testing: "Testing", retired: RETIRED_LABEL } as const;
/** "Blocked: <reason>", the reason cleaned and clipped to 120 characters. */
export const blocked = (reason: string) => `Blocked: ${untrustedText(reason, 120) || "reason not recorded"}`;
export const SLOT_NEXT_PLAN = "Next plan";
export const SLOT_WAITING = "Waiting for a free slot";
/** "Tonight 10:30 PM": the stored start of a launch in tonight's reviewed plan. */
export const slotTonight = (startAt: Date) => `Tonight ${clock(startAt)}`;
export const REVIEW_CANDIDATE = "Review candidate";
export const NO_PREVIEW = "No preview";
export const SOURCE_LABEL = { drive: "Drive video", facebook: "Facebook post", instagram: "Instagram post" } as const;
/** Where the section's figures come from and when they were last read: "Meta and Google Drive, synced 6:02 PM". */
export const sourceLine = (syncedAt: Date | null, today: string) =>
  syncedAt ? `Meta and Google Drive, synced ${when(syncedAt, today)}` : "Meta and Google Drive, not synced yet";

export interface CandidateRow {
  key: string;
  /** Its place in this list, 1 first. */
  rank: number;
  /** Untrusted, cleaned, at most 80 characters; a neutral name when it has none of its own. */
  name: string;
  source: keyof typeof SOURCE_LABEL;
  /** "meta": Meta's own picture address, for the owner's browser only; "stored": our stored preview (a short-lived signed link). */
  thumb: { kind: "meta"; src: string } | { kind: "stored"; src: string } | null;
  /** The stored organic sentence, with its denominator (reach) or why it has none; null for a Drive video. */
  organic: string | null;
  /** The stored slot route the plan reads. */
  route: "ranked" | "explore";
  /** Paid results, apart from organic: "PHP 300 spent, 2 purchases"; null when nothing was paid or fetched. */
  paid: string | null;
  status: string;
  slot: string | null;
  /** The stored rank reasons, cleaned, at most 200 characters. */
  why: string;
  /** What a test of it would show (the stored one when it was planned or tested). */
  hypothesis: string | null;
}

const NAME_MAX = 80;
const WHY_MAX = 200;
const HYPOTHESIS_MAX = 300;
/** Candidates read before the statuses are known (the list is cut to `limit` after). */
const READ_MAX = 200;
const PAID_REASON = /^Earlier ads with this post/;
const clip = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n - 1)}…`);
const httpsOnly = (u: string | null | undefined): string | null => {
  if (!u) return null;
  try {
    return new URL(u).protocol === "https:" ? u : null;
  } catch {
    return null;
  }
};

/** The attributes of a candidate's picture: never a referrer, loaded only when it scrolls into view. */
export function thumbAttrs(src: string): { src: string; referrerPolicy: "no-referrer"; alt: ""; loading: "lazy" } {
  return { src, referrerPolicy: "no-referrer", alt: "", loading: "lazy" };
}

type Row = Candidate & { asset_name: string | null; asset_kind: string | null; asset_at: Date | null; thumbnail_key: string | null; thumbnail_url: string | null; ig_thumb: string | null; ig_at: Date | null };

/** Groups, each kept in the stored order: tonight's planned launches, then eligible, testing, blocked and retired candidates. */
const ORDER: Record<string, number> = { tonight: 0, eligible: 1, testing: 2, blocked: 3, tested: 4 };

/** The candidates next to test, for the chosen ad accounts, at most `limit`. Reads stored rows only. */
export async function nextToTest(tx: Db, brandId: string, accountIds: string[], now: Date, limit = 12): Promise<CandidateRow[]> {
  const rows = await tx<Row[]>`
    select c.id, c.key, c.source, c.asset_id, c.video_id, c.variant_id, c.post_id, c.offer_id, c.hook, c.rank::float as rank, c.reasons, c.status, c.blocked_reason, c.organic,
      a.name as asset_name, a.kind as asset_kind, coalesce(a.meta_created_at, a.created_at) as asset_at, a.thumbnail_key, a.thumbnail_url,
      ig.thumbnail_url as ig_thumb, ig.published_at as ig_at
    from discovery_candidates c
      left join library_assets a on a.id = c.asset_id and a.brand_id = c.brand_id
      left join lateral (select p.thumbnail_url, p.published_at from organic_posts p
        where c.source = 'instagram' and p.brand_id = c.brand_id and p.platform = 'instagram' and p.source_id = c.post_id
        order by p.last_seen_at desc limit 1) ig on true
    where c.brand_id = ${brandId} and c.status in ('eligible', 'blocked', 'testing', 'tested')
    order by c.rank desc, c.key limit ${READ_MAX}`;
  if (!rows.length) return [];
  const sources = (await getSettings(tx, brandId)).creativeSources;
  const today = manilaDate(now);

  // a launch in tonight's reviewed plan (published, not withdrawn or refused): its stored start, never a computed one
  const planned = new Map((await tx<{ key: string; start_at: Date; hypothesis: string | null }[]>`
    select distinct on (a.candidate_key) a.candidate_key as key, a.start_at, a.hypothesis
    from plan_actions a join daily_plans p on p.id = a.plan_id
    where a.brand_id = ${brandId} and a.ad_account_meta_id = any(${accountIds}) and p.cycle_date = ${today}
      and p.status in ('published', 'review_closed', 'executing', 'done') and a.kind = 'launch_test' and a.candidate_key is not null and a.start_at is not null
      and a.review_status in ('pending', 'approved') and a.exec_status in ('not_dispatched', 'deferred', 'dispatched', 'executed')
    order by a.candidate_key, a.start_at`).map((r) => [r.key, r]));

  // paid results of each candidate's tests in these accounts, per currency: only figures that were read (a test with no
  // recorded spend and no evidence has nothing to show, and a purchase count is shown only when every test has one)
  const paidRows = await tx<{ candidate_id: string; currency: string; spend: string; purchases: string; known: boolean }[]>`
    select candidate_id, currency, sum(greatest(spend_minor, coalesce((evidence->>'spendMinor')::bigint, 0)))::text as spend,
      sum(coalesce((evidence->>'purchases')::numeric, 0))::text as purchases, bool_and(evidence ? 'purchases') as known
    from discovery_tests
    where brand_id = ${brandId} and candidate_id = any(${rows.map((r) => r.id)}) and ad_account_meta_id = any(${accountIds}) and (spend_minor > 0 or evidence ? 'spendMinor')
    group by candidate_id, currency order by candidate_id, currency`;
  const paid = new Map<string, string[]>();
  for (const p of paidRows) {
    const n = Math.round(Number(p.purchases));
    paid.set(p.candidate_id, [...(paid.get(p.candidate_id) ?? []), `${amount(p.spend, p.currency)} spent${p.known ? `, ${n} purchase${n === 1 ? "" : "s"}` : ""}`]);
  }
  const testHypothesis = new Map((await tx<{ candidate_id: string; hypothesis: string }[]>`
    select distinct on (candidate_id) candidate_id, hypothesis from discovery_tests
    where brand_id = ${brandId} and candidate_id = any(${rows.map((r) => r.id)}) and ad_account_meta_id = any(${accountIds})
    order by candidate_id, created_at desc`).map((r) => [r.candidate_id, r.hypothesis]));

  // is there testing room in any chosen account under its standing authorization (accountSlots, as the plan counts it)?
  let open = 0;
  for (const acct of accountIds) {
    const auth = await activeAuthorization(tx, brandId, acct, now);
    if (!auth) continue;
    const [a] = await tx<{ currency: string | null }[]>`select ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id
      where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${acct}`;
    const currency = auth.currency ?? a?.currency;
    if (!currency) continue;
    open += (await accountSlots(tx, brandId, acct, currency, auth, now)).openSlots;
  }

  const offers = new Map((await tx<{ id: string; name: string; approved_urls: string[] }[]>`
    select id, name, approved_urls from offers where brand_id = ${brandId} and id = any(${[...new Set(rows.map((r) => r.offer_id).filter((x): x is string => !!x))]})`).map((o) => [o.id, o]));

  const out = await Promise.all(rows.map(async (c) => {
    const off = c.status === "eligible" ? sourceOff(c.source, sources) : null;
    const state = off ? "blocked" : c.status;
    const status = state === "tested" ? STATUS.retired : state === "testing" ? STATUS.testing : state === "blocked" ? blocked(off ?? c.blocked_reason ?? "") : STATUS.eligible;
    const plan = planned.get(c.key);
    const slot = state === "blocked" || state === "tested" ? null
      : plan ? (manilaDate(plan.start_at) === today ? slotTonight(plan.start_at) : `${dayLabel(manilaDate(plan.start_at))} ${clock(plan.start_at)}`)
      : state === "eligible" ? (open > 0 ? SLOT_NEXT_PLAN : SLOT_WAITING)
      : null;
    const own = ownAssetName(c.asset_name);
    const neutral = neutralAssetName(c.asset_kind ?? (c.source === "drive" ? null : c.source), c.asset_at ?? c.ig_at ?? null);
    const name = untrustedText(own || c.hook || neutral, NAME_MAX) || neutral;
    const line = organicLine(c);
    const reasons = Array.isArray(c.reasons) ? c.reasons.filter((r): r is string => typeof r === "string") : [];
    const paidParts = [...(paid.get(c.id) ?? []), ...reasons.filter((r) => PAID_REASON.test(r)).map((r) => untrustedText(r, WHY_MAX)).filter(Boolean)];
    const offer = c.offer_id ? offers.get(c.offer_id) : undefined;
    const stored = testHypothesis.get(c.id) ?? plan?.hypothesis ?? null;
    const hypothesis = stored
      ? clip(stored, HYPOTHESIS_MAX)
      : clip(hypothesisFor({
        source: c.source, name: own, hook: c.hook, offerName: untrustedText(offer?.name, 80) || "the offer", audienceName: BROAD_AUDIENCE.name,
        landingHost: c.source === "instagram" ? landingHost(offer?.approved_urls[0]) : null,
      }), HYPOTHESIS_MAX);
    // a Drive video or Facebook post: the library's own preview (our stored copy first, else Meta's address); an Instagram
    // post has no library row, so its picture is Meta's address as the organic sync stored it
    const metaPic = c.source === "instagram" ? httpsOnly(c.ig_thumb) : httpsOnly(c.thumbnail_url);
    const thumb: CandidateRow["thumb"] = c.source !== "instagram" && c.thumbnail_key ? { kind: "stored", src: await signedReadUrl(c.thumbnail_key, 900) }
      : metaPic ? { kind: "meta", src: metaPic } : null;
    const row: CandidateRow = {
      key: c.key, rank: 0, name, source: c.source === "post" ? "facebook" : c.source, thumb,
      organic: line.organic?.summary ? clip(line.organic.summary, WHY_MAX) : null, route: line.route,
      paid: paidParts.length ? paidParts.join(". ") : null, status, slot, why: untrustedText(reasons.join("; "), WHY_MAX), hypothesis,
    };
    return { row, order: plan && slot ? ORDER.tonight : ORDER[state] ?? 9, rank: c.rank };
  }));
  return out
    .sort((a, b) => a.order - b.order || b.rank - a.rank || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0))
    .slice(0, limit)
    .map((x, i) => ({ ...x.row, rank: i + 1 }));
}

/** When the section's sources were last read: the latest library sync of the chosen accounts or organic sync of the brand. */
export async function candidatesSyncedAt(tx: Db, brandId: string, accountIds: string[]): Promise<Date | null> {
  const [r] = await tx<{ at: Date | null }[]>`
    select greatest(
      (select max(last_success_at) from sync_state where brand_id = ${brandId} and ad_account_meta_id = any(${accountIds}) and kind like 'library_%'),
      (select max(last_success_at) from organic_sources where brand_id = ${brandId})) as at`;
  return r?.at ? new Date(r.at) : null;
}
