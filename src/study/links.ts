/**
 * YouTube links RD pastes. Only single videos: playlists, channels and searches are refused, because
 * Ads Pilot studies exactly the videos it is given and never looks for others.
 */
export type LinkResult = { ok: true; youtubeId: string; url: string } | { ok: false; input: string; reason: string };

const ID = /^[A-Za-z0-9_-]{11}$/;

export function parseYouTubeLink(input: string): LinkResult {
  const raw = input.trim();
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { ok: false, input: raw, reason: "Not a link" };
  }
  const host = u.hostname.replace(/^(www|m|music)\./, "").toLowerCase();
  let id: string | null = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0] ?? null;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else {
      const m = /^\/(shorts|embed|live|v)\/([^/?#]+)/.exec(u.pathname);
      if (m) id = m[2];
      else if (u.pathname.startsWith("/playlist")) return { ok: false, input: raw, reason: "A playlist: paste the links of the videos in it" };
      else if (/^\/(@|c\/|channel\/|user\/)/.test(u.pathname)) return { ok: false, input: raw, reason: "A channel: paste the links of the videos to study" };
      else if (u.pathname.startsWith("/results")) return { ok: false, input: raw, reason: "A search page: paste the links of the videos to study" };
    }
  } else return { ok: false, input: raw, reason: "Not a YouTube link" };
  if (!id || !ID.test(id)) return { ok: false, input: raw, reason: "No video id in that link" };
  return { ok: true, youtubeId: id, url: `https://www.youtube.com/watch?v=${id}` };
}

/** Every YouTube-looking link in a message or a pasted list. */
export function findYouTubeLinks(text: string): LinkResult[] {
  const found = text.match(/(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\/[^\s<>"')]+/gi) ?? [];
  const seen = new Set<string>();
  const out: LinkResult[] = [];
  for (const f of found) {
    const r = parseYouTubeLink(f);
    const k = r.ok ? r.youtubeId : r.input;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}
