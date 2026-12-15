import { execFileSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";

/**
 * The Connections page's Pancake POS panel (sales attribution plan, Task 14) on a laptop (1280x900) and a phone (375x812),
 * with the owner's worked example seeded by scripts/seed-pos-demo.ts (a simulated shop and synthetic orders: nothing reaches
 * Pancake or Meta). The owner sees the shop, its key date (never the key), the reconcile line, the report's counts and the
 * "Use Pancake for sales and profit" control; a new webhook secret is shown once in the page body and never in the URL, a
 * cookie or local storage; a viewer sees no panel; nothing scrolls sideways on the phone.
 */
const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)
const SIM_KEY = "DEMO-SIMULATED-SHOP-NOT-A-KEY"; // what the demo seed stores as the simulated shop's "key" (src/demo/pos-example.ts)
const VIEWS = [{ name: "laptop", width: 1280, height: 900 }, { name: "phone", width: 375, height: 812 }] as const;
const PANEL = /^Pancake POS · RD Masterclass/;

test.beforeAll(() => {
  execFileSync("npx", ["tsx", "scripts/seed-pos-demo.ts"], { env: process.env, encoding: "utf8" });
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

const panelOf = (page: Page) => page.locator("section", { has: page.getByRole("heading", { level: 2, name: PANEL }) });

test("the owner runs the 30-order report again from the panel", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto("/connections");
  const panel = panelOf(page);
  await expect(panel.getByText("Report from 30 recent orders")).toBeVisible();
  await panel.getByRole("button", { name: "Run again", exact: true }).click();
  await expect(panel.getByText("The report runs again on the Mac.")).toBeVisible();
  execFileSync("npx", ["tsx", "e2e/run-jobs.ts", "pos_diagnose"], { env: process.env, encoding: "utf8" });
  await page.reload();
  await expect(panelOf(page).getByText(/^Report from \d+ recent orders \(/)).toBeVisible();
  await expect(panelOf(page).getByText(/^Form orders \d+$/)).toBeVisible();
});

for (const view of VIEWS) {
  test(`the owner's Pancake POS panel on the ${view.name}`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: view.height });
    await signIn(page, "owner");
    await page.goto("/connections");
    const panel = panelOf(page);
    await expect(panel.getByRole("heading", { level: 2, name: PANEL })).toBeVisible();
    await expect(panel.getByText("Shop: Example shop (DEMO)")).toBeVisible();
    await expect(panel.getByText(/^Key saved on /)).toBeVisible();
    await expect(panel.getByText(/^Last reconciled /)).toBeVisible();
    await expect(panel.getByText(/^Form orders \d+$/)).toBeVisible();
    await expect(panel.getByText("X-Ads-Pilot-Secret").first()).toBeVisible();
    await expect(panel.getByText(/^Amounts: confirmed by you on /)).toBeVisible();
    await expect(panel.getByRole("button", { name: "Use Pancake for sales and profit" })).toBeVisible();
    // the key is never rendered back: not in the HTML, not in a field
    const html = await page.content();
    expect(html).not.toContain("api_key");
    expect(html).not.toContain(SIM_KEY);
    for (const field of await panel.locator("input[name=apiKey]").all()) {
      await expect(field).toHaveAttribute("type", "password");
      await expect(field).toHaveValue("");
    }
    await noSideScroll(page);

    // a new webhook secret is shown once, in its own framed document, never in the page's own HTML or payload
    await panel.getByRole("button", { name: "Make a new webhook secret" }).click();
    const frame = () => panelOf(page).frameLocator("iframe[title='Webhook secret']");
    await expect(frame().getByText("Copy this now. It is shown once.")).toBeVisible();
    const secret = (await frame().locator("code").first().textContent())!.trim();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{30,}$/);
    expect(await page.content()).not.toContain(secret);
    await noSideScroll(page);
    const stores = async () => [page.url(), await page.evaluate(() => document.cookie), await page.evaluate(() => JSON.stringify({ ...localStorage })), await page.evaluate(() => JSON.stringify({ ...sessionStorage }))];
    for (const s of await stores()) expect(s).not.toContain(secret);
    // a client-side navigation away and Back does not bring the secret back: the restored page asks the frame again
    await page.getByRole("link", { name: "Back to brands" }).click();
    await page.waitForURL(/\/b\//);
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1, name: "Connections" })).toBeVisible();
    await expect(panelOf(page).getByRole("heading", { level: 2, name: PANEL })).toBeVisible();
    await expect(frame().getByText(/^Secret shown on .+ Lost it\? Make a new one\.$/)).toBeVisible();
    await expect(frame().getByText("Copy this now. It is shown once.")).toHaveCount(0);
    await expect(frame().locator("code")).toHaveCount(0);
    await expect(page.getByText("Copy this now. It is shown once.")).toHaveCount(0);
    expect(await page.content()).not.toContain(secret);
    for (const f of page.frames()) expect(await f.content()).not.toContain(secret);
    await page.reload();
    await expect(panelOf(page).getByRole("heading", { level: 2, name: PANEL })).toBeVisible();
    await expect(panelOf(page).getByText("Copy this now. It is shown once.")).toHaveCount(0);
    await expect(panelOf(page).getByText(/^Secret shown on .+ Lost it\? Make a new one\.$/)).toBeVisible();
    await expect(page.locator("iframe[title='Webhook secret']")).toHaveCount(0);
    for (const f of page.frames()) expect(await f.content()).not.toContain(secret);
    for (const s of await stores()) expect(s).not.toContain(secret);
  });
}

test("a viewer sees no Pancake POS panel and no form", async ({ page }) => {
  await signIn(page, "viewer");
  await page.goto("/connections");
  await expect(page.getByRole("heading", { level: 1, name: "Connections" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Pancake POS/ })).toHaveCount(0);
  await expect(page.locator("input[name=apiKey]")).toHaveCount(0);
  await expect(page.getByText("Use Pancake for sales and profit")).toHaveCount(0);
});
