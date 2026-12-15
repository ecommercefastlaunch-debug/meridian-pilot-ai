import { withSystem, type Db } from "@/lib/db";
import { safeEqualHex, sha256Hex } from "@/lib/crypto";
import { attributionInstalled } from "@/attribution/settings";
import { markDirty } from "@/pos/ledger";
import { enqueueDrain, enqueueReconcile, type ConnRef } from "@/pos/keys";
import { parseLossless } from "@/pos/lossless";
import { InboundError } from "./inbound";

/**
 * The Pancake POS webhook receiver (sales attribution design 7.3). A delivery is a HINT, never the truth: Pancake's webhooks
 * are unsigned and their payload is undocumented (every shape assumption below is UNVERIFIED). The receiver authenticates the
 * request with the connection's own secret header (`X-Ads-Pilot-Secret`, compared as SHA-256 in constant time), keeps only
 * "order X of this shop changed", queues work for the Mac worker and answers 2xx. The order itself is always read from the
 * shop's API by `pos_drain`; nothing in the payload is applied, stored, logged or echoed.
 *
 * It shares no code path with the CRM import and never accepts `x-mab-signature`.
 *
 * Refusals are indistinguishable to the caller: an unknown hook, a wrong or missing secret, a disconnected shop, an archived
 * brand, and a database without migration 0019 all answer 404 "Not found" after the same work (one lookup, one hash, one
 * constant-time comparison), and none of them writes or queues anything. A delivery whose secret matched, to a paused shop or
 * a brand whose switch is off, is answered 200 and dropped (final review I9): nothing is stored or queued, and Pancake keeps
 * its webhook on for when the shop resumes.
 */
export const POS_HOOK_MAX_BYTES = 256 * 1024;
/**
 * The most orders of one shop that may wait for a read before a hint stops marking NEW orders: past it, a hint queues the
 * id-less reconcile instead (which finds every real change by its update time), so a flood of hints with made-up order ids
 * (a leaked secret) cannot grow the read backlog without bound. An order already waiting is still bumped.
 */
export const POS_HINT_BACKLOG_MAX = 1000;

export type PosHintResult = { status: 200 | 202; outcome: "queued" | "duplicate" | "no_order_id" | "wrong_shop" | "dropped" };

const NOT_FOUND = () => new InboundError("Not found", 404);
/** Hook ids are `randomToken(24)` (32 base64url characters); anything longer cannot match and is not sent to the database. */
const MAX_HOOK_ID = 128;
const MAX_SECRET = 512;
/** An order or shop id as text: letters, digits, `_` or `-`, at most 64 (the shop-id rule of connect.ts). */
const ID = /^[0-9A-Za-z_-]{1,64}$/;
const MAX_TIME = 64;
/** Compared against when there is no stored hash, so a refusal costs the same work whatever its reason. */
const NO_HASH = sha256Hex("ads-pilot:no-such-hook");
const HEX64 = /^[0-9a-f]{64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** An id as text: a non-empty id-like string, or a non-negative safe integer (larger integers arrive as digit strings from parseLossless). */
function idText(v: unknown): string | null {
  if (typeof v === "string") return ID.test(v) ? v : null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return String(v);
  return null;
}
const present = (v: unknown) => v !== undefined && v !== null;

/** What a hint may say, and nothing more: an order id, a shop id, an update time. UNVERIFIED shape: `id`, `data.id`, `order.id`. */
function extract(raw: string): { orderId: string | null; shop: { present: boolean; id: string | null }; updated: string } {
  let body: unknown;
  try {
    body = parseLossless(raw);
  } catch {
    body = null;
  }
  const places = isObject(body) ? [body, body.data, body.order].filter(isObject) : [];
  const first = (field: string) => places.map((p) => p[field]).find(present);
  const shopRaw = first("shop_id");
  const updatedRaw = first("updated_at");
  const updated = (typeof updatedRaw === "string" || typeof updatedRaw === "number") && String(updatedRaw).length <= MAX_TIME ? String(updatedRaw) : "";
  return { orderId: idText(first("id")), shop: { present: present(shopRaw), id: idText(shopRaw) }, updated };
}

type HookRow = { id: string; brand_id: string; tenant_id: string; status: string; shop_external_id: string; hook_secret_sha256: string | null; enabled: boolean; brand_status: string };

/** A database failure, without its message: a driver error can quote a value from the delivery. */
function sanitized(err: unknown): Error {
  const code = (err as { code?: unknown })?.code;
  const e = new Error(`could not record the hint (${typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "error"})`);
  e.name = "PosHintError";
  return e;
}

/**
 * The receiver on a caller's transaction. Throws `InboundError("Not found", 404)` for every refusal and
 * `InboundError("Payload too large", 413)` for a body over the cap.
 *
 * Exported for tests only (the without-0019 test passes its own transaction). Every other caller uses `handlePosWebhook`:
 * its error cleaning keeps a driver error, which can quote a value from the delivery, out of the logs.
 */
export async function receivePosHint(tx: Db, hookId: string, raw: string, secretHeader: string | null, now: Date = new Date()): Promise<PosHintResult> {
  if (Buffer.byteLength(raw, "utf8") > POS_HOOK_MAX_BYTES) throw new InboundError("Payload too large", 413);
  const presented = typeof secretHeader === "string" ? secretHeader.trim() : "";
  const lookupId = typeof hookId === "string" && hookId.length <= MAX_HOOK_ID ? hookId : "";

  let row: HookRow | undefined;
  if (await attributionInstalled(tx)) {
    // `coalesce(s.enabled, false)` is the switch exactly as `attributionOn` (src/attribution/settings.ts) reads it: no row is
    // off. Change both together.
    [row] = await tx<HookRow[]>`
      select c.id, c.brand_id, b.tenant_id, c.status, c.shop_external_id, c.hook_secret_sha256, coalesce(s.enabled, false) as enabled, b.status as brand_status
      from pos_connections c join brands b on b.id = c.brand_id left join attribution_settings s on s.brand_id = c.brand_id
      where c.hook_id = ${lookupId}`;
  }
  // the same hash and comparison whether or not there is a row, so a refusal's reason is not visible in its timing class
  const stored = row?.hook_secret_sha256 && HEX64.test(row.hook_secret_sha256) ? row.hook_secret_sha256 : NO_HASH;
  const matches = safeEqualHex(sha256Hex(presented.slice(0, MAX_SECRET)), stored);
  const authentic = matches && row !== undefined && stored !== NO_HASH && presented !== "" && presented.length <= MAX_SECRET;
  if (!row || !authentic || row.brand_status === "archived" || row.status === "disconnected") throw NOT_FOUND();
  // I9: an AUTHENTIC delivery to a paused shop or a brand switched off is answered 200 and dropped (nothing stored, nothing
  // queued): a refusal would make Pancake retry and then stop delivering, silently ending the webhook for when it resumes
  if (!row.enabled || row.status === "paused") return { status: 200, outcome: "dropped" };

  const conn: ConnRef = { id: row.id, brandId: row.brand_id, tenantId: row.tenant_id };
  // a connection that is not reading yet (being checked, or waiting for the owner) keeps the hint; its next reconcile drains it
  const reading = row.status === "active";
  const hint = extract(raw);

  if (hint.shop.present && hint.shop.id !== row.shop_external_id) {
    await tx`update pos_connections set hints_wrong_shop = hints_wrong_shop + 1 where id = ${conn.id}`;
    return { status: 202, outcome: "wrong_shop" };
  }

  if (hint.orderId === null) {
    await tx`update pos_connections set hints_without_id = hints_without_id + 1, last_hint_at = ${now} where id = ${conn.id}`;
    if (reading) await enqueueReconcile(tx, conn, now, "hint");
    return { status: 200, outcome: "no_order_id" };
  }

  // M3: a repeat is recognised by the order's update time and the body; without an update time two real changes can carry the
  // same body, so such a hint is never dropped as a duplicate (it only asks for one more read)
  if (hint.updated !== "") {
    const deliveryKey = sha256Hex(`${lookupId}:${hint.orderId}:${hint.updated}:${sha256Hex(raw)}`);
    const fresh = await tx`insert into webhook_deliveries (delivery_key, object_type, processed_at) values (${deliveryKey}, 'pos_order', ${now})
      on conflict do nothing returning delivery_key`;
    if (!fresh.length) return { status: 200, outcome: "duplicate" };
  }

  const [waiting] = await tx<{ dirty: boolean }[]>`select applied_seq < requested_seq as dirty from pos_order_refresh
    where connection_id = ${conn.id} and order_external_id = ${hint.orderId}`;
  let overflow = false;
  if (!waiting?.dirty) {
    const [b] = await tx<{ n: number }[]>`select count(*)::int as n from (select 1 from pos_order_refresh
      where connection_id = ${conn.id} and applied_seq < requested_seq limit ${POS_HINT_BACKLOG_MAX}) x`;
    overflow = b.n >= POS_HINT_BACKLOG_MAX;
  }
  if (!overflow) await markDirty(tx, conn, hint.orderId, "hint", now);
  if (reading) {
    await enqueueDrain(tx, conn, now);
    await enqueueReconcile(tx, conn, now, "slot");
    if (overflow) await enqueueReconcile(tx, conn, now, "hint");
  }
  await tx`update pos_connections set last_hint_at = ${now} where id = ${conn.id}`;
  return { status: 200, outcome: "queued" };
}

/**
 * The webhook: one transaction persists the hint (delivery key, refresh request, jobs) before the route answers 2xx. A
 * database failure answers 500 (so the sender retries) with an error that carries no value from the delivery.
 */
export async function handlePosWebhook(hookId: string, raw: string, secretHeader: string | null, now: Date = new Date()): Promise<PosHintResult> {
  if (Buffer.byteLength(raw, "utf8") > POS_HOOK_MAX_BYTES) throw new InboundError("Payload too large", 413);
  try {
    return await withSystem((tx) => receivePosHint(tx, hookId, raw, secretHeader, now));
  } catch (err) {
    if (err instanceof InboundError) throw err;
    throw sanitized(err);
  }
}
