import { createHmac, timingSafeEqual } from "node:crypto";
import { sha256Hex } from "@/lib/crypto";
import { withSystem } from "@/lib/db";
import { env, requireEnv } from "@/lib/env";
import { CrmBatchSchema, importCrmEvents } from "@/domain/crm";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";
import { tick } from "@/jobs/scheduler";

/**
 * Inbound calls from other systems. Each one authenticates with a shared secret or signature,
 * compares in constant time, and is safe to receive twice.
 */
export class InboundError extends Error {
  constructor(message: string, public readonly status = 401) {
    super(message);
  }
}

function safeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------- Vercel cron
export function assertCron(authorization: string | null): void {
  const secret = env().CRON_SECRET;
  if (!secret) throw new InboundError("CRON_SECRET is not configured", 503);
  if (!authorization || !safeEq(authorization, `Bearer ${secret}`)) throw new InboundError("Unauthorized");
}

export async function runCronTick() {
  return tick(new Date());
}

// ---------------------------------------------------------------- Meta webhooks
export function verifyWebhookSubscription(params: URLSearchParams): string {
  const token = env().META_WEBHOOK_VERIFY_TOKEN;
  if (!token) throw new InboundError("META_WEBHOOK_VERIFY_TOKEN is not configured", 503);
  if (params.get("hub.mode") !== "subscribe" || !safeEq(params.get("hub.verify_token") ?? "", token)) throw new InboundError("Verification failed", 403);
  return params.get("hub.challenge") ?? "";
}

export function verifyMetaSignature(raw: string, header: string | null, appSecret = requireEnv("META_APP_SECRET")): void {
  if (!header?.startsWith("sha256=")) throw new InboundError("Missing X-Hub-Signature-256");
  const expected = `sha256=${createHmac("sha256", appSecret).update(raw, "utf8").digest("hex")}`;
  if (!safeEq(header, expected)) throw new InboundError("Bad signature");
}

interface WebhookBody {
  object?: string;
  entry?: Array<{ id: string; time?: number; changes?: Array<{ field: string; value?: unknown }> }>;
}

/**
 * Webhooks are hints, never the source of truth: each accepted change only schedules a structure
 * read for the affected account. Duplicates (Meta retries for up to 36 hours) are dropped by key.
 */
export async function handleMetaWebhook(raw: string, signature: string | null): Promise<{ accepted: number; duplicates: number; ignored: number }> {
  verifyMetaSignature(raw, signature);
  let body: WebhookBody;
  try {
    body = JSON.parse(raw) as WebhookBody;
  } catch {
    throw new InboundError("Invalid JSON", 400);
  }
  let accepted = 0, duplicates = 0, ignored = 0;
  await withSystem(async (tx) => {
    for (const e of body.entry ?? []) {
      for (const ch of e.changes ?? [{ field: "unknown" }]) {
        const key = sha256Hex(`${body.object}:${e.id}:${e.time ?? ""}:${ch.field}:${JSON.stringify(ch.value ?? null)}`);
        const ins = await tx`insert into webhook_deliveries (delivery_key, object_type) values (${key}, ${body.object ?? null}) on conflict do nothing returning delivery_key`;
        if (!ins.length) {
          duplicates++;
          continue;
        }
        if (body.object !== "ad_account") {
          ignored++; // organic page features are off by default; nothing to schedule
          continue;
        }
        const act = e.id.startsWith("act_") ? e.id : `act_${e.id}`;
        const grants = await tx<{ brand_id: string; tenant_id: string }[]>`select ag.brand_id, b.tenant_id from asset_grants ag join brands b on b.id = ag.brand_id
          where ag.kind = 'ad_account' and ag.meta_id = ${act}`;
        if (!grants.length) {
          ignored++;
          continue;
        }
        const minute = Math.floor(Date.now() / 60_000);
        for (const g of grants)
          await enqueue(tx, { kind: "sync_structure", lane: laneForAccount(act), brandId: g.brand_id, tenantId: g.tenant_id, priority: 25, payload: { brandId: g.brand_id, adAccountId: act }, idempotencyKey: `webhook-structure:${act}:${minute}` });
        await tx`update webhook_deliveries set processed_at = now() where delivery_key = ${key}`;
        accepted++;
      }
    }
  });
  return { accepted, duplicates, ignored };
}

// ---------------------------------------------------------------- CRM / payment imports
const CRM_MAX_SKEW_S = 300;

/**
 * Signed CRM import: header X-MAB-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">.
 * Old timestamps are refused (replay), the brand id is part of the URL and is checked against the body.
 */
export function signCrmPayload(raw: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;
}

export async function handleCrmImport(brandId: string, raw: string, header: string | null, now = Date.now()) {
  const secret = env().CRM_WEBHOOK_SECRET;
  if (!secret) throw new InboundError("CRM_WEBHOOK_SECRET is not configured", 503);
  const parts = Object.fromEntries((header ?? "").split(",").map((kv) => kv.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || !parts.v1) throw new InboundError("Missing signature");
  if (Math.abs(now / 1000 - t) > CRM_MAX_SKEW_S) throw new InboundError("Signature expired");
  const expected = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  if (!safeEq(parts.v1, expected)) throw new InboundError("Bad signature");
  if (!/^[0-9a-f-]{36}$/i.test(brandId)) throw new InboundError("Unknown brand", 404);
  let parsed;
  try {
    parsed = CrmBatchSchema.parse(JSON.parse(raw));
  } catch (e) {
    throw new InboundError(`Invalid payload: ${(e as Error).message.slice(0, 300)}`, 400);
  }
  return withSystem(async (tx) => {
    const [b] = await tx`select 1 from brands where id = ${brandId} and status <> 'archived'`;
    if (!b) throw new InboundError("Unknown brand", 404);
    return importCrmEvents(tx, brandId, parsed);
  });
}
