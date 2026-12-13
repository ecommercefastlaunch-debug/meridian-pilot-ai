import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { untrustedText } from "@/lib/untrusted";
import { signedReadUrl } from "@/media/storage";
import { hypothesisFor, sourceOff, BROAD_AUDIENCE, type Candidate } from "@/autopilot/discovery";
import { getSettings } from "@/autopilot/settings";
import { activeAuthorization } from "@/cycle/authorization";
import { offeredCandidates, organicLine } from "@/cycle/evidence";
import { exploreOrder, type CandidateLine } from "@/cycle/moves";
import { manilaDate } from "@/cycle/clock";
import { amount, clock, dayLabel, when } from "@/ui/cycle/labels";
import { neutralAssetName, ownAssetName } from "@/library/names";
import { landingHost } from "@/reuse/instagram";

/**
 * "Next to test" on Creatives (Part 3, decision D20): what the noon plan would try next and why, read only. The rows the plan
 * would offer are the plan's own answer (`offeredCandidates`, the code the noon evidence runs): their keys, order, route and
 * the open slots. Tonight's planned launches come first, then those offered rows, then candidates testing, blocked and
 * retired, each read on its own so they never crowd the offered rows out. Nothing here ranks, scores, creates, approves,
 * launches or reserves anything. A post's, caption's, file's or Meta's words go through the one cleaner (lib/untrusted.ts)
 * and are bounded; no internal id or candidate key is ever a name. An Instagram picture is Meta's own address (https on
 * Meta's picture hosts only), returned for the owner's browser: never fetched, proxied or stored here, and never handed to
 * the planner, a connector or the chat.
 */

export const NEXT_TO_TEST = "Next to test";
export const RETIRED_LABEL = "Retired, not retried automatically";
export const STATUS = { eligible: "Eligible", testing: "Testing", retired: RETIRED_LABEL } as const;
/** "Blocked: <reason>", the reason cleaned and clipped to 120 characters. */
export const blocked = (reason: string) => `Blocked: ${untrustedText(reason, 120) || "reason not recorded"}`;
export const SLOT_NEXT_PLAN = "Next plan";
export const SLOT_WAITING = "Waiting for a free slot";
/** An offered candidate in an account with no standing authorization: nothing can launch, whatever its place. */
export const SLOT_NOT_SET_UP = "Testing is not set up for this account yet";
/** "Tonight 10:30 PM": the stored start of a launch in tonight's reviewed plan. */
export const slotTonight = (startAt: Date) => `Tonight ${clock(startAt)}`;
export const REVIEW_CANDIDATE = "Review candidate";
export const NO_PREVIEW = "No preview";
export const SOURCE_LABEL = { drive: "Drive video", facebook: "Facebook post", instagram: "Instagram post" } as const;
/** Shown on a row the plan reads on the exploration route. */
export const EXPLORE_NOTE = "New or unmeasured post: tried in a reserved slot";

export type RowGroup = "tonight" | "offered" | "testing" | "blocked" | "retired";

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
  /** The slot route the plan reads. */
  route: "ranked" | "explore";
  /** Paid results, apart from organic: "PHP 300 spent, 2 purchases"; null when nothing was paid or fetched. */
  paid: string | null;
  status: string;
  slot: string | null;
  /** The stored rank reasons other than the organic and paid sentences shown above, cleaned, at most 200 characters. */
  why: string;
  /** What a test of it would show (the plan's or the stored one). */
  hypothesis: string | null;
  /** Which part of the list it belongs to: "offered" rows are exactly the plan's offered lines, in the plan's order. */
  group: RowGroup;
}

const NAME_MAX = 80;
const WHY_MAX = 200;
const HYPOTHESIS_MAX = 300;
const PAID_REASON = /^Earlier ads with this post/;
const ORGANIC_REASON = /^Organic:/;
/** Meta's own picture hosts: an Instagram picture address anywhere else is not shown. */
const META_PICTURE_HOST = /(^|\.)(fbcdn\.net|cdninstagram\.com)$/i;
const clip = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n - 1)}…`);
const httpsUrl = (u: string | null | undefined): URL | null => {
  if (!u) return null;
  try {
    const x = new URL(u);
    return x.protocol === "https:" ? x : null;
  } catch {
    return null;
  }
};
/** An Instagram picture address, only when it is https on Meta's picture hosts. */
export const instagramPicture = (u: string | null | undefined): string | null => {
  const x = httpsUrl(u);
  return x && META_PICTURE_HOST.test(x.hostname) ? u! : null;
};

/** The attributes of a candidate's picture: never a referrer, loaded only when it scrolls into view. */
export function thumbAttrs(src: string): { src: string; referrerPolicy: "no-referrer"; alt: ""; loading: "lazy" } {
  return { src, referrerPolicy: "no-referrer", alt: "", loading: "lazy" };
}

const CANDIDATE_COLUMNS = "id, key, source, asset_id, video_id, variant_id, post_id, offer_id, hook, rank::float as rank, reasons, status, blocked_reason, organic";

/** One entry before its details are read: the candidate, which part of the list it is in, and its status and slot. */
interface Entry { c: Candidate; group: RowGroup; status: string; slot: string | null; line: CandidateLine | null; picked: boolean }

/**
 * The plan's answer for each chosen account, merged: its offered lines in its order (an account's lines after the previous
 * account's, a key listed once), and which of them today's open slots would take. The take mirrors allowedMoves
 * (src/cycle/moves.ts, section 5: `rankedTake`/`exploreTake`): ranked lines by rank, exploration lines by exploreOrder, the
 * exploration share being the plan's own `exploreSlots`. With no standing authorization nothing launches in that account.
 */
async function planAnswer(tx: Db, brandId: string, accountIds: string[], now: Date) {
  const lines: CandidateLine[] = [];
  const slot = new Map<string, string>();
  const better = (a: string | undefined, b: string) => (a === SLOT_NEXT_PLAN ? a : b === SLOT_NEXT_PLAN ? b : a === SLOT_WAITING ? a : b);
  for (const acct of accountIds) {
    let o: Awaited<ReturnType<typeof offeredCandidates>>;
    try {
      o = await offeredCandidates(tx, brandId, acct, now);
    } catch (e) {
      // an account not connected or not synced yet has no offer to show
      if (e instanceof UserError) continue;
      throw e;
    }
    const authorized = !!(await activeAuthorization(tx, brandId, acct, now));
    const ranked = [...o.lines].filter((x) => x.assetId || x.postId).sort((a, b) => a.rank - b.rank);
    const explore = ranked.filter((x) => (x.route ?? "ranked") === "explore").sort(exploreOrder);
    const byRank = ranked.filter((x) => (x.route ?? "ranked") !== "explore");
    const rankedTake = Math.min(byRank.length, o.openSlots - Math.min(o.exploreSlots, explore.length));
    const exploreTake = Math.min(explore.length, o.openSlots - Math.max(0, rankedTake));
    const chosen = new Set([...byRank.slice(0, Math.max(0, rankedTake)), ...explore.slice(0, Math.max(0, exploreTake))].map((x) => x.key));
    for (const l of o.lines) {
      if (!lines.some((x) => x.key === l.key)) lines.push(l);
      slot.set(l.key, better(slot.get(l.key), !authorized ? SLOT_NOT_SET_UP : chosen.has(l.key) ? SLOT_NEXT_PLAN : SLOT_WAITING));
    }
  }
  return { lines, slot };
}

/** The candidates next to test, for the chosen ad accounts, at most `limit` (plus any the open slots take). Reads stored rows only. */
export async function nextToTest(tx: Db, brandId: string, accountIds: string[], now: Date, limit = 12): Promise<CandidateRow[]> {
  const today = manilaDate(now);
  const sources = (await getSettings(tx, brandId)).creativeSources;
  const entries: Entry[] = [];
  const listed = new Set<string>();
  const add = (e: Entry) => { if (!listed.has(e.c.key)) { listed.add(e.c.key); entries.push(e); } };

  // 1. a launch in tonight's reviewed plan that will run (published, not withdrawn, refused or waiting on a material edit):
  // its stored start, never a computed one
  const planned = await tx<{ key: string; start_at: Date }[]>`
    select distinct on (a.candidate_key) a.candidate_key as key, a.start_at
    from plan_actions a join daily_plans p on p.id = a.plan_id
    where a.brand_id = ${brandId} and a.ad_account_meta_id = any(${accountIds}) and p.cycle_date = ${today}
      and p.status in ('published', 'review_closed', 'executing', 'done') and a.kind = 'launch_test' and a.candidate_key is not null and a.start_at is not null
      and a.review_status in ('pending', 'approved') and not (a.material_edit and a.review_status = 'pending')
      and a.exec_status in ('not_dispatched', 'deferred', 'dispatched', 'executed')
    order by a.candidate_key, a.start_at`;
  if (planned.length) {
    const starts = new Map(planned.map((r) => [r.key, new Date(r.start_at)]));
    const rows = await tx<Candidate[]>`select ${tx.unsafe(CANDIDATE_COLUMNS)} from discovery_candidates
      where brand_id = ${brandId} and key = any(${[...starts.keys()]}) and status in ('eligible', 'testing') order by rank desc, key`;
    for (const c of rows) {
      if (c.status === "eligible" && sourceOff(c.source, sources)) continue;
      const start = starts.get(c.key)!;
      const slot = manilaDate(start) === today ? slotTonight(start) : `${dayLabel(manilaDate(start))} ${clock(start)}`;
      add({ c, group: "tonight", status: c.status === "testing" ? STATUS.testing : STATUS.eligible, slot, line: null, picked: true });
    }
  }

  // 2. the plan's own offered lines, in its order, with its slot answer
  const plan = await planAnswer(tx, brandId, accountIds, now);
  if (plan.lines.length) {
    const byKey = new Map((await tx<Candidate[]>`select ${tx.unsafe(CANDIDATE_COLUMNS)} from discovery_candidates
      where brand_id = ${brandId} and key = any(${plan.lines.map((l) => l.key)})`).map((c) => [c.key, c]));
    for (const l of plan.lines) {
      const c = byKey.get(l.key);
      if (c) add({ c, group: "offered", status: STATUS.eligible, slot: plan.slot.get(l.key) ?? SLOT_WAITING, line: l, picked: plan.slot.get(l.key) === SLOT_NEXT_PLAN });
    }
  }

  // 3. testing, blocked (an eligible row whose source is switched off reads as the plan reads it) and retired, each on its own
  const testing = await tx<Candidate[]>`select ${tx.unsafe(CANDIDATE_COLUMNS)} from discovery_candidates
    where brand_id = ${brandId} and status = 'testing' order by rank desc, key limit ${limit}`;
  for (const c of testing) add({ c, group: "testing", status: STATUS.testing, slot: null, line: null, picked: false });
  const blockedRows = await tx<Candidate[]>`select ${tx.unsafe(CANDIDATE_COLUMNS)} from discovery_candidates
    where brand_id = ${brandId} and (status = 'blocked' or (status = 'eligible' and not (
      (source = 'drive' and 'drive' = any(${sources})) or (source = 'post' and 'posts' = any(${sources})) or (source = 'instagram' and 'instagram' = any(${sources})))))
    order by rank desc, key limit ${limit}`;
  for (const c of blockedRows) {
    const off = c.status === "eligible" ? sourceOff(c.source, sources) : null;
    if (c.status === "eligible" && !off) continue;
    add({ c, group: "blocked", status: blocked(off ?? c.blocked_reason ?? ""), slot: null, line: null, picked: false });
  }
  const retired = await tx<Candidate[]>`select ${tx.unsafe(CANDIDATE_COLUMNS)} from discovery_candidates
    where brand_id = ${brandId} and status = 'tested' order by rank desc, key limit ${limit}`;
  for (const c of retired) add({ c, group: "retired", status: STATUS.retired, slot: null, line: null, picked: false });

  // the cut, before anything else is read: rows the open slots take (and tonight's) always stay; the others fill up to `limit`
  // in list order, so neither a long offer nor old blocked rows push out what runs next
  const room = Math.max(0, limit - entries.filter((e) => e.picked).length);
  let taken = 0;
  const kept = entries.filter((e) => e.picked || taken++ < room);
  return details(tx, brandId, accountIds, kept);
}

type Detail = { id: string; asset_name: string | null; asset_kind: string | null; asset_at: Date | null; thumbnail_key: string | null; thumbnail_url: string | null; ig_thumb: string | null; ig_at: Date | null };

/** Names, pictures, paid results and hypotheses, read for the rows that are shown only. */
async function details(tx: Db, brandId: string, accountIds: string[], kept: Entry[]): Promise<CandidateRow[]> {
  if (!kept.length) return [];
  const ids = kept.map((e) => e.c.id);
  const more = new Map((await tx<Detail[]>`
    select c.id, a.name as asset_name, a.kind as asset_kind, coalesce(a.meta_created_at, a.created_at) as asset_at, a.thumbnail_key, a.thumbnail_url,
      ig.thumbnail_url as ig_thumb, ig.published_at as ig_at
    from discovery_candidates c
      left join library_assets a on a.id = c.asset_id and a.brand_id = c.brand_id
      left join lateral (select p.thumbnail_url, p.published_at from organic_posts p
        where c.source = 'instagram' and p.brand_id = c.brand_id and p.platform = 'instagram' and p.source_id = c.post_id
        order by p.last_seen_at desc limit 1) ig on true
    where c.brand_id = ${brandId} and c.id = any(${ids})`).map((r) => [r.id, r]));

  // paid results of each candidate's tests in these accounts, per currency: only figures that were read (a test with no
  // recorded spend and no evidence has nothing to show, and a purchase count is shown only when every test has one)
  const paidRows = await tx<{ candidate_id: string; currency: string; spend: string; purchases: string; known: boolean }[]>`
    select candidate_id, currency, sum(greatest(spend_minor, coalesce((evidence->>'spendMinor')::bigint, 0)))::text as spend,
      sum(coalesce((evidence->>'purchases')::numeric, 0))::text as purchases, bool_and(evidence ? 'purchases') as known
    from discovery_tests
    where brand_id = ${brandId} and candidate_id = any(${ids}) and ad_account_meta_id = any(${accountIds}) and (spend_minor > 0 or evidence ? 'spendMinor')
    group by candidate_id, currency order by candidate_id, currency`;
  const paid = new Map<string, string[]>();
  for (const p of paidRows) {
    const n = Math.round(Number(p.purchases));
    paid.set(p.candidate_id, [...(paid.get(p.candidate_id) ?? []), `${amount(p.spend, p.currency)} spent${p.known ? `, ${n} purchase${n === 1 ? "" : "s"}` : ""}`]);
  }
  // the hypothesis stored on the latest test, else on tonight's planned launch
  const testHypothesis = new Map((await tx<{ candidate_id: string; hypothesis: string }[]>`
    select distinct on (candidate_id) candidate_id, hypothesis from discovery_tests
    where brand_id = ${brandId} and candidate_id = any(${ids}) and ad_account_meta_id = any(${accountIds})
    order by candidate_id, created_at desc`).map((r) => [r.candidate_id, r.hypothesis]));
  const planHypothesis = new Map((await tx<{ key: string; hypothesis: string }[]>`
    select distinct on (a.candidate_key) a.candidate_key as key, a.hypothesis from plan_actions a
    where a.brand_id = ${brandId} and a.ad_account_meta_id = any(${accountIds}) and a.kind = 'launch_test' and a.hypothesis is not null
      and a.candidate_key = any(${kept.filter((e) => e.group === "tonight").map((e) => e.c.key)})
    order by a.candidate_key, a.created_at desc`).map((r) => [r.key, r.hypothesis]));
  const offers = new Map((await tx<{ id: string; name: string; approved_urls: string[] }[]>`
    select id, name, approved_urls from offers where brand_id = ${brandId} and id = any(${[...new Set(kept.map((e) => e.c.offer_id).filter((x): x is string => !!x))]})`).map((o) => [o.id, o]));

  return Promise.all(kept.map(async (e, i): Promise<CandidateRow> => {
    const c = e.c;
    const d = more.get(c.id);
    const own = ownAssetName(d?.asset_name);
    const neutral = neutralAssetName(d?.asset_kind ?? (c.source === "drive" ? null : c.source), d?.asset_at ?? d?.ig_at ?? null);
    // cleaned first, then the fallback: a name made only of what the cleaner removes is never shown empty
    const name = untrustedText(own, NAME_MAX) || untrustedText(c.hook, NAME_MAX) || neutral;
    const line = e.line ?? organicLine(c);
    const reasons = Array.isArray(c.reasons) ? c.reasons.filter((r): r is string => typeof r === "string") : [];
    const paidParts = [...(paid.get(c.id) ?? []), ...reasons.filter((r) => PAID_REASON.test(r)).map((r) => untrustedText(r, WHY_MAX)).filter(Boolean)];
    const offer = c.offer_id ? offers.get(c.offer_id) : undefined;
    const stored = e.line?.hypothesis ?? testHypothesis.get(c.id) ?? planHypothesis.get(c.key) ?? null;
    const hypothesis = stored
      ? clip(stored, HYPOTHESIS_MAX)
      : clip(hypothesisFor({
        source: c.source, name: own, hook: c.hook, offerName: untrustedText(offer?.name, 80) || "the offer", audienceName: BROAD_AUDIENCE.name,
        landingHost: c.source === "instagram" ? landingHost(offer?.approved_urls[0]) : null,
      }), HYPOTHESIS_MAX);
    // a Drive video or Facebook post: the library's own preview (our stored copy first, else Meta's address); an Instagram
    // post has no library row, so its picture is Meta's address as the organic sync stored it, on Meta's picture hosts only
    const metaPic = c.source === "instagram" ? instagramPicture(d?.ig_thumb) : httpsUrl(d?.thumbnail_url) ? d!.thumbnail_url : null;
    const thumb: CandidateRow["thumb"] = c.source !== "instagram" && d?.thumbnail_key ? { kind: "stored", src: await signedReadUrl(d.thumbnail_key, 900) }
      : metaPic ? { kind: "meta", src: metaPic } : null;
    return {
      key: c.key, rank: i + 1, name, source: c.source === "post" ? "facebook" : c.source, thumb,
      organic: line.organic?.summary ? clip(line.organic.summary, WHY_MAX) : null, route: line.route ?? "ranked",
      paid: paidParts.length ? paidParts.join(". ") : null, status: e.status, slot: e.slot,
      why: untrustedText(reasons.filter((r) => !PAID_REASON.test(r) && !ORGANIC_REASON.test(r)).join("; "), WHY_MAX), hypothesis, group: e.group,
    };
  }));
}

// ------------------------------------------------------------------------------- data source and last sync

export interface SourceState { label: "Drive" | "Facebook posts" | "Instagram"; text: string }

/** "synced 6:02 PM", "synced yesterday 6:00 PM", or what is wrong with the source, in plain words. */
const ACCESS_WORDS: Record<string, string> = {
  revoked: "needs reconnecting", missing_permission: "needs reconnecting", not_linked: "not linked to a Page",
  unavailable: "no longer available from Meta", refused: "Meta refused to list its posts",
};

/**
 * One entry per source the brand uses (its "Creatives to test" in Limits), each with its own last good read: the oldest
 * of its Pages or folders (one stale source is never hidden by a fresh one), or what is wrong with it. A source the brand
 * does not use is not named.
 */
export async function candidateSources(tx: Db, brandId: string, today: string): Promise<SourceState[]> {
  const used = (await getSettings(tx, brandId)).creativeSources;
  const out: SourceState[] = [];
  const synced = (at: Date | null) => (at ? `synced ${when(new Date(at), today)}` : "not read yet");
  if (used.includes("drive")) {
    const folders = await tx<{ status: string; conn: string | null; at: Date | null }[]>`
      select m.status, g.status as conn, (select max(k.updated_at) from drive_cursors k where k.connection_id = m.connection_id) as at
      from drive_mappings m left join google_connections g on g.id = m.connection_id where m.brand_id = ${brandId} and m.status <> 'disabled'`;
    const lost = folders.some((f) => f.status === "access_problem" || (f.conn && f.conn !== "active"));
    const oldest = folders.length && folders.every((f) => f.at) ? new Date(Math.min(...folders.map((f) => new Date(f.at!).getTime()))) : null;
    out.push({ label: "Drive", text: lost ? "needs reconnecting" : synced(oldest) });
  }
  for (const [use, platform, label] of [["posts", "facebook", "Facebook posts"], ["instagram", "instagram", "Instagram"]] as const) {
    if (!used.includes(use)) continue;
    const rows = await tx<{ access: string; at: Date | null }[]>`select access, last_success_at as at from organic_sources where brand_id = ${brandId} and platform = ${platform}`;
    const bad = rows.find((r) => r.access !== "ok");
    const oldest = rows.length && rows.every((r) => r.at) ? new Date(Math.min(...rows.map((r) => new Date(r.at!).getTime()))) : null;
    out.push({ label, text: bad ? ACCESS_WORDS[bad.access] ?? "needs attention" : synced(oldest) });
  }
  return out;
}

/** "Drive: synced 6:02 PM · Facebook posts: synced 12:01 PM · Instagram: needs reconnecting". */
export const sourceLine = (states: SourceState[]) => states.map((s) => `${s.label}: ${s.text}`).join(" · ");
