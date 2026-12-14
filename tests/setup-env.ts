import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/meta_ads_autopilot_test";
process.env.APP_ENV = "demo";
process.env.LOG_SILENT = "1";
process.env.AGENT_PROVIDER = "deterministic";
process.env.TRANSCRIBE_PROVIDER = "deterministic";
process.env.STORAGE_DRIVER = "local";
process.env.STORAGE_LOCAL_DIR = mkdtempSync(path.join(tmpdir(), "mab-test-storage-"));
process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
process.env.CRM_WEBHOOK_SECRET = "test-crm-secret";
process.env.CUSTOMER_HASH_SALT = "test-salt";
process.env.TOKEN_ENCRYPTION_KEYS = `1:${Buffer.alloc(32, 7).toString("base64")}`;
process.env.META_LIVE_ADAPTER = "forbidden";
process.env.POS_LIVE_ADAPTER = "forbidden";

// Nothing in the suite may reach Meta, Pancake POS or Webcake: block their hosts at the global fetch.
const META_HOST = /(^|\.)(facebook\.com|fbcdn\.net|instagram\.com)$/;
const POS_HOST = /(^|\.)(pages\.fm|pancake\.[a-z]{2,}(\.[a-z]{2})?|webcake\.[a-z]{2,}(\.[a-z]{2})?)$/;
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let host = "";
  try {
    // a trailing dot ("pos.pages.fm.") names the same host: drop it before matching
    host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    // relative or malformed URL: not a Meta host
  }
  if (META_HOST.test(host)) return Promise.reject(new Error(`Outbound Meta traffic is blocked in tests: ${host}`));
  if (POS_HOST.test(host)) return Promise.reject(new Error(`Outbound POS traffic is blocked in tests: ${host}`));
  return realFetch(input, init);
}) as typeof fetch;
