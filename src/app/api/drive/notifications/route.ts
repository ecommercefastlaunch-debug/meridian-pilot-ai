import { withSystem } from "@/lib/db";
import { log } from "@/lib/log";
import { acceptNotification, enqueueChanges } from "@/drive/inbox";

export const dynamic = "force-dynamic";

/**
 * Google Drive push notifications (changes.watch). The body is empty; everything is in headers.
 * The channel id and secret token are checked against the stored channel; duplicates are dropped by
 * (channel, message number). A valid notification only wakes the changes poller: the cursor decides
 * what is processed, so lost or reordered notifications cannot lose or double-apply work.
 * Always answers 200 quickly so Google does not back off; invalid ones are ignored silently.
 */
export async function POST(req: Request) {
  const h = req.headers;
  try {
    const work = await withSystem((tx) =>
      acceptNotification(tx, {
        channelId: h.get("x-goog-channel-id"),
        token: h.get("x-goog-channel-token"),
        state: h.get("x-goog-resource-state"),
        messageNumber: h.get("x-goog-message-number"),
        resourceId: h.get("x-goog-resource-id"),
      }),
    );
    if (work) await withSystem((tx) => enqueueChanges(tx, work.connectionId, work.driveKey, "push"));
  } catch (e) {
    log.warn("drive notification failed", { error: e });
  }
  return new Response(null, { status: 200 });
}
