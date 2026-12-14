import { execFileSync } from "node:child_process";
import { expect, test, type Locator, type Page } from "@playwright/test";
import postgres from "postgres";

/**
 * The owner's six acceptance cases (Part 3, A7) on a laptop (1280x900) and a phone (375x812): a PHP 500 marginal cost hold;
 * missing profit data; a refunded order sent twice; an Instagram permission lost after the plan was made; a veto; an unknown
 * receipt that a later read-back settles. Each case is seeded with scripts/seed-cycle-demo.ts --case (simulated Meta,
 * synthetic data, no spend); its next moment (the 10 PM run, the read-back, the import sent again) runs the real code through
 * --step. Every label is asserted exactly as the code writes it. On the phone: no sideways scroll on Home, Autopilot,
 * Campaigns, Creatives and the chat panel; the answer blocks come first; Approve, Disapprove, the Stop control and "See
 * evidence" are inside the screen width.
 */

const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)
const VIEWS = [{ name: "laptop", width: 1280, height: 900 }, { name: "phone", width: 375, height: 812 }] as const;
type View = (typeof VIEWS)[number];

interface Seeded { brandId: string; cycleDate: string; planId: string; previousOffsetMs: number; seeded: Record<string, unknown> }

function run(...args: string[]): Record<string, unknown> {
  const out = execFileSync("npx", ["tsx", "scripts/seed-cycle-demo.ts", ...args], { env: process.env, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").pop()!) as Record<string, unknown>;
}
let firstOffset: number | null = null;
function seedCase(name: string): Seeded {
  const s = run("--case", name) as unknown as Seeded;
  if (firstOffset === null) firstOffset = s.previousOffsetMs;
  return s;
}
const stepOf = (name: string, step: string, date: string) => run("--case", name, "--step", step, "--date", date);

const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
const BRAND = db`(select id from brands where slug = 'masterclass' and is_demo)`;
let stopped: boolean | null = null;
let sources: string[] | null = null;

test.beforeAll(async () => {
  const [c] = await db<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${BRAND}`;
  stopped = c?.automation_stopped ?? null;
  // the seeded demo workflow ends with automation stopped; these cases need the cycle live (put back after)
  await db`update automation_controls set automation_stopped = false where brand_id = ${BRAND}`;
  const [s] = await db<{ creative_sources: string[] }[]>`select creative_sources from autopilot_settings where brand_id = ${BRAND}`;
  sources = s?.creative_sources ?? null;
});

test.afterAll(async () => {
  if (firstOffset !== null) run(`--restore-clock=${firstOffset}`);
  if (stopped !== null) await db`update automation_controls set automation_stopped = ${stopped} where brand_id = ${BRAND}`;
  if (sources !== null) await db`update autopilot_settings set creative_sources = ${sources} where brand_id = ${BRAND}`;
  // the Instagram case took the account's grant away after noon: the brand gets it back for the files after this one
  await db`insert into asset_grants (brand_id, asset_id, kind, meta_id) select ${BRAND}, a.id, 'ig_account', a.meta_id from meta_assets a
    where a.meta_id = 'demo_ig_rd' and not exists (select 1 from asset_grants g where g.kind = 'ig_account' and g.meta_id = 'demo_ig_rd')`;
  await db.end();
});

test.beforeEach(async ({ page }) => {
  // never ask Meta for a picture: the seeded Instagram address is Meta-shaped and must fail here (the "No preview" path)
  await page.route(/(fbcdn\.net|cdninstagram\.com|facebook\.com|instagram\.com)/, (r) => r.abort());
});

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("owner@demo.local");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/b\//);
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Home over the seven days before the case date (the window every case seeds). */
const homeUrl = (s: Seeded) => `/b/${s.brandId}?days=${addDays(s.cycleDate, -7)}_${addDays(s.cycleDate, -1)}`;
const short = (d: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${d}T00:00:00Z`));

/** The page has settled at the viewport's width with nothing sideways: polled, never a blind wait. */
async function noSideScroll(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { message: `sideways scroll on ${page.url()}` }).toBe(0);
}

/** Visible and inside the screen's width (scrolled into view vertically only). */
async function reachable(l: Locator, v: View) {
  await l.scrollIntoViewIfNeeded();
  await expect(l).toBeVisible();
  const box = (await l.boundingBox())!;
  expect(box.x, "left edge on screen").toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, "right edge on screen").toBeLessThanOrEqual(v.width);
}

async function view(page: Page, v: View) {
  await page.setViewportSize({ width: v.width, height: v.height });
}

/** Each brand screen at this size: no sideways scroll, the answer first, the Stop control and the chat inside the screen. */
async function screens(page: Page, s: Seeded, v: View) {
  await page.goto(homeUrl(s));
  await noSideScroll(page);
  const answer = page.getByRole("region", { name: "How your ads are doing" });
  const headline = page.getByRole("region", { name: "Headline numbers" });
  await expect(answer).toBeVisible();
  expect((await answer.boundingBox())!.y, "Home's answer is first").toBeLessThan((await headline.boundingBox())!.y);
  // the Stop control: the account menu's "Stop automation" (looked at, never pressed)
  const menu = page.locator('summary[aria-label^="Account menu"] >> visible=true');
  await menu.click();
  await reachable(page.getByRole("button", { name: "Stop automation" }).locator("visible=true"), v);
  await menu.click();

  await page.goto(`/b/${s.brandId}/autopilot`);
  await noSideScroll(page);
  const strip = page.getByRole("region", { name: "Tonight" });
  await expect(strip).toBeVisible();
  expect((await strip.boundingBox())!.y, "Autopilot's strip is first").toBeLessThan((await page.locator("#plan").boundingBox())!.y);

  await page.goto(`/b/${s.brandId}/campaigns?days=${addDays(s.cycleDate, -7)}_${addDays(s.cycleDate, -1)}`);
  await noSideScroll(page);
  await page.goto(`/b/${s.brandId}/creatives`);
  await noSideScroll(page);
  // every picture that does draw is asked for with no referrer
  // (read in one step: a picture that fails is removed from the page while it is being looked at)
  expect(await page.evaluate(() => [...document.images].filter((i) => i.referrerPolicy !== "no-referrer").map((i) => i.src))).toEqual([]);

  // the chat panel at this size
  await page.getByRole("button", { name: "Ask Ads Pilot", exact: true }).click();
  const panel = page.getByTestId("assistant-panel");
  await expect(panel).toBeVisible();
  await expect.poll(async () => { const b = (await panel.boundingBox())!; return b.x >= 0 && b.x + b.width <= v.width; }).toBe(true);
  await noSideScroll(page);
  await panel.getByRole("button", { name: "Close" }).click();
}

const card = (page: Page, name: RegExp): Locator => page.getByRole("article", { name });

// ------------------------------------------------------------------------------------------ the six cases

test("missing-profit: Home names what is missing and where to enter it", async ({ page }) => {
  const s = seedCase("missing-profit");
  await signIn(page);
  for (const v of VIEWS) {
    await view(page, v);
    await page.goto(homeUrl(s));
    const answer = page.getByRole("region", { name: "How your ads are doing" });
    const link = answer.getByRole("link", { name: "Profit unverified: enter this offer's real costs" });
    await reachable(link, v);
    await expect(link).toHaveAttribute("href", `/b/${s.brandId}/autopilot#setup`);
    await expect(answer.getByText("Needs your order records", { exact: true })).toBeVisible();
    await screens(page, s, v);
  }
});

test("refunded-duplicate: the verified line counts a refunded order once, even after the import is sent twice", async ({ page }) => {
  const s = seedCase("refunded-duplicate");
  expect(s.seeded.first).toMatchObject({ inserted: 6, duplicates: 0 });
  expect(s.seeded.again).toMatchObject({ inserted: 0, duplicates: 6 });
  // the verified line covers the window's final days only, named in its title; its figure is the hand-worked one for that many days
  const from = String(s.seeded.windowFrom);
  const titles = [3, 4, 5, 6, 7].map((n) => ({ n, title: `Verified net profit, ${short(from)} to ${short(addDays(from, n - 1))}` }));
  const byDays = s.seeded.verifiedByFinalDays as Record<string, string>;
  await signIn(page);
  for (const v of VIEWS) {
    await view(page, v);
    await page.goto(homeUrl(s));
    const answer = page.getByRole("region", { name: "How your ads are doing" });
    const shown = answer.getByText(/^Verified net profit, /);
    await expect(shown).toBeVisible();
    const text = (await shown.textContent())?.trim();
    const t = titles.find((x) => x.title === text);
    expect(t, `a verified title over the window's first days: ${text}`).toBeTruthy();
    const figure = byDays[String(t!.n)];
    await expect(answer.getByText(figure, { exact: true })).toBeVisible();
    // the same import arrives once more: nothing is counted twice
    const again = stepOf("refunded-duplicate", "resend", s.cycleDate);
    expect(again.again).toMatchObject({ inserted: 0, duplicates: 6 });
    await page.reload();
    await expect(answer.getByText(t!.title, { exact: true })).toBeVisible();
    await expect(answer.getByText(figure, { exact: true })).toBeVisible();
    await screens(page, s, v);
  }
});

test("hold500: every screen shows the PHP 500 hold the same way", async ({ page }) => {
  const s = seedCase("hold500");
  const subject = String(s.seeded.subject);
  const reason = String(s.seeded.reason);
  const line = `${subject} · Raised PHP 1,000/day → PHP 1,200/day on ${short(String(s.seeded.raisedOn))} · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Hold · Observed before and after`;
  await signIn(page);
  for (const v of VIEWS) {
    await view(page, v);
    await page.goto(homeUrl(s));
    const answer = page.getByRole("region", { name: "How your ads are doing" });
    await expect(answer.getByText(`Est. profit after ads, ${short(addDays(s.cycleDate, -7))} to ${short(addDays(s.cycleDate, -1))}`, { exact: true })).toBeVisible();
    await expect(answer.getByText("Estimate. Not verified profit.", { exact: true })).toBeVisible();
    // the demo brand counts registrations: the estimate (and ROAS) is from purchases, and says so (I-3)
    await expect(answer.getByText(/^\(from \d+ purchases?\)$/)).toBeVisible();

    await page.goto(`/b/${s.brandId}/campaigns?days=${addDays(s.cycleDate, -7)}_${addDays(s.cycleDate, -1)}`);
    await expect(page.getByText(line, { exact: true })).toBeVisible();
    await reachable(page.getByRole("link", { name: "See evidence" }).first(), v);

    await page.goto(`/b/${s.brandId}/autopilot`);
    const held = page.locator("section").filter({ has: page.getByRole("heading", { name: "Does not pass the profit rule" }) });
    await expect(held.getByText(subject, { exact: true })).toBeVisible();
    await expect(held.getByText(reason)).toBeVisible();

    // the chat's "Held today" card names the same hold with the same stored reason
    await page.getByRole("button", { name: "Ask Ads Pilot", exact: true }).click();
    const panel = page.getByTestId("assistant-panel");
    await page.getByLabel("Message").fill("Why was the winner held today?");
    await panel.getByRole("button", { name: "Send" }).click();
    const cards = panel.getByTestId("assistant-cards").last();
    await expect(cards.getByText("Does not pass the profit rule")).toBeVisible();
    await expect(cards.getByText(new RegExp(`^${subject.replace(/[()]/g, "\\$&")}`))).toBeVisible();
    await panel.getByRole("button", { name: "Close" }).click();
    await screens(page, s, v);
  }
});

test("instagram-late-permission: the launch says why it was taken out, nothing is sent at 10 PM, and a failed picture reads No preview", async ({ page }) => {
  const s = seedCase("instagram-late-permission");
  const name = String(s.seeded.igName);
  const removed = (s.seeded.removed as Array<{ actionId: string; reason: string }>).find((r) => r.actionId === s.seeded.igActionId);
  expect(removed?.reason).toMatch(/^No longer qualifies: This Instagram post's account is no longer granted to this brand\. The next plan is made at /);
  await signIn(page);
  for (const v of VIEWS) {
    await view(page, v);
    await page.goto(`/b/${s.brandId}/autopilot`);
    const launch = card(page, new RegExp(`Schedule a test of ${name.replace(/[()]/g, "\\$&")}`));
    await expect(launch.getByText("Skipped", { exact: true })).toBeVisible();
    await expect(launch.getByText(removed!.reason)).toBeVisible();
    // the card's picture (Meta's address, blocked here) failed to load: the label, never a broken-image icon
    await launch.scrollIntoViewIfNeeded();
    await expect(launch.getByText("No preview", { exact: true })).toBeVisible();
    await expect(launch.locator("img")).toHaveCount(0);

    await page.goto(`/b/${s.brandId}/creatives`);
    const next = page.getByRole("region", { name: "Next to test" });
    const row = next.locator("li").filter({ hasText: name });
    await row.scrollIntoViewIfNeeded();
    await expect(row.getByText("Blocked: This Instagram post's account is no longer granted to this brand", { exact: true })).toBeVisible();
    // the failed picture is taken away on its error event: the label shows, never a broken-image icon
    await expect(row.locator("img")).toHaveCount(0);
    await expect(row.getByText("No preview", { exact: true })).toBeVisible();
    await screens(page, s, v);
  }
  // the 10 PM run, for real: the Instagram launch is not sent
  const r = stepOf("instagram-late-permission", "cutoff", s.cycleDate);
  const actions = (r.cutoff as { plans: Array<{ actions: Array<{ id: string; exec_status: string }> }> }).plans.flatMap((p) => p.actions);
  expect(actions.find((a) => a.id === s.seeded.igActionId)?.exec_status).not.toBe("executed");
  const [sent] = await db<{ n: number }[]>`select count(*)::int as n from schedule_items where source_ig_media_id = 'case_ig_media_1'`;
  expect(sent.n).toBe(0);
});

test("veto: Disapprove drops the strip's amount and count, the action does not run at 10 PM, and its record says who and when", async ({ page }) => {
  const s = seedCase("veto");
  await signIn(page);
  await view(page, VIEWS[1]);
  await page.goto(`/b/${s.brandId}/autopilot`);
  const strip = page.getByRole("region", { name: "Tonight" });
  const line = strip.locator("p").first();
  await expect(line).toContainText("you can veto until 10:00 PM");
  const before = (await line.textContent())!;
  const raise = card(page, /Raise the daily budget/);
  for (const b of ["Approve", "Disapprove"]) await reachable(raise.getByRole("button", { name: b, exact: true }), VIEWS[1]);
  await screens(page, s, VIEWS[1]);
  // F22: on the laptop too, both controls are inside the screen before the click
  await view(page, VIEWS[0]);
  await page.goto(`/b/${s.brandId}/autopilot`);
  for (const b of ["Approve", "Disapprove"]) await reachable(raise.getByRole("button", { name: b, exact: true }), VIEWS[0]);
  await view(page, VIEWS[1]);
  await page.goto(`/b/${s.brandId}/autopilot`);
  await raise.getByRole("button", { name: "Disapprove", exact: true }).click();
  await expect(raise.getByText("Disapproved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(line).toContainText("you can veto until 10:00 PM");
  const after = (await line.textContent())!;
  const count = (t: string) => Number(/in (\d+) actions?/.exec(t)?.[1] ?? "0");
  // the signed change in daily spend: "+PHP 120/day" or "−PHP 80/day"
  const delta = (t: string) => { const m = /Tonight: ([+−])PHP ([\d,]+)/.exec(t); return m ? (m[1] === "−" ? -1 : 1) * Number(m[2].replace(/,/g, "")) : 0; };
  expect(count(after)).toBe(count(before) - 1);
  // the disapproved raise no longer adds its PHP 120 a day
  expect(delta(after)).toBe(delta(before) - 120);
  await view(page, VIEWS[0]);
  await page.reload();
  await expect(raise.getByText("Disapproved", { exact: true })).toBeVisible();
  await expect(line).toContainText(`in ${count(after)} action`);

  // the 10 PM run, for real: the vetoed raise is skipped, and its record names the owner's choice and its time
  const r = stepOf("veto", "cutoff", s.cycleDate);
  const ran = (r.cutoff as { plans: Array<{ actions: Array<{ id: string; kind: string; exec_status: string; reason: string | null }> }> }).plans.flatMap((p) => p.actions);
  expect(ran.find((a) => a.kind === "budget_increase")).toMatchObject({ exec_status: "skipped", reason: "You disapproved this" });
  const [rec] = await db<{ key: string; status: string; review: { choice: string; via: string; at: string | null; userId?: string; user?: string } }[]>`
    select d.key, d.status, d.evidence->'links'->'review' as review from autopilot_decisions d join plan_actions a on d.key = 'cycle-not:' || a.id
    where a.plan_id = ${s.planId} and a.kind = 'budget_increase'`;
  expect(rec.key).toMatch(/^cycle-not:/);
  expect(rec.review).toMatchObject({ choice: "disapprove", via: "app" });
  expect(rec.review.at).toBeTruthy();
  // after the run the card says it did not run, and why
  await page.reload();
  await expect(raise.getByText("Skipped", { exact: true })).toBeVisible();
  await expect(raise.getByText("You disapproved this")).toBeVisible();
});

test("unknown-receipt: the unconfirmed change reads so, and once the read-back settles it, it reads as run and is not sent again", async ({ page }) => {
  const s = seedCase("unknown-receipt");
  await signIn(page);
  for (const v of VIEWS) {
    await view(page, v);
    await page.goto(`/b/${s.brandId}/autopilot`);
    const raise = card(page, /Raise the daily budget/);
    await expect(raise.getByText("Not confirmed", { exact: true })).toBeVisible();
    await expect(raise.getByText("Meta did not confirm this change. It may have applied, so it will not be sent again. Check it in Ads Manager.")).toBeVisible();
    await screens(page, s, v);
  }
  const [open] = await db<{ n: number }[]>`select count(*)::int as n from alerts where dedupe_key = ${`ambiguous:${s.seeded.proposalId}`} and status <> 'resolved'`;
  expect(open.n).toBe(1);
  // the next refresh's read-back, for real (simulated Meta): the change is on Meta
  const r = stepOf("unknown-receipt", "settle", s.cycleDate);
  expect(r.settle).toMatchObject({ settled: [{ proposalId: s.seeded.proposalId, outcome: "executed" }], stillUnknown: 0 });
  // back to that evening on the demo clock, to read the same night's plan
  run(`--restore-clock=${Date.parse(`${s.cycleDate}T22:30:00+08:00`) - Date.now()}`);
  for (const v of VIEWS) {
    await view(page, v);
    await page.goto(`/b/${s.brandId}/autopilot`);
    const raise = card(page, /Raise the daily budget/);
    await expect(raise.getByText("Ran", { exact: true })).toBeVisible();
  }
  const [closed] = await db<{ status: string }[]>`select status from alerts where dedupe_key = ${`ambiguous:${s.seeded.proposalId}`} order by created_at desc limit 1`;
  expect(closed.status).toBe("resolved");
  const [rec] = await db<{ status: string }[]>`select status from autopilot_decisions where key = ${`cycle:${s.seeded.actionId}`}`;
  expect(rec.status).toBe("executed");
  // sent once: one proposal for the change, now executed; the 10 PM run does not send it again
  const [p] = await db<{ n: number }[]>`select count(*)::int as n from proposals where target_meta_id = ${String(s.seeded.target)} and action = 'change_budget' and idempotency_key like 'case-unknown:%'`;
  expect(p.n).toBe(1);
  // F19: and this can fail. Count every budget write on the target the simulated Meta was sent (the journal records each one as
  // it leaves) and every budget proposal on it, run that night's 10 PM step again after the settle, and nothing new is written
  const writes = async () => (await db<{ n: number }[]>`select count(*)::int as n from meta_write_journal where object_meta_id = ${String(s.seeded.target)} and kind = 'budget'`)[0].n;
  const proposals = async () => (await db<{ n: number }[]>`select count(*)::int as n from proposals where target_meta_id = ${String(s.seeded.target)} and action = 'change_budget'`)[0].n;
  const [w0, p0] = [await writes(), await proposals()];
  const again = stepOf("unknown-receipt", "cutoff", s.cycleDate);
  // the night's run already finished, so the call answers with that run's stored result (no plans walked again); either way the
  // action stays executed and nothing is written
  const report = again.cutoff as { plans?: Array<{ actions: Array<{ kind: string; exec_status: string }> }>; stopped?: string };
  expect(report, "the 10 PM step answered").toBeTruthy();
  expect(report.stopped).toBeUndefined();
  for (const a of (report.plans ?? []).flatMap((x) => x.actions)) if (a.kind === "budget_increase") expect(a.exec_status).toBe("executed");
  const [act] = await db<{ exec_status: string }[]>`select exec_status from plan_actions where id = ${String(s.seeded.actionId)}`;
  expect(act.exec_status).toBe("executed");
  expect(await writes(), "no budget write sent again").toBe(w0);
  expect(await proposals(), "no new budget proposal").toBe(p0);
});
