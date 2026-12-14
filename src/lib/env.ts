import { z } from "zod";

/**
 * Environment is parsed lazily so that unit tests and the demo adapter can run
 * without production secrets. Accessing a missing required value throws with a
 * message naming the variable, never its value.
 */
const schema = z.object({
  NODE_ENV: z.string().default("development"),
  APP_ENV: z.enum(["demo", "preview", "production"]).default("demo"),
  APP_URL: z.string().default("http://localhost:3200"),
  DATABASE_URL: z.string().default("postgres://localhost:5432/meta_ads_autopilot"),
  SESSION_SECRET: z.string().optional(),
  // base64 32-byte keys, keyed by version: TOKEN_ENCRYPTION_KEYS="1:BASE64,2:BASE64"
  TOKEN_ENCRYPTION_KEYS: z.string().optional(),
  TOKEN_ENCRYPTION_ACTIVE_VERSION: z.coerce.number().default(1),
  CRM_WEBHOOK_SECRET: z.string().optional(),
  CUSTOMER_HASH_SALT: z.string().optional(),

  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_LOGIN_CONFIG_ID: z.string().optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  META_GRAPH_BASE: z.string().default("https://graph.facebook.com"),
  /** Tests set "forbidden" so a live GraphAdapter can never be constructed there. Always "allowed" outside tests. */
  META_LIVE_ADAPTER: z.enum(["allowed", "forbidden"]).default("allowed"),
  /** Tests set "forbidden" so a live Pancake POS client can never be constructed there. Always "allowed" outside tests. */
  POS_LIVE_ADAPTER: z.enum(["allowed", "forbidden"]).default("allowed"),

  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default(".local-storage"),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("auto"),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  MAX_VIDEO_BYTES: z.coerce.number().default(4 * 1024 * 1024 * 1024),
  /** Worker's own data folder (partial downloads, staged copies). Defaults to ~/Library/Application Support/Ads Pilot/<env> on a Mac. Never inside Google Drive. */
  APP_DATA_DIR: z.string().optional(),
  /** Colon-separated folders that Drive for desktop syncs (default: ~/Library/CloudStorage and /Volumes/GoogleDrive). */
  DRIVE_DESKTOP_ROOTS: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().optional(),
  /** Internal integration token of the Notion workspace that holds the Ads Pilot Brain (optional). */
  NOTION_TOKEN: z.string().optional(),
  AGENT_MODEL: z.string().default("claude-opus-5-5"),
  // demo only: "fixture" runs scripted agents (labelled as simulated). Live deployments always use Claude.
  AGENT_PROVIDER: z.enum(["anthropic", "fixture", "deterministic"]).default("fixture"),
  ANTHROPIC_WORKSPACE_LABEL: z.string().optional(),
  /**
   * Who answers Ask Ads Pilot: "mac_cli" (the `claude` CLI on RD's Mac, run by the worker on his subscription),
   * "api" (the agent runtime, as before) or "fixture" (a labelled canned answer, tests only).
   */
  CHAT_PROVIDER: z.enum(["mac_cli", "api", "fixture"]).default("mac_cli"),
  /** The `claude` executable the worker runs for chat. */
  CLAUDE_CLI_PATH: z.string().default("claude"),
  /** YouTube Data API key for daily research (optional): without it research queues nothing. Never logged. */
  YOUTUBE_API_KEY: z.string().optional(),
  ALLOW_ACTIVATION: z.enum(["0", "1"]).optional(),
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
  DRIVE_WEBHOOK_URL: z.string().optional(),
  TRANSCRIBE_PROVIDER: z.enum(["none", "openai", "deterministic"]).default("deterministic"),
  OPENAI_API_KEY: z.string().optional(),

  WORKER_ID: z.string().default(`worker-${process.pid}`),
  WORKER_CONCURRENCY: z.coerce.number().default(4),
});

export type Env = z.infer<typeof schema>;
let cached: Env | null = null;

/** Live deployments (preview, production) refuse to start on dev fallbacks. */
const LIVE_REQUIRED = ["SESSION_SECRET", "TOKEN_ENCRYPTION_KEYS", "CUSTOMER_HASH_SALT", "META_APP_ID", "META_APP_SECRET"] as const;

export function liveConfigProblems(e: Env): string[] {
  if (e.APP_ENV === "demo") return [];
  const problems: string[] = LIVE_REQUIRED.filter((k) => !e[k]).map((k) => `${k} is not set`);
  if (e.SESSION_SECRET && e.SESSION_SECRET.length < 32) problems.push("SESSION_SECRET must be at least 32 characters");
  if (e.NODE_ENV === "production" && e.STORAGE_DRIVER !== "s3") problems.push("STORAGE_DRIVER must be s3 on a deployed server");
  if (e.AGENT_MODEL && !/^claude-[a-z0-9-]+$/.test(e.AGENT_MODEL)) problems.push("AGENT_MODEL must be a Claude model id such as claude-opus-5-5");
  return problems;
}

export function env(): Env {
  if (!cached) {
    const parsed = schema.parse(process.env);
    const problems = liveConfigProblems(parsed);
    if (problems.length) throw new Error(`APP_ENV=${parsed.APP_ENV} is missing configuration: ${problems.join("; ")}`);
    cached = parsed;
  }
  return cached;
}

export function resetEnvCache() {
  cached = null;
}

export function requireEnv<K extends keyof Env>(key: K): NonNullable<Env[K]> {
  const v = env()[key];
  if (v === undefined || v === null || v === "") {
    throw new Error(`Missing required environment variable ${String(key)}`);
  }
  return v as NonNullable<Env[K]>;
}

/**
 * Spend-enabling writes (activating or scheduling delivery) are off in preview/staging unless
 * explicitly enabled, and on in demo (simulated adapter) and production (still gated by policy).
 */
export function activationEnabled(e: Env = env()): boolean {
  if (e.APP_ENV === "preview") return e.ALLOW_ACTIVATION === "1";
  return e.ALLOW_ACTIVATION !== "0";
}
