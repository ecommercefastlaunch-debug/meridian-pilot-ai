import type { Db } from "@/lib/db";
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

export async function queueResearch(tx: Db, brandId: string, mode: Mode, now: Date, opts: { fetch?: typeof fetch } = {}): Promise<QueueResult> {
  const target = mode === "bootstrap" ? BOOTSTRAP_TARGET : DAILY_TARGET;
  const apiKey = env().YOUTUBE_API_KEY;
  if (!apiKey) return { target, queued: 0, skipped: 0, note: NO_KEY_NOTE };
  const date = manilaDate(now);

  if (mode === "bootstrap") {
    const [done] = await tx<{ manila_date: string }[]>`select manila_date::text as manila_date from research_runs where brand_id = ${brandId} and mode = 'bootstrap' limit 1`;
    if (done && done.manila_date !== date) return { target, queued: 0, skipped: 0, note: "Bootstrap research already ran for this brand" };
  }
  const [row] = await tx<{ queued: number; report: RunReport | null }[]>`select queued, report from research_runs where brand_id = ${brandId} and manila_date = ${date} and mode = ${mode}`;
  const report: RunReport = { attempts: row?.report?.attempts ?? 0, ids: row?.report?.ids ?? [], channels: row?.report?.channels ?? {} };

  const [{ n: before }] = await tx<{ n: number }[]>`select count(*)::int as n from research_runs where brand_id = ${brandId} and not (manila_date = ${date} and mode = ${mode})`;
  const counts = async () => {
    if (!report.ids.length) return { good: 0, bad: 0 };
    const [c] = await tx<{ good: number; bad: number }[]>`select count(*) filter (where status <> all (${BAD}))::int as good, count(*) filter (where status = any (${BAD}))::int as bad from study_videos where id = any (${report.ids}::uuid[])`;
    return c;
  };
  const have = await counts();
  const need = target - have.good;
  if (need <= 0 || report.attempts >= MAX_ATTEMPTS) return { target, queued: 0, skipped: have.bad };

  report.attempts += 1;
  // titles and ids already known for this brand
  const known = await tx<{ youtube_id: string; title: string | null }[]>`select youtube_id, title from study_videos where brand_id = ${brandId}`;
  const seenIds = new Set(known.map((k) => k.youtube_id));
  const seenTitles = new Set(known.filter((k) => k.title).map((k) => titleKey(k.title!)));
  const publishedAfter = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);

  let queued = 0;
  let note: string | undefined;
  const [{ tenant_id: tenantId }] = await tx<{ tenant_id: string }[]>`select tenant_id from brands where id = ${brandId}`;
  for (let k = 0; k < MAX_SEARCHES && queued < need; k++) {
    const topic = RESEARCH_TOPICS[(before + report.attempts - 1 + k) % RESEARCH_TOPICS.length];
    let found;
    try {
      found = await searchVideos(topic, { apiKey, publishedAfter, fetch: opts.fetch });
    } catch (e) {
      const msg = scrubKey(e instanceof Error ? e.message : "search failed", apiKey).slice(0, 200);
      log.warn("research: YouTube search failed", { brandId, topic, error: msg });
      note = "YouTube search failed; nothing more was queued this time";
      break;
    }
    for (const f of found) {
      if (queued >= need) break;
      const tk = titleKey(f.title);
      if (seenIds.has(f.youtubeId) || (tk && seenTitles.has(tk))) continue;
      if (f.channelId && (report.channels[f.channelId] ?? 0) >= PER_CHANNEL) continue;
      seenIds.add(f.youtubeId);
      if (tk) seenTitles.add(tk);
      const [v] = await tx<{ id: string }[]>`
        insert into study_videos (brand_id, youtube_id, url, title, channel, published_at, source, topic, created_at)
        values (${brandId}, ${f.youtubeId}, ${`https://www.youtube.com/watch?v=${f.youtubeId}`}, ${f.title}, ${f.channelId || null}, ${f.publishedAt ? f.publishedAt.slice(0, 10) : null}, 'youtube_search', ${topic}, ${now})
        on conflict (brand_id, youtube_id) do nothing returning id`;
      if (!v) continue;
      await enqueue(tx, { kind: "study_video", lane: "study", brandId, tenantId, priority: 160, payload: { videoId: v.id }, idempotencyKey: `study:${v.id}:1`, maxAttempts: 3 });
      report.ids.push(v.id);
      if (f.channelId) report.channels[f.channelId] = (report.channels[f.channelId] ?? 0) + 1;
      queued++;
    }
  }
  const after = await counts();
  await tx`
    insert into research_runs (brand_id, manila_date, mode, target, queued, skipped, report)
    values (${brandId}, ${date}, ${mode}, ${target}, ${queued}, ${after.bad}, ${tx.json(report as never)})
    on conflict (brand_id, manila_date, mode) do update set queued = research_runs.queued + ${queued}, skipped = ${after.bad}, report = excluded.report`;
  return { target, queued, skipped: after.bad, ...(note ? { note } : {}) };
}

export interface ResearchReport { target: number; completed: number; skipped: Array<{ youtubeId: string; reason: string }>; tactics: number; note?: string }

/** What research did on one Manila date. Completed videos are counted from study_videos.status = 'reviewed', never assumed. */
export async function researchReport(tx: Db, brandId: string, date: string): Promise<ResearchReport> {
  const [t] = await tx<{ target: number | null }[]>`select sum(target)::int as target from research_runs where brand_id = ${brandId} and manila_date = ${date}`;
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
  return { target: t?.target ?? 0, completed: done.length, skipped, tactics, ...(env().YOUTUBE_API_KEY ? {} : { note: NO_KEY_NOTE }) };
}
