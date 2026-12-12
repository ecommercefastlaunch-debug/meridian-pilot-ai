import { execFileSync } from "node:child_process";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The Autopilot page: tonight's plan and its review. Each test seeds its own published plan (simulated Meta, no
 * spend) on a fresh cycle date with scripts/seed-cycle-demo.ts, which moves the demo clock to that evening. The
 * clock is put back when the file is done, so the other e2e files see the time they expect.
 */

const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)

interface Seeded { brandId: string; cycleDate: string; previousOffsetMs: number }

function seed(...args: string[]): Seeded {
  const out = execFileSync("npx", ["tsx", "scripts/seed-cycle-demo.ts", ...args], { env: process.env, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").pop()!) as Seeded;
}

let firstOffset: number | null = null;
function seedPlan(...args: string[]): Seeded {
  const s = seed(...args);
  if (firstOffset === null) firstOffset = s.previousOffsetMs;
  return s;
}

test.afterAll(() => {
  if (firstOffset !== null) seed(`--restore-clock=${firstOffset}`);
});

async function signIn(page: Page, who: "owner" | "operator" | "approver" | "viewer") {
  await page.goto("/login");
  await page.getByLabel("Email").fill(`${who}@demo.local`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/b\//);
}

const card = (page: Page, name: RegExp): Locator => page.getByRole("article", { name });
const RAISE = /Raise the daily budget/;
const PAUSE = /Pause/;
const TEST = /Launch a test/;

test("approve, disapprove and approve all update the chips", async ({ page }) => {
  const s = seedPlan();
  await signIn(page, "owner");
  await page.goto(`/b/${s.brandId}/autopilot`);
  await expect(page.getByRole("heading", { level: 2, name: "Tonight's plan" })).toBeVisible();
  for (const n of [RAISE, PAUSE, TEST]) await expect(card(page, n).getByText("Pending review", { exact: true })).toBeVisible();

  await card(page, RAISE).getByRole("button", { name: "Approve", exact: true }).click();
  await expect(card(page, RAISE).getByText("Approved", { exact: true })).toBeVisible();

  await card(page, PAUSE).getByRole("button", { name: "Disapprove", exact: true }).click();
  await expect(card(page, PAUSE).getByText("Disapproved", { exact: true })).toBeVisible();
  await expect(card(page, RAISE).getByText("Approved", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Approve all", exact: true }).click();
  for (const n of [RAISE, PAUSE, TEST]) await expect(card(page, n).getByText("Approved", { exact: true })).toBeVisible();
  await expect(page.getByText(/That did not work|Application error/)).toHaveCount(0);
});

test("the 10 PM notice and countdown are visible", async ({ page }) => {
  const s = seedPlan();
  await signIn(page, "owner");
  await page.goto(`/b/${s.brandId}/autopilot`);
  await expect(page.getByText("Duet runs the schedule. You review tonight's plan from 8 to 10 PM.")).toBeVisible();
  await expect(page.getByText("Pending actions run automatically at 10:00 PM unless you disapprove them.")).toBeVisible();
  await expect(page.getByText(/^Review closes in (\d+ h )?\d+ m$/)).toBeVisible();
  await expect(page.getByText(/Manila time/).first()).toBeVisible();
  // the start and resume buttons of the old Autopilot are gone
  await expect(page.getByRole("button", { name: /Start Autopilot|Resume Autopilot/ })).toHaveCount(0);
  await expect(card(page, RAISE).getByText(/PHP 600(\.00)?\/day → PHP 720(\.00)?\/day/)).toBeVisible();
});

test("after cutoff the plan is locked and shows receipts", async ({ page }) => {
  const s = seedPlan("--after-cutoff");
  await signIn(page, "owner");
  await page.goto(`/b/${s.brandId}/autopilot`);
  await expect(page.getByText("Locked. Running now")).toBeVisible();
  await expect(page.getByText("Pending actions run automatically at 10:00 PM unless you disapprove them.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Approve|Disapprove)( all)?$/ })).toHaveCount(0);

  const raise = card(page, RAISE);
  await expect(raise.getByText("Ran", { exact: true })).toBeVisible();
  await expect(raise.getByText(/Receipt/)).toBeVisible();
  await expect(raise.getByText(/lib_adset_main/).first()).toBeVisible();

  // the deferred test can still be cancelled before it is sent
  const launch = card(page, TEST);
  await expect(launch.getByText("Waiting for cutoff", { exact: true })).toBeVisible();
  await launch.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(launch.getByText("Skipped", { exact: true })).toBeVisible();
  await expect(launch.getByText(/Cancelled by you/)).toBeVisible();
  await expect(card(page, RAISE).getByRole("button", { name: "Cancel" })).toHaveCount(0);
});

test("phone layout keeps every action reachable", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const s = seedPlan();
  await signIn(page, "owner");
  await page.goto(`/b/${s.brandId}/autopilot`);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "sideways scroll").toBeLessThanOrEqual(1);
  const buttons = [
    page.getByRole("button", { name: "Approve all", exact: true }), page.getByRole("button", { name: "Disapprove all", exact: true }),
    ...[RAISE, PAUSE, TEST].flatMap((n) => [card(page, n).getByRole("button", { name: "Approve", exact: true }), card(page, n).getByRole("button", { name: "Disapprove", exact: true })]),
  ];
  for (const b of buttons) {
    await b.scrollIntoViewIfNeeded();
    await expect(b).toBeVisible();
    const box = (await b.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  // keyboard: the first card's Approve can be reached and pressed
  const approve = card(page, RAISE).getByRole("button", { name: "Approve", exact: true });
  await approve.focus();
  await page.keyboard.press("Enter");
  await expect(card(page, RAISE).getByText("Approved", { exact: true })).toBeVisible();
});

test("a viewer sees the plan but no Approve or Disapprove buttons", async ({ page }) => {
  const s = seedPlan();
  await signIn(page, "viewer");
  await page.goto(`/b/${s.brandId}/autopilot`);
  await expect(card(page, RAISE)).toBeVisible();
  await expect(page.getByRole("button", { name: /Approve|Disapprove|Turn on the daily cycle|Pause the daily cycle|Cancel|Run approved/ })).toHaveCount(0);
});
