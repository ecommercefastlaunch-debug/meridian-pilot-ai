/**
 * A library row with no name of its own is stored under a fallback that carries Meta's id ("Video <id>", "Image <id>",
 * "Creative <id>", "Multi-asset ad <id>"; library/sync.ts). Stored names are never renamed; where a name is SHOWN to the
 * owner or the planner, such a fallback is treated as no name.
 */
// only the shapes those ids really have: a numeric Graph id (long, or a "<page>_<post>" pair), a 32-character image hash, or
// an id of the simulated adapter ("lib_vid_1", "demo_page_rd_pub_1"). A human name such as "Video 2", "Image final" or
// "Video final_v2" is a real name.
const FALLBACK = /^(Video|Image|Creative|Multi-asset ad) (\d{6,}|\d+_\d+|[0-9a-f]{32}|(?:lib|demo)_[A-Za-z0-9_]+)$/;

/** The asset's own name, or null when it is empty or only a stored fallback carrying an id. */
export function ownAssetName(name: string | null | undefined): string | null {
  const n = (name ?? "").trim();
  return n && !FALLBACK.test(n) ? n : null;
}

const DATE = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric" });

/** A neutral name for a creative without one: "a video from Dec 1, 2026", "a post from Dec 1, 2026" (no date: "a video"). */
export function neutralAssetName(kind: string | null | undefined, at: Date | null | undefined): string {
  const what = kind === "video" ? "a video" : kind === "image" ? "an image" : kind === "instagram" ? "an Instagram post" : "a post";
  return at ? `${what} from ${DATE.format(new Date(at))}` : what;
}
