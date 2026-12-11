import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)
const SHOTS = "docs/screenshots";

async function signIn(page: Page, who: "owner" | "operator" | "approver" | "viewer") {
  await page.goto("/login");
  await page.getByLabel("Email").fill(`${who}@demo.local`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/b\//);
}

async function masterclass(page: Page): Promise<string> {
  const brand = page.getByLabel("Brand", { exact: true });
  const id = await brand.locator("option", { hasText: "RD Masterclass" }).getAttribute("value");
  if ((await brand.inputValue()) !== id) {
    await brand.selectOption(id!);
    await page.waitForURL((u) => u.pathname.startsWith(`/b/${id}`));
  }
  await page.goto(`/b/${id}`);
  await expect(brand.locator("option:checked")).toHaveText(/RD Masterclass/);
  return `/b/${id}`;
}

test("privacy policy and terms are public and linked from sign-in", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("link", { name: "Privacy policy" }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole("heading", { level: 1, name: "Privacy policy" })).toBeVisible();
  await expect(page.getByText(/including the Limited Use requirements/)).toBeVisible();
  await page.getByRole("link", { name: "Terms of use" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Terms of use" })).toBeVisible();
});

test("sign-in is required and wrong passwords are refused", async ({ page }) => {
  await page.goto("/b/00000000-0000-0000-0000-000000000000");
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Email").fill("owner@demo.local");
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Email or password is incorrect")).toBeVisible();
});

test("owner sees every screen with demo data clearly marked", async ({ page }) => {
  await signIn(page, "owner");
  const base = await masterclass(page);
  await expect(page.getByText(/DEMO DATA/)).toBeVisible();
  const screens: Array<[string, string]> = [
    ["", "Home"], ["/review", "Needs review"], ["/campaigns", "Campaigns"], ["/creatives", "Creatives"], ["/creatives/uploads", "Uploads and copy"], ["/campaigns/new", "New campaign"],
    ["/campaigns/experiments", "Experiments"], ["/settings/activity", "Activity history"], ["/settings/automation", "Automation and limits"], ["/settings/brand", "Brand and offers"],
  ];
  for (const [path, heading] of screens) {
    await page.goto(base + path);
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/${(path || "/home").slice(1).replace(/\//g, "-")}.png`, fullPage: true });
  }
  await page.goto("/connections");
  await expect(page.getByRole("heading", { level: 1, name: "Connections" })).toBeVisible();
  await expect(page.getByText(/runs in demo mode/)).toBeVisible();
  // Google Drive and the Mac worker are shown, and live Google sign-in is off in demo mode
  await expect(page.getByRole("heading", { level: 2, name: "Google Drive" })).toBeVisible();
  await expect(page.getByText("Live Google connections are switched off in demo mode.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Mac worker" })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/connections.png`, fullPage: true });
});

test("acceptance scenario is visible: tracking outage history, clicks never decide, winner chosen once", async ({ page }) => {
  await signIn(page, "approver");
  const base = await masterclass(page);
  await page.goto(`${base}/campaigns/experiments`);
  await expect(page.getByText("Clicks alone never decide", { exact: false })).toBeVisible();
  await expect(page.getByText("winner found")).toBeVisible();
  await page.getByText(/Evaluation history/).click();
  await expect(page.getByText(/evidence incomplete/).first()).toBeVisible();
  await page.goto(`${base}/review`);
  await expect(page.getByText(/Tracking down: crm:paid_enrollment/)).toBeVisible();
});

test("viewer can read but not change anything", async ({ page }) => {
  await signIn(page, "viewer");
  const base = await masterclass(page);
  await expect(page.getByRole("button", { name: "Stop automation" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Pause managed delivery" })).toHaveCount(0);
  await page.goto(`${base}/campaigns`);
  await expect(page.getByRole("button", { name: "Pause" })).toHaveCount(0);
  await page.goto(`${base}/settings/automation`);
  await expect(page.getByText("Only owners can change these settings.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save as new version" })).toHaveCount(0);
});

test("pause managed delivery needs typed confirmation", async ({ page }) => {
  await signIn(page, "operator");
  const base = await masterclass(page);
  await page.goto(`${base}/settings/automation`);
  await page.locator("#emergency").getByRole("button", { name: "Pause managed delivery" }).click();
  await expect(page.getByText("Type PAUSE to confirm").first()).toBeVisible();
  await expect(page).toHaveURL(/error=Type%20PAUSE/);
});

test("mobile layout has no sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, "owner");
  const base = await masterclass(page);
  for (const path of ["", "/campaigns", "/campaigns/new", "/review", "/campaigns/experiments", "/creatives", "/creatives/uploads", "/settings/automation"]) {
    await page.goto(base + path);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `sideways scroll on ${path || "/"}`).toBeLessThanOrEqual(1);
  }
  await page.goto(base);
  await page.screenshot({ path: `${SHOTS}/mobile-home.png`, fullPage: true });
});

test("the account admin adds a brand, which starts with no ad account", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto("/connections");
  await page.getByLabel("New brand name").fill("Pop-up Store");
  await page.getByRole("button", { name: "Add brand" }).click();
  await expect(page.getByText("Brand added in Observe mode")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Brand and offers" })).toBeVisible();
  await expect(page.getByLabel("Brand", { exact: true }).locator("option:checked")).toHaveText(/Pop-up Store/);
});

test("account form dropdowns show a search box when opened", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto("/connections");
  const card = page.locator("section[id^=brand-]", { has: page.getByRole("heading", { name: /Client Brand/ }) });
  await card.getByText("Add another account").click();
  const form = card.locator("form", { has: page.getByRole("button", { name: "Add account" }) });
  // closed: a plain dropdown, no search box yet
  await expect(form.getByRole("combobox")).toHaveCount(0);
  await form.locator("button[aria-haspopup=listbox]").first().click();
  const search = form.getByRole("combobox", { name: "Search Business Managers" });
  await expect(search).toBeFocused();
  await search.fill("no such business");
  await expect(form.getByText("Nothing matches")).toBeVisible();
  await search.fill("rd morales");
  await search.press("Enter");
  await expect(form.getByRole("combobox")).toHaveCount(0);
  await expect(form.locator("input[name=businessId]")).toHaveValue(/.+/);
  await expect(form.locator("button[aria-haspopup=listbox]").first()).toContainText("RD Morales Media");
  // the ad account dropdown unlocks once a Business Manager is chosen
  await expect(form.locator("button[aria-haspopup=listbox]").nth(1)).toBeEnabled();
});

test("dates are picked on a two-month calendar, with 1D, 3D, 7D and Max under it", async ({ page }) => {
  await signIn(page, "owner");
  const home = await masterclass(page);
  const open = page.getByRole("button", { name: /^Date range:/ });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Choose dates" });
  await expect(dialog.locator("[data-date]").first()).toBeVisible();
  // the left month is last month: click its 10th, then its 20th
  const first = dialog.locator('[data-date$="-10"]').first();
  const day10 = await first.getAttribute("data-date");
  await first.click();
  await dialog.locator('[data-date$="-20"]').first().click();
  await expect(dialog).toContainText("11 days");
  await dialog.getByRole("button", { name: "Show these dates" }).click();
  await expect(page).toHaveURL(new RegExp(`days=${day10}_${day10!.slice(0, 8)}20`));
  await expect(open).toContainText(/\w{3} 10 – \w{3} 20/);
  // a quick range applies straight away
  await open.click();
  await dialog.getByRole("button", { name: "3D" }).click();
  await expect(page).toHaveURL(/days=3(&|$)/);
  await expect(open).toContainText("Last 3 days");
  await open.click();
  await dialog.getByRole("button", { name: "Max" }).click();
  await expect(page).toHaveURL(/days=400/);
  await expect(open).toContainText("Max");
  await expect(page).toHaveURL(new RegExp(home));
});
