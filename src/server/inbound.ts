import { createHmac, timingSafeEqual } from "node:crypto";
import { sha256Hex } from "@/lib/crypto";
import { withSystem } from "@/lib/db";
import { env, requireEnv } from "@/lib/env";
import { CrmBatchSchema, importCrmEvents } from "@/domain/crm";
import { enqueueCoalesced } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";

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
 * The ad account fields this app acts on. Meta's ad account webhooks report ad objects that are being processed or have
 * issues; they are not a stream of spend, purchases or every edit, so spend and results still come from scheduled reads.
 */
export const WEBHOOK_FIELDS = new Set(["in_process_ad_objects", "with_issues_ad_objects"]);
const WEBHOOK_LEVELS: Record<string, "campaign" | "adset" | "ad"> = { CAMPAIGN: "campaign", AD_SET: "adset", ADSET: "adset", AD: "ad" };

/** The object an event names, when it names one this app mirrors. The payload is untrusted: ids are digits only. */
function eventObject(value: unknown): { level: "campaign" | "adset" | "ad"; id: string } | "creative" | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { id?: unknown; level?: unknown };
  const level = typeof v.level === "string" ? v.level.toUpperCase() : "";
  if (level === "CREATIVE") return "creative";
  const id = typeof v.id === "string" || typeof v.id === "number" ? String(v.id) : "";
  if (!WEBHOOK_LEVELS[level] || !/^\d{1,32}$/.test(id)) return null;
  return { level: WEBHOOK_LEVELS[level], id };
}

/**
 * Webhooks are hints, never the source of truth: an accepted event only queues a read, and what is stored comes from
 * that read. An event that names a campaign, ad set or ad queues a read of that one object; one that names nothing
 * usable queues one structure read of the account. Bursts about the same object collapse into one waiting job, and an
 * event that arrives while its job is running queues one more (src/jobs/queue.ts). Duplicates (Meta retries for up to 36
 * hours) are dropped by key. Work is stored in the same transaction as the delivery record, before the reply to Meta.
 * No event writes to Meta, approves anything or stamps an account's data as fresh.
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
        if (body.object !== "ad_account" || !WEBHOOK_FIELDS.has(ch.field)) {
          ignored++; // not a field this app subscribes to or acts on; nothing to schedule
          continue;
        }
        const act = String(e.id).startsWith("act_") ? String(e.id) : `act_${e.id}`;
        // only an account a brand may read right now: mapped, the brand active and its Meta connection active
        const grants = /^act_\w{1,40}$/.test(act) ? await tx<{ brand_id: string; tenant_id: string }[]>`
          select ag.brand_id, b.tenant_id from asset_grants ag join brands b on b.id = ag.brand_id
          join meta_assets ma on ma.id = ag.asset_id join meta_connections mc on mc.id = ma.connection_id
          where ag.kind = 'ad_account' and ag.meta_id = ${act} and b.status = 'active' and mc.status = 'active'` : [];
        const obj = eventObject(ch.value);
        if (!grants.length || obj === "creative") {
          ignored++; // creatives are not part of the structure mirror; the library's own refresh reads them
          continue;
        }
        const lane = laneForAccount(act);
        for (const g of grants) {
          const base = { lane, brandId: g.brand_id, tenantId: g.tenant_id, priority: 25 };
          const structureScope = `webhook:${g.brand_id}:${act}:structure`;
          const [scan] = await tx`select 1 from jobs where status = 'queued' and kind = 'sync_structure' and payload->>'scope' = ${structureScope} limit 1`;
          if (obj && !scan) {
            await enqueueCoalesced(tx, `webhook:${g.brand_id}:${act}:${obj.level}:${obj.id}`, { ...base, kind: "sync_object",
              payload: { brandId: g.brand_id, adAccountId: act, level: obj.level, metaId: obj.id }, idempotencyKey: `webhook-object:${act}:${obj.id}:${key.slice(0, 24)}` });
          } else if (!scan) {
            // no usable object id: one bounded read of this account's structure
            await enqueueCoalesced(tx, structureScope, { ...base, kind: "sync_structure", payload: { brandId: g.brand_id, adAccountId: act }, idempotencyKey: `webhook-structure:${act}:${key.slice(0, 24)}` });
          }
        }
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
