import { createHash } from "node:crypto";
import { untrustedText } from "@/lib/untrusted";
import type { Db, Tx } from "@/lib/db";
import { log } from "@/lib/log";
import { formatMoney } from "@/lib/money";
import { appNow } from "@/lib/clock";
import { audit, resolveAlert } from "@/domain/audit";
import { settleReservation } from "@/domain/budget";
import { accountContext } from "@/domain/guards";
import { effectivePolicy, authorize } from "@/domain/policy";
import { localDate, localTime, addDaysLocal } from "@/domain/slots";
import { EVENT_ACTION_TYPE } from "@/domain/measurement";
import { approvalSummary, approveDiscoveryBatch, approveStandingBatch, getFolderBatch, prepareItem, refreshReadiness, requireStandingOwner, saveFolderSettings, LaunchError, type StandingApproval } from "@/launch/batch";
import { activeAuthorization, cycleState, type CycleAuthorization } from "@/cycle/authorization";
import { CONFIRM_TEST_AMOUNT, TEST_ALLOCATION_PCT } from "@/cycle/moves";
import { postSource, recheckPosts } from "@/reuse/post";
import { checkInstagramEligibility, IG_MANY_OFFERS, IG_NO_OFFER, IG_NO_RECORD, IG_NOT_GRANTED, INSTAGRAM_OFF, instagramSource, landingHost, recheckInstagram } from "@/reuse/instagram";
import { postMedia, type OrganicFormat, type OrganicPost, type PagePost, type PostGone } from "@/meta/types";
import { ownAssetName } from "@/library/names";
import { ageBand, NO_NUMBERS, organicPoints, organicStanding, organicSummary, type OrganicSignal, type OrganicStanding } from "./organic-rank";
import { currentEconomics, performance, thresholds, type Thresholds } from "./economics";
import { getSettings, type AutopilotSettings } from "./settings";
import { proposeChange } from "./act";
import { recordDecision } from "./decisions";
import { batchFootprint } from "@/cycle/expire";
import { keys as recordKeys, recordTest, safely } from "@/cycle/records";
import { MIN_START_LEAD_MINUTES, START_PASSED } from "@/cycle/calendar";
import { manilaDate } from "@/cycle/clock";
import { approvedAudiences, AUDIENCE_GONE, BROAD, broadTestOpen, otherAudienceUsed, secondAudienceAllowed, SECOND_AUDIENCE_OFF, taken, validRef, type AudienceOption } from "@/cycle/audiences";

/**
 * Discovery tests: always looking for the next ad worth scaling.
 *
 * Each test is ONE campaign with ONE ad set and ONE ad (a one-row launch batch), with its own daily
 * budget, linked by its test id to the source creative, the hypothesis and the results. Every test of
 * a brand uses the same settings (market, broad audience, objective, conversion event, placements),
 * so creatives are compared on equal terms. Money: tests share the testing allocation, which the
 * budget ledger enforces when each batch is sent (reserveBudget with isExperiment); here we only
 * decide how many slots to try, under a per-brand lock so a chat command and a background tick can
 * never start the same slot twice.
 */

/**
 * Test states. launching: being created on Meta; scheduled: created on Meta, its start still ahead; unknown: part of it
 * may be on Meta (an ambiguous write or a lost readback), so it is left as it is and the owner checks it; testing:
 * delivering. A failed, stopped, cancelled or inconclusive test frees its slot.
 */
/** A creative Meta refused when the 10 PM run created it (M6): set aside until its source changes or 7 days have passed (C4). */
export const creativeRefusedReason = (at: Date): string =>
  `Meta refused this creative on ${new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric" }).format(at)}; it is not offered again until its source changes or 7 days have passed`;
/** How long a refused creative is set aside when its source does not change (an unversioned post or file is never blocked for good). */
const REFUSED_BLOCK_MS = 7 * 86_400_000;
/** A post whose link button goes elsewhere: the post's own link is never echoed (it is untrusted text). */
export const POST_LINK_NOT_APPROVED = "The post's link button goes to a page that is not an approved link of the offers in scope";
export const OPEN_STATES = ["launching", "scheduled", "unknown", "testing", "awaiting_attribution", "ready_to_scale", "scaling"] as const;
/** States whose daily budget still counts against the testing allocation. */
export const FUNDED_STATES: string[] = ["launching", "scheduled", "unknown", "testing", "ready_to_scale"];

export interface SlotView {
  currency: string | null;
  allocationMinor: bigint;
  perTestMinor: bigint;
  committedMinor: bigint;
  funded: number;
  openSlots: number;
  unassignedMinor: bigint;
  queued: number;
  constraint: string | null;
}

export async function slotView(db: Db, s: AutopilotSettings): Promise<SlotView> {
  const allocation = s.testAllocationMinor ?? 0n;
  const per = s.testDailyMinor ?? 0n;
  const [c] = await db<{ committed: bigint; funded: number; queued: number }[]>`
    select coalesce(sum(daily_budget_minor) filter (where state = any(${FUNDED_STATES})), 0)::bigint as committed,
      count(*) filter (where state = any(${FUNDED_STATES}))::int as funded, count(*) filter (where state = 'queued')::int as queued
    from discovery_tests where brand_id = ${s.brandId}`;
  const committed = BigInt(c.committed);
  const free = allocation - committed;
  const open = per > 0n && free > 0n ? Number(free / per) : 0;
  const unassigned = free - BigInt(open) * per;
  let constraint: string | null = null;
  if (!s.testAllocationMinor || !per) constraint = "No testing budget agreed yet";
  else if (open === 0) constraint = `All ${c.funded} test slot(s) are funded: ${formatMoney(committed, s.currency)} of the ${formatMoney(allocation, s.currency)} testing budget is committed and ${formatMoney(free > 0n ? free : 0n, s.currency)} is less than one ${formatMoney(per, s.currency)} test`;
  return { currency: s.currency, allocationMinor: allocation, perTestMinor: per, committedMinor: committed, funded: c.funded, openSlots: open, unassignedMinor: unassigned > 0n ? unassigned : 0n, queued: c.queued, constraint };
}

/**
 * One ad account's testing room under its standing authorization: 20% of the authorization's daily budget, less the
 * daily budgets of this brand's funded tests in this account and this currency. Other accounts and other currencies
 * never use this room. perTestMinor null: the test amount is not confirmed for this account (no slot). A ready-to-scale
 * test whose ad set is paused or past its end in the mirror cannot spend, so it holds no slot.
 */
export async function accountSlots(tx: Db, brandId: string, adAccountId: string, currency: string, auth: Pick<CycleAuthorization, "daily_budget_minor" | "test_daily_minor">, now: Date): Promise<{ allocationMinor: bigint; committedMinor: bigint; perTestMinor: bigint | null; openSlots: number }> {
  const daily = auth.daily_budget_minor === null || auth.daily_budget_minor === undefined ? 0n : BigInt(auth.daily_budget_minor);
  const allocation = (daily * TEST_ALLOCATION_PCT) / 100n;
  const per = auth.test_daily_minor === null || auth.test_daily_minor === undefined ? null : BigInt(auth.test_daily_minor);
  const [c] = await tx<{ committed: bigint }[]>`
    select coalesce(sum(daily_budget_minor), 0)::bigint as committed from discovery_tests
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and currency = ${currency} and state = any(${FUNDED_STATES})
      and not (state = 'ready_to_scale' and exists (select 1 from meta_objects o where o.meta_id = discovery_tests.adset_meta_id
        and (o.status = 'PAUSED' or (o.end_time is not null and o.end_time <= ${now}))))`;
  const committed = BigInt(c.committed);
  const free = allocation - committed;
  const open = per !== null && per > 0n && free > 0n ? Number(free / per) : 0;
  return { allocationMinor: allocation, committedMinor: committed, perTestMinor: per, openSlots: open };
}

// ------------------------------------------------------------------------------- candidates

export interface Candidate {
  id: string;
  key: string;
  source: "drive" | "post" | "instagram";
  asset_id: string | null;
  video_id: string | null;
  /** The copy variant a Drive candidate's key names; null for posts. */
  variant_id: string | null;
  post_id: string | null;
  offer_id: string | null;
  hook: string | null;
  rank: number;
  reasons: string[];
  status: string;
  blocked_reason: string | null;
  /** A post's organic standing as refreshCandidates stored it (bigints as strings); null for Drive creatives and rows stored before it. */
  organic?: StoredOrganic | null;
}

/**
 * discovery_candidates.organic: the post's own organic numbers (null: no organic record), its standing among its peers, and
 * when it was published (ISO; null when unknown): the exploration route tries the newest first.
 */
export interface StoredOrganic {
  signal: { format: OrganicFormat; ageDays: number; reach: string | null; engagements: string | null; saves: string | null; shares: string | null; clicks: string | null } | null;
  standing: { route: "ranked"; score: number; peers: number; band: string; reach: string; clickRateBp: number | null; keepRateBp: number | null; engageRateBp: number | null } | { route: "explore"; reason: string };
  publishedAt?: string | null;
}

const FORMATS: readonly OrganicFormat[] = ["image", "video", "carousel", "other"];
const count = (v: unknown) => v === null || (typeof v === "string" && /^\d+$/.test(v));
const whole = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
const bpOrNull = (v: unknown) => v === null || v === undefined || whole(v);

/**
 * The stored `organic` column read defensively: a value of any other shape (an older or hand-edited row, a non-numeric
 * reach, an unknown format or route) is no standing at all (null), so the candidate is ranked with no organic line and
 * nothing else in the plan depends on it.
 */
export function parseStoredOrganic(v: unknown): StoredOrganic | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const st = o.standing as Record<string, unknown> | undefined;
  if (!st || typeof st !== "object") return null;
  if (st.route === "ranked") {
    if (!whole(st.score) || (st.score as number) > 100 || !whole(st.peers) || typeof st.band !== "string" || typeof st.reach !== "string" || !/^\d+$/.test(st.reach)) return null;
    if (!bpOrNull(st.clickRateBp) || !bpOrNull(st.keepRateBp) || !bpOrNull(st.engageRateBp)) return null;
  } else if (st.route !== "explore" || typeof st.reason !== "string") return null;
  const sg = o.signal as Record<string, unknown> | null | undefined;
  if (sg !== null && sg !== undefined) {
    if (typeof sg !== "object" || !FORMATS.includes(sg.format as OrganicFormat) || !whole(sg.ageDays)) return null;
    if (!["reach", "engagements", "saves", "shares", "clicks"].every((k) => count(sg[k] ?? null))) return null;
  }
  if (st.route === "ranked" && !sg) return null;
  const at = typeof o.publishedAt === "string" && !Number.isNaN(Date.parse(o.publishedAt)) ? o.publishedAt : null;
  return { signal: (sg ?? null) as StoredOrganic["signal"], standing: st as StoredOrganic["standing"], publishedAt: at };
}

/** A post whose organic source lost its access (revoked, or a permission removed). */
export const ORGANIC_ACCESS_LOST = "Access to this Page was lost; reconnect Meta";
/** A post the organic sync no longer finds on its Page (a complete pass marked it deleted). */
export const ORGANIC_POST_DELETED = "The post is no longer on the Page";

const DAY = 86_400_000;
const big = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(v as string));
const str = (v: bigint | null): string | null => (v === null ? null : v.toString());

/** The brand's organic records of one platform, each with its signal and publish time (Instagram media are compared only with Instagram media). */
async function organicRecords(db: Db, brandId: string, now: Date, platform: "facebook" | "instagram" = "facebook") {
  const rows = await db<{ id: string; source_id: string; format: OrganicFormat; at: Date; published_at: Date | null; deleted_at: Date | null; access: string;
    reach: bigint | null; engagements: bigint | null; saves: bigint | null; shares: bigint | null; clicks: bigint | null }[]>`
    select p.id, p.source_id, p.format, coalesce(p.published_at, p.first_seen_at) as at, p.published_at, p.deleted_at, s.access,
      n.reach, n.engagements, n.saves, n.shares, n.clicks
    from organic_posts p join organic_sources s on s.id = p.source_row_id left join organic_numbers n on n.post_id = p.id
    where p.brand_id = ${brandId} and p.platform = ${platform}`;
  return rows.map((r) => ({
    id: r.id, postId: r.source_id, deleted: r.deleted_at !== null, access: r.access, publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
    signal: { format: r.format, ageDays: Math.max(0, Math.floor((now.getTime() - new Date(r.at).getTime()) / DAY)), reach: big(r.reach), engagements: big(r.engagements), saves: big(r.saves), shares: big(r.shares), clicks: big(r.clicks) } as OrganicSignal,
  }));
}
type OrganicRecord = Awaited<ReturnType<typeof organicRecords>>[number];

/**
 * Peers grouped once per refresh by format and age band (records not deleted): a post's standing reads only its own group,
 * leaving itself out. organicStanding applies the same format, band and minimum-reach rules again.
 */
function peerGroups(records: OrganicRecord[]): (rec: OrganicRecord) => OrganicSignal[] {
  const groups = new Map<string, OrganicRecord[]>();
  for (const r of records) {
    if (r.deleted) continue;
    const k = `${r.signal.format}|${ageBand(r.signal.ageDays)}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return (rec) => (groups.get(`${rec.signal.format}|${ageBand(rec.signal.ageDays)}`) ?? []).filter((x) => x.id !== rec.id).map((x) => x.signal);
}

/** A record's organic column: its signal (bigints as strings), its standing and its publish time. */
function storedOrganic(rec: OrganicRecord | null, standing: OrganicStanding, publishedAt: string | null): StoredOrganic {
  return {
    signal: rec ? { ...rec.signal, reach: str(rec.signal.reach), engagements: str(rec.signal.engagements), saves: str(rec.signal.saves), shares: str(rec.signal.shares), clicks: str(rec.signal.clicks) } : null,
    standing: standing.route === "ranked" ? { ...standing, reach: standing.reach.toString() } : standing,
    publishedAt,
  };
}

/** Why a source the owner unticked in Limits ("Creatives to test") is not used (Part 2 final I4). */
export const DRIVE_OFF = "\"Approved files from Drive\" is switched off in Limits";
export const POSTS_OFF = "\"Existing Page posts\" is switched off in Limits";

/**
 * Why a candidate of this source is not used now because the owner switched its source off (null when it is on): a row stored
 * while it was on stays listed with the reason and is never offered, re-checked or launched.
 */
export function sourceOff(source: string, creativeSources: string[]): string | null {
  if (source === "drive") return creativeSources.includes("drive") ? null : DRIVE_OFF;
  if (source === "post") return creativeSources.includes("posts") ? null : POSTS_OFF;
  if (source === "instagram") return creativeSources.includes("instagram") ? null : INSTAGRAM_OFF;
  return null;
}

const hookOf = (t: string | null | undefined) => (t ? t.replace(/\s+/g, " ").trim().slice(0, 80).toLowerCase() : null);
const norm = (u: string | null) => (u ? u.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase() : null);

/**
 * Re-rank on every sync: approved Drive creatives (file processed, copy for an in-scope offer passed the
 * claims check) and existing Page posts that link to an approved page of an in-scope offer. Deduped by
 * creative version / post and offer; anything already tested keeps its row with its status.
 */
export async function refreshCandidates(db: Db, brandId: string, s?: AutopilotSettings): Promise<{ eligible: number; blocked: number }> {
  s = s ?? (await getSettings(db, brandId));
  if (!s.offerIds.length) return { eligible: 0, blocked: 0 };
  const offers = (await db<{ id: string; approved_urls: string[]; default_page_meta_id: string | null; default_ig_meta_id: string | null }[]>`
    select id, approved_urls, default_page_meta_id, default_ig_meta_id from offers where id = any(${s.offerIds}) and brand_id = ${brandId} and archived_at is null`)
    .sort((a, b) => s!.offerIds.indexOf(a.id) - s!.offerIds.indexOf(b.id));
  const seen = new Set<string>();
  const hooks = new Map<string, number>();
  const rows: Array<Omit<Candidate, "id" | "status" | "organic"> & { status: "eligible" | "blocked"; organic: StoredOrganic | null }> = [];

  if (s.creativeSources.includes("drive")) {
    const drive = await db<{ video_id: string; variant_id: string; offer_id: string; primary_text: string | null; headline: string | null; asset_id: string | null; ads: number; created_at: Date }[]>`
      select v.id as video_id, va.id as variant_id, va.offer_id, va.primary_text, va.headline,
        (select la.id from library_assets la where la.video_id = v.id and la.brand_id = ${brandId} and la.merged_into is null limit 1) as asset_id,
        (select count(*)::int from schedule_items si where si.video_id = v.id and si.ad_meta_id is not null) as ads, v.created_at
      from videos v join variants va on va.video_id = v.id
      where v.brand_id = ${brandId} and v.status = 'ready' and va.offer_id = any(${s.offerIds}) and va.superseded_by is null and va.internal_screening = 'passed'
      order by v.created_at desc limit 200`;
    for (const d of drive) {
      const key = `drive:${d.video_id}:${d.variant_id}:${d.offer_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const hook = hookOf(d.primary_text ?? d.headline);
      const reasons: string[] = ["Approved file and copy from Drive"];
      let rank = 50;
      if (d.ads === 0) { rank += 30; reasons.push("Never run as an ad"); }
      else { rank -= Math.min(30, d.ads * 5); reasons.push(`Already ran in ${d.ads} ad(s)`); }
      if (hook) {
        const n = hooks.get(hook) ?? 0;
        hooks.set(hook, n + 1);
        if (n > 0) { rank -= 25; reasons.push("Same opening line as a higher-ranked creative"); } else { rank += 10; reasons.push("Distinct opening line"); }
      }
      rows.push({ key, source: "drive", asset_id: d.asset_id, video_id: d.video_id, variant_id: d.variant_id, post_id: null, offer_id: d.offer_id, hook, rank, reasons, status: "eligible", blocked_reason: null, organic: null });
    }
  } else {
    // switched off: rows stored while it was on stay listed, set aside with the reason, and are never offered
    await db`update discovery_candidates set status = 'blocked', blocked_reason = ${DRIVE_OFF}, updated_at = now() where brand_id = ${brandId} and source = 'drive' and status = 'eligible'`;
  }

  if (s.creativeSources.includes("posts")) {
    // each post is looked up in the organic inventory: compared only with the brand's other Facebook posts of its format and
    // age band, on rates per reach (organic-rank.ts). Organic signal earns a test (rank, and the exploration route), never a
    // budget: the amount of a test is always the account's test amount. A source mid-import or incomplete blocks nothing:
    // its posts without numbers go to the exploration route.
    const records = await organicRecords(db, brandId, await appNow(db));
    const byPost = new Map(records.map((r) => [r.postId, r]));
    const peersOf = peerGroups(records);
    // each Page's organic source: a post the organic listing has not stored (a dark post, listed only among the posts made for ads) follows its Page's access
    const pageAccess = new Map((await db<{ owner_meta_id: string; access: string }[]>`
      select owner_meta_id, access from organic_sources where brand_id = ${brandId} and platform = 'facebook'`).map((r) => [r.owner_meta_id, r.access]));
    const posts = await db<{ asset_id: string; post_id: string; message: string | null; cta_link: string | null; page_id: string | null; published: boolean; created: Date | null; purchases: number; spend: bigint | null }[]>`
      select a.id as asset_id, k.meta_key as post_id, a.details->>'message' as message, a.details->>'cta_link' as cta_link, a.details->>'page_id' as page_id,
        (a.details->>'is_published' = 'true' and coalesce(a.details->>'dark', '') <> 'true') as published, a.meta_created_at as created,
        coalesce((select sum(coalesce((d.actions->>'purchase')::numeric, 0)) from library_ads la join library_creatives lc on lc.creative_meta_id = la.creative_meta_id
          join insights_daily d on d.level = 'ad' and d.object_meta_id = la.ad_meta_id
          where lc.brand_id = ${brandId} and (lc.effective_object_story_id = k.meta_key or lc.object_story_id = k.meta_key)), 0)::int as purchases,
        (select sum(d.spend_minor) from library_ads la join library_creatives lc on lc.creative_meta_id = la.creative_meta_id
          join insights_daily d on d.level = 'ad' and d.object_meta_id = la.ad_meta_id
          where lc.brand_id = ${brandId} and (lc.effective_object_story_id = k.meta_key or lc.object_story_id = k.meta_key)) as spend
      from library_assets a join library_asset_keys k on k.asset_id = a.id and k.key_kind = 'story'
      where a.brand_id = ${brandId} and a.merged_into is null and a.details ? 'page_id' and coalesce(a.availability, 'available') <> 'unavailable'
      order by a.meta_created_at desc nulls last limit 200`;
    for (const p of posts) {
      const offer = offers.find((o) => p.cta_link && o.approved_urls.some((u) => norm(u) === norm(p.cta_link)));
      const key = `post:${p.post_id}:${offer?.id ?? "none"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const hook = hookOf(p.message);
      const reasons: string[] = ["Existing Page post: reusing it keeps its likes and comments"];
      let rank = 40;
      if (p.purchases > 0 && p.spend) {
        const cpp = Number(p.spend) / p.purchases;
        reasons.push(`Earlier ads with this post: ${p.purchases} purchase(s) at about ${formatMoney(BigInt(Math.round(cpp)), s.currency)} each`);
        rank += Math.min(40, p.purchases * 4);
      } else if (p.spend && BigInt(p.spend) > 0n) { rank -= 10; reasons.push("Earlier ads with this post had no purchases"); }
      else { rank += 15; reasons.push("Never promoted"); }
      if (hook) {
        const n = hooks.get(hook) ?? 0;
        hooks.set(hook, n + 1);
        if (n > 0) { rank -= 25; reasons.push("Same opening line as a higher-ranked creative"); }
      }
      // the organic sentence stays apart from the paid one above
      // the exploration route is only for content KNOWN to be published with no ranking yet: a dark post
      // (made inside an ad, never on the Page), or one whose published state Meta did not say, carries no organic standing
      // and competes by rank alone
      const rec = byPost.get(p.post_id) ?? null;
      let organic: StoredOrganic | null = null;
      if (rec || p.published) {
        const standing: OrganicStanding = rec && !rec.deleted ? organicStanding(rec.signal, peersOf(rec)) : { route: "explore", reason: NO_NUMBERS };
        rank += organicPoints(standing);
        reasons.push(organicSummary(rec?.signal.format ?? "other", standing));
        organic = storedOrganic(rec, standing, rec?.publishedAt ?? (p.created ? new Date(p.created).toISOString() : null));
      }
      const access = rec?.access ?? (p.page_id ? pageAccess.get(p.page_id) : undefined);
      const blocked = access === "revoked" || access === "missing_permission" ? ORGANIC_ACCESS_LOST
        : rec?.deleted ? ORGANIC_POST_DELETED
        : !offer ? (p.cta_link ? POST_LINK_NOT_APPROVED : "The post has no link button to send people to the offer") : null;
      rows.push({ key, source: "post", asset_id: p.asset_id, video_id: null, variant_id: null, post_id: p.post_id, offer_id: offer?.id ?? null, hook, rank, reasons, status: blocked ? "blocked" : "eligible", blocked_reason: blocked, organic });
    }
  } else {
    // switched off: rows stored while it was on stay listed, set aside with the reason, and are never offered
    await db`update discovery_candidates set status = 'blocked', blocked_reason = ${POSTS_OFF}, updated_at = now() where brand_id = ${brandId} and source = 'post' and status = 'eligible'`;
  }

  if (s.creativeSources.includes("instagram")) {
    // the owner's opt-in (off by default): each media of an Instagram account granted to the brand, for the in-scope offer
    // that uses that account. Ranked only against the brand's other Instagram media of its format and age (never Facebook
    // posts, whose engagements are a different measure), and checked for identity, access, format, Meta's own answer,
    // landing page and pixel: the first reason blocks it, and it stays listed with that reason
    const records = await organicRecords(db, brandId, await appNow(db), "instagram");
    const byMedia = new Map(records.map((r) => [r.postId, r]));
    const peersOf = peerGroups(records);
    const media = await db<{ source_id: string; owner_meta_id: string; caption: string | null }[]>`
      select p.source_id, p.owner_meta_id, p.caption from organic_posts p
      where p.brand_id = ${brandId} and p.platform = 'instagram'
        and exists (select 1 from asset_grants g where g.brand_id = p.brand_id and g.kind = 'ig_account' and g.meta_id = p.owner_meta_id)
      order by coalesce(p.published_at, p.first_seen_at) desc, p.source_id limit 200`;
    for (const m of media) {
      // paired by account alone (a post's content names no offer): only when exactly one in-scope offer uses the account
      const users = offers.filter((o) => o.default_ig_meta_id === m.owner_meta_id);
      const offer = users.length === 1 ? users[0] : undefined;
      const key = `instagram:${m.source_id}:${offer?.id ?? "none"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const hook = hookOf(m.caption);
      const reasons: string[] = ["Existing Instagram post: the ad shows the post itself, with its likes and comments"];
      let rank = 40;
      if (hook) {
        const n = hooks.get(hook) ?? 0;
        hooks.set(hook, n + 1);
        if (n > 0) { rank -= 25; reasons.push("Same opening line as a higher-ranked creative"); }
      }
      const rec = byMedia.get(m.source_id) ?? null;
      const standing: OrganicStanding = rec && !rec.deleted ? organicStanding(rec.signal, peersOf(rec)) : { route: "explore", reason: NO_NUMBERS };
      rank += organicPoints(standing);
      reasons.push(organicSummary(rec?.signal.format ?? "other", standing));
      const src = await instagramSource(db, brandId, m.source_id);
      let blocked: string | null = users.length > 1 ? IG_MANY_OFFERS : !offer ? IG_NO_OFFER : !src ? IG_NO_RECORD : null;
      if (offer && src) {
        const e = await checkInstagramEligibility(db, brandId, src, { adAccountId: s.accountIds[0] ?? "", pageId: offer.default_page_meta_id ?? "", igId: offer.default_ig_meta_id, offerId: offer.id, destinationUrl: offer.approved_urls[0] ?? null }, null);
        blocked = e.reasons[0] ?? null;
      }
      rows.push({ key, source: "instagram", asset_id: null, video_id: null, variant_id: null, post_id: m.source_id, offer_id: offer?.id ?? null, hook, rank, reasons,
        status: blocked ? "blocked" : "eligible", blocked_reason: blocked, organic: storedOrganic(rec, standing, rec?.publishedAt ?? null) });
    }
    // an eligible row this refresh no longer produced: its account is no longer granted to the brand, or no offer in scope
    // uses that account any more, or more than one does (the key names the offer). It stays listed, set aside with the reason,
    // and is not offered
    const igKeys = rows.filter((r) => r.source === "instagram").map((r) => r.key);
    const shared = [...new Set(offers.map((o) => o.default_ig_meta_id).filter((x): x is string => !!x))].filter((ig) => offers.filter((o) => o.default_ig_meta_id === ig).length > 1);
    await db`update discovery_candidates c set status = 'blocked', updated_at = now(), blocked_reason = case
        when exists (select 1 from organic_posts p join asset_grants g on g.brand_id = p.brand_id and g.kind = 'ig_account' and g.meta_id = p.owner_meta_id
          where p.brand_id = c.brand_id and p.platform = 'instagram' and p.source_id = c.post_id and p.owner_meta_id = any(${shared}::text[])) then ${IG_MANY_OFFERS}
        when exists (select 1 from organic_posts p join asset_grants g on g.brand_id = p.brand_id and g.kind = 'ig_account' and g.meta_id = p.owner_meta_id
          where p.brand_id = c.brand_id and p.platform = 'instagram' and p.source_id = c.post_id) then ${IG_NO_OFFER} else ${IG_NOT_GRANTED} end
      where c.brand_id = ${brandId} and c.source = 'instagram' and c.status = 'eligible' and not (c.key = any(${igKeys}::text[]))`;
  } else {
    // switched off (or never on): rows stored while it was on stay listed, set aside with the reason, and are never offered
    await db`update discovery_candidates set status = 'blocked', blocked_reason = ${INSTAGRAM_OFF}, updated_at = now() where brand_id = ${brandId} and source = 'instagram' and status = 'eligible'`;
  }

  // a creative Meta refused at the 10 PM run (marked on its failed launch's receipt) is not offered again while its source is
  // the version that was refused; a new version (new copy, a changed post or media) is offered again (M6), and so is the same
  // version 7 days after the refusal, by the application clock (C4)
  const refusedNow = await appNow(db);
  const refused = await db<{ key: string; version: string | null; at: Date }[]>`
    select distinct on (candidate_key) candidate_key as key, asset_version as version, coalesce((receipt->>'at')::timestamptz, dispatched_at, created_at) as at from plan_actions
    where brand_id = ${brandId} and kind = 'launch_test' and exec_status = 'failed' and candidate_key is not null and receipt->>'creativeRefused' = 'true'
    order by candidate_key, coalesce((receipt->>'at')::timestamptz, dispatched_at, created_at) desc`;
  for (const f of refused) {
    const r = rows.find((x) => x.key === f.key);
    if (!r || r.status !== "eligible" || !f.version) continue;
    if (refusedNow.getTime() - new Date(f.at).getTime() >= REFUSED_BLOCK_MS) continue;
    if ((await candidateVersion(db, brandId, r)) === f.version) { r.status = "blocked"; r.blocked_reason = creativeRefusedReason(f.at); }
  }

  for (const r of rows) {
    await db`insert into discovery_candidates (brand_id, key, source, asset_id, video_id, variant_id, post_id, offer_id, hook, rank, reasons, status, blocked_reason, organic, updated_at)
      values (${brandId}, ${r.key}, ${r.source}, ${r.asset_id}, ${r.video_id}, ${r.variant_id}, ${r.post_id}, ${r.offer_id}, ${r.hook}, ${r.rank}, ${db.json(r.reasons as never)}, ${r.status}, ${r.blocked_reason},
        ${r.organic ? db.json(r.organic as never) : null}, now())
      on conflict (brand_id, key) do update set rank = excluded.rank, reasons = excluded.reasons, hook = excluded.hook, organic = excluded.organic, updated_at = now(),
        -- the key names the variant, so this only fills a row stored before the column existed
        variant_id = coalesce(discovery_candidates.variant_id, excluded.variant_id),
        -- a candidate already being tested, tested or excluded keeps that status
        status = case when discovery_candidates.status in ('testing', 'tested', 'excluded') then discovery_candidates.status else excluded.status end,
        blocked_reason = case when discovery_candidates.status in ('testing', 'tested', 'excluded') then discovery_candidates.blocked_reason else excluded.blocked_reason end`;
  }
  return { eligible: rows.filter((r) => r.status === "eligible").length, blocked: rows.filter((r) => r.status === "blocked").length };
}

/** The rule the noon plan uses to offer a candidate for a new test (evidence.ts), shared by revalidation. */
export const offeredCandidate = (c: Pick<Candidate, "status">): boolean => c.status === "eligible";

export async function rankedCandidates(db: Db, brandId: string, limit = 20): Promise<Candidate[]> {
  return db<Candidate[]>`select id, key, source, asset_id, video_id, variant_id, post_id, offer_id, hook, rank::float as rank, reasons, status, blocked_reason, organic
    from discovery_candidates where brand_id = ${brandId} and status in ('eligible', 'blocked') order by (status = 'eligible') desc, rank desc, updated_at desc limit ${limit}`;
}

/** Offered candidates on the exploration route (as stored), newest first: read apart so ranked posts never crowd them out. */
export async function exploreCandidates(db: Db, brandId: string, limit = 200): Promise<Candidate[]> {
  return db<Candidate[]>`select id, key, source, asset_id, video_id, variant_id, post_id, offer_id, hook, rank::float as rank, reasons, status, blocked_reason, organic
    from discovery_candidates where brand_id = ${brandId} and status = 'eligible' and organic->'standing'->>'route' = 'explore'
    order by organic->>'publishedAt' desc nulls last, key limit ${limit}`;
}

/** The candidate row with this exact key (discovery_candidates.key), or null. */
export async function candidateByKey(tx: Db, brandId: string, key: string): Promise<Candidate | null> {
  const [c] = await tx<Candidate[]>`select id, key, source, asset_id, video_id, variant_id, post_id, offer_id, hook, rank::float as rank, reasons, status, blocked_reason, organic
    from discovery_candidates where brand_id = ${brandId} and key = ${key}`;
  return c ?? null;
}

/**
 * A fingerprint of what a Page post shows and where it sends people: its button, link, media and text. Any change to
 * one of them gives a different fingerprint, so an action planned on the post no longer matches it.
 */
export function postFingerprint(p: { ctaType: string | null; ctaLink: string | null; mediaType: string | null; videoId: string | null; message: string | null }): string {
  return createHash("sha256").update(JSON.stringify([p.ctaType, norm(p.ctaLink), p.mediaType, p.videoId, (p.message ?? "").slice(0, 2000)])).digest("hex");
}

/**
 * A Page post's version from its own organic record. The fields map as the 10 PM run's live read maps the post Meta shows
 * (toPagePost): a video is "video" with its video id, a photo or an album is "image" with no video id, anything else
 * "other"; the button, its link and the text as stored. So an unchanged post fingerprints the same on both sides.
 */
export function organicPostVersion(o: { format: OrganicFormat; media_ref: string | null; caption: string | null; cta_type: string | null; cta_link: string | null }): string {
  const { mediaType, videoId } = postMedia(o.format, o.media_ref);
  return `post:${postFingerprint({ ctaType: o.cta_type, ctaLink: o.cta_link, mediaType, videoId, message: o.caption })}`;
}

/** The prefix of a post's unversioned marker: its library row holds more than one post, so none has details of its own. */
export const SHARED_POST = "post:shared:";

/** Whether a version can show a change: false for none, and for a shared row's post (SHARED_POST). */
export function versionComparable(v: string | null | undefined): boolean {
  return !!v && !v.startsWith(SHARED_POST);
}

/**
 * The version of the creative a candidate stands for, derived (no version is stored): for a Drive video its content hash
 * plus the copy variant, for a Drive file without a video its library row's bytes (or id), for a Page post the
 * fingerprint of the synced post. Null when the source is not usable now (the video is not ready, the variant was
 * replaced or did not pass screening, the library row or the post is missing or unavailable): such a candidate is not offered.
 * A Drive file without a video and without a content hash falls back to its library row id, which never changes, so such
 * a version cannot show that the file was replaced.
 * A post with its own organic record (organic_posts: one per post, whatever its library row holds) is versioned by that
 * record's button, link, media and text, mapped exactly as the 10 PM run maps the post Meta shows (organicPostVersion and
 * graph-adapter toPagePost): alone on its library row or sharing it alike. A record the organic sync marked deleted gives
 * none. Without a record, a post alone on its row is versioned by the row's details; a post whose row holds more than one
 * story key (an identical-bytes merge, an upload merge, a manual link) has no details of its own (the row keeps whichever
 * post the sync wrote last) and gets the unversioned marker `post:shared:<row id>` (SHARED_POST), which never shows a
 * change: revalidation and the 10 PM run then judge only whether the post is still there, usable and fits the offer.
 */
export async function candidateVersion(tx: Db, brandId: string, c: Pick<Candidate, "source" | "asset_id" | "video_id" | "variant_id" | "post_id">): Promise<string | null> {
  if (c.source === "drive") {
    if (c.video_id) {
      if (!c.variant_id) return null;
      const [v] = await tx<{ content_hash: string | null }[]>`
        select v.content_hash from videos v join variants va on va.video_id = v.id
        where v.id = ${c.video_id} and v.brand_id = ${brandId} and v.status = 'ready' and va.id = ${c.variant_id}
          and va.superseded_by is null and va.internal_screening = 'passed'`;
      return v?.content_hash ? `drive:${v.content_hash}:${c.variant_id}` : null;
    }
    if (!c.asset_id) return null;
    const [a] = await tx<{ id: string; content_sha256: string | null }[]>`
      select id, content_sha256 from library_assets where id = ${c.asset_id} and brand_id = ${brandId} and availability <> 'unavailable'`;
    return a ? `asset:${a.content_sha256 ?? a.id}` : null;
  }
  if (!c.post_id) return null;
  if (c.source === "instagram") {
    // an Instagram media's version is its own organic record's fingerprint; none when deleted or its account's access is lost
    const [o] = await tx<{ fingerprint: string; deleted_at: Date | null; access: string }[]>`
      select p.fingerprint, p.deleted_at, s.access from organic_posts p join organic_sources s on s.id = p.source_row_id
      where p.brand_id = ${brandId} and p.platform = 'instagram' and p.source_id = ${c.post_id} order by p.last_seen_at desc limit 1`;
    return o && !o.deleted_at && o.access === "ok" ? `instagram:${o.fingerprint}` : null;
  }
  const [p] = await tx<{ id: string; details: Record<string, unknown>; availability: string; stories: number }[]>`
    select a.id, a.details, a.availability,
      (select count(distinct s.meta_key)::int from library_asset_keys s where s.brand_id = a.brand_id and s.asset_id = a.id and s.key_kind = 'story') as stories
    from library_asset_keys k join library_assets a on a.id = k.asset_id
    where k.brand_id = ${brandId} and k.key_kind = 'story' and k.meta_key = ${c.post_id}
    order by (a.merged_into is null) desc, a.created_at limit 1`;
  if (!p || p.availability === "unavailable") return null;
  const [o] = await tx<{ format: OrganicFormat; media_ref: string | null; caption: string | null; cta_type: string | null; cta_link: string | null; deleted_at: Date | null }[]>`
    select format, media_ref, caption, cta_type, cta_link, deleted_at from organic_posts
    where brand_id = ${brandId} and platform = 'facebook' and source_id = ${c.post_id} order by last_seen_at desc limit 1`;
  if (o) return o.deleted_at ? null : organicPostVersion(o);
  if (p.stories > 1) return `${SHARED_POST}${p.id}`;
  const d = p.details ?? {};
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  return `post:${postFingerprint({ ctaType: s(d.cta_type), ctaLink: s(d.cta_link), mediaType: s(d.media_type), videoId: s(d.page_video_id), message: s(d.message) })}`;
}

// ------------------------------------------------------------------------------- starting tests

export interface TestRow {
  id: string;
  brand_id: string;
  candidate_id: string | null;
  offer_id: string | null;
  ad_account_meta_id: string;
  currency: string;
  source: "drive" | "post" | "instagram";
  source_ref: string;
  hypothesis: string;
  /** The audience it runs to: "broad", or "<strategy>:<key>" of an approved audience (cycle/audiences.ts). */
  audience_ref: string;
  /** Prospecting (new buyers) or retargeting (people who already engaged): never counted as one. */
  funnel: "prospecting" | "retargeting";
  slot_reason: string;
  daily_budget_minor: bigint;
  max_spend_minor: bigint;
  max_days: number;
  batch_id: string | null;
  proposal_id: string | null;
  campaign_meta_id: string | null;
  adset_meta_id: string | null;
  ad_meta_id: string | null;
  state: string;
  state_reason: string | null;
  evidence: Record<string, unknown>;
  spend_minor: bigint;
  started_at: Date | null;
  paused_at: Date | null;
  next_review_at: Date | null;
  idempotency_key: string;
  created_at: Date;
}

export interface StartResult {
  started: TestRow[];
  queued: TestRow[];
  skipped: Array<{ candidate: string; reason: string }>;
  slots: SlotView;
  constraint: string | null;
  duplicate: boolean;
}

export class DiscoveryError extends Error {}

/** The planned candidate's copy variant was replaced or no longer passes the claims check. */
export const CREATIVE_CHANGED = "The creative changed after the plan";
/** The same creative was already tested, or is planned, with this audience: an identical duplicate is never launched. */
export const ALREADY_WITH_AUDIENCE = "This creative is already tested or planned with this audience";
/** A second audience is tried only beside the creative's broad test while that test runs (one variable at a time). */
export const BROAD_NOT_RUNNING = "This creative's broad test is no longer running, so it is not tried with another audience";

/**
 * Start up to `count` tests (null: fill every open slot). Must run inside a transaction: it takes a
 * per-brand lock, so a chat command and a background tick cannot both take the last slot.
 * Requests beyond the open slots are queued with the reason. The same idempotency key returns the
 * tests it already made (a duplicated message or a retried job).
 */
export async function startTests(tx: Db, brandId: string, req: { count: number | null; key: string; actor: string }): Promise<StartResult> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`autopilot:tests:${brandId}`}, 0))`;
  const s = await getSettings(tx, brandId);
  const prior = await tx<TestRow[]>`select * from discovery_tests where brand_id = ${brandId} and idempotency_key like ${`${req.key}:%`} order by created_at`;
  if (prior.length) {
    const slots = await slotView(tx, s);
    return { started: prior.filter((t) => t.state !== "queued"), queued: prior.filter((t) => t.state === "queued"), skipped: [], slots, constraint: slots.constraint, duplicate: true };
  }
  const { now, policy } = await preconditions(tx, s);

  await refreshCandidates(tx, brandId, s);
  const slots = await slotView(tx, s);
  const want = req.count ?? slots.openSlots;
  const cands = (await rankedCandidates(tx, brandId, 50)).filter((c) => c.status === "eligible");
  const started: TestRow[] = [];
  const queued: TestRow[] = [];
  const skipped: StartResult["skipped"] = [];
  let free = slots.openSlots;
  let n = 0;
  for (const c of cands) {
    if (started.length + queued.length >= want) break;
    const fund = free > 0;
    try {
      const t = await createTest(tx, s, c, { key: `${req.key}:${n++}`, actor: req.actor, launch: fund, policyKey: policy.versionKey, now });
      if (fund) { started.push(t); free--; } else queued.push(t);
    } catch (e) {
      // a candidate that lacks a prerequisite is skipped; the next eligible one gets the slot
      const reason = (e as Error).message.slice(0, 300);
      skipped.push({ candidate: c.key, reason });
      await tx`update discovery_candidates set status = 'blocked', blocked_reason = ${reason} where id = ${c.id}`;
    }
  }
  const after = await slotView(tx, s);
  let constraint = after.constraint;
  if (started.length + queued.length < want) constraint = `${constraint ? `${constraint}. ` : ""}Only ${started.length + queued.length} eligible creative(s) were available for the ${want} test(s) asked for`;
  if (queued.length) constraint = `${queued.length} test(s) queued for the next free slot. ${after.constraint ?? ""}`.trim();
  await audit(tx, { brandId, actor: req.actor, action: "autopilot.tests_started", detail: { started: started.length, queued: queued.length, skipped: skipped.length, key: req.key } });
  return { started, queued, skipped, slots: after, constraint, duplicate: false };
}

/**
 * What every new test needs: Autopilot running, testing not stopped, a testing budget and the policy's launch_test authority.
 * For the daily cycle (`standing`, Ruling R16) the cycle must be live instead of Autopilot running, and the account's standing
 * authorization must cover new tests instead of the Autopilot policy; every other condition is the same.
 */
async function preconditions(tx: Db, s: AutopilotSettings, standing?: StandingApproval) {
  const now = await appNow(tx);
  if (standing) {
    if (!(await cycleState(tx, s.brandId, now)).live) throw new DiscoveryError("The daily cycle is not live for this brand");
  } else if (s.status !== "running") throw new DiscoveryError(`Autopilot is ${s.status}. Start or resume it before tests can launch.`);
  if (s.discoveryStopped) throw new DiscoveryError(`New tests are stopped${s.discoveryStoppedReason ? ` (${s.discoveryStoppedReason})` : ""}. Say "start looking for new tests again" to turn them back on.`);
  if (s.suppressTestsUntil && s.suppressTestsUntil > now) throw new DiscoveryError(`Testing is paused until ${s.suppressTestsUntil.toISOString()}${s.suppressReason ? ` (${s.suppressReason})` : ""}.`);
  // a cycle test is funded by the account's standing authorization, never by the brand's testing budget
  if (!standing && (!s.testDailyMinor || !s.testAllocationMinor || !s.testMaxSpendMinor)) throw new DiscoveryError("No testing budget agreed yet. Tell Ads Pilot how much to spend per test and on testing in total.");
  if (standing) {
    const a = await activeAuthorization(tx, s.brandId, standing.adAccountId, now);
    if (!a || a.id !== standing.authorizationId) throw new DiscoveryError("This account's standing authorization changed or ended");
    if (!a.actions.includes("launch_test") && !a.actions.includes("schedule_test")) throw new DiscoveryError("The standing authorization does not cover new tests");
    if (a.approved_by !== standing.approvedBy) throw new DiscoveryError("This account's standing authorization changed or ended");
    try {
      await requireStandingOwner(tx, s.brandId, standing.approvedBy);
    } catch (e) {
      throw e instanceof LaunchError ? new DiscoveryError(e.message) : e;
    }
    const policy = await effectivePolicy(tx, s.brandId, standing.adAccountId);
    if (policy.mode === "observe") throw new DiscoveryError("The spending policy is in observe mode");
    return { now, policy, auth: a };
  }
  const policy = await effectivePolicy(tx, s.brandId, s.accountIds[0]);
  const auth = authorize(policy, "launch_test", { kind: "agent", id: "autopilot" }, false);
  if (auth.decision !== "execute") throw new DiscoveryError(`The spending policy does not let Autopilot launch tests: ${auth.reason}`);
  return { now, policy, auth: null };
}

export interface OneTestResult { test: TestRow; funded: boolean; constraint: string | null; duplicate: boolean }

/**
 * "Test this creative at PHP 300/day": one creative, one campaign, one ad set, one ad, through the same
 * workflow as every discovery test. The daily amount may not exceed the saved per-test cap (the caller
 * checks and explains); the test's total stays capped by the saved max spend and days. When the testing
 * budget has no room for it the test is queued with the reason, never funded beyond the allocation.
 */
export async function testCreative(tx: Db, brandId: string, req: {
  /** The one candidate (discovery_candidates.key) the plan chose: never another candidate of the same asset. */
  candidateKey: string; dailyMinor: bigint; key: string; actor: string;
  /**
   * A future start chosen in the plan; the ad set's start_time on Meta. Null: 30 minutes from now (only without `standing`).
   * Under `standing` both startAt and endAt are the reviewed calendar and are required: they are saved exactly, never moved.
   */
  startAt?: Date | null;
  /** The reviewed end (the ad set's end_time on Meta); the test's days are ceil((endAt - startAt) / 24 h). */
  endAt?: Date | null;
  /** The reviewed most the test can spend (the plan action's max_commitment_minor): the test's max_spend_minor. */
  maxSpendMinor?: bigint;
  /** The reviewed hypothesis (the plan action's text, stored on the test as it is). */
  hypothesis?: string;
  /**
   * The daily cycle's standing authorization (Ruling R16). The test runs in that account, is approved in the same
   * transaction or not created at all (no queueing, no waiting), and is approved by the owner who gave the authorization.
   */
  standing?: StandingApproval;
  /** A post candidate's post as Meta returned it just before (the cutoff reads it once); a cycle post test is judged on it. */
  livePost?: PagePost | PostGone;
  /** An Instagram candidate's media as Meta returned it just before (the cutoff reads it once); a cycle Instagram test is judged on it. */
  liveMedia?: OrganicPost | PostGone;
  /**
   * The audience the plan chose (default "broad"). Any other is an audience a person approved and Meta created in this
   * account (approvedAudiences), checked again here; a creative already testing may run to it only beside its open broad
   * test and only when that pair was never tested or planned. One campaign, one ad set, one ad, as every test.
   */
  audienceRef?: string;
}): Promise<OneTestResult> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`autopilot:tests:${brandId}`}, 0))`;
  const s = await getSettings(tx, brandId);
  const [prior] = await tx<TestRow[]>`select * from discovery_tests where brand_id = ${brandId} and idempotency_key = ${req.key}`;
  if (prior) return { test: prior, funded: prior.state !== "queued", constraint: prior.state_reason, duplicate: true };
  const { now, policy, auth } = await preconditions(tx, s, req.standing);
  // with a standing authorization the cap, the room and the currency are the account's (its authorization), never the brand settings'
  let room: { allocationMinor: bigint; committedMinor: bigint; currency: string | null };
  if (req.standing) {
    // never a fallback to the brand settings on the standing path: the account's own authorization decides, or nothing does
    if (!auth) throw new DiscoveryError("This account's standing authorization changed or ended");
    if (auth.test_daily_minor === null) throw new DiscoveryError(CONFIRM_TEST_AMOUNT);
    if (!auth.currency) throw new DiscoveryError("The standing authorization has no currency: save it again in Setup");
    const ctx = await accountContext(tx, brandId, req.standing.adAccountId);
    if (!ctx?.currency || !ctx.timezone) throw new DiscoveryError("The ad account's currency or time zone is unknown: sync it first");
    if (auth.currency !== ctx.currency) throw new DiscoveryError(`The standing authorization is in ${auth.currency}; this account reports in ${ctx.currency}`);
    const cap = BigInt(auth.test_daily_minor);
    if (req.dailyMinor > cap) throw new DiscoveryError(`That is more than this account's per-test amount of ${formatMoney(cap, ctx.currency)} a day`);
    room = { ...(await accountSlots(tx, brandId, req.standing.adAccountId, ctx.currency, auth, now)), currency: ctx.currency };
  } else {
    if (req.dailyMinor > s.testDailyMinor!) throw new DiscoveryError(`That is more than your per-test cap of ${formatMoney(s.testDailyMinor, s.currency)} a day`);
    room = { ...(await slotView(tx, s)), currency: s.currency };
  }
  await refreshCandidates(tx, brandId, s);
  const c = await candidateByKey(tx, brandId, req.candidateKey);
  if (!c) throw new DiscoveryError("This creative is not ready to test: it needs an approved file or post and copy for an offer Autopilot may advertise");
  const ref = req.audienceRef ?? "broad";
  if (!validRef(ref)) throw new DiscoveryError(AUDIENCE_GONE);
  const account = req.standing?.adAccountId ?? s.accountIds[0];
  let audience: AudienceOption = BROAD;
  if (ref === "broad") {
    if (c.status === "testing") throw new DiscoveryError("This creative is already being tested");
  } else if (c.status === "testing") {
    if (!(await broadTestOpen(tx, brandId, account, c.id, OPEN_STATES))) throw new DiscoveryError(BROAD_NOT_RUNNING);
  } else if (c.status !== "blocked" && c.status !== "excluded") throw new DiscoveryError(BROAD_NOT_RUNNING);
  if (c.status === "blocked") throw new DiscoveryError(c.blocked_reason ?? "This creative is blocked from testing");
  if (c.status === "excluded") throw new DiscoveryError("You excluded this creative from testing");
  if (ref !== "broad") {
    // the owner's opt-in on this account's authorization (off by default); without a standing authorization, never
    if (!req.standing || !secondAudienceAllowed(auth)) throw new DiscoveryError(SECOND_AUDIENCE_OFF);
    const opt = (await approvedAudiences(tx, brandId, account, c.offer_id)).find((o) => o.ref === ref);
    if (!opt) throw new DiscoveryError(AUDIENCE_GONE);
    if (await otherAudienceUsed(tx, brandId, c, { exceptKey: req.key, today: manilaDate(now) })) throw new DiscoveryError(ALREADY_WITH_AUDIENCE);
    audience = opt;
  }
  // the daily cycle never launches an identical pair again: the action being run is left out (its own key)
  if (req.standing && (await taken(tx, brandId, c, ref, { exceptKey: req.key, today: manilaDate(now) }))) throw new DiscoveryError(ALREADY_WITH_AUDIENCE);
  const fund = room.allocationMinor - room.committedMinor >= req.dailyMinor;
  if (req.standing && !fund) throw new DiscoveryError("Not enough room in today's budget");
  const t = await createTest(tx, s, c, { key: req.key, actor: req.actor, launch: fund, policyKey: policy.versionKey, now, dailyMinor: req.dailyMinor, startAt: req.startAt ?? null, endAt: req.endAt ?? null,
    maxSpendMinor: req.maxSpendMinor, hypothesis: req.hypothesis, standing: req.standing, livePost: req.livePost, liveMedia: req.liveMedia, audience });
  const constraint = fund ? null : `Queued: ${formatMoney(room.committedMinor, room.currency)} of the ${formatMoney(room.allocationMinor, room.currency)} testing budget is already committed, so it starts when a slot frees up`;
  await audit(tx, { brandId, actor: req.actor, action: "autopilot.creative_test", target: t.id, detail: { candidate: c.key, asset: c.asset_id, post: c.post_id, audience: audience.ref, funded: fund, daily: req.dailyMinor.toString(), key: req.key } });
  return { test: t, funded: fund, constraint, duplicate: false };
}

/** The brand's broad targeting, the audience every test runs to unless the plan chose an approved one (cycle/audiences.ts). */
export const BROAD_AUDIENCE = { ref: BROAD.ref, name: BROAD.name } as const;

/** Hooks and creative names are untrusted text, cleaned by the one cleaner (lib/untrusted.ts): a hook up to 120 characters, a name up to 80. */
const hookText = (t: string | null) => untrustedText(t, 120);
const nameText = (t: string | null) => untrustedText(t, 80);

/**
 * What a test of this candidate would show, in two plain sentences, built only from the candidate's own fields: the
 * creative's name, its hook (never the post's text beyond it, never a link), the offer and the audience. Never an internal
 * id (asset, video or post id): the owner and the planner read it. createTest stores it on the test; the noon plan shows
 * it on the move.
 */
export function hypothesisFor(c: { source: Candidate["source"]; name: string | null; hook: string | null; offerName: string; audienceName: string; landingHost?: string | null }): string {
  const hook = hookText(c.hook);
  const name = nameText(c.name);
  // an Instagram post is paired with its offer by account alone: the hypothesis names the offer and where its button sends people
  if (c.source === "instagram") return `Instagram post ("${hook || "(no text)"}") can sell ${c.offerName}${c.landingHost ? `, its button sending people to ${c.landingHost},` : ""} at or below the cost per purchase limit when run on its own to ${c.audienceName}.`;
  return c.source === "post"
    ? `${name ? `Existing post "${name}"` : "An existing post"} ("${hook || "(no text)"}") can sell ${c.offerName} at or below the cost per purchase limit when run on its own to ${c.audienceName}.`
    : `${name ? `Drive creative "${name}"` : "A Drive creative"} with the hook "${hook || "(no text)"}" can sell ${c.offerName} at or below the cost per purchase limit when run on its own to ${c.audienceName}.`;
}

interface LaunchOpts { startAt?: Date | null; endAt?: Date | null; standing?: StandingApproval; livePost?: PagePost | PostGone; liveMedia?: OrganicPost | PostGone; audience?: AudienceOption }

const DAY_MS = 86_400_000;

async function createTest(tx: Db, s: AutopilotSettings, c: Candidate, o: { key: string; actor: string; launch: boolean; policyKey: string; now: Date; dailyMinor?: bigint; maxSpendMinor?: bigint; hypothesis?: string } & LaunchOpts): Promise<TestRow> {
  // a cycle test runs exactly the reviewed calendar: without one it is not created (the next plan offers it again)
  if (o.standing && (!o.startAt || !o.endAt)) throw new DiscoveryError(START_PASSED);
  if (!c.offer_id) throw new DiscoveryError("No in-scope offer for this creative");
  const [offer] = await tx<{ id: string; name: string; approved_urls: string[]; markets: string[]; default_page_meta_id: string | null; default_ig_meta_id: string | null }[]>`
    select id, name, approved_urls, markets, default_page_meta_id, default_ig_meta_id from offers where id = ${c.offer_id}`;
  const account = o.standing?.adAccountId ?? s.accountIds[0];
  const ctx = await accountContext(tx, s.brandId, account);
  if (!ctx?.currency || !ctx.timezone) throw new DiscoveryError("The ad account's currency or time zone is unknown: sync it first");
  // a cycle test's amount comes from the account's own authorization, so only the brand-settings path compares currencies
  if (!o.standing && ctx.currency !== s.currency) throw new DiscoveryError(`The ad account reports in ${ctx.currency} but the testing budget is in ${s.currency}. Set a ${ctx.currency} amount.`);
  let pageId = offer.default_page_meta_id;
  let destination: string | null = offer.approved_urls[0] ?? null;
  let sourceRef = c.video_id ?? "";
  // never from a source the owner has switched off in Limits
  const off = sourceOff(c.source, s.creativeSources);
  if (off) throw new DiscoveryError(off);
  if (c.source === "post") {
    const src = c.asset_id && c.post_id ? await postSource(tx, s.brandId, c.asset_id, c.post_id) : null;
    if (!src) throw new DiscoveryError("The post behind this creative can no longer be found");
    pageId = src.pageId;
    destination = offer.approved_urls.find((u) => norm(u) === norm(src.ctaLink)) ?? null;
    sourceRef = src.postId;
  } else if (c.source === "instagram") {
    // the media itself, under the offer's Page and Instagram account, sent to the offer's first approved landing page
    const src = c.post_id ? await instagramSource(tx, s.brandId, c.post_id) : null;
    if (!src) throw new DiscoveryError("The Instagram post behind this creative can no longer be found");
    sourceRef = src.mediaId;
  }
  // a stored fallback name carrying Meta's id is no name here (library/names.ts)
  const assetName = c.asset_id ? ownAssetName((await tx<{ name: string }[]>`select name from library_assets where id = ${c.asset_id} and brand_id = ${s.brandId}`)[0]?.name) : null;
  const hypothesis = (o.standing ? o.hypothesis : undefined) ?? hypothesisFor({ source: c.source, name: assetName, hook: c.hook, offerName: offer.name, audienceName: (o.audience ?? BROAD).name, landingHost: landingHost(destination) });
  if (!pageId) throw new DiscoveryError(`The offer "${offer.name}" has no default Facebook Page`);
  if (!destination) throw new DiscoveryError(`No approved landing page of "${offer.name}" matches this creative`);
  const markets = s.markets.length ? s.markets : offer.markets;
  if (!markets.length) throw new DiscoveryError("No market chosen: add the countries Autopilot may target");

  let daily = o.dailyMinor ?? s.testDailyMinor!;
  let maxSpend = s.testMaxSpendMinor!;
  let maxDays = s.testMaxDays;
  if (o.standing) {
    if (o.dailyMinor === undefined) throw new DiscoveryError(CONFIRM_TEST_AMOUNT);
    daily = o.dailyMinor;
    // the reviewed calendar's days, and its reviewed most it can spend; never recomputed from today's settings
    maxDays = Math.ceil((o.endAt!.getTime() - o.startAt!.getTime()) / DAY_MS);
    if (o.maxSpendMinor !== undefined) maxSpend = o.maxSpendMinor;
    else {
      // the test's total: its days at its daily amount, lowered to the brand's max spend only when that is in this account's currency
      maxSpend = daily * BigInt(maxDays);
      if (s.currency === ctx.currency && s.testMaxSpendMinor && s.testMaxSpendMinor < maxSpend) maxSpend = s.testMaxSpendMinor;
    }
  }
  const [t] = await tx<TestRow[]>`
    insert into discovery_tests (brand_id, candidate_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, audience_ref, funnel, slot_reason, daily_budget_minor, max_spend_minor, max_days,
      state, state_reason, idempotency_key, created_by)
    values (${s.brandId}, ${c.id}, ${offer.id}, ${account}, ${ctx.currency}, ${c.source}, ${sourceRef}, ${hypothesis}, ${(o.audience ?? BROAD).ref}, ${(o.audience ?? BROAD).funnel}, ${c.reasons.join("; ")}, ${daily}, ${maxSpend}, ${maxDays},
      ${o.launch ? "launching" : "queued"}, ${o.launch ? "Creating the campaign, ad set and ad (paused until scheduled)" : "Waiting for a free test slot"}, ${o.key}, ${o.actor})
    returning *`;
  await tx`update discovery_candidates set status = 'testing' where id = ${c.id}`;
  if (o.launch) await launchTest(tx, s, t, { pageId, igId: offer.default_ig_meta_id, destination, markets, policyKey: o.policyKey, now: o.now, startAt: o.startAt, endAt: o.endAt, standing: o.standing, livePost: o.livePost, liveMedia: o.liveMedia, audience: o.audience });
  return (await tx<TestRow[]>`select * from discovery_tests where id = ${t.id}`)[0];
}

/** Build the one-row batch for a test and approve it under the Autopilot policy when it is ready. */
async function launchTest(tx: Db, s: AutopilotSettings, t: TestRow, o: { pageId: string; igId: string | null; destination: string; markets: string[]; policyKey: string; now: Date } & LaunchOpts) {
  const [cand] = await tx<Candidate[]>`select * from discovery_candidates where id = ${t.candidate_id}`;
  const label = `Test ${t.id.slice(0, 8)}`;
  const requestedBy = o.standing ? "agent:cycle" : "agent:autopilot";
  let batchId: string;
  if (t.source === "post") {
    // the candidate's own post: the ad shows that exact story, never another story of the same library row
    const src = cand.asset_id && cand.post_id ? await postSource(tx, s.brandId, cand.asset_id, cand.post_id) : null;
    if (!src) throw new DiscoveryError("The post behind this creative can no longer be found");
    const [b] = await tx<{ id: string }[]>`insert into schedule_batches (brand_id, kind, source, requested_by, idempotency_key, name, offer_id, status, source_asset_id, purpose)
      values (${s.brandId}, 'reuse', 'folder', ${requestedBy}, ${`discovery:${t.id}`}, ${label}, ${t.offer_id}, 'awaiting_approval', ${cand.asset_id}, 'discovery') returning id`;
    batchId = b.id;
    const audienceRow = await audienceRowFor(tx, s.brandId, b.id, t, o.audience);
    await tx`insert into schedule_items (batch_id, brand_id, template_id, video_id, timezone, daily_budget_minor, currency, max_commitment_minor, status, status_reason, source_post_id, source_creative_id, audience_row_id)
      values (${b.id}, ${s.brandId}, null, null, 'UTC', 0, '', 0, 'draft', 'Checking the post', ${src.postId}, ${src.creatives.find((x) => x.adAccountId === t.ad_account_meta_id)?.creativeId ?? null}, ${audienceRow})`;
  } else if (t.source === "instagram") {
    // the candidate's own Instagram media: the ad is made from that media id, never from another post or an upload
    const src = cand.post_id ? await instagramSource(tx, s.brandId, cand.post_id) : null;
    if (!src) throw new DiscoveryError("The Instagram post behind this creative can no longer be found");
    const [b] = await tx<{ id: string }[]>`insert into schedule_batches (brand_id, kind, source, requested_by, idempotency_key, name, offer_id, status, purpose)
      values (${s.brandId}, 'reuse', 'folder', ${requestedBy}, ${`discovery:${t.id}`}, ${label}, ${t.offer_id}, 'awaiting_approval', 'discovery') returning id`;
    batchId = b.id;
    const audienceRow = await audienceRowFor(tx, s.brandId, b.id, t, o.audience);
    await tx`insert into schedule_items (batch_id, brand_id, template_id, video_id, timezone, daily_budget_minor, currency, max_commitment_minor, status, status_reason, source_ig_media_id, audience_row_id)
      values (${b.id}, ${s.brandId}, null, null, 'UTC', 0, '', 0, 'draft', 'Checking the Instagram post', ${src.mediaId}, ${audienceRow})`;
  } else {
    const [b] = await tx<{ id: string }[]>`insert into schedule_batches (brand_id, kind, template_id, template_version, source, requested_by, idempotency_key, name, offer_id, status, purpose)
      values (${s.brandId}, 'folder', null, null, 'folder', ${requestedBy}, ${`discovery:${t.id}`}, ${label}, ${t.offer_id}, 'awaiting_approval', 'discovery') returning id`;
    batchId = b.id;
    // the candidate's own copy variant: checked first, so a changed one never sends the launch to the copywriter. Copy the
    // claims check now gives to a person is pinned as it is: the approval refuses it with that more precise reason
    if (cand.variant_id) {
      const [v] = await tx<{ id: string }[]>`select id from variants where id = ${cand.variant_id} and video_id = ${cand.video_id} and superseded_by is null
        and internal_screening in ('passed', 'needs_review')`;
      if (!v) throw new DiscoveryError(CREATIVE_CHANGED);
    }
    const itemId = await prepareItem(tx, b.id, cand.video_id!, "Autopilot discovery test");
    if (cand.variant_id && itemId) {
      await tx`update schedule_items set variant_id = ${cand.variant_id} where id = ${itemId}`;
      await refreshReadiness(tx, itemId);
    }
    const audienceRow = await audienceRowFor(tx, s.brandId, b.id, t, o.audience);
    if (audienceRow) {
      if (!itemId) throw new DiscoveryError("This creative is not ready to test");
      await tx`update schedule_items set audience_row_id = ${audienceRow} where id = ${itemId}`;
    }
  }
  await tx`update discovery_tests set batch_id = ${batchId}, updated_at = now() where id = ${t.id}`;
  await saveTestSettings(tx, s, t, batchId, { ...o, approvedBy: o.standing?.approvedBy });
  if (o.standing && t.source === "post") {
    // a cycle test is approved in this transaction, so the post is judged now on what Meta returned just before (a read)
    if (!o.livePost) throw new DiscoveryError("The post could not be checked with Meta");
    const live = o.livePost;
    await recheckPosts(tx, s.brandId, batchId, { getPost: async () => live });
  }
  if (o.standing && t.source === "instagram") {
    // the same for an Instagram post: judged on the media as Meta returned it just before (exists, can be promoted, its account)
    if (!o.liveMedia) throw new DiscoveryError("The Instagram post could not be checked with Meta");
    const live = o.liveMedia;
    await recheckInstagram(tx, s.brandId, batchId, { getInstagramMedia: async () => live });
  }
  const r = await tryApprove(tx, s, t.id, o.policyKey, { standing: o.standing, startAt: o.startAt, endAt: o.endAt });
  if (o.standing && r !== "approved") {
    // a cycle test is approved now or not at all: the caller's transaction rolls back and nothing is kept
    const [x] = await tx<{ state_reason: string | null }[]>`select state_reason from discovery_tests where id = ${t.id}`;
    throw new DiscoveryError((x?.state_reason ?? "This test could not be approved").replace(/^Waiting: /, ""));
  }
}

/**
 * An approved audience for this test, copied into the test's own batch as its one ad set's audience (before the settings are
 * saved, so the item's ad set gets its targeting and the test's daily amount): proposed, by the cycle, with the approved row's
 * stored targeting, resolutions and expansion, and nothing left to create. Null for the broad audience. An audience no longer
 * approved for this account is refused, and nothing is made.
 */
async function audienceRowFor(tx: Db, brandId: string, batchId: string, t: TestRow, audience: AudienceOption | undefined): Promise<string | null> {
  if (!audience || audience.ref === "broad") return null;
  const still = (await approvedAudiences(tx, brandId, t.ad_account_meta_id, t.offer_id)).find((x) => x.ref === audience.ref);
  if (!still?.sourceRowId) throw new DiscoveryError(AUDIENCE_GONE);
  const [row] = await tx<{ id: string }[]>`
    insert into launch_audiences (brand_id, batch_id, key, strategy, funnel, included, name, targeting, targeting_before, resolved, unresolved, requires, reasoning, expansion, controls,
      budget_minor, status, created_by)
    select a.brand_id, ${batchId}, a.key, a.strategy, a.funnel, true, ${still.name}, a.targeting, a.targeting_before, a.resolved, '[]'::jsonb, '[]'::jsonb, a.reasoning, a.expansion, a.controls,
      ${t.daily_budget_minor}, 'proposed', 'agent:cycle'
    from launch_audiences a where a.id = ${still.sourceRowId} and a.brand_id = ${brandId}
    returning id`;
  if (!row) throw new DiscoveryError(AUDIENCE_GONE);
  return row.id;
}

/**
 * o.approvedBy: under a standing authorization, the owner who gave it saves the settings (never nobody). Under `standing` the
 * reviewed start and end are saved exactly (a start less than MIN_START_LEAD_MINUTES away is START_PASSED, never moved, and a
 * calendar the account's clock cannot hold to the minute is refused); otherwise the start is 30 minutes from now or the
 * planned start if later, and the test runs for its max days.
 */
async function saveTestSettings(tx: Db, s: AutopilotSettings, t: TestRow, batchId: string, o: { pageId: string; igId: string | null; destination: string; markets: string[]; now: Date; startAt?: Date | null; endAt?: Date | null; standing?: StandingApproval; approvedBy?: string }) {
  const ctx = await accountContext(tx, s.brandId, t.ad_account_meta_id);
  const tz = ctx!.timezone!;
  let start: Date;
  let end: { date: string; time: string } | null = null;
  if (o.standing) {
    if (!o.startAt || !o.endAt || o.startAt.getTime() < o.now.getTime() + MIN_START_LEAD_MINUTES * 60_000) throw new DiscoveryError(START_PASSED);
    start = o.startAt;
    end = { date: localDate(tz, o.endAt), time: localTime(tz, o.endAt) };
  } else {
    const soonest = new Date(o.now.getTime() + 30 * 60_000);
    start = o.startAt && o.startAt > soonest ? o.startAt : soonest;
  }
  const startDate = localDate(tz, start);
  const startTime = localTime(tz, start);
  const { templateId } = await saveFolderSettings(tx, s.brandId, batchId, {
    adAccountId: t.ad_account_meta_id, pageId: o.pageId, igId: o.igId, destinationUrl: o.destination, countries: o.markets, ageMin: 18, ageMax: 65, placements: "advantage",
    budgetBasis: "daily", budgetMinor: BigInt(t.daily_budget_minor), startDate, startTime, endDate: end?.date ?? addDaysLocal(startDate, t.max_days), endTime: end?.time ?? startTime,
    campaignMode: "new", namingPattern: `{offer} · Discovery ${t.id.slice(0, 8)} · {date}`,
  }, o.approvedBy ?? (await ownerId(tx, s))!, { system: true });
  if (o.standing) {
    // the instants saved must be the reviewed ones exactly (the settings hold account-local minutes)
    const [saved] = await tx<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from launch_templates where id = ${templateId}`;
    if (saved.start_at.getTime() !== o.startAt!.getTime() || saved.end_at.getTime() !== o.endAt!.getTime()) throw new DiscoveryError("The test's reviewed start or end cannot be set exactly in this account's time zone");
  }
}

async function ownerId(tx: Db, s: AutopilotSettings): Promise<string | null> {
  const [r] = await tx<{ started_by: string | null }[]>`select started_by from autopilot_settings where brand_id = ${s.brandId}`;
  return r?.started_by ?? null;
}

/** Approve a test's batch when its row is ready (file processed / post checked live). Safe to call repeatedly. */
export async function tryApprove(tx: Db, s: AutopilotSettings, testId: string, policyKey: string, opts: LaunchOpts = {}): Promise<"approved" | "waiting" | "failed"> {
  const [t] = await tx<TestRow[]>`select * from discovery_tests where id = ${testId} for update`;
  if (!t?.batch_id || t.state !== "launching") return "waiting";
  const b = await getFolderBatch(tx, t.batch_id);
  if (b.status !== "awaiting_approval") return b.status === "approved" ? "approved" : "waiting";
  const items = await tx<{ id: string; status: string; status_reason: string | null }[]>`select id, status, status_reason from schedule_items where batch_id = ${t.batch_id}`;
  for (const it of items) await refreshReadiness(tx, it.id);
  const sum = await approvalSummary(tx, t.batch_id);
  if (sum.blockers.some((x) => x.startsWith("The start time is too close"))) {
    // a cycle test never moves its reviewed start: it is not sent, and the next plan offers the creative again
    if (opts.standing) throw new DiscoveryError(START_PASSED);
    // the row took longer to get ready than the start allowed: move the start, then try again next tick
    const [offer] = await tx<{ default_page_meta_id: string | null; default_ig_meta_id: string | null; markets: string[] }[]>`select default_page_meta_id, default_ig_meta_id, markets from offers where id = ${t.offer_id}`;
    const [tmpl] = await tx<{ page_meta_id: string; ig_meta_id: string | null; destination_url: string; countries: string[] }[]>`select page_meta_id, ig_meta_id, destination_url, countries from launch_templates where id = ${b.template_id}`;
    await saveTestSettings(tx, s, t, t.batch_id, { pageId: tmpl?.page_meta_id ?? offer.default_page_meta_id!, igId: tmpl?.ig_meta_id ?? offer.default_ig_meta_id, destination: tmpl.destination_url, markets: tmpl.countries, now: await appNow(tx), startAt: opts.startAt });
    return "waiting";
  }
  if (sum.blockers.length) {
    const hard = items.find((i) => i.status === "draft" && /can't be used|failed the claims|not eligible|no longer/i.test(i.status_reason ?? ""));
    if (hard) {
      await tx`update discovery_tests set state = 'failed', state_reason = ${await testReason(tx, t, hard.status_reason)}, updated_at = now() where id = ${t.id}`;
      // a second audience's failure is its own: the creative's status follows its broad test only
      if (t.audience_ref === "broad") await tx`update discovery_candidates set status = 'blocked', blocked_reason = ${hard.status_reason} where id = ${t.candidate_id}`;
      else await releaseAfterSecondAudience(tx, t);
      return "failed";
    }
    await tx`update discovery_tests set state_reason = ${`Waiting: ${sum.blockers[0]}`}, updated_at = now() where id = ${t.id}`;
    return "waiting";
  }
  try {
    const version = (await getFolderBatch(tx, t.batch_id)).version;
    const r = opts.standing ? await approveStandingBatch(tx, s.brandId, t.batch_id, version, opts.standing) : await approveDiscoveryBatch(tx, s.brandId, t.batch_id, version, policyKey);
    await tx`update discovery_tests set proposal_id = ${r.proposalId}, state_reason = ${opts.standing ? "Approved under the standing authorization; being sent to Meta" : "Approved under the Autopilot policy; being sent to Meta"}, updated_at = now() where id = ${t.id}`;
    return "approved";
  } catch (e) {
    if (e instanceof LaunchError) {
      await tx`update discovery_tests set state_reason = ${`Waiting: ${e.message.slice(0, 300)}`}, updated_at = now() where id = ${t.id}`;
      return "waiting";
    }
    throw e;
  }
}

// ------------------------------------------------------------------------------- evaluating tests

export interface TestEvidence {
  spendMinor: bigint;
  purchases: number;
  valueMinor: bigint;
  impressions: number;
  linkClicks: number;
  days: number;
  lastDate: string | null;
  fetchedAt: Date | null;
}

export async function testEvidence(db: Db, t: TestRow, goalEvent: string): Promise<TestEvidence> {
  const action = EVENT_ACTION_TYPE[goalEvent.toLowerCase()] ?? "purchase";
  const [r] = await db<{ spend: bigint | null; purchases: string | null; value: string | null; impressions: string | null; clicks: string | null; days: number; last: string | null; fetched: Date | null }[]>`
    select sum(spend_minor)::bigint as spend, sum(coalesce((actions->>${action})::numeric, 0))::text as purchases, sum(coalesce((action_values->>${action})::numeric, 0))::text as value,
      sum(impressions)::text as impressions, sum(link_clicks)::text as clicks, count(*)::int as days, max(date)::text as last, max(fetched_at) as fetched
    from insights_daily where ad_account_meta_id = ${t.ad_account_meta_id} and level = 'adset' and object_meta_id = ${t.adset_meta_id ?? ""}`;
  return {
    spendMinor: BigInt(r.spend ?? 0), purchases: Number(r.purchases ?? 0), valueMinor: BigInt(Math.round(Number(r.value ?? 0))), impressions: Number(r.impressions ?? 0),
    linkClicks: Number(r.clicks ?? 0), days: r.days, lastDate: r.last, fetchedAt: r.fetched,
  };
}

export interface Verdict {
  state: TestRow["state"];
  reason: string;
  pause: boolean;
}

/**
 * Deterministic test rules. Never judged on a few hours of zero purchases; never past its approved
 * exposure; promotion needs enough purchases, CPP within the limit and ROAS above the floor, on
 * conversions that had time to arrive.
 */
export function judge(t: Pick<TestRow, "state" | "started_at" | "max_spend_minor" | "max_days" | "paused_at">, e: TestEvidence, th: Thresholds, s: Pick<AutopilotSettings, "minPurchases" | "conversionLagHours">, now: Date, maxDataAgeMinutes = 180): Verdict | null {
  if (!t.started_at) return null;
  if (!e.fetchedAt || now.getTime() - e.fetchedAt.getTime() > maxDataAgeMinutes * 60_000) return null; // stale or no data: missing reporting is never read as zero
  const c = th.currency;
  const hours = (now.getTime() - t.started_at.getTime()) / 3_600_000;
  const perf = performance({ spendMinor: e.spendMinor, purchases: e.purchases, valueMinor: e.valueMinor, matured: true }, th);
  const atLimit = e.spendMinor >= BigInt(t.max_spend_minor) || hours >= t.max_days * 24;
  const pausedFor = t.paused_at ? (now.getTime() - t.paused_at.getTime()) / 3_600_000 : 0;
  const matured = t.state === "awaiting_attribution" ? pausedFor >= s.conversionLagHours : hours >= s.conversionLagHours;
  const cppOk = perf.cppMinor !== null && th.maxCppMinor !== null && perf.cppMinor <= th.maxCppMinor;
  const roasOk = th.minRoas === null || (perf.roas !== null && perf.roas >= th.minRoas);
  const figures = `${formatMoney(e.spendMinor, c)} spent, ${e.purchases} purchase(s)${perf.cppMinor !== null ? `, CPP ${formatMoney(perf.cppMinor, c)}` : ""}${perf.roas !== null ? `, ROAS ${perf.roas}` : ""}`;
  const limits = `limit CPP ${th.maxCppMinor !== null ? formatMoney(th.maxCppMinor, c) : "not set"}${th.minRoas !== null ? `, ROAS floor ${th.minRoas}` : ""}`;

  if (th.maxCppMinor === null) {
    if (atLimit && t.state === "testing") return { state: "awaiting_attribution", reason: `Reached its approved limit (${figures}). Profitability unverified: no cost per purchase limit is set.`, pause: true };
    return null;
  }
  if (t.state === "testing" || t.state === "ready_to_scale") {
    if (e.purchases >= s.minPurchases && cppOk && roasOk && hours >= s.conversionLagHours) return { state: "ready_to_scale", reason: `Ready to scale: ${figures} (${limits}), after ${Math.round(hours)} h.`, pause: false };
    // a clear loser: twice the CPP limit spent with no purchase, after a full day and the conversion lag
    if (e.purchases === 0 && e.spendMinor >= th.maxCppMinor * 2n && hours >= Math.max(24, s.conversionLagHours)) return { state: "stopped", reason: `Stopped: ${figures} with no purchase, more than twice the ${formatMoney(th.maxCppMinor, c)} CPP limit.`, pause: true };
    if (atLimit) return { state: "awaiting_attribution", reason: `Reached its approved limit (${figures}); paused while late purchases are counted for ${s.conversionLagHours} h.`, pause: true };
    return null;
  }
  if (t.state === "awaiting_attribution" && matured) {
    if (e.purchases >= s.minPurchases && cppOk && roasOk) return { state: "ready_to_scale", reason: `Ready to scale after attribution: ${figures} (${limits}).`, pause: false };
    if (e.purchases === 0 || (perf.cppMinor !== null && perf.cppMinor > th.maxCppMinor * 2n)) return { state: "stopped", reason: `Did not earn its keep: ${figures} (${limits}).`, pause: false };
    return { state: "inconclusive", reason: `Inconclusive: ${figures} (${limits}); not enough purchases to tell.`, pause: false };
  }
  return null;
}

// ------------------------------------------------------------------------------- following tests (the daily cycle)

export interface TestChange { testId: string; from: string; to: string; reason: string }

type FollowedTest = TestRow & { schedule_item_id: string | null; updated_at: Date };
interface ItemFact {
  id: string; status: string; status_reason: string | null; campaign_meta_id: string | null; adset_meta_id: string | null; ad_meta_id: string | null;
  slot_start: Date | null; slot_end: Date | null;
  /** The item reached delivering or completed at some point (first delivery seen, or a recorded transition). */
  delivered: boolean;
}
/** What one rule changes besides the state and its reason; null keeps the stored value. */
interface Change {
  to: string;
  reason: string;
  ids?: { campaign: string | null; adset: string | null; ad: string | null; item: string };
  startedAt?: Date | null;
  pausedAt?: Date | null;
  decided?: boolean;
  candidate?: { status: "blocked" | "tested"; reason: string | null };
  /** The change is a verdict on synced results (rule 7): the test gets a "judged" record. */
  judged?: boolean;
}
/** The verified facts about one test, read from this database only; each is read once, when a rule first asks. */
interface Facts {
  t: FollowedTest;
  now: Date;
  item(): Promise<ItemFact | null>;
  adsetStatus(): Promise<string | null>;
  unsure(): Promise<boolean>;
  ambiguous(): Promise<boolean>;
  lastPauseAt(): Promise<Date | null>;
  verdict(): Promise<Verdict | null>;
  /** An executed promotion of this test that set its end date (the plan action the cutoff settled, or a read-back settled later). */
  promoted(): Promise<boolean>;
  /** What the test's launch left on Meta (batchFootprint): the ids it created and the steps whose outcome is unknown. */
  footprint(): Promise<{ ids: string[]; unsure: string[] }>;
  /**
   * The ids known not to be able to spend, judged only on a complete structure sync of the account that finished after the
   * test became unknown (before it, the mirror may predate our own writes, such as a launch switching its ads on): paused,
   * archived or deleted in the mirror, or not listed by that sync (gone from Meta). Empty without such a sync.
   */
  cannotSpend(ids: string[]): Promise<Set<string>>;
}
interface Rule { from: readonly string[]; apply(f: Facts): Promise<Change | null> }

const GONE = ["failed", "cancelled", "missed"];
const MAYBE_ON_META = "Part of this test may be on Meta; check it in Ads Manager";
const PAUSED_EARLY = "Paused before it delivered";
const PAUSED_DRAFT = "Created paused on Meta and never switched on: this environment does not activate ads";
/**
 * An `unknown` launch is followed again (rules 1-3) only once its schedule item has the Meta ids a read-back verified and
 * no step's outcome is unknown: followUnknownLaunches sets them when a sync shows the whole launch live. A launch that
 * stopped part-way never gets them (its remaining steps are never sent), so row 10 decides it.
 */
const resolved = async (f: Facts, it: ItemFact | null): Promise<boolean> => f.t.state !== "unknown" || (!!it?.adset_meta_id && !(await f.unsure()));
const linkOf = (it: ItemFact) => ({ campaign: it.campaign_meta_id, adset: it.adset_meta_id, ad: it.ad_meta_id, item: it.id });
const onMeta = (it: ItemFact) => `campaign ${it.campaign_meta_id}, ad set ${it.adset_meta_id}, ad ${it.ad_meta_id}`;

/**
 * The lifecycle rules, in order: for a test in one of `from`, the first rule that returns a change wins. Each needs a
 * verified fact (the schedule item the launch read back, the plan action's settled result, the ad set in our mirror, or
 * judge() on synced Insights); nothing is assumed from a write that was only attempted.
 */
const RULES: Rule[] = [
  // 0. paused before it delivered (a person in Ads Manager, or a safety pause such as a stop condition): respected, never
  // retried automatically, and its slot is freed. First, so it wins over 1-3 (a paused ad set whose item still reads
  // meta_scheduled must not be linked as scheduled and kept funded). An item that failed, was cancelled or missed is
  // left to 4-5, which say whether part of it may still be on Meta.
  { from: ["launching", "scheduled"], apply: async (f) => {
    const it = await f.item();
    if (it && (it.delivered || ["delivering", "completed", ...GONE].includes(it.status))) return null;
    if (!f.t.adset_meta_id && !it?.adset_meta_id) return null; // nothing on Meta known to be paused
    if (it?.status !== "held" && (await f.adsetStatus()) !== "PAUSED") return null;
    return { to: "stopped", reason: it?.status === "paused_draft_verified" ? PAUSED_DRAFT : PAUSED_EARLY, ids: it?.adset_meta_id ? linkOf(it) : undefined, pausedAt: (await f.lastPauseAt()) ?? f.now, decided: true, candidate: { status: "tested", reason: null } };
  } },
  // 1. created on Meta and read back, start still ahead
  { from: ["launching", "unknown"], apply: async (f) => {
    const it = await f.item();
    if (!it?.adset_meta_id || !["meta_scheduled", "eligible"].includes(it.status) || !(await resolved(f, it))) return null;
    return { to: "scheduled", reason: `On Meta: ${onMeta(it)}${it.slot_start ? `; starts ${it.slot_start.toISOString()}` : ""}`, ids: linkOf(it) };
  } },
  // 2. delivery observed in Insights
  { from: ["launching", "scheduled", "unknown"], apply: async (f) => {
    const it = await f.item();
    if (it?.status !== "delivering" || !(await resolved(f, it))) return null;
    return { to: "testing", reason: `Delivering on Meta: ${onMeta(it)}`, ids: linkOf(it), startedAt: it.slot_start ?? f.now };
  } },
  // 3. its window ended after delivery
  { from: ["launching", "scheduled", "testing", "unknown"], apply: async (f) => {
    const it = await f.item();
    if (it?.status !== "completed" || !(await resolved(f, it))) return null;
    return { to: "awaiting_attribution", reason: `Its window ended${it.slot_end ? ` ${it.slot_end.toISOString()}` : ""}; late purchases are counted before it is judged`, ids: linkOf(it), startedAt: it.slot_start ?? f.t.started_at ?? f.now, pausedAt: it.slot_end ?? f.now };
  } },
  // 4. the launch did not happen, and nothing of it may be left on Meta (a launch whose last answer was lost may be: 5). An
  // unknown launch a later sync read back (resolved) whose window then ended without delivery is decided here too
  { from: ["launching", "scheduled", "unknown"], apply: async (f) => {
    const it = await f.item();
    if (!it || !GONE.includes(it.status) || (await f.unsure()) || (await f.ambiguous())) return null;
    if (f.t.state === "unknown" && !(await resolved(f, it))) return null;
    const reason = it.status_reason ?? `The launch ${it.status}`;
    return { to: "failed", reason, candidate: { status: "blocked", reason } };
  } },
  // 5. part of it may be on Meta: left as it is, its slot kept, never sent again
  { from: ["launching", "scheduled"], apply: async (f) => {
    const it = await f.item();
    if ((it && GONE.includes(it.status) && (await f.unsure())) || (await f.ambiguous())) return { to: "unknown", reason: MAYBE_ON_META };
    return null;
  } },
  // 6. its ad set was paused (by its limit, the owner or a person in Ads Manager)
  { from: ["testing"], apply: async (f) => {
    if ((await f.adsetStatus()) !== "PAUSED") return null;
    return { to: "awaiting_attribution", reason: "Its ad set is paused; late purchases are counted before it is judged", pausedAt: (await f.lastPauseAt()) ?? f.now };
  } },
  // 9. promoted: the promotion ran and its read-back confirmed the new end date (an executed plan action), so it scales. Before
  // the verdict (7): a promotion that already ran on Meta is never undone by deciding the test stopped or inconclusive
  { from: ["ready_to_scale", "testing", "awaiting_attribution"], apply: async (f) => {
    if (!(await f.promoted())) return null;
    return { to: "scaling", reason: "Promoted: the budget and the end date read back from Meta", decided: true };
  } },
  // 7. judged on synced results; a verdict that needs a pause is a plan move for the cutoff, never made here
  { from: ["testing", "awaiting_attribution"], apply: async (f) => {
    const v = await f.verdict();
    if (!v || v.pause !== false || v.state === f.t.state) return null;
    return { to: v.state, reason: v.reason, decided: true, judged: true, candidate: ["inconclusive", "stopped"].includes(v.state) ? { status: "tested", reason: null } : undefined };
  } },
  // 8. its ad set is gone from Meta, or a scaling winner was switched off
  { from: ["scheduled", "testing", "ready_to_scale", "scaling"], apply: async (f) => {
    const st = await f.adsetStatus();
    const gone = st === "ARCHIVED" || st === "DELETED";
    if (!gone && !(f.t.state === "scaling" && st === "PAUSED")) return null;
    return { to: "stopped", reason: gone ? `Its ad set was ${st!.toLowerCase()} on Meta` : "Its ad set was paused on Meta; it no longer scales", pausedAt: f.t.paused_at ?? f.now, decided: true, candidate: { status: "tested", reason: null } };
  } },
  // 10. an unknown launch turned out to leave nothing that can spend: no step is unknown any more, and every object it
  // created is gone (the latest complete sync did not see it), archived, deleted or paused in the mirror
  { from: ["unknown"], apply: async (f) => {
    if (await f.unsure()) return null;
    const { ids } = await f.footprint();
    const off = await f.cannotSpend(ids);
    if (ids.some((id) => !off.has(id))) return null;
    const reason = ids.length ? "Nothing of this test can spend on Meta" : "Nothing of this test reached Meta";
    return { to: "failed", reason, decided: true, candidate: { status: "blocked", reason } };
  } },
];

function factsOf(tx: Db, t: FollowedTest, now: Date, ctx: () => Promise<{ s: AutopilotSettings; maxDataAge: number }>): Facts {
  const once = <T>(read: () => Promise<T>) => { let p: Promise<T> | null = null; return () => (p ??= read()); };
  const item = once(async () => t.batch_id ? (await tx<ItemFact[]>`
      select i.id, i.status, i.status_reason, i.campaign_meta_id, i.adset_meta_id, i.ad_meta_id, i.slot_start, i.slot_end,
        (i.first_delivery_at is not null or exists (select 1 from schedule_events e where e.item_id = i.id and e.to_status in ('delivering', 'completed'))) as delivered
      from schedule_items i where i.batch_id = ${t.batch_id} order by i.created_at, i.id limit 1`)[0] ?? null : null);
  const footprint = once(async () => (t.batch_id ? batchFootprint(tx, t.batch_id) : { ids: [], unsure: [] }));
  /** The test's ad set: its own link, else the one its launch read back. */
  const adsetId = async () => t.adset_meta_id ?? (await item())?.adset_meta_id ?? null;
  return {
    t, now, item,
    adsetStatus: once(async () => {
      const id = await adsetId();
      return id ? (await tx<{ status: string | null }[]>`select status from meta_objects where brand_id = ${t.brand_id} and level = 'adset' and meta_id = ${id}`)[0]?.status ?? null : null;
    }),
    unsure: once(async () => (await footprint()).unsure.length > 0),
    footprint,
    cannotSpend: async (ids) => {
      if (!ids.length) return new Set<string>();
      const [ss] = await tx<{ attempt: Date }[]>`select last_attempt_at as attempt from sync_state
        where brand_id = ${t.brand_id} and ad_account_meta_id = ${t.ad_account_meta_id} and kind = 'structure'
          and last_success_at >= last_attempt_at and last_attempt_at > ${t.updated_at}`;
      if (!ss) return new Set<string>();
      const seen = await tx<{ meta_id: string; status: string | null }[]>`select meta_id, status from meta_objects
        where brand_id = ${t.brand_id} and meta_id = any(${ids}) and last_synced_at >= ${ss.attempt}`;
      const live = new Set(seen.filter((o) => !["PAUSED", "ARCHIVED", "DELETED"].includes(o.status ?? "")).map((o) => o.meta_id));
      return new Set(ids.filter((id) => !live.has(id)));
    },
    promoted: once(async () => (await tx`
      select 1 from plan_actions where brand_id = ${t.brand_id} and exec_status = 'executed' and evidence->>'rule' = 'promote' and evidence->>'testId' = ${t.id}
        and jsonb_typeof(proposed->'endTime') = 'string' limit 1`).length > 0),
    ambiguous: once(async () => (await tx`select 1 from plan_actions where brand_id = ${t.brand_id} and kind = 'launch_test' and idempotency_key = ${t.idempotency_key} and exec_status = 'ambiguous' limit 1`).length > 0),
    lastPauseAt: once(async () => {
      const id = await adsetId();
      return id ? (await tx<{ executed_at: Date }[]>`
        select executed_at from proposals where brand_id = ${t.brand_id} and target_meta_id = ${id} and action = 'pause' and status = 'executed'
          and executed_at is not null and executed_at <= ${now} order by executed_at desc limit 1`)[0]?.executed_at ?? null : null;
    }),
    verdict: once(async () => {
      if (!t.adset_meta_id || !t.started_at) return null;
      const { s, maxDataAge } = await ctx();
      let th: Thresholds;
      try { th = thresholds(t.offer_id ? await currentEconomics(tx, t.offer_id) : null, t.currency); } catch { return null; } // a currency mismatch is a hold in the plan, not a verdict
      return judge(t, await testEvidence(tx, t, s.goalEvent), th, s, now, maxDataAge);
    }),
  };
}

/**
 * Brings each open test of the brand up to date with what is verified: the schedule item its launch read back, the
 * plan action's settled result, the ad set in our mirror, and judge() on synced Insights (decision 3). It reads only
 * this database and writes only discovery_tests and discovery_candidates; it never approves, proposes, funds or
 * launches, and never calls Meta. Each change is one update guarded by the state it read, so a repeat (or a call
 * racing this one) changes nothing, and a test frees its slot exactly once. `now` is the only clock it reads.
 * One test that cannot be reconciled (an error reading or writing it) is skipped, logged and returned in `errors`;
 * the others are still brought up to date (each test runs in its own savepoint, so its error does not abort the rest).
 */
export async function reconcileTests(tx: Db, brandId: string, now: Date, opts: { testId?: string } = {}): Promise<{ changed: TestChange[]; errors: Array<{ testId: string; error: string }> }> {
  const tests = await tx<FollowedTest[]>`select * from discovery_tests where brand_id = ${brandId} and state = any(${[...OPEN_STATES]})
    and (${opts.testId ?? null}::uuid is null or id = ${opts.testId ?? null}) order by created_at, id`;
  const changed: TestChange[] = [];
  const errors: Array<{ testId: string; error: string }> = [];
  const ctx = new Map<string, Promise<{ s: AutopilotSettings; maxDataAge: number }>>();
  const ctxOf = (account: string) => () => {
    if (!ctx.has(account)) ctx.set(account, (async () => {
      const s = await getSettings(tx, brandId);
      const policy = await effectivePolicy(tx, brandId, account, null, now);
      return { s, maxDataAge: policy.brand?.max_data_age_minutes ?? 180 };
    })());
    return ctx.get(account)!;
  };
  // inside a transaction a failed statement aborts it, so each test gets a savepoint; outside one, each statement stands alone
  const isolated = <T>(fn: (db: Db) => Promise<T>): Promise<T> => ("savepoint" in tx ? (tx as Tx).savepoint((sp) => fn(sp as unknown as Db)) : fn(tx)) as Promise<T>;
  for (const first of tests) {
    try {
      changed.push(...await isolated((db) => followTest(db, first, now, ctxOf(first.ad_account_meta_id))));
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      log.warn("reconcileTests: test skipped", { brandId, testId: first.id, error });
      errors.push({ testId: first.id, error });
    }
  }
  return { changed, errors };
}

/** Moves one test through the rules until none applies. Returns its changes. */
async function followTest(tx: Db, first: FollowedTest, now: Date, ctx: () => Promise<{ s: AutopilotSettings; maxDataAge: number }>): Promise<TestChange[]> {
  const changed: TestChange[] = [];
  let t = first;
  // one rule per step, then the facts are read again: a test can move more than one step in one call (launching to
  // awaiting attribution when its window already ended), and a second call finds nothing left to do
  for (let step = 0; step < RULES.length; step++) {
    const f = factsOf(tx, t, now, ctx);
    let c: Change | null = null;
    for (const r of RULES) if (r.from.includes(t.state) && (c = await r.apply(f))) break;
    if (!c) break;
    // a move to unknown is stamped when it is made (after the launch call returned or threw), never with the caller's
    // clock, which the cutoff read at its claim before any launch write: rule 10 then counts only a structure sync that
    // started after the last launch write ended, so a sync that listed the objects before their switch-on is no proof
    const stamp = c.to === "unknown" ? await appNow(tx) : now;
    // a second audience's test that closes says so, naming its audience (its copied row's cleaned name), not the creative
    if (c.candidate && t.audience_ref !== "broad") c = { ...c, reason: await testReason(tx, t, c.reason) };
    const [row] = await tx<FollowedTest[]>`
      update discovery_tests set state = ${c.to}, state_reason = ${c.reason.slice(0, 500)},
        campaign_meta_id = coalesce(${c.ids?.campaign ?? null}, campaign_meta_id), adset_meta_id = coalesce(${c.ids?.adset ?? null}, adset_meta_id),
        ad_meta_id = coalesce(${c.ids?.ad ?? null}, ad_meta_id), schedule_item_id = coalesce(${c.ids?.item ?? null}::uuid, schedule_item_id),
        started_at = coalesce(${c.startedAt ?? null}::timestamptz, started_at), paused_at = coalesce(${c.pausedAt ?? null}::timestamptz, paused_at),
        decided_at = case when ${!!c.decided} then ${now}::timestamptz else decided_at end, updated_at = ${stamp}
      where id = ${t.id} and state = ${t.state}
      returning *`;
    if (!row) break; // another call moved it first
    // the creative's status follows its broad test only: a second audience's test that fails, stops or is judged changes its
    // own row (its reason names the audience), never the creative, whose broad test may still be running
    if (c.candidate && t.candidate_id && t.audience_ref === "broad") {
      await tx`update discovery_candidates set status = ${c.candidate.status}, blocked_reason = case when ${c.candidate.status} = 'blocked' then ${c.candidate.reason} else blocked_reason end
        where id = ${t.candidate_id}`;
    } else if (!(OPEN_STATES as readonly string[]).includes(c.to)) await releaseAfterSecondAudience(tx, t);
    if (t.state === "unknown" && c.to === "failed") await closeFailedLaunch(tx, t);
    await testRecords(tx, t, row, c, f, now, ctx);
    changed.push({ testId: t.id, from: t.state, to: c.to, reason: c.reason });
    t = row;
  }
  return changed;
}

/** Ad set statuses that cannot spend: a test whose ad set reads one of these was verified off on Meta. */
const OFF_ON_META = ["PAUSED", "ARCHIVED", "DELETED"];

/**
 * The records of a test's change (cycle/records.ts): a verdict is "judged"; a test verified off on Meta whose creative is now
 * marked tested is "retired" (never retried on its own, never deleted). Records only, each in its own savepoint: they never
 * change the test or what runs.
 */
async function testRecords(tx: Db, before: FollowedTest, row: FollowedTest, c: Change, f: Facts, now: Date, ctx: () => Promise<{ s: AutopilotSettings; maxDataAge: number }>): Promise<void> {
  const retired = c.candidate?.status === "tested" && before.audience_ref === "broad" && !!before.candidate_id && OFF_ON_META.includes((await f.adsetStatus()) ?? "");
  if (!c.judged && !retired) return;
  const write = (state: "judged" | "retired") => safely(tx, row.brand_id, recordKeys.test(row.id, state), async (sp) => {
    const ev = await testEvidence(sp, row, (await ctx()).s.goalEvent);
    const spent = BigInt(row.spend_minor) > ev.spendMinor ? BigInt(row.spend_minor) : ev.spendMinor;
    await recordTest(sp, row.brand_id, row.id, state, { spendMinor: spent.toString(), purchases: ev.purchases }, now);
  });
  if (c.judged) await write("judged");
  if (retired) await write("retired");
}

/** The audience of a second-audience test, as its batch's copied row names it (cleaned and bounded when copied). */
export async function testAudienceName(tx: Db, t: Pick<TestRow, "batch_id" | "brand_id">): Promise<string> {
  const [r] = t.batch_id ? await tx<{ name: string }[]>`select a.name from schedule_items i join launch_audiences a on a.id = i.audience_row_id
    where i.batch_id = ${t.batch_id} and a.brand_id = ${t.brand_id} order by i.created_at, i.id limit 1` : [];
  return r?.name ?? "its second audience";
}

/**
 * The reason a test's own row stores when it closes or stops: a second audience's test names its audience ("The test to
 * <audience>: <reason>"), on every path that writes one, so the owner never reads it as the creative's own result.
 */
export async function testReason<R extends string | null>(tx: Db, t: Pick<TestRow, "audience_ref" | "batch_id" | "brand_id">, reason: R): Promise<R> {
  if (reason === null || t.audience_ref === "broad") return reason;
  return `The test to ${await testAudienceName(tx, t)}: ${reason}`.slice(0, 500) as R;
}

/**
 * A second audience's test closed. The creative's status follows its broad test only, but a broad test that was cancelled
 * while this one still ran (Stop all testing, a withdrawn launch) left the creative `testing`: once no test of it is open,
 * it is free to test again, as the broad close would have left it. Never touches a creative that is not `testing`.
 */
export async function releaseAfterSecondAudience(tx: Db, t: Pick<TestRow, "id" | "candidate_id" | "audience_ref">): Promise<void> {
  if (!t.candidate_id || t.audience_ref === "broad") return;
  await tx`update discovery_candidates set status = 'eligible' where id = ${t.candidate_id} and status = 'testing'
    and not exists (select 1 from discovery_tests x where x.candidate_id = ${t.candidate_id} and x.id <> ${t.id} and x.state = any(${[...OPEN_STATES]}))`;
}

/**
 * An `unknown` launch that turned out not to have happened (nothing of it can spend): its money is no longer counted
 * (the held reservation is released), its batch and the approval that was still open are failed, and the "check it in
 * Ads Manager" alert of its plan action is resolved. Database only; each update is guarded by the status it changes.
 */
export const LAUNCH_NOT_ON_META = "The launch did not reach Meta";

async function closeFailedLaunch(tx: Db, t: FollowedTest): Promise<void> {
  if (!t.batch_id) return;
  const [b] = await tx<{ proposal_id: string | null }[]>`select proposal_id from schedule_batches where id = ${t.batch_id}`;
  if (b?.proposal_id) {
    await settleReservation(tx, b.proposal_id, "released");
    await tx`update proposals set status = 'failed', status_reason = 'Nothing of this test can spend on Meta' where id = ${b.proposal_id} and status in ('approved', 'executing')`;
  }
  // a batch already scheduled on Meta (read back live by a later sync) keeps that status: what it put on Meta stays its record
  await tx`update schedule_batches set status = 'failed', updated_at = now() where id = ${t.batch_id} and status not in ('failed', 'cancelled', 'scheduled')`;
  // the unconfirmed launch action is settled: it did not reach Meta (one a read-back already settled keeps its status)
  await tx`update plan_actions set exec_status = 'failed', skip_reason = ${LAUNCH_NOT_ON_META}
    where brand_id = ${t.brand_id} and kind = 'launch_test' and idempotency_key = ${t.idempotency_key} and exec_status = 'ambiguous'`;
  const actions = await tx<{ id: string }[]>`select id from plan_actions where brand_id = ${t.brand_id} and kind = 'launch_test' and idempotency_key = ${t.idempotency_key}`;
  for (const a of actions) await resolveAlert(tx, t.brand_id, `cycle_unconfirmed:${a.id}`);
}

/**
 * One pass over a brand's tests: send ready batches, pick up Meta ids and delivery, judge each test,
 * pause the ones that hit their limit, and fund queued tests from freed slots (never refunding money
 * already spent: a closed test frees its daily budget from tomorrow's commitments, not today's spend).
 */
export async function advanceTests(tx: Db, brandId: string): Promise<{ approved: number; judged: number; paused: number; filled: number }> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`autopilot:tests:${brandId}`}, 0))`;
  const s = await getSettings(tx, brandId);
  const policy = await effectivePolicy(tx, brandId, s.accountIds[0] ?? null);
  const now = await appNow(tx);
  let approved = 0, judged = 0, paused = 0, filled = 0;
  const suppressed = !!(s.suppressTestsUntil && s.suppressTestsUntil > now);
  const tests = await tx<TestRow[]>`select * from discovery_tests where brand_id = ${brandId} and state = any(${[...OPEN_STATES]}) order by created_at`;
  for (const t of tests) {
    // "stop all testing until ...": tests in flight stop spending now; late purchases are still counted
    if (suppressed && (t.state === "testing" || (t.state === "launching" && !t.proposal_id))) {
      const why = await testReason(tx, t, `Testing stopped by the owner until ${s.suppressTestsUntil!.toISOString()}${s.suppressReason ? ` (${s.suppressReason})` : ""}`);
      if (t.state === "launching") {
        await tx`update discovery_tests set state = 'cancelled', state_reason = ${why}, updated_at = now() where id = ${t.id}`;
        if (t.batch_id) await tx`update schedule_batches set status = 'cancelled', updated_at = now() where id = ${t.batch_id} and status = 'awaiting_approval'`;
        // the creative is free to test again only when this was its broad test and no other test of it still runs
        if (t.audience_ref === "broad") await tx`update discovery_candidates set status = 'eligible' where id = ${t.candidate_id} and status = 'testing'
          and not exists (select 1 from discovery_tests x where x.candidate_id = ${t.candidate_id} and x.id <> ${t.id} and x.state = any(${[...OPEN_STATES]}))`;
        else await releaseAfterSecondAudience(tx, t);
      } else if (t.adset_meta_id) {
        await proposeChange(tx, { brandId, action: "pause", level: "adset", metaId: t.adset_meta_id, adAccountId: t.ad_account_meta_id, params: { test_id: t.id }, rationale: why, evidence: { test: t.id }, spendAtRiskMinor: 0n, currency: t.currency, ruleRef: "autopilot.tests_suppressed" });
        await tx`update discovery_tests set state = 'awaiting_attribution', state_reason = ${why}, paused_at = now(), next_review_at = ${new Date(now.getTime() + s.conversionLagHours * 3_600_000)}, updated_at = now() where id = ${t.id}`;
        paused++;
      }
      continue;
    }
    if (t.state === "launching") {
      if (s.status === "running" && (await tryApprove(tx, s, t.id, policy.versionKey)) === "approved") approved++;
      const [it] = await tx<{ campaign_meta_id: string | null; adset_meta_id: string | null; ad_meta_id: string | null; status: string; status_reason: string | null; slot_start: Date | null }[]>`
        select campaign_meta_id, adset_meta_id, ad_meta_id, status, status_reason, slot_start from schedule_items where batch_id = ${t.batch_id} order by created_at limit 1`;
      if (it?.adset_meta_id && ["meta_scheduled", "eligible", "delivering"].includes(it.status)) {
        await tx`update discovery_tests set campaign_meta_id = ${it.campaign_meta_id}, adset_meta_id = ${it.adset_meta_id}, ad_meta_id = ${it.ad_meta_id}, state = 'testing',
          state_reason = ${`On Meta: campaign ${it.campaign_meta_id}, ad set ${it.adset_meta_id}, ad ${it.ad_meta_id}`}, started_at = ${it.slot_start ?? now}, next_review_at = ${new Date(now.getTime() + 3_600_000)}, updated_at = now() where id = ${t.id}`;
      } else if (it && ["failed", "cancelled", "missed"].includes(it.status)) {
        await tx`update discovery_tests set state = 'failed', state_reason = ${await testReason(tx, t, it.status_reason)}, updated_at = now() where id = ${t.id}`;
        await releaseAfterSecondAudience(tx, t);
      }
      continue;
    }
    const econ = t.offer_id ? await currentEconomics(tx, t.offer_id) : null;
    let th: Thresholds;
    try { th = thresholds(econ, t.currency); } catch (e) {
      await tx`update discovery_tests set state_reason = ${(e as Error).message}, updated_at = now() where id = ${t.id}`;
      continue;
    }
    const ev = await testEvidence(tx, t, s.goalEvent);
    await tx`update discovery_tests set spend_minor = ${ev.spendMinor}, evidence = ${tx.json({ ...ev, spendMinor: ev.spendMinor.toString(), valueMinor: ev.valueMinor.toString(), thresholds: { maxCpp: th.maxCppMinor?.toString() ?? null, minRoas: th.minRoas, basis: th.basis } } as never)} where id = ${t.id}`;
    if (t.state === "scaling") continue;
    const v = judge(t, ev, th, s, now, policy.brand?.max_data_age_minutes ?? 180);
    if (!v || v.state === t.state) continue;
    judged++;
    if (v.pause && t.adset_meta_id) {
      await proposeChange(tx, { brandId, action: "pause", level: "adset", metaId: t.adset_meta_id, adAccountId: t.ad_account_meta_id, params: { test_id: t.id }, rationale: v.reason, evidence: { test: t.id, ...ev, spendMinor: ev.spendMinor.toString(), valueMinor: ev.valueMinor.toString() }, spendAtRiskMinor: 0n, currency: t.currency, ruleRef: "autopilot.test_limit" });
      paused++;
    }
    await tx`update discovery_tests set state = ${v.state}, state_reason = ${await testReason(tx, t, v.reason)}, paused_at = case when ${v.pause} then now() else paused_at end,
      decided_at = case when ${["ready_to_scale", "inconclusive", "stopped"].includes(v.state)} then now() else decided_at end,
      next_review_at = ${new Date(now.getTime() + (v.state === "awaiting_attribution" ? s.conversionLagHours : 6) * 3_600_000)}, updated_at = now() where id = ${t.id}`;
    if (["inconclusive", "stopped"].includes(v.state)) {
      if (t.audience_ref === "broad") await tx`update discovery_candidates set status = 'tested' where id = ${t.candidate_id}`;
      else await releaseAfterSecondAudience(tx, t);
    }
    await recordDecision(tx, {
      brandId, key: `test:${t.id}:${v.state}`, kind: v.state === "stopped" ? "stop_test" : v.state === "ready_to_scale" ? "promote" : v.pause ? "pause" : "continue",
      adAccountId: t.ad_account_meta_id, campaignMetaId: t.campaign_meta_id, adsetMetaId: t.adset_meta_id, adMetaId: t.ad_meta_id, postId: t.source === "post" ? t.source_ref : null, testId: t.id,
      hypothesis: t.hypothesis, rationale: v.reason, evidence: { spend: ev.spendMinor.toString(), purchases: ev.purchases, value: ev.valueMinor.toString(), days: ev.days, basis: th.basis },
      currency: t.currency, ruleRef: "autopilot.discovery_judge", policyVersion: policy.versionKey, status: "executed",
    });
  }
  // fund queued tests from free slots, unless testing is suppressed
  if (s.status === "running" && !s.discoveryStopped && !(s.suppressTestsUntil && s.suppressTestsUntil > now)) {
    let slots = await slotView(tx, s);
    const queued = await tx<TestRow[]>`select * from discovery_tests where brand_id = ${brandId} and state = 'queued' order by created_at`;
    for (const q of queued) {
      if (slots.allocationMinor - slots.committedMinor < BigInt(q.daily_budget_minor)) break;
      const [offer] = await tx<{ default_page_meta_id: string | null; default_ig_meta_id: string | null; approved_urls: string[]; markets: string[] }[]>`select default_page_meta_id, default_ig_meta_id, approved_urls, markets from offers where id = ${q.offer_id}`;
      await tx`update discovery_tests set state = 'launching', state_reason = 'A slot opened: creating the campaign, ad set and ad', updated_at = now() where id = ${q.id}`;
      try {
        let pageId = offer.default_page_meta_id!;
        let dest = offer.approved_urls[0];
        const off = sourceOff(q.source, s.creativeSources);
        if (off) throw new DiscoveryError(off);
        if (q.source === "post") {
          const [cand] = await tx<Candidate[]>`select * from discovery_candidates where id = ${q.candidate_id}`;
          const src = await postSource(tx, brandId, cand.asset_id!, cand.post_id);
          if (!src) throw new DiscoveryError("The post behind this creative can no longer be found");
          pageId = src.pageId;
          dest = offer.approved_urls.find((u) => norm(u) === norm(src.ctaLink)) ?? dest;
        }
        await launchTest(tx, s, { ...q, state: "launching" }, { pageId, igId: offer.default_ig_meta_id, destination: dest, markets: s.markets.length ? s.markets : offer.markets, policyKey: policy.versionKey, now });
        filled++;
      } catch (e) {
        await tx`update discovery_tests set state = 'failed', state_reason = ${(e as Error).message.slice(0, 300)}, updated_at = now() where id = ${q.id}`;
      }
      slots = await slotView(tx, s);
    }
  }
  return { approved, judged, paused, filled };
}
