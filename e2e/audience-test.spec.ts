import { execFileSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import postgres from "postgres";

const PASSWORD = "demo-password-not-for-production"; // seeded demo accounts only (src/demo/seed.ts)
const SHOTS = "docs/screenshots";
const run = (...args: string[]) => execFileSync("npx", ["tsx", "e2e/run-jobs.ts", ...args], { stdio: "ignore", env: process.env });
const day = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + offset * 86_400_000));

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("owner@demo.local");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/b\//);
}

test("audience test: from an existing post to one approval, read-back and the comparison (simulated Meta, no spend)", async ({ page }) => {
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  const [b] = await sql<{ id: string }[]>`select id from brands where slug = 'masterclass' and is_demo`;
  // the seeded workflow ends with automation stopped on this brand; this test resumes it and puts it back
  const [ctl] = await sql<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${b.id}`;
  await sql`update automation_controls set automation_stopped = false where brand_id = ${b.id}`;
  try {
    const [a] = await sql<{ asset_id: string }[]>`select k.asset_id from library_asset_keys k join library_assets a on a.id = k.asset_id where k.meta_key = 'demo_page_rd_dark_1' and a.details ? 'page_id'`;
    await signIn(page);
    await page.goto(`/b/${b.id}/creatives?open=${a.asset_id}`);
    await expect(page.getByRole("heading", { name: "Run this post again" })).toBeVisible();
    await page.getByRole("button", { name: "Test new audience" }).click();
    await page.waitForURL(/creatives\/launch\//);

    const settings = page.locator("form:has(select[name=adAccountId])");
    await settings.locator("input[name=budget]").fill("100");
    await settings.locator("input[name=targetCpa]").fill("150");
    await settings.locator("input[name=startDate]").fill(day(2));
    await settings.locator("input[name=endDate]").fill(day(9));
    await settings.getByRole("button", { name: "Save settings" }).click();
    await expect(page.getByText("Settings saved")).toBeVisible();
    run("reuse_check", "audience_propose");
    await page.reload();

    await expect(page.getByText("Can run with these settings (checked with Meta)")).toBeVisible();
    await expect(page.getByRole("heading", { name: /Audiences to test/ })).toContainText("3 chosen of 4");
    await expect(page.getByText("Lookalike 1% of Registered 180 days").first()).toBeVisible();
    await expect(page.getByText(/Meta's estimate, not a promise/).first()).toBeVisible();
    await expect(page.getByText(/customer lists are never used without approval/)).toBeAttached();
    await page.screenshot({ path: `${SHOTS}/audience-test-review.png`, fullPage: true });

    await page.getByLabel(/I checked the post and the 3 audiences/).check();
    await page.getByRole("button", { name: "Approve and schedule the test (3 ad sets)" }).click();
    await expect(page.getByText(/Approved 3 ads/)).toBeVisible();
    run("launch_batch_execute");
    await page.reload();
    await expect(page.getByText("Targeting Meta applied (read back)").first()).toBeVisible();

    // ten simulated days later: Meta's numbers per ad set, side by side
    await sql`insert into sim_clock (id, offset_ms) values (1, ${10 * 86_400_000}) on conflict (id) do update set offset_ms = ${10 * 86_400_000}`;
    run("insights");
    const [c] = await sql<{ campaign_meta_id: string }[]>`select o.campaign_meta_id from launch_audiences la join meta_objects o on o.meta_id = la.adset_meta_id where la.included and la.adset_meta_id is not null order by la.created_at desc limit 1`;
    await page.goto(`/b/${b.id}/campaigns/${c.campaign_meta_id}?days=14`);
    const section = page.locator("#audience-test");
    await expect(section.getByRole("heading", { name: "Audience test" })).toBeVisible();
    await expect(section.getByRole("columnheader", { name: "Registrations" }).first()).toBeVisible();
    await expect(section.getByRole("rowheader", { name: /^Total/ })).toBeVisible();
    await section.scrollIntoViewIfNeeded();
    await section.screenshot({ path: `${SHOTS}/audience-test-comparison.png` });
  } finally {
    await sql`delete from sim_clock`;
    if (ctl) await sql`update automation_controls set automation_stopped = ${ctl.automation_stopped} where brand_id = ${b.id}`;
    await sql.end();
  }
});
