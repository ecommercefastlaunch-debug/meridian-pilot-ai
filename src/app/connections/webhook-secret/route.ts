import type { NextRequest } from "next/server";
import { withBrandScope } from "@/lib/db";
import { log } from "@/lib/log";
import { SESSION_COOKIE, actorFor, userFromToken } from "@/server/auth";
import { posPanelSecret, secretShownAt } from "@/ui/pos-panel-data";
import { SECRET_FRAME_HEADERS, secretFrameHtml } from "@/ui/pos-secret-frame";

/**
 * GET /connections/webhook-secret?b=<brandId>&c=<connectionId>: the framed document that shows a shop's new webhook secret
 * once (Task 14, fix round 1). The Connections page frames it while a secret waits; the page itself never takes the secret,
 * so the page's payload, which the browser's router restores on Back, never holds it. The secret is taken (read and cleared,
 * one audit row with an empty detail) only for the brand's OWNER, only by a same-origin frame (`Sec-Fetch-Dest: iframe`,
 * `Sec-Fetch-Site: same-origin`), never by a prefetch. Every other request gets the plain line and leaves the secret in
 * place. The answer is never cached and only this site may frame it. Nothing here logs a secret.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const answer = (html: string, status = 200) => new Response(html, { status, headers: SECRET_FRAME_HEADERS });

export async function GET(req: NextRequest): Promise<Response> {
  const h = req.headers;
  const dest = h.get("sec-fetch-dest");
  const site = h.get("sec-fetch-site");
  const prefetch = h.get("next-router-prefetch") !== null || h.get("purpose") === "prefetch" || (h.get("sec-purpose") ?? "").includes("prefetch");
  if (dest !== "iframe" || site !== "same-origin" || prefetch) return answer(secretFrameHtml({ secret: null, shownAt: null, note: "Open the Connections page to see the webhook secret." }), 400);
  const brandId = req.nextUrl.searchParams.get("b") ?? "";
  const connectionId = req.nextUrl.searchParams.get("c") ?? "";
  const user = await userFromToken(req.cookies.get(SESSION_COOKIE)?.value);
  if (!user) return answer(secretFrameHtml({ secret: null, shownAt: null, note: "Sign in again to see the webhook secret." }), 401);
  if (!UUID.test(brandId) || !UUID.test(connectionId) || user.roles[brandId] !== "owner")
    return answer(secretFrameHtml({ secret: null, shownAt: null, note: "Only the brand's owner sees the webhook secret." }), 404);
  try {
    // a secret taken here is used up even if the answer never reaches the browser: the owner can make a new one
    const shown = await withBrandScope([brandId], async (tx) => {
      const secret = await posPanelSecret(tx, brandId, connectionId, actorFor(user, brandId));
      return { secret, shownAt: secret === null ? await secretShownAt(tx, brandId, connectionId) : null };
    });
    return answer(secretFrameHtml(shown));
  } catch (err) {
    log.warn("webhook secret frame could not be read", { brandId, errorClass: err instanceof Error ? err.name : "error" });
    return answer(secretFrameHtml({ secret: null, shownAt: null, note: "The webhook secret could not be read. Reload the page, or make a new one." }), 500);
  }
}
