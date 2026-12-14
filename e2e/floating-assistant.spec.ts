import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("owner@demo.local");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/b\//);
}

async function masterclass(page: Page): Promise<string> {
  const brand = page.getByLabel("Brand", { exact: true });
  const id = await brand.locator("option", { hasText: "RD Masterclass" }).getAttribute("value");
  await page.goto(`/b/${id}`);
  return `/b/${id}`;
}

const button = (page: Page) => page.getByRole("button", { name: "Ask Ads Pilot", exact: true });
const panel = (page: Page) => page.getByTestId("assistant-panel");

test.describe("floating Ask Ads Pilot", () => {
  test("one closed button on every brand page; the old header drawer and Home Autopilot panel are gone", async ({ page }) => {
    await signIn(page);
    const base = await masterclass(page);
    for (const p of [base, `${base}/campaigns`, `${base}/creatives`]) {
      await page.goto(p);
      await expect(button(page)).toHaveCount(1);
      await expect(button(page)).toHaveAttribute("aria-expanded", "false");
      await expect(panel(page)).toHaveCount(0);
    }
    await page.goto(base);
    await expect(page.locator("header").getByRole("button", { name: "Ask Ads Pilot" })).toHaveCount(0);
    await expect(page.locator("#autopilot")).toHaveCount(0);
  });

  test("a tap opens the chat; a drag moves the button without opening it, and the spot is remembered", async ({ page }) => {
    await signIn(page);
    await masterclass(page);
    await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("adspilot.assistant.pos.")).forEach((k) => localStorage.removeItem(k)));
    await page.reload();
    const b = button(page);
    const start = (await b.boundingBox())!;
    // default spot: right edge, inside the viewport
    expect(start.x + start.width).toBeLessThanOrEqual(1280);
    expect(start.x + start.width).toBeGreaterThan(1200);

    // drag to the left half
    await page.mouse.move(start.x + 28, start.y + 28);
    await page.mouse.down();
    await page.mouse.move(start.x - 300, start.y - 200, { steps: 12 });
    await page.mouse.move(300, 300, { steps: 12 });
    await page.mouse.up();
    await expect(panel(page)).toHaveCount(0);
    const moved = (await b.boundingBox())!;
    expect(Math.abs(moved.x + 28 - 300)).toBeLessThan(4);

    // a drag past the edge stays inside the viewport
    await page.mouse.move(moved.x + 28, moved.y + 28);
    await page.mouse.down();
    await page.mouse.move(-400, 2000, { steps: 10 });
    await page.mouse.up();
    const edge = (await b.boundingBox())!;
    expect(edge.x).toBeGreaterThanOrEqual(0);
    expect(edge.y + edge.height).toBeLessThanOrEqual(900);
    await expect(panel(page)).toHaveCount(0);

    // saved per user on this device
    await page.reload();
    const after = (await button(page).boundingBox())!;
    expect(Math.abs(after.x - edge.x)).toBeLessThan(3);
    expect(Math.abs(after.y - edge.y)).toBeLessThan(3);

    // a plain click opens; the chat opens toward the free space and stays on screen
    await button(page).click();
    await expect(panel(page)).toBeVisible();
    const box = (await panel(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(1280);
    expect(box.y + box.height).toBeLessThanOrEqual(900);
    await expect(panel(page).getByRole("heading", { name: "Ask Ads Pilot" })).toBeVisible();
    await expect(panel(page).getByTestId("assistant-account")).not.toBeEmpty();
    await expect(panel(page).getByRole("button", { name: "Send" })).toBeVisible();
    await expect(panel(page).getByRole("button", { name: "Close" })).toBeVisible();
    // opening or dragging sent nothing
    await expect(panel(page).getByText(/Waiting for your instructions/)).toBeVisible();
  });

  test("keyboard: Enter opens, Escape closes and returns focus, Alt+arrows move, Alt+Home resets", async ({ page }) => {
    await signIn(page);
    await masterclass(page);
    const b = button(page);
    await b.focus();
    await page.keyboard.press("Alt+Home");
    const home = (await b.boundingBox())!;
    await page.keyboard.press("Alt+ArrowLeft");
    await page.keyboard.press("Alt+ArrowLeft");
    const left = (await b.boundingBox())!;
    expect(Math.round(home.x - left.x)).toBe(32);
    await page.keyboard.press("Alt+Home");
    expect(Math.round((await b.boundingBox())!.x)).toBe(Math.round(home.x));
    await page.keyboard.press("Enter");
    await expect(panel(page)).toBeVisible();
    await expect(page.getByLabel("Message")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel(page)).toHaveCount(0);
    await expect(b).toBeFocused();
  });

  test("a question is answered in the thread; the thread survives navigation, closing and reopening", async ({ page }) => {
    await signIn(page);
    const base = await masterclass(page);
    await button(page).click();
    await page.getByLabel("Message").fill("Which creatives should I test next?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(panel(page).getByText(/This is a question, so I changed nothing/)).toBeVisible();
    // navigate with the chat open: same widget, same thread
    await page.getByRole("navigation", { name: "Main" }).first().getByRole("link", { name: /Campaigns/ }).click();
    await page.waitForURL(`**${base}/campaigns`);
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).getByText("Which creatives should I test next?")).toBeVisible();
    await panel(page).getByRole("button", { name: "Close" }).click();
    await page.goto(`${base}/creatives`);
    await button(page).click();
    await expect(panel(page).getByText(/This is a question, so I changed nothing/)).toBeVisible();
  });

  test("phone: a compact overlay sized for typing, inside the screen", async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await signIn(page);
    await masterclass(page);
    const b = (await button(page).boundingBox())!;
    expect(b.y + b.height).toBeLessThanOrEqual(844 - 60); // above the bottom bar
    await button(page).tap();
    await expect(panel(page)).toBeVisible();
    const box = (await panel(page).boundingBox())!;
    expect(box.x).toBe(8);
    expect(Math.round(box.width)).toBe(390 - 16);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    await page.getByLabel("Message").fill("Ano ang i-test ko next?");
    await expect(page.getByLabel("Message")).toHaveValue("Ano ang i-test ko next?");
    // the keyboard shrinks the visual viewport: the panel follows it (simulated by resizing). The page hears the
    // resize a frame or two after setViewportSize returns, so wait for the panel to follow instead of reading it once
    await page.setViewportSize({ width: 390, height: 480 });
    await expect.poll(async () => { const small = (await panel(page).boundingBox())!; return small.y + small.height; }).toBeLessThanOrEqual(480);
    await expect(page.getByLabel("Message")).toBeInViewport();
    await ctx.close();
  });
});
