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
process.env.CRON_SECRET = "test-cron-secret";
process.env.TOKEN_ENCRYPTION_KEYS = `1:${Buffer.alloc(32, 7).toString("base64")}`;
