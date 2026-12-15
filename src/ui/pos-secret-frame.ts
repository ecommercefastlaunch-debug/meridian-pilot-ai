import { manilaTimeText } from "@/attribution/report";
import { WEBHOOK_HEADER } from "@/ui/pos-panel-data";

/**
 * The small document the Connections page frames to show a new webhook secret once (`/connections/webhook-secret`). The
 * secret lives only in this document's own response: never in the page's server-rendered payload, which the browser's router
 * keeps for Back and Forward, never in a URL, a cookie or a store. Reloading the frame, or the page coming back from history,
 * asks the server again, and the server has nothing left to show.
 */
export const SECRET_FRAME_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store, max-age=0",
  // only this site may frame it (frame-ancestors replaces X-Frame-Options); no script, no request out
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

const STYLE = `
  html, body { margin: 0; background: transparent; }
  body { font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif; color: #f5f8fc; }
  .box { border: 1px solid #f2c879; background: #3a3020; border-radius: 10px; padding: 12px; }
  .plain { padding: 2px 0; }
  p { margin: 0; }
  p + p { margin-top: 4px; }
  b { font-weight: 600; }
  code { font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
  .soft { font-size: 12px; color: #b3c2d2; }`;

/** The frame's document: the secret under "Copy this now. It is shown once.", or, once shown, when it was and what to do. */
export function secretFrameHtml(o: { secret: string | null; shownAt: Date | null; note?: string }): string {
  const body = o.secret
    ? `<div class="box"><p><b>Copy this now. It is shown once.</b></p><p><code>${esc(o.secret)}</code></p>
<p class="soft">In Pancake POS: Settings › Apps › Webhook/API. Paste the address above, add the header ${esc(WEBHOOK_HEADER)} with this value.</p></div>`
    : `<div class="plain"><p>${esc(o.note ?? (o.shownAt ? `Secret shown on ${manilaTimeText(o.shownAt)}. Lost it? Make a new one.` : "Lost the secret? Make a new one."))}</p></div>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Webhook secret</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}
