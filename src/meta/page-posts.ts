/**
 * The library's listing of a Page's posts reads two Graph edges one after the other, as one listing for its caller:
 *   1. `{page}/published_posts`: the Page's published posts;
 *   2. `{page}/ads_posts` with `include_inline_create=true`: the unpublished posts made for ads (dark posts and the posts
 *      created inside ads). Meta's reference says it needs pages_manage_ads, pages_show_list, ads_management and the
 *      ADVERTISE task on the Page, so a read-only connection is refused there.
 * `promotable_posts`, which used to give both at once, was deprecated in Graph API v3.3 and no longer exists.
 *
 * The cursor the caller holds says which edge the listing is in and that edge's own Meta cursor. It never carries a
 * paging URL or a token.
 */
import { MetaApiError, PagingFault } from "./errors";

export type PagePostsEdge = "published_posts" | "ads_posts";

/** The plain reason recorded for the Page's posts when Meta refuses ads_posts for lack of permission (never Meta's text). */
export const ADS_POSTS_NOT_LISTED = "Posts made inside ads are not listed: Meta needs campaign management allowed for that.";
/** The plain reason recorded when Meta answers ads_posts with its invalid-request refusal (#100), for example a field it does not accept. */
export const ADS_POSTS_NOT_ACCEPTED = "Posts made inside ads are not listed: Meta did not accept the request for them.";

/** Meta's invalid-request refusal (#100, class invalid), never a paging fault (which has no Meta code). */
export function isInvalidRequest(err: unknown): boolean {
  return err instanceof MetaApiError && err.errorClass === "invalid" && err.info.code === 100 && !(err instanceof PagingFault);
}

const PREFIX: Record<PagePostsEdge, string> = { published_posts: "published:", ads_posts: "ads:" };

/** The cursor for a position in the listing: `after` null is the start of that edge. */
export function pagePostsCursor(edge: PagePostsEdge, after: string | null): string {
  return `${PREFIX[edge]}${after ?? ""}`;
}

/**
 * Where a cursor points. null is the start of the listing. A cursor this listing did not write (for example one kept by
 * a job queued before the listing changed) starts the listing again from its first page: a read, so nothing is lost.
 */
export function readPagePostsCursor(cursor: string | null): { edge: PagePostsEdge; after: string | null } {
  if (cursor !== null) {
    for (const edge of ["published_posts", "ads_posts"] as const) {
      if (cursor.startsWith(PREFIX[edge])) return { edge, after: cursor.slice(PREFIX[edge].length) || null };
    }
  }
  return { edge: "published_posts", after: null };
}

/** The cursor after a page of `edge` whose own next cursor is `next` (null: that edge is done). */
export function nextPagePostsCursor(edge: PagePostsEdge, next: string | null): string | null {
  if (next !== null) return pagePostsCursor(edge, next);
  return edge === "published_posts" ? pagePostsCursor("ads_posts", null) : null;
}
