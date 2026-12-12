/**
 * YouTube discovery through the official Data API v3 `search.list` endpoint, and nothing else: no page scraping,
 * no browsing, no media download. It returns video ids and titles; reading a video happens later in the study
 * pipeline exactly as for links RD pastes. The API key is sent only in the request URL, and is never logged,
 * stored or put in an error message.
 */

export const RESEARCH_TOPICS = [
  "Meta ads creative testing",
  "CBO vs ABO",
  "scaling winners",
  "Advantage+ shopping",
  "cost per purchase diagnosis",
  "hook writing for paid social",
  "UGC ads",
  "offer testing",
  "broad targeting",
  "attribution and conversion lag",
  "budget pacing",
  "creative fatigue",
] as const;

export interface FoundVideo { youtubeId: string; title: string; channelId: string; publishedAt: string }

const ENDPOINT = "https://www.googleapis.com/youtube/v3/search";
const TIMEOUT_MS = 15_000;

/** Removes the key (as given, and any `key=` parameter) from text that may be logged or returned. */
export function scrubKey(text: string, apiKey?: string): string {
  let s = text.replace(/([?&]key=)[^&\s"']+/gi, "$1[redacted]").replace(/AIza[A-Za-z0-9_-]{20,}/g, "[redacted]");
  if (apiKey) s = s.split(apiKey).join("[redacted]").split(encodeURIComponent(apiKey)).join("[redacted]");
  return s;
}

export async function searchVideos(q: string, opts: { apiKey: string; publishedAfter: Date; fetch?: typeof fetch }): Promise<FoundVideo[]> {
  const params = new URLSearchParams({
    part: "snippet", type: "video", maxResults: "25", order: "relevance", relevanceLanguage: "en",
    q, publishedAfter: opts.publishedAfter.toISOString(), key: opts.apiKey,
  });
  const doFetch = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(`${ENDPOINT}?${params.toString()}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`YouTube search could not be reached: ${scrubKey(e instanceof Error ? e.message : String(e), opts.apiKey).slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(`YouTube search failed with status ${res.status}`);
  let body: unknown;
  try { body = await res.json(); } catch { throw new Error("YouTube search returned an unreadable answer"); }
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const out: FoundVideo[] = [];
  for (const it of items as Array<{ id?: { videoId?: unknown }; snippet?: { title?: unknown; channelId?: unknown; publishedAt?: unknown } }>) {
    const id = it?.id?.videoId;
    const sn = it?.snippet;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{6,20}$/.test(id) || !sn || typeof sn.title !== "string") continue;
    out.push({ youtubeId: id, title: sn.title.slice(0, 300), channelId: typeof sn.channelId === "string" ? sn.channelId : "", publishedAt: typeof sn.publishedAt === "string" ? sn.publishedAt : "" });
  }
  return out;
}
