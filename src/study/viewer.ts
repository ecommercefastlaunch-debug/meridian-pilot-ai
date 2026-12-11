import { log } from "@/lib/log";

/**
 * Opens ONE YouTube video in Chrome on the Mac, the way a person would: the watch page, YouTube's own
 * "Show transcript" panel, and a few still frames where the speaker shows something on screen.
 *
 *   - nothing is downloaded (no video or audio files), and nothing is searched or recommended
 *   - a fresh browser profile: no Google sign-in, cookies or saved passwords of anyone
 *   - a sign-in wall, bot check, consent screen or age gate is not bypassed: the video is skipped
 *     with that reason
 *   - the transcript stays in memory for the lesson and is not stored
 */
export interface Segment { t: number; text: string }
export interface Frame { t: number; jpeg: Buffer }
export interface Viewing {
  blocked: string | null;
  title: string | null;
  channel: string | null;
  durationSec: number | null;
  transcript: Segment[] | null;
  transcriptNote: string | null;
  frames: Frame[];
  framesNote: string | null;
}
export interface VideoViewer { view(youtubeId: string): Promise<Viewing> }

const MAX_FRAMES = 6;
const CUE = /\b(as you can see|look at|you see here|right here|on (the|my) screen|click|ads manager|dashboard|this column|this setting|go to|select|set (it|this) to|breakdown|results)\b/i;

/** Where to take still frames: moments the speaker points at the screen, else evenly spread. */
export function frameTimes(transcript: Segment[] | null, durationSec: number | null, max = MAX_FRAMES): number[] {
  const d = durationSec && durationSec > 0 ? durationSec : null;
  const cues = (transcript ?? []).filter((s) => CUE.test(s.text)).map((s) => s.t + 2);
  const picked: number[] = [];
  for (const t of cues) if (picked.every((p) => Math.abs(p - t) > 20) && (!d || t < d - 1)) picked.push(t);
  if (d) for (let i = 1; picked.length < max && i <= max; i++) { const t = Math.round((d * i) / (max + 1)); if (picked.every((p) => Math.abs(p - t) > 20)) picked.push(t); }
  return picked.slice(0, max).sort((a, b) => a - b);
}

export function parseStamp(s: string): number | null {
  const parts = s.trim().split(":").map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export class ChromeViewer implements VideoViewer {
  constructor(private readonly headed = process.env.STUDY_BROWSER_HEADED === "1") {}

  async view(youtubeId: string): Promise<Viewing> {
    const out: Viewing = { blocked: null, title: null, channel: null, durationSec: null, transcript: null, transcriptNote: null, frames: [], framesNote: null };
    // loaded only on the Mac worker; the web app never bundles a browser
    const spec = "@playwright/test";
    const { chromium } = (await import(/* webpackIgnore: true */ spec)) as typeof import("@playwright/test");
    const browser = await chromium.launch({ channel: "chrome", headless: !this.headed });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
      const page = await ctx.newPage();
      await page.goto(`https://www.youtube.com/watch?v=${youtubeId}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      const host = new URL(page.url()).hostname;
      if (host.startsWith("consent.") || host.startsWith("accounts.")) {
        out.blocked = "YouTube asked for a consent or sign-in page before the video; not bypassed";
        return out;
      }
      await page.waitForSelector("video, ytd-watch-flexy", { timeout: 30_000 }).catch(() => null);
      const wall = await page.locator("text=/Sign in to confirm|confirm you.re not a bot|age-restricted|This video is private|Video unavailable|This video isn't available/i").first().isVisible().catch(() => false);
      if (wall) {
        out.blocked = (await page.locator("text=/Sign in to confirm|not a bot|age-restricted|private|unavailable|isn't available/i").first().innerText().catch(() => "YouTube blocked the video")).slice(0, 160) + " (not bypassed)";
        return out;
      }
      await page.evaluate(() => { const v = document.querySelector("video"); if (v) { v.muted = true; v.pause(); } });
      out.title = (await page.locator("ytd-watch-metadata h1").first().innerText({ timeout: 10_000 }).catch(() => null))?.trim() ?? null;
      out.channel = (await page.locator("ytd-watch-metadata #channel-name a").first().innerText({ timeout: 5_000 }).catch(() => null))?.trim() ?? null;
      out.durationSec = await page.evaluate(() => { const v = document.querySelector("video"); return v && Number.isFinite(v.duration) ? Math.round(v.duration) : null; });

      // YouTube's own transcript panel
      await page.locator("ytd-watch-metadata #expand").first().click({ timeout: 5_000 }).catch(() => null);
      const show = page.getByRole("button", { name: /show transcript/i }).first();
      if (await show.isVisible({ timeout: 5_000 }).catch(() => false)) {
        await show.click();
        await page.waitForSelector("ytd-transcript-segment-renderer", { timeout: 15_000 }).catch(() => null);
        const segs = await page.$$eval("ytd-transcript-segment-renderer", (els) => els.map((e) => ({
          stamp: (e.querySelector(".segment-timestamp")?.textContent ?? "").trim(),
          text: (e.querySelector(".segment-text")?.textContent ?? "").trim(),
        })));
        const parsed = segs.map((s) => ({ t: parseStamp(s.stamp), text: s.text })).filter((s): s is Segment => s.t !== null && !!s.text);
        if (parsed.length) out.transcript = parsed;
        else out.transcriptNote = "The transcript panel opened but was empty";
      } else out.transcriptNote = "YouTube shows no transcript for this video";

      // still frames of the player at the chosen moments
      const times = frameTimes(out.transcript, out.durationSec);
      const player = page.locator("#movie_player").first();
      for (const t of times) {
        // a pre-roll ad is watched through like a viewer would; frames are only taken of the video itself
        for (let i = 0; i < 40 && (await player.evaluate((el) => el.classList.contains("ad-showing")).catch(() => false)); i++) await page.waitForTimeout(1500);
        if (await player.evaluate((el) => el.classList.contains("ad-showing")).catch(() => false)) { out.framesNote = "An ad kept playing; no frames taken"; break; }
        const ok = await page.evaluate(async (sec) => {
          const v = document.querySelector("video");
          if (!v) return false;
          v.currentTime = sec;
          await new Promise((r) => { v.addEventListener("seeked", r, { once: true }); setTimeout(r, 8000); });
          v.pause();
          return true;
        }, t);
        if (!ok) break;
        await page.waitForTimeout(700);
        out.frames.push({ t, jpeg: await player.screenshot({ type: "jpeg", quality: 70 }) });
      }
      if (!times.length) out.framesNote = "No length or on-screen moments to take frames from";
      return out;
    } catch (e) {
      log.warn("study viewer failed", { youtubeId, error: (e as Error).message });
      if (!out.blocked) out.blocked = `The browser could not open the video (${(e as Error).message.slice(0, 120)})`;
      return out;
    } finally {
      await browser.close().catch(() => null);
    }
  }
}
