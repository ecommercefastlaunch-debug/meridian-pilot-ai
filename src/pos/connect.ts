import { withSystem, type Db, type Tx } from "@/lib/db";
import { env } from "@/lib/env";
import { appNow } from "@/lib/clock";
import { decryptSecret, encryptSecret, randomToken, sha256Hex } from "@/lib/crypto";
import { UserError } from "@/lib/errors";
import { untrustedText } from "@/lib/untrusted";
import { audit } from "@/domain/audit";
import { AuthError, type Role } from "@/server/auth";
import { NonRetryableError } from "@/jobs/queue";
import { LaneDeferred, suspendLane } from "@/meta/lanes";
import { attributionOn } from "@/attribution/settings";
import { PancakeAdapter } from "./pancake/adapter";
import { normalizeOrder, parsePosTime, PANCAKE_FIELDS_V1 } from "./pancake/normalize";
import { SimPosAdapter } from "./sim";
import { PosApiError, type KindRule, type PosAdapter, type PosHooks, type PosListPage, type PosListQuery, type PosShopInfo, type RawOrder } from "./types";
import { enqueuePosJob, enqueueReconcile, posLane, type ConnRef } from "./keys";

/**
 * The Pancake connection store (sales attribution plan, Task 5; design 6.1, 7.2, 7.3 and 7.5).
 *
 * Secrets. The owner's read-only API key is stored only in `key_ciphertext` (encryptSecret, the Meta-token helper) and is
 * decrypted only in `posAdapterFor`, inside a job, straight into the client. The webhook secret is stored as its SHA-256 and,
 * encrypted, in `pending_secret_*` until `takePendingSecret` hands it to the owner once. No function here returns, logs,
 * audits or enqueues either value; every refusal is our own wording and never echoes what was typed.
 *
 * Brands. Every owner function takes the brand the actor's role was computed for and acts only on that brand's connections:
 * a connection of another brand or tenant reads as none, never as "forbidden". Callers run them inside that brand's scope.
 */
export type PosStatusCode = "key_refused" | "ip_not_allowed" | "permission_missing" | "locked" | "ids_not_as_documented" | "contract_violation" | "unreachable";

/** Our own plain words for each status code. Never the provider's message (for error 114 that holds an IP address). */
export const POS_STATUS_TEXT: Record<PosStatusCode, string> = {
  key_refused: "Pancake refused the API key. Replace the key.",
  ip_not_allowed: "Pancake does not accept calls from this computer's network address. Allow it in the key's IP list in Pancake, or remove the IP limit.",
  permission_missing: "The API key is missing a permission Ads Pilot needs to read the shop and its orders. Give the key those view permissions in Pancake.",
  locked: "Pancake locked the key for a few minutes after refused attempts. Ads Pilot will try again by itself.",
  ids_not_as_documented: "Order ids do not behave as documented, so nothing was imported.",
  contract_violation: "Pancake answered in a way Ads Pilot does not expect, so syncing stopped and nothing was guessed.",
  unreachable: "Ads Pilot could not reach Pancake.",
};

/** What the checks verified about this shop's answers. The connect check owns idField, listDetailAgree, timeForm, listFields and detailFields. */
export interface PosContract {
  idField?: "id";
  listDetailAgree?: boolean;
  timeForm?: "utc_no_zone" | "utc_z" | "mixed";
  windowUnit?: "seconds";
  listFields?: string[];
  detailFields?: string[];
  prepaidVerified?: boolean;
  kindRules?: KindRule[];
  refundField?: string;
}

export interface PosConnection {
  id: string;
  brandId: string;
  tenantId: string;
  adapter: "pancake" | "sim";
  environment: string;
  shopExternalId: string;
  shopLabel: string | null;
  status: string;
  statusCode: PosStatusCode | null;
  watermarkAt: Date | null;
  backfillCutoffAt: Date | null;
  lastReconciledAt: Date | null;
  lastHintAt: Date | null;
  lastAppliedAt: Date | null;
  moneyConfirmedAt: Date | null;
  keySavedAt: Date | null;
  hookId: string;
  contract: PosContract;
}

type Actor = { id: string; role: Role };

const NO_SHOP_BRAND = "This shop is already connected to another brand. Disconnect it there first.";
const NO_CONNECTION = "That Pancake connection does not exist.";
const SHOP_ID = /^[0-9A-Za-z_-]{1,64}$/;
/** A key as Pancake issues it: printable characters, no spaces. Never echoed back in a refusal. */
const API_KEY = /^[\x21-\x7e]{1,512}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELD = /^[A-Za-z0-9_]{1,64}$/;
const MAX_FIELDS = 200;
const DAY = 86_400_000;
const CHECK_KEYS = ["idField", "listDetailAgree", "timeForm", "listFields", "detailFields"];

function ownerOnly(actor: Actor, what: string): void {
  if (actor.role !== "owner") throw new AuthError(`Only the owner can ${what}`, 403);
}

function cleanKey(apiKey: string): string {
  const k = (apiKey ?? "").trim();
  if (k === "") throw new UserError("Enter the Pancake API key.");
  if (!API_KEY.test(k)) throw new UserError("That API key is not in the form Pancake issues. Copy it again from Pancake and paste it.");
  return k;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const idText = (v: unknown) => (typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null);

/** The stored contract read defensively: only known keys with the right types survive. */
function readContract(raw: unknown): PosContract {
  const c = isObject(raw) ? raw : {};
  const out: PosContract = {};
  if (c.idField === "id") out.idField = "id";
  if (typeof c.listDetailAgree === "boolean") out.listDetailAgree = c.listDetailAgree;
  if (c.timeForm === "utc_no_zone" || c.timeForm === "utc_z" || c.timeForm === "mixed") out.timeForm = c.timeForm;
  if (c.windowUnit === "seconds") out.windowUnit = "seconds";
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && FIELD.test(x)).slice(0, MAX_FIELDS) : undefined);
  if (names(c.listFields)) out.listFields = names(c.listFields);
  if (names(c.detailFields)) out.detailFields = names(c.detailFields);
  if (typeof c.prepaidVerified === "boolean") out.prepaidVerified = c.prepaidVerified;
  if (Array.isArray(c.kindRules))
    out.kindRules = c.kindRules
      .filter((k): k is KindRule => isObject(k) && typeof k.field === "string" && typeof k.equals === "string" && ["return", "exchange", "replacement"].includes(String(k.kind)))
      .map((k) => ({ field: k.field, equals: k.equals, kind: k.kind }));
  if (typeof c.refundField === "string" && FIELD.test(c.refundField)) out.refundField = c.refundField;
  return out;
}

/**
 * A unique violation of the one-shop-one-connection index means another brand holds the shop (a caller scoped to its own
 * brand cannot see that row, so the database is the last word). Run inside a savepoint so the caller's transaction survives.
 */
async function shopGuarded<T>(tx: Db, fn: (d: Db) => Promise<T>): Promise<T> {
  try {
    return "savepoint" in tx ? ((await (tx as Tx).savepoint((sp) => fn(sp))) as T) : await fn(tx);
  } catch (err) {
    const e = err as { code?: unknown; constraint_name?: unknown };
    if (e?.code === "23505" && e.constraint_name === "pos_connections_shop") throw new UserError(NO_SHOP_BRAND);
    throw err;
  }
}

async function tenantOf(tx: Db, brandId: string): Promise<string> {
  const [b] = await tx<{ tenant_id: string }[]>`select tenant_id from brands where id = ${brandId}`;
  if (!b) throw new UserError("That brand does not exist.");
  return b.tenant_id;
}

/** A new webhook secret, kept only as its hash and sealed for the one showing; the plain value leaves this function nowhere else. */
function sealNewSecret(): { ciphertext: string; keyVersion: number; sha256: string } {
  const plain = randomToken(32);
  return { ...encryptSecret(plain), sha256: sha256Hex(plain) };
}

const checkKey = (connectionId: string, savedAt: Date) => `pos_check:${connectionId}:${savedAt.toISOString()}`;

/**
 * The owner saves a shop id, its read-only API key and the ad accounts that may earn credit. A new connection gets a random
 * hook id and webhook secret (stored hashed, and encrypted until shown once); the same brand saving the same shop again
 * reuses its row (a disconnected row is revived, so history stays attached) and makes no new secret. Every save stores the key
 * as a new saved key (the stored key is never decrypted to compare) and queues one `pos_check` for it, except on a paused
 * connection, which stays paused with the new key and is checked only when the owner resumes it (T14-R2). Never returns either
 * secret. Callers run this inside the scope of `i.brandId`, the brand the actor's role was computed for.
 */
export async function connectPos(
  tx: Db,
  i: { brandId: string; shopId: string; apiKey: string; adAccountIds: string[]; actor: Actor; now: Date },
): Promise<{ connectionId: string; hookId: string; created: boolean }> {
  ownerOnly(i.actor, "connect Pancake");
  const shopId = (i.shopId ?? "").trim();
  if (!SHOP_ID.test(shopId)) throw new UserError("Enter the shop id as Pancake shows it: letters, digits, - or _.");
  const apiKey = cleanKey(i.apiKey);
  const wanted = [...new Set((i.adAccountIds ?? []).map((a) => String(a).trim()).filter((a) => a !== ""))];
  if (wanted.length === 0) throw new UserError("Choose at least one ad account.");
  const grants = (await tx<{ meta_id: string }[]>`
    select meta_id from asset_grants where brand_id = ${i.brandId} and kind = 'ad_account'`).map((r) => r.meta_id);
  const accounts: string[] = [];
  for (const a of wanted) {
    const g = grants.find((m) => m === a || m === `act_${a}`);
    if (!g) throw new UserError("That ad account is not connected to this brand.");
    if (!accounts.includes(g)) accounts.push(g);
  }
  const tenantId = await tenantOf(tx, i.brandId);
  const environment = env().APP_ENV;

  // two saves of the same shop at once queue behind each other
  await tx`select pg_advisory_xact_lock(hashtextextended(${`pos_shop:${environment}:${shopId}`}, 0))`;
  const [held] = await tx`select 1 from pos_connections where provider = 'pancake' and environment = ${environment} and shop_external_id = ${shopId}
    and status <> 'disconnected' and brand_id <> ${i.brandId} limit 1`;
  if (held) throw new UserError(NO_SHOP_BRAND);

  const [own] = await tx<{ id: string; hook_id: string; status: string }[]>`
    select id, hook_id, status from pos_connections
    where brand_id = ${i.brandId} and provider = 'pancake' and environment = ${environment} and shop_external_id = ${shopId}
    order by (status <> 'disconnected') desc, created_at desc limit 1 for update`;

  const key = encryptSecret(apiKey);
  let connectionId: string;
  let hookId: string;
  let created = false;
  let paused = false;
  if (!own) {
    hookId = randomToken(24);
    const { ciphertext: secretSealed, keyVersion: secretVersion, sha256: secretHash } = sealNewSecret();
    const [c] = await shopGuarded(tx, (d) => d<{ id: string }[]>`
      insert into pos_connections (brand_id, provider, adapter, environment, shop_external_id, key_ciphertext, key_version, key_saved_at, hook_id,
        hook_secret_sha256, pending_secret_ciphertext, pending_secret_key_version, status, backfill_cutoff_at, watermark_at, created_by)
      values (${i.brandId}, 'pancake', ${environment === "demo" ? "sim" : "pancake"}, ${environment}, ${shopId}, ${key.ciphertext}, ${key.keyVersion}, ${i.now},
        ${hookId}, ${secretHash}, ${secretSealed}, ${secretVersion}, 'checking', ${i.now}, ${i.now}, ${i.actor.id})
      returning id`);
    connectionId = c.id;
    created = true;
  } else {
    connectionId = own.id;
    hookId = own.hook_id;
    paused = own.status === "paused";
    // every save through the form stores the key as new; the stored key is never decrypted here to compare. A paused shop
    // stays paused (T14-R2): its key is stored and nothing is checked until the owner resumes it
    await shopGuarded(tx, (d) => d`update pos_connections set key_ciphertext = ${key.ciphertext}, key_version = ${key.keyVersion}, key_saved_at = ${i.now},
        status = case when status = 'paused' then 'paused' else 'checking' end, status_code = case when status = 'paused' then status_code else null end,
        backfill_cutoff_at = coalesce(backfill_cutoff_at, ${i.now}), watermark_at = coalesce(watermark_at, ${i.now})
        where id = ${connectionId}`);
  }

  const before = (await tx<{ a: string }[]>`select ad_account_meta_id as a from pos_shop_accounts where connection_id = ${connectionId}`).map((r) => r.a);
  const accountsChanged = before.length !== accounts.length || before.some((a) => !accounts.includes(a));
  if (accountsChanged) {
    await tx`delete from pos_shop_accounts where connection_id = ${connectionId} and not (ad_account_meta_id = any(${accounts}))`;
    for (const a of accounts)
      await tx`insert into pos_shop_accounts (connection_id, brand_id, ad_account_meta_id) values (${connectionId}, ${i.brandId}, ${a}) on conflict do nothing`;
  }
  await audit(tx, { brandId: i.brandId, tenantId, actor: `user:${i.actor.id}`, action: "pos.connected", target: connectionId, detail: { shopId, adAccountIds: accounts } });
  if (!paused) await enqueuePosJob(tx, { id: connectionId, brandId: i.brandId, tenantId }, "pos_check", checkKey(connectionId, i.now));
  return { connectionId, hookId, created };
}

/**
 * Hands the pending webhook secret to an owner, once: one statement reads and clears it, so a second call (or a second tab)
 * gets null. The Connections page renders the value in its server-rendered body and nowhere else.
 *
 * `brandId` is the brand the actor's role was computed for; a connection of any other brand reads as none (null). Callers
 * run this inside that brand's scope (`withBrandScope([brandId], ...)`).
 */
export async function takePendingSecret(tx: Db, brandId: string, connectionId: string, actor: Actor): Promise<string | null> {
  ownerOnly(actor, "see the webhook secret");
  if (!UUID.test(connectionId) || !UUID.test(brandId)) return null;
  const [r] = await tx<{ c: string; v: number }[]>`
    with old as (
      select id, pending_secret_ciphertext as c, pending_secret_key_version as v from pos_connections
      where id = ${connectionId} and brand_id = ${brandId} and pending_secret_ciphertext is not null for update
    )
    update pos_connections p set pending_secret_ciphertext = null, pending_secret_key_version = null
    from old where p.id = old.id and p.brand_id = ${brandId}
    returning old.c, old.v`;
  return r ? decryptSecret(r.c, r.v) : null;
}

/**
 * An owner replaces the webhook secret: new hash and a new pending secret to be shown once; the hook id (the URL) stays. The
 * audit row carries the time (`now`) and never the value. A disconnected connection, or one of another brand than `brandId`
 * (the brand the actor's role was computed for), reads as none. Callers run this inside that brand's scope.
 */
export async function newHookSecret(tx: Db, brandId: string, connectionId: string, actor: Actor, now: Date): Promise<void> {
  ownerOnly(actor, "replace the webhook secret");
  if (!UUID.test(connectionId) || !UUID.test(brandId)) throw new UserError(NO_CONNECTION);
  const secret = sealNewSecret();
  const [r] = await tx<{ brand_id: string; tenant_id: string }[]>`
    update pos_connections c set hook_secret_sha256 = ${secret.sha256}, pending_secret_ciphertext = ${secret.ciphertext}, pending_secret_key_version = ${secret.keyVersion}
    from brands b where c.id = ${connectionId} and c.brand_id = ${brandId} and c.status <> 'disconnected' and b.id = c.brand_id
    returning c.brand_id, b.tenant_id`;
  if (!r) throw new UserError(NO_CONNECTION);
  await audit(tx, { brandId: r.brand_id, tenantId: r.tenant_id, actor: `user:${actor.id}`, action: "pos.hook_secret_replaced", target: connectionId, detail: { at: now.toISOString() } });
}

/**
 * An owner replaces the API key. The webhook (hook id, secret hash, pending secret) is untouched; one `pos_check` runs for the
 * new key, except on a paused connection, which stays paused and is checked when the owner resumes it (T14-R2). A connection
 * of another brand than `brandId` (the brand the actor's role was computed for) reads as none. Callers run this inside that
 * brand's scope.
 */
export async function replaceKey(tx: Db, brandId: string, connectionId: string, apiKey: string, actor: Actor, now: Date): Promise<void> {
  ownerOnly(actor, "replace the Pancake key");
  const k = cleanKey(apiKey);
  if (!UUID.test(connectionId) || !UUID.test(brandId)) throw new UserError(NO_CONNECTION);
  const [c] = await tx<{ brand_id: string; tenant_id: string; status: string }[]>`
    select c.brand_id, b.tenant_id, c.status from pos_connections c join brands b on b.id = c.brand_id
    where c.id = ${connectionId} and c.brand_id = ${brandId} for update of c`;
  if (!c) throw new UserError(NO_CONNECTION);
  if (c.status === "disconnected") throw new UserError("This shop is disconnected. Connect it again with the form.");
  const key = encryptSecret(k);
  const paused = c.status === "paused";
  // a paused shop keeps its state (T14-R2): the key is stored, nothing is checked until the owner resumes it
  if (paused) await tx`update pos_connections set key_ciphertext = ${key.ciphertext}, key_version = ${key.keyVersion}, key_saved_at = ${now}
    where id = ${connectionId} and brand_id = ${brandId}`;
  else await tx`update pos_connections set key_ciphertext = ${key.ciphertext}, key_version = ${key.keyVersion}, key_saved_at = ${now}, status = 'checking', status_code = null
    where id = ${connectionId} and brand_id = ${brandId}`;
  await audit(tx, { brandId: c.brand_id, tenantId: c.tenant_id, actor: `user:${actor.id}`, action: "pos.key_replaced", target: connectionId, detail: {} });
  if (!paused) await enqueuePosJob(tx, { id: connectionId, brandId: c.brand_id, tenantId: c.tenant_id }, "pos_check", checkKey(connectionId, now));
}

/**
 * An owner disconnects the shop: the key and any webhook secret not yet shown are erased, the status is 'disconnected',
 * imported orders are kept. A connection of another brand than `brandId` (the brand the actor's role was computed for) reads
 * as none. Callers run this inside that brand's scope.
 */
export async function disconnectPos(tx: Db, brandId: string, connectionId: string, actor: Actor): Promise<void> {
  ownerOnly(actor, "disconnect Pancake");
  if (!UUID.test(connectionId) || !UUID.test(brandId)) throw new UserError(NO_CONNECTION);
  const [c] = await tx<{ brand_id: string; tenant_id: string; status: string; shop_external_id: string }[]>`
    select c.brand_id, b.tenant_id, c.status, c.shop_external_id from pos_connections c join brands b on b.id = c.brand_id
    where c.id = ${connectionId} and c.brand_id = ${brandId} for update of c`;
  if (!c) throw new UserError(NO_CONNECTION);
  // a webhook secret never shown is dropped with the key: nothing can be taken after a disconnect (T14-R2)
  await tx`update pos_connections set status = 'disconnected', status_code = null, key_ciphertext = null, key_version = null,
      pending_secret_ciphertext = null, pending_secret_key_version = null
    where id = ${connectionId} and brand_id = ${brandId}`;
  if (c.status !== "disconnected")
    await audit(tx, { brandId: c.brand_id, tenantId: c.tenant_id, actor: `user:${actor.id}`, action: "pos.disconnected", target: connectionId, detail: { shopId: c.shop_external_id } });
}

type ConnDbRow = {
  id: string; brand_id: string; tenant_id: string; adapter: "pancake" | "sim"; environment: string; shop_external_id: string; shop_label: string | null;
  status: string; status_code: PosStatusCode | null; watermark_at: Date | null; backfill_cutoff_at: Date | null; last_reconciled_at: Date | null;
  last_hint_at: Date | null; last_applied_at: Date | null; money_confirmed_at: Date | null; key_saved_at: Date | null; hook_id: string; contract: unknown;
};

/** One connection, without its key or secrets; null when there is none (or the id is not a connection id). */
export async function loadConnection(tx: Db, connectionId: string): Promise<PosConnection | null> {
  if (!UUID.test(connectionId)) return null;
  const [r] = await tx<ConnDbRow[]>`
    select c.id, c.brand_id, b.tenant_id, c.adapter, c.environment, c.shop_external_id, c.shop_label, c.status, c.status_code, c.watermark_at,
      c.backfill_cutoff_at, c.last_reconciled_at, c.last_hint_at, c.last_applied_at, c.money_confirmed_at, c.key_saved_at, c.hook_id, c.contract
    from pos_connections c join brands b on b.id = c.brand_id where c.id = ${connectionId}`;
  if (!r) return null;
  return {
    id: r.id, brandId: r.brand_id, tenantId: r.tenant_id, adapter: r.adapter, environment: r.environment, shopExternalId: r.shop_external_id,
    shopLabel: r.shop_label, status: r.status, statusCode: r.status_code, watermarkAt: r.watermark_at, backfillCutoffAt: r.backfill_cutoff_at,
    lastReconciledAt: r.last_reconciled_at, lastHintAt: r.last_hint_at, lastAppliedAt: r.last_applied_at, moneyConfirmedAt: r.money_confirmed_at,
    keySavedAt: r.key_saved_at, hookId: r.hook_id, contract: readContract(r.contract),
  };
}

/**
 * When the connection's key was saved, as exact UTC text (microseconds kept, independent of the session's time zone and date
 * style): the value a later write compares against, `key_saved_at is not distinct from ${stamp}::text::timestamptz`. A
 * JavaScript Date keeps only milliseconds, and the driver rounds a timestamptz parameter to a Date, so neither can match a
 * time the database wrote with now(); the `::text` cast keeps the parameter text until Postgres parses it. Null without a key.
 */
export async function keyStamp(tx: Db, connectionId: string): Promise<string | null> {
  if (!UUID.test(connectionId)) return null;
  const [k] = await tx<{ k: string | null }[]>`
    select to_char(key_saved_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as k from pos_connections where id = ${connectionId}`;
  return k?.k ?? null;
}

let testFetch: typeof fetch | null = null;
/** Tests inject the fetch a `pancake` connection's client uses (the client refuses to build without one in tests). */
export function setPosFetchForTests(f: typeof fetch | null): void {
  if (f && env().APP_ENV === "production") throw new Error("A test fetch cannot be injected in production");
  testFetch = f;
}

/**
 * The simulated shop for a job: each read runs in its own system transaction (the job holds none open while it reads), as a
 * live read would happen outside the job's writes.
 */
class SystemSimAdapter implements PosAdapter {
  constructor(private readonly connectionId: string, private readonly hooks: PosHooks) {}
  shopInfo(): Promise<PosShopInfo> {
    return withSystem((tx) => new SimPosAdapter(tx, this.connectionId, this.hooks).shopInfo());
  }
  listOrders(q: PosListQuery): Promise<PosListPage> {
    return withSystem((tx) => new SimPosAdapter(tx, this.connectionId, this.hooks).listOrders(q));
  }
  getOrder(orderId: string): Promise<RawOrder | null> {
    return withSystem((tx) => new SimPosAdapter(tx, this.connectionId, this.hooks).getOrder(orderId));
  }
}

/**
 * The adapter for a connection, for code running inside a POS job only. Every read is recorded in `pos_calls` (template and
 * status, committed on its own so a failed job keeps its record). The key is decrypted here, handed to the client and never
 * returned. A simulated shop is refused in production, and a Pancake connection made for another environment is refused.
 */
export async function posAdapterFor(connectionId: string): Promise<{ adapter: PosAdapter; conn: PosConnection; keyStamp: string | null }> {
  const found = await withSystem(async (tx) => {
    const conn = await loadConnection(tx, connectionId);
    if (!conn) return null;
    const [k] = await tx<{ key_ciphertext: string | null; key_version: number | null }[]>`select key_ciphertext, key_version from pos_connections where id = ${connectionId}`;
    return { conn, stamp: await keyStamp(tx, connectionId), sealed: k?.key_ciphertext && k.key_version !== null ? { c: k.key_ciphertext, v: k.key_version } : null };
  });
  if (!found) throw new NonRetryableError(NO_CONNECTION);
  const { conn, sealed, stamp } = found;
  if (conn.status === "disconnected" || !sealed) throw new NonRetryableError("This shop has no saved key. Connect it again with the form.");
  const appEnv = env().APP_ENV;
  if (conn.adapter === "sim" && appEnv === "production") throw new NonRetryableError("A simulated shop cannot be read in production.");
  if (conn.adapter === "pancake" && conn.environment !== appEnv) throw new NonRetryableError("This Pancake connection was made for another environment.");
  const hooks: PosHooks = {
    afterCall: async (endpoint, httpStatus) => {
      // a template only; the column refuses a '?' anyway, so a query string can never be stored
      const template = endpoint.split("?")[0].slice(0, 200);
      await withSystem((tx) => tx`insert into pos_calls (brand_id, connection_id, endpoint, http_status) values (${conn.brandId}, ${conn.id}, ${template}, ${httpStatus})`);
    },
  };
  if (conn.adapter === "sim") return { adapter: new SystemSimAdapter(conn.id, hooks), conn, keyStamp: stamp };
  const adapter = new PancakeAdapter({ shopId: conn.shopExternalId, apiKey: decryptSecret(sealed.c, sealed.v), hooks, fetchImpl: testFetch ?? undefined });
  return { adapter, conn, keyStamp: stamp };
}

const RATE_REASON = "Pancake rate limit";
const LOCK_REASON = "Pancake locked the key for a few minutes";
const LOCK_MS = 6 * 60_000;

/**
 * Runs a POS job's provider work and turns a PosApiError into queue semantics. A rate limit or a lock suspends the
 * connection's lane and defers the job (no attempt used); a refused key, IP or permission marks the connection
 * 'needs_attention' with our own code and fails the job without retry, its error our own words; anything else is rethrown
 * (the queue backs off, up to five attempts). The lane and status writes commit in their own transaction.
 *
 * `end` (the connect check passes it) says whether this run is the job's last attempt. With it, a job that gives up never
 * leaves the connection 'checking': a refusal to run at all (NonRetryableError, e.g. the adapter cannot be built here) or
 * any other failure on the last attempt moves it to 'needs_attention', code 'contract_violation' for an answer that is not
 * the provider's JSON and 'unreachable' otherwise, and the job fails with our own words. A code already set is kept.
 *
 * `end.keySavedAt` (a `keyStamp` read when the job started) gates every status write here: the refusal or give-up of a read
 * made with an old key never speaks for a key saved since. Every POS job passes it.
 */
export type SettleEnd = { finalAttempt: boolean; keySavedAt?: string | null };

/** Sets status and code on a connection that is not disconnected or paused, and (with a key stamp) whose key is still that one. */
async function settleStatus(connectionId: string, code: PosStatusCode, end: SettleEnd | undefined, onlyWithoutCode: boolean): Promise<void> {
  if (!UUID.test(connectionId)) return;
  const gated = end !== undefined && "keySavedAt" in end;
  const stamp = gated ? (end.keySavedAt ?? null) : null;
  await withSystem((tx) => tx`update pos_connections set status = 'needs_attention', status_code = ${code}
    where id = ${connectionId} and status not in ('disconnected', 'paused')
      and (${!onlyWithoutCode} or status_code is null)
      and (${!gated} or key_saved_at is not distinct from ${stamp}::text::timestamptz)`);
}

export async function posSettled<T>(connectionId: string, fn: () => Promise<T>, end?: SettleEnd): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof PosApiError)) return giveUp(connectionId, err, end);
    const lane = posLane(connectionId);
    if (err.kind === "rate" || err.kind === "locked") {
      const reason = err.kind === "rate" ? RATE_REASON : LOCK_REASON;
      const until = await withSystem(async (tx) => {
        const now = (await appNow(tx)).getTime();
        const at = err.kind === "rate" ? now + (err.retryAfterMs ?? 1_000) + Math.floor(Math.random() * 501) : now + LOCK_MS;
        await suspendLane(tx, lane, at, reason);
        return at;
      });
      throw new LaneDeferred(lane, until, reason);
    }
    const code: PosStatusCode | null = err.kind === "auth" ? "key_refused" : err.kind === "ip" ? "ip_not_allowed" : err.kind === "permission" ? "permission_missing" : null;
    if (code) {
      await settleStatus(connectionId, code, end, false);
      throw new NonRetryableError(POS_STATUS_TEXT[code]);
    }
    return giveUp(connectionId, err, end);
  }
}

/** The end of a job that will not run again: see `posSettled`. Without `end`, or before the last attempt, the error goes on to the queue. */
async function giveUp(connectionId: string, err: unknown, end: SettleEnd | undefined): Promise<never> {
  if (!end || !(end.finalAttempt || err instanceof NonRetryableError)) throw err;
  const code: PosStatusCode = err instanceof PosApiError && err.kind === "bad_json" ? "contract_violation" : "unreachable";
  await settleStatus(connectionId, code, end, true);
  throw err instanceof NonRetryableError ? err : new NonRetryableError(POS_STATUS_TEXT[code]);
}

/** The field names a provider object carries (names only, never values), bounded. */
function fieldNames(rows: RawOrder[]): string[] {
  const s = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) if (FIELD.test(k) && s.size < MAX_FIELDS) s.add(k);
  return [...s].sort();
}

/** How the shop writes its times: all without a zone, all with `Z`, or both. Values that do not parse are not counted. */
function timeFormOf(rows: RawOrder[]): PosContract["timeForm"] {
  let z = 0, plain = 0;
  for (const r of rows)
    for (const f of [PANCAKE_FIELDS_V1.placed, PANCAKE_FIELDS_V1.updated]) {
      const v = r[f];
      if (typeof v !== "string" || parsePosTime(v) === null) continue;
      if (v.endsWith("Z")) z++;
      else plain++;
    }
  if (z && plain) return "mixed";
  if (z) return "utc_z";
  if (plain) return "utc_no_zone";
  return undefined;
}

/**
 * The connect check (design 7.5 step 1): the shop's details, one list page (the 30 days before the backfill cutoff, newest
 * first) and one detail read of the first listed order. It proves the order id: unique in the page, and the detail path
 * returns the same order for it. Otherwise the connection stops at 'ids_not_as_documented' and nothing is imported; a shop
 * that answers with another shop's id stops at 'contract_violation'. An empty shop passes. It imports no order and applies
 * no snapshot. On success: the first diagnostic, or (one already ran) a reconcile keyed by the saved key.
 */
export async function runPosCheck(connectionId: string, now: Date): Promise<{ status: "active" | "needs_attention"; code: PosStatusCode | null } | { skipped: "off" | "not active" }> {
  const pre = await withSystem(async (tx) => {
    const conn = await loadConnection(tx, connectionId);
    if (!conn || !(await attributionOn(tx, conn.brandId))) return { skipped: "off" as const };
    if (conn.status === "disconnected" || conn.status === "paused") return { skipped: "not active" as const };
    return null;
  });
  if (pre) return pre;

  const { adapter, conn, keyStamp: stamp } = await posAdapterFor(connectionId);
  const info = await adapter.shopInfo();
  const patch: PosContract = {};
  let code: PosStatusCode | null = null;
  if (info.shopId !== conn.shopExternalId) code = "contract_violation";
  else {
    const cutoff = conn.backfillCutoffAt ?? now;
    const page = await adapter.listOrders({ basis: "inserted_at", from: new Date(cutoff.getTime() - 30 * DAY), to: cutoff, page: 1, pageSize: 30, newestFirst: true });
    patch.listFields = fieldNames(page.orders);
    const seen = [...page.orders];
    if (page.orders.length > 0) {
      const ids = page.orders.map((o) => idText(o[PANCAKE_FIELDS_V1.id]));
      let agree = false;
      if (ids.every((x) => x !== null) && new Set(ids).size === ids.length) {
        const first = ids[0]!;
        const detail = await adapter.getOrder(first);
        if (detail) {
          seen.push(detail);
          patch.detailFields = fieldNames([detail]);
          agree = idText(detail[PANCAKE_FIELDS_V1.id]) === first;
          if (agree) {
            const n = normalizeOrder(detail, { shopId: conn.shopExternalId, kindRules: conn.contract.kindRules ?? [], refundField: conn.contract.refundField ?? "refunds", prepaidVerified: conn.contract.prepaidVerified === true });
            if ("refused" in n && n.refused === "wrong_shop") code = "contract_violation";
            else if ("refused" in n) agree = false;
          }
        }
      }
      patch.listDetailAgree = agree;
      if (agree) patch.idField = "id";
      else code ??= "ids_not_as_documented";
    }
    const tf = timeFormOf(seen);
    if (tf) patch.timeForm = tf;
  }

  const status = code ? ("needs_attention" as const) : ("active" as const);
  const label = untrustedText(info.label, 80) || null;
  const currencyRaw = typeof info.currencyRaw === "string" && /^[A-Za-z0-9_]{1,16}$/.test(info.currencyRaw) ? info.currencyRaw : null;
  await withSystem(async (tx) => {
    // a key replaced or a shop disconnected while this check read: its result is not written
    const done = await tx`update pos_connections set shop_label = ${label}, shop_currency_raw = ${currencyRaw},
        contract = (contract - ${CHECK_KEYS}::text[]) || ${tx.json(patch as never)}, status = ${status}, status_code = ${code}
      where id = ${conn.id} and key_saved_at is not distinct from ${stamp}::text::timestamptz and status not in ('disconnected', 'paused')
      returning id`;
    if (!done.length || code) return;
    const ref: ConnRef = { id: conn.id, brandId: conn.brandId, tenantId: conn.tenantId };
    const [ran] = await tx`select 1 from pos_diagnostic_runs where connection_id = ${conn.id} limit 1`;
    if (!ran) await enqueuePosJob(tx, ref, "pos_diagnose", `pos_diagnose:${conn.id}:auto`);
    else await enqueueReconcile(tx, ref, now, "check", (conn.keySavedAt ?? now).toISOString());
  });
  return { status, code };
}
