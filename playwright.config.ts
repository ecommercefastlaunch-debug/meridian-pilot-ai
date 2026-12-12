import { defineConfig, devices } from "@playwright/test";

// Browser tests run against a separate database seeded by the full no-spend demo workflow.
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? "postgres://localhost:5432/meta_ads_autopilot_e2e";
const env = { DATABASE_URL, APP_ENV: "demo", LOG_SILENT: "1", STORAGE_LOCAL_DIR: ".local-storage-e2e", SESSION_SECRET: "e2e-session-secret-0123456789abcdef", CHAT_PROVIDER: "api" };
Object.assign(process.env, env);

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:3201", trace: "retain-on-failure" },
  // Locally, use the installed Chrome (a fresh, empty profile); CI installs Playwright's Chromium.
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 }, channel: process.env.CI ? undefined : "chrome" } }],
  webServer: { command: "npx next dev -p 3201", port: 3201, reuseExistingServer: false, timeout: 120_000, env },
});
