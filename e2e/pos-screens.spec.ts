import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { expect, test, type Page } from "@playwright/test";

/**
 * Home, Campaigns and Creatives with the Pancake POS figures, and the Review unmatched drawer (sales attribution plan,
 * Task 15), on a laptop (1280x900) and a phone (375x812), with the owner's worked example seeded by
 * scripts/seed-pos-demo.ts (a simulated shop and synthetic orders: nothing reaches Pancake or Meta). A dashboard visit
 * never calls the provider and never queues POS work.
 */
const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)
const VIEWS = [{ name: "laptop", width: 1280, height: 900 }, { name: "phone", width: 375, height: 812 }] as const;
const CAMPAIGN = "120210000000001001"; // EXAMPLE_IDS.campaign in src/demo/pos-example.ts

const db = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
let ex: { scope: { accountIds: string[]; from: string; to: string }; assetId: string };
let brand: string;

test.beforeAll(async () => {
  const out = execFileSync("npx", ["tsx", "scripts/seed-pos-demo.ts"], { env: process.env, encoding: "utf8" });
  ex = JSON.parse(out.trim().split("\n").pop()!);
  [{ id: brand }] = await db<{ id: string }[]>`select id::text as id from brands where slug = 'masterclass' and is_demo`;
});

test.afterAll(async () => {
  await db.end();
});

test.beforeEach(async ({ page }) => {
  await page.route(/(fbcdn\.net|cdninstagram\.com|facebook\.com|instagram\.com|pages\.fm|pancake\.)/, (r) => r.abort());
});

async function signIn(page: Page, who: "owner" | "viewer") {
  await page.goto("/login");
  await page.getByLabel("Email").fill(`${who}@demo.local`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/b\//);
}

async function noSideScroll(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { message: `sideways scroll on ${page.url()}` }).toBe(0);
}

const qs = () => `days=${ex.scope.from}_${ex.scope.to}&acct=${encodeURIComponent(ex.scope.accountIds[0])}`;
const pages = () => ({
  home: `/b/${brand}?${qs()}`,
  campaigns: `/b/${brand}/campaigns?${qs()}`,
  campaign: `/b/${brand}/campaigns/${CAMPAIGN}?${qs()}`,
  creative: `/b/${brand}/creatives?open=${ex.assetId}&${qs()}`,
});

for (const view of VIEWS) {
  test(`A6.1 the four surfaces on the ${view.name}`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: view.height });
    await signIn(page, "owner");
    const p = pages();

    // Home: the POS block under the account blocks, labelled while the CRM is the source
    await page.goto(p.home);
    const block = page.getByRole("article", { name: /^Collected sales \(Pancake POS\)/ });
    await expect(block.getByRole("heading", { level: 2, name: /^Collected sales \(Pancake POS\) · orders placed .+ · \d+% settled/ })).toBeVisible();
    await expect(block.getByText("from Pancake POS", { exact: true })).toBeVisible();
    await expect(block.getByText("PHP 18,000.00", { exact: true })).toBeVisible();
    // the whole shop is set against all of the account's ad spend that week: the demo's other ads spend too, so the shop's
    // collected CPP and ROAS are worse than the video's own PHP 400.00 and 3.00× (asserted on the creative below)
    await expect(block.getByRole("definition").filter({ hasText: /^PHP [\d,]+\.\d{2}$/ }).first()).toBeVisible();
    await expect(block.getByRole("definition").filter({ hasText: /^\d+\.\d{2}×$/ })).toHaveCount(1);
    await expect(block.getByRole("definition").filter({ hasText: /^15$/ })).toHaveCount(1);
    // Contribution is a profit figure: the owner sees it (ruling T15-R3)
    await expect(block.getByRole("term").filter({ hasText: /^Contribution$/ })).toHaveCount(1);
    await expect(block.getByText(/Collected \(per POS status\) 15/)).toBeVisible();
    await expect(block.getByText(/^Orders synced .+ · Meta synced /)).toBeVisible();
    await expect(block.getByText(/^The shop's own count for these dates: \d+ orders\. The shop's own count takes/)).toBeVisible();
    await noSideScroll(page);

    // Review unmatched opens the drawer over Home, with its title and filters
    await block.getByRole("link", { name: "Review unmatched" }).click();
    await expect(page).toHaveURL(/unmatched=1/);
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("heading", { level: 2, name: /^Review unmatched · .+ to .+ · \d+ orders$/ })).toBeVisible();
    for (const f of ["All", "No ad id (", "Conflict (", "Unknown ad (", "Route not confirmed (", "Needs a brand ("]) await expect(drawer.getByRole("link", { name: f }).first()).toBeVisible();
    await drawer.getByRole("link", { name: /^Conflict \(/ }).click();
    await expect(page).toHaveURL(/uf=conflict/);
    await drawer.getByRole("link", { name: "Close" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Campaigns: the POS group beside Meta's own purchases
    await page.goto(p.campaigns);
    await expect(page.getByText("Pancake POS, by order date").locator("visible=true").first()).toBeVisible();
    // ruling T15-R1: "Purchases (Meta-reported)" only where a campaign's result is purchases. This list mixes sales and
    // registration campaigns, so the shared laptop header stays "Results"; on the phone each sales row carries the label
    if (view.name === "laptop") await expect(page.getByRole("link", { name: /^Results: sort/ })).toBeVisible();
    else {
      await expect(page.getByText("Purchases (Meta-reported)").locator("visible=true").first()).toBeVisible();
      await expect(page.getByText("Results", { exact: true }).locator("visible=true").first()).toBeVisible();
    }
    await noSideScroll(page);

    // the campaign page: two ad rows at PHP 500.00 and PHP 333.33
    await page.goto(p.campaign);
    const table = page.locator("section", { has: page.getByRole("heading", { level: 2, name: "Pancake POS, by order date" }) });
    await expect(table.getByRole("listitem")).toHaveCount(2);
    await expect(table.getByText("PHP 500.00", { exact: true })).toBeVisible();
    await expect(table.getByText("PHP 333.33", { exact: true })).toBeVisible();
    await expect(table.getByText(/^Orders matched to this campaign but not to one ad: \d+$/)).toBeVisible();
    await noSideScroll(page);

    // a creative's detail: the video at PHP 400.00, one line per ad with its audience
    await page.goto(p.creative);
    const detail = page.getByRole("dialog").locator("section", { has: page.getByRole("heading", { level: 3, name: /^Pancake POS, by order date/ }) });
    await expect(detail.getByText(/Collected CPP PHP 400\.00 · ROAS 3\.00×$/)).toBeVisible();
    await expect(detail.getByText("Broad", { exact: true })).toBeVisible();
    await expect(detail.getByText("Interest set", { exact: true })).toBeVisible();
    await expect(detail.getByText(/^Matched to this post but not to one ad: \d+ · Creative on that date not recorded: \d+$/)).toBeVisible();
    await noSideScroll(page);
  });
}

test("a viewer sees the figures and no correction control", async ({ page }) => {
  await signIn(page, "viewer");
  await page.goto(`${pages().home}&unmatched=1&uf=conflict`);
  const block = page.getByRole("article", { name: /^Collected sales \(Pancake POS\)/ });
  await expect(block.getByText("PHP 18,000.00", { exact: true })).toBeVisible();
  await expect(block.getByText(/^Matched to an ad: \d+ of \d+ orders/)).toBeVisible();
  // collected sales, ratios and counts for every role; Contribution (a profit figure) for the owner only (ruling T15-R3)
  // FW-R1: the ratios are the matched orders'; the totals are labelled whole shop, all sources
  await expect(block.getByRole("term").filter({
    hasText: /^(Net collected \(whole shop, all sources\)|Collected CPP \(orders matched to Meta ads\)|Collected ROAS \(orders matched to Meta ads\)|Kept purchases \(whole shop, all sources\)|Orders placed \(whole shop, all sources\))$/,
  })).toHaveCount(5);
  await expect(block.getByText("Contribution")).toHaveCount(0);
  await expect(block.getByText(/Needs your costs/)).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("heading", { level: 2, name: /^Review unmatched/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Use / })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Leave unmatched" })).toHaveCount(0);
});

test("A3.8 two visits, zero provider calls", async ({ page }) => {
  const counts = async () => (await db<{ calls: number; jobs: number }[]>`
    select (select count(*)::int from pos_calls) as calls, (select count(*)::int from jobs where kind like 'pos_%' or kind like 'attr_%') as jobs`)[0];
  await signIn(page, "owner");
  const before = await counts();
  const p = pages();
  for (let visit = 0; visit < 2; visit++) {
    for (const url of [p.home, p.campaigns, p.campaign, `/b/${brand}/creatives?${qs()}`]) {
      await page.goto(url);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    }
  }
  expect(await counts()).toEqual(before);
});
