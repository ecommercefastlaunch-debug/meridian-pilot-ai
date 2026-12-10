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
  const before = page.url();
  await page.locator("summary", { hasText: "(" }).click();
  await page.getByRole("link", { name: /RD Masterclass/ }).click();
  await page.waitForURL((u) => u.toString() !== before && /\/b\/[0-9a-f-]{36}$/.test(u.pathname));
  await expect(page.locator("summary", { hasText: "RD Masterclass" })).toBeVisible();
  return new URL(page.url()).pathname;
}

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
    ["", "Overview"], ["/decisions", "Decisions"], ["/campaigns", "Campaigns"], ["/videos", "Videos"], ["/launch", "Launch a test"],
    ["/experiments", "Experiments"], ["/history", "History"], ["/autopilot", "Autopilot"], ["/setup", "Brand setup"],
  ];
  for (const [path, heading] of screens) {
    await page.goto(base + path);
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/${(path || "/overview").slice(1)}.png`, fullPage: true });
  }
  await page.goto("/connections");
  await expect(page.getByRole("heading", { level: 1, name: "Meta connections" })).toBeVisible();
  await expect(page.getByText(/demo mode/)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/connections.png`, fullPage: true });
});

test("acceptance scenario is visible: tracking outage history, clicks never decide, winner chosen once", async ({ page }) => {
  await signIn(page, "approver");
  const base = await masterclass(page);
  await page.goto(`${base}/experiments`);
  await expect(page.getByText("Clicks alone never decide", { exact: false })).toBeVisible();
  await expect(page.getByText("winner found")).toBeVisible();
  await page.getByText(/Evaluation history/).click();
  await expect(page.getByText(/evidence incomplete/).first()).toBeVisible();
  await page.goto(`${base}/decisions`);
  await expect(page.getByText(/Tracking down: crm:paid_enrollment/)).toBeVisible();
});

test("viewer can read but not change anything", async ({ page }) => {
  await signIn(page, "viewer");
  const base = await masterclass(page);
  await expect(page.getByRole("button", { name: "Stop automation" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Pause managed delivery" })).toHaveCount(0);
  await page.goto(`${base}/campaigns`);
  await expect(page.getByRole("button", { name: "Pause" })).toHaveCount(0);
  await page.goto(`${base}/autopilot`);
  await expect(page.getByText("Only owners can change these settings.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save as new version" })).toHaveCount(0);
});

test("pause managed delivery needs typed confirmation", async ({ page }) => {
  await signIn(page, "operator");
  const base = await masterclass(page);
  await page.goto(`${base}/autopilot`);
  await page.locator("#emergency").getByRole("button", { name: "Pause managed delivery" }).click();
  await expect(page.getByText("Type PAUSE to confirm").first()).toBeVisible();
  await expect(page).toHaveURL(/error=Type%20PAUSE/);
});

test("mobile layout has no sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, "owner");
  const base = await masterclass(page);
  for (const path of ["", "/campaigns", "/decisions", "/experiments", "/videos"]) {
    await page.goto(base + path);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `sideways scroll on ${path || "/"}`).toBeLessThanOrEqual(1);
  }
  await page.goto(base);
  await page.screenshot({ path: `${SHOTS}/mobile-overview.png`, fullPage: true });
});

test("the account admin adds a brand, which starts with no ad account", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto("/connections");
  await page.getByLabel("New brand name").fill("Pop-up Store");
  await page.getByRole("button", { name: "Add brand" }).click();
  await expect(page.getByText("Brand added in Observe mode")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Brand setup" })).toBeVisible();
  await expect(page.locator("summary", { hasText: "Pop-up Store" })).toBeVisible();
});
