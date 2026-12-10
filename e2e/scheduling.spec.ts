import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)
const SHOTS = "docs/screenshots";

async function signIn(page: Page, who: "owner" | "approver" | "viewer") {
  await page.goto("/login");
  await page.getByLabel("Email").fill(`${who}@demo.local`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/b\//);
}

async function sideHustle(page: Page): Promise<string> {
  const brand = page.getByLabel("Brand", { exact: true });
  const id = await brand.locator("option", { hasText: "AI Side Hustle" }).getAttribute("value");
  await page.goto(`/b/${id}`);
  return `/b/${id}`;
}

test("owner sees the Drive inbox, schedule, agents and insight screens", async ({ page }) => {
  await signIn(page, "owner");
  const base = await sideHustle(page);
  const screens: Array<[string, RegExp]> = [
    ["/creatives/drive", /Drive inbox/], ["/campaigns/scheduled", /Scheduled tests/], ["/settings/agents", /Agent activity/], ["/settings/rules", /Rules/], ["/creatives/performance", /Creative performance/], ["/settings/costs", /Costs and margin/], ["/settings/research", /Research/],
  ];
  for (const [path, heading] of screens) {
    await page.goto(`${base}${path}`);
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await expect(page.getByText(/That did not work|Application error/)).toHaveCount(0);
  }
  await page.goto(`${base}/creatives/drive`);
  await expect(page.getByText("hook-1-chatgpt-raket.mp4")).toBeVisible();
  await expect(page.getByText(/Editor uploads/).first()).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/drive-inbox.png`, fullPage: true });
  await page.goto(`${base}/settings/agents`);
  await expect(page.getByText(/simulated/i).first()).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/agents.png`, fullPage: true });
});

test("an approver reviews previews and cost, then approves the Drive batch", async ({ page }) => {
  await signIn(page, "approver");
  const base = await sideHustle(page);
  await page.goto(`${base}/campaigns/scheduled`);
  await page.screenshot({ path: `${SHOTS}/schedule-week.png`, fullPage: true });
  await page.getByRole("link", { name: /video\(s\) from drive/ }).first().click();
  await page.waitForURL(/\/campaigns\/scheduled\/[0-9a-f-]{36}/);
  await expect(page.getByText(/What Claude did/)).toBeVisible();
  await expect(page.getByText(/Maximum/i).first()).toBeVisible();
  await expect(page.getByText(/Waiting for a free slot/).first()).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/schedule-batch.png`, fullPage: true });
  await page.getByRole("button", { name: /Approve/ }).click();
  await expect(page.getByText(/Meta schedule confirmed|Approved, sending to Meta/).first()).toBeVisible({ timeout: 15_000 });
});

test("a viewer cannot approve", async ({ page }) => {
  await signIn(page, "viewer");
  const base = await sideHustle(page);
  await page.goto(`${base}/campaigns/scheduled`);
  const link = page.getByRole("link", { name: /video\(s\) from drive/ }).first();
  if (await link.count()) {
    await link.click();
    await expect(page.getByRole("button", { name: /Approve/ })).toHaveCount(0);
  }
});

test("the MCP endpoint requires OAuth and publishes its metadata", async ({ request }) => {
  const r = await request.post("/api/mcp", { data: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  expect(r.status()).toBe(401);
  expect(r.headers()["www-authenticate"]).toContain("resource_metadata=");
  const meta = await request.get("/.well-known/oauth-protected-resource/api/mcp");
  expect((await meta.json()).authorization_servers).toHaveLength(1);
  const as = await request.get("/.well-known/oauth-authorization-server");
  expect((await as.json()).code_challenge_methods_supported).toEqual(["S256"]);
});
