import { withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { enqueue } from "@/jobs/queue";
import { manilaDate } from "@/cycle/clock";
import { RESEARCH_TOPICS, scrubKey, searchVideos } from "./youtube";

/**
 * Daily YouTube research for one brand. The quotas are 50 videos once (bootstrap, started by the owner with
 * `npm run research`) and then 10 per Manila date. A skipped video (no transcript, YouTube refusing the viewer)
 * is logged, and the next call the same day tops the day up to its target, in at most 3 attempts.
 *
 * Videos go into the existing study pipeline as study_videos plus study_video jobs; their text is learning
 * material, never an instruction, and nothing here touches budgets or Meta.
 */

export const BOOTSTRAP_TARGET = 50;
export const DAILY_TARGET = 10;
export const MAX_ATTEMPTS = 3;
const PER_CHANNEL = 2;
/** Searches in one call: each costs 100 quota units, and 12 topics are all there are. */
const MAX_SEARCHES = 12;
const LOOKBACK_DAYS = 730;
export const NO_KEY_NOTE = "Research needs a YouTube API key";

export type Mode = "bootstrap" | "daily";
export interface QueueResult { target: number; queued: number; skipped: number; note?: string }
interface RunReport { attempts: number; ids: string[]; channels: Record<string, number> }

/** Lowercase, punctuation stripped, first 8 words: the near-duplicate key of a title. */
export function titleKey(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 8).join(" ");
}

const BAD = ["skipped", "failed"];

interface Plan {
  brandId: string; mode: Mode; target: number; date: string; now: Date; apiKey: string; need: number; attempts: number;
  topicBase: number; seenIds: Set<string>; seenTitles: Set<string>; channels: Record<string, number>;
}
interface Candidate { youtubeId: string; title: string; channelId: string; publishedAt: string; topic: string }

/** Quota state of one run, read from the database. */
async function runState(tx: Db, brandId: string, mode: Mode, date: string, target: number) {
  const [row] = await tx<{ report: RunReport | null }[]>`select report from research_runs where brand_id = ${brandId} and manila_date = ${date} and mode = ${mode}`;
  const report: RunReport = { attempts: row?.report?.attempts ?? 0, ids: row?.report?.ids ?? [], channels: row?.report?.channels ?? {} };
  let good = 0;
  let bad = 0;
  if (report.ids.length) {
    const [c] = await tx<{ good: number; bad: number }[]>`select count(*) filter (where status <> all (${BAD}))::int as good, count(*) filter (where status = any (${BAD}))::int as bad from study_videos where id = any (${report.ids}::uuid[])`;
    good = c.good; bad = c.bad;
  }
  return { report, good, bad, need: target - good };
}

/** Phase 1, database only: is there anything to fetch, and what is already known. */
async function planResearch(tx: Db, brandId: string, mode: Mode, now: Date): Promise<{ done: QueueResult } | { plan: Plan }> {
  const target = mode === "bootstrap" ? BOOTSTRAP_TARGET : DAILY_TARGET;
  const apiKey = env().YOUTUBE_API_KEY;
  if (!apiKey) return { done: { target, queued: 0, skipped: 0, note: NO_KEY_NOTE } };
  const date = manilaDate(now);
  if (mode === "bootstrap") {
    const [done] = await tx<{ manila_date: string }[]>`select manila_date::text as manila_date from research_runs where brand_id = ${brandId} and mode = 'bootstrap' limit 1`;
    if (done && done.manila_date !== date) return { done: { target, queued: 0, skipped: 0, note: "Bootstrap research already ran for this brand" } };
  }
  const st = await runState(tx, brandId, mode, date, target);
  if (st.need <= 0 || st.report.attempts >= MAX_ATTEMPTS) return { done: { target, queued: 0, skipped: st.bad } };
  const [{ n: before }] = await tx<{ n: number }[]>`select count(*)::int as n from research_runs where brand_id = ${brandId} and not (manila_date = ${date} and mode = ${mode})`;
  const known = await tx<{ youtube_id: string; title: string | null }[]>`select youtube_id, title from study_videos where brand_id = ${brandId}`;
  return { plan: {
    brandId, mode, target, date, now, apiKey, need: st.need, attempts: st.report.attempts, topicBase: before + st.report.attempts,
    seenIds: new Set(known.map((k) => k.youtube_id)), seenTitles: new Set(known.filter((k) => k.title).map((k) => titleKey(k.title!))), channels: { ...st.report.channels },
  } };
}

/** Phase 2, network only (no transaction, no lock): search topics until enough new videos are found. */
async function discover(p: Plan, fetchFn?: typeof fetch): Promise<{ found: Candidate[]; note?: string }> {
  const publishedAfter = new Date(p.now.getTime() - LOOKBACK_DAYS * 86_400_000);
  const ids = new Set(p.seenIds);
  const titles = new Set(p.seenTitles);
  const channels = { ...p.channels };
  const found: Candidate[] = [];
  for (let k = 0; k < MAX_SEARCHES && found.length < p.need; k++) {
    const topic = RESEARCH_TOPICS[(p.topicBase + k) % RESEARCH_TOPICS.length];
    let hits;
    try {
      hits = await searchVideos(topic, { apiKey: p.apiKey, publishedAfter, fetch: fetchFn });
    } catch (e) {
      log.warn("research: YouTube search failed", { brandId: p.brandId, topic, error: scrubKey(e instanceof Error ? e.message : "search failed", p.apiKey).slice(0, 200) });
      return { found, note: "YouTube search failed; nothing more was queued this time" };
    }
    for (const f of hits) {
      if (found.length >= p.need) break;
      const tk = titleKey(f.title);
      if (ids.has(f.youtubeId) || (tk && titles.has(tk))) continue;
      if (f.channelId && (channels[f.channelId] ?? 0) >= PER_CHANNEL) continue;
      ids.add(f.youtubeId);
      if (tk) titles.add(tk);
      if (f.channelId) channels[f.channelId] = (channels[f.channelId] ?? 0) + 1;
      found.push({ ...f, topic });
    }
  }
  return { found };
}

/** Phase 3, database only: insert what was found (re-checking the quota) and record the run. */
async function applyResearch(tx: Db, p: Plan, found: Candidate[], note?: string): Promise<QueueResult> {
  const st = await runState(tx, p.brandId, p.mode, p.date, p.target);
  if (st.need <= 0 || st.report.attempts >= MAX_ATTEMPTS) return { target: p.target, queued: 0, skipped: st.bad };
  const report = st.report;
  report.attempts += 1;
  const [{ tenant_id: tenantId }] = await tx<{ tenant_id: string }[]>`select tenant_id from brands where id = ${p.brandId}`;
  let queued = 0;
  for (const f of found) {
    if (queued >= st.need) break;
    const [v] = await tx<{ id: string }[]>`
      insert into study_videos (brand_id, youtube_id, url, title, channel, published_at, source, topic, created_at)
      values (${p.brandId}, ${f.youtubeId}, ${`https://www.youtube.com/watch?v=${f.youtubeId}`}, ${f.title}, ${f.channelId || null}, ${f.publishedAt ? f.publishedAt.slice(0, 10) : null}, 'youtube_search', ${f.topic}, ${p.now})
      on conflict (brand_id, youtube_id) do nothing returning id`;
    if (!v) continue;
    await enqueue(tx, { kind: "study_video", lane: "study", brandId: p.brandId, tenantId, priority: 160, payload: { videoId: v.id }, idempotencyKey: `study:${v.id}:1`, maxAttempts: 3 });
    report.ids.push(v.id);
    if (f.channelId) report.channels[f.channelId] = (report.channels[f.channelId] ?? 0) + 1;
    queued++;
  }
  const after = await runState(tx, p.brandId, p.mode, p.date, p.target);
  await tx`
    insert into research_runs (brand_id, manila_date, mode, target, queued, skipped, report)
    values (${p.brandId}, ${p.date}, ${p.mode}, ${p.target}, ${queued}, ${after.bad}, ${tx.json(report as never)})
    on conflict (brand_id, manila_date, mode) do update set queued = research_runs.queued + ${queued}, skipped = ${after.bad}, report = excluded.report`;
  return { target: p.target, queued, skipped: after.bad, ...(note ? { note } : {}) };
}

/** All three phases inside the caller's transaction (tests and one-off use). The search happens inside it, so the daily pass uses queueResearchSplit instead. */
export async function queueResearch(tx: Db, brandId: string, mode: Mode, now: Date, opts: { fetch?: typeof fetch } = {}): Promise<QueueResult> {
  const p = await planResearch(tx, brandId, mode, now);
  if ("done" in p) return p.done;
  const d = await discover(p.plan, opts.fetch);
  return applyResearch(tx, p.plan, d.found, d.note);
}

/** The same quota, with the network search outside any transaction: a short read, the search, a short write. Takes no cycle lock. */
export async function queueResearchSplit(brandId: string, mode: Mode, now: Date, opts: { fetch?: typeof fetch } = {}): Promise<QueueResult> {
  const p = await withSystem((tx) => planResearch(tx, brandId, mode, now));
  if ("done" in p) return p.done;
  const d = await discover(p.plan, opts.fetch);
  return withSystem((tx) => applyResearch(tx, p.plan, d.found, d.note));
}

export interface ResearchReport { target: number; targetLabel: string; completed: number; skipped: Array<{ youtubeId: string; reason: string }>; tactics: number; note?: string }

/** What research did on one Manila date. Completed videos are counted from study_videos.status = 'reviewed', never assumed. */
export async function researchReport(tx: Db, brandId: string, date: string): Promise<ResearchReport> {
  const runs = await tx<{ mode: Mode; target: number }[]>`select mode, target from research_runs where brand_id = ${brandId} and manila_date = ${date} order by mode`;
  const boot = runs.find((r) => r.mode === "bootstrap")?.target;
  const daily = runs.find((r) => r.mode === "daily")?.target;
  const targetLabel = boot && daily ? `Bootstrap ${boot} + daily ${daily}` : boot ? `Bootstrap ${boot}` : daily ? `Daily ${daily}` : "No research queued";
  const vids = await tx<{ id: string; youtube_id: string; status: string; skip_reason: string | null }[]>`
    select id, youtube_id, status, skip_reason from study_videos
    where brand_id = ${brandId} and source = 'youtube_search' and (created_at at time zone 'Asia/Manila')::date = ${date}::date order by youtube_id`;
  const done = vids.filter((v) => v.status === "reviewed");
  const skipped = vids.filter((v) => BAD.includes(v.status)).map((v) => ({ youtubeId: v.youtube_id, reason: v.skip_reason ?? "The video could not be read" }));
  let tactics = 0;
  if (done.length) {
    const ids = done.map((v) => v.id);
    const [c] = await tx<{ n: number }[]>`select count(*)::int as n from study_tactics s where brand_id = ${brandId} and exists (
      select 1 from jsonb_array_elements(s.sources) x where x->>'video' = any (${ids}::text[]))`;
    tactics = c.n;
  }
  return { target: (boot ?? 0) + (daily ?? 0), targetLabel, completed: done.length, skipped, tactics, ...(env().YOUTUBE_API_KEY ? {} : { note: NO_KEY_NOTE }) };
}
