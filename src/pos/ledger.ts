import { enqueue } from "@/jobs/queue";
import type { Db } from "@/lib/db";
import { NORMALIZER_VERSION, PANCAKE_FIELDS_V1 as F, normalizeOrder } from "@/pos/pancake/normalize";
import type { KindRule, NormalizeCtx, NormalizedOrder, RawOrder } from "@/pos/types";
import { classifyRoute, type RouteKey } from "@/pos/route";
import { stageOf, type Stage } from "@/pos/status";
import { retainedMinor } from "@/pos/money";
import { REMATCH_PRIORITY } from "@/pos/keys";

/**
 * The order ledger (design 7.4): one current row per (connection, order id), its status history and its signed money
 * movements. Every ingestion path (sample, backfill, reconcile, drain) ends in `applyOrderSnapshot`, which is safe to run
 * twice, in any order and from two jobs at once. The connection fixes tenant, brand, provider and shop, so order 42 in two
 * shops is two rows. No customer data is written: only the normalised fields below.
 */
export interface ConnectionCtx extends NormalizeCtx {
  id: string;
  brandId: string;
  tenantId: string;
}

const KINDS: ReadonlySet<KindRule["kind"]> = new Set(["return", "exchange", "replacement"]);

/** The connection as the ledger needs it. The contract jsonb is read defensively: anything malformed falls back to the default. */
export async function loadConnectionCtx(tx: Db, connectionId: string): Promise<ConnectionCtx | null> {
  const [r] = await tx<{ id: string; brand_id: string; tenant_id: string; shop_external_id: string; contract: unknown }[]>`
    select c.id, c.brand_id, b.tenant_id, c.shop_external_id, c.contract
    from pos_connections c join brands b on b.id = c.brand_id
    where c.id = ${connectionId}`;
  if (!r) return null;
  const contract = (typeof r.contract === "object" && r.contract !== null && !Array.isArray(r.contract) ? r.contract : {}) as Record<string, unknown>;
  const kindRules: KindRule[] = Array.isArray(contract.kindRules)
    ? contract.kindRules.filter(
        (k): k is KindRule =>
          typeof k === "object" && k !== null && typeof k.field === "string" && k.field !== "" && typeof k.equals === "string" && KINDS.has(k.kind),
      ).map((k) => ({ field: k.field, equals: k.equals, kind: k.kind }))
    : [];
  const refundField = typeof contract.refundField === "string" && /^[A-Za-z0-9_]{1,64}$/.test(contract.refundField) ? contract.refundField : "refunds";
  return { id: r.id, brandId: r.brand_id, tenantId: r.tenant_id, shopId: r.shop_external_id, kindRules, refundField, prepaidVerified: contract.prepaidVerified === true };
}

/** The fields a list row must carry for the ledger to be complete; a list row lacking any of them is marked dirty `partial`. */
export const LEDGER_FIELDS: string[] = [F.id, F.status, F.placed, F.updated, F.currency, F.price, F.discount, F.shipping, F.cod, F.courierFee, F.adId];

export type ApplyOutcome = "created" | "updated" | "unchanged" | "stale" | "ambiguous" | "refused";
export type DirtyReason = "hint" | "partial" | "ambiguous" | "unresolved" | "late_refund";

/** pos_orders as read back (bigint columns are bigint, times are Date). */
interface OrderRow {
  id: string;
  brand_id: string;
  connection_id: string;
  order_external_id: string;
  display_ref: string | null;
  system_ref: string | null;
  order_kind: NormalizedOrder["kind"] | "unknown";
  status_code: number | null;
  stage: Stage;
  brand_state: "ok" | "needs_brand";
  removed: boolean;
  placed_at: Date | null;
  source_updated_at: Date | null;
  currency: string | null;
  currency_raw: string | null;
  money_state: string;
  merchandise_minor: bigint | null;
  collected_minor: bigint | null;
  retained_minor: bigint | null;
  refunded_minor: bigint | null;
  payment_kind: NormalizedOrder["paymentKind"];
  raw_amounts: Record<string, string | null> | null;
  route_key: RouteKey;
  ev_ad_id: string | null;
  ev_utm_source: string | null;
  ev_utm_medium: string | null;
  ev_utm_campaign: string | null;
  ev_utm_term: string | null;
  ev_utm_content: string | null;
  ev_post_id: string | null;
  ev_page_id: string | null;
  ev_has_conversation: boolean;
  ev_has_fbclid: boolean;
  ev_link_host: string | null;
  ev_source_label: string | null;
  ev_tags: string[] | null;
  payload_sha256: string | null;
  applied_from: "list" | "detail" | null;
}

/** Postgres transactions have savepoints; the pool does not. An advisory transaction lock outside a transaction protects nothing. */
function inTransaction(tx: Db): boolean {
  return typeof (tx as unknown as { savepoint?: unknown }).savepoint === "function";
}

/** Serialises every write to one order of one connection until the transaction ends. */
async function lockOrder(tx: Db, connectionId: string, orderExternalId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${connectionId}::text || ':' || ${orderExternalId}::text, 0))`;
}

/** Whether a snapshot carries a field. An explicit null reads like an omitted field: it never erases a known value. */
const has = (raw: RawOrder, f: string) => raw[f] !== undefined && raw[f] !== null;

/** Order of two provider times; a missing or unreadable time is older than any time, so it can never claim to be newer. */
function compareTimes(a: Date | null, b: Date | null): number {
  const x = a?.getTime() ?? Number.NEGATIVE_INFINITY;
  const y = b?.getTime() ?? Number.NEGATIVE_INFINITY;
  return x === y ? 0 : x < y ? -1 : 1;
}

/** The evidence written to pos_order_evidence, under exactly these field names. */
const EVIDENCE_FIELDS = [
  ["ad_id", "adId"],
  ["p_utm_content", "utmContent"],
  ["p_utm_campaign", "utmCampaign"],
  ["p_utm_term", "utmTerm"],
  ["post_id", "postId"],
] as const;

type Evidence = NormalizedOrder["evidence"];

/** The stored evidence with the snapshot's filling only what the row has none of: the first value is kept, flags stay true once seen. */
function mergedEvidence(cur: OrderRow | undefined, e: Evidence): Evidence {
  if (!cur) return e;
  return {
    adId: cur.ev_ad_id ?? e.adId,
    utmSource: cur.ev_utm_source ?? e.utmSource,
    utmMedium: cur.ev_utm_medium ?? e.utmMedium,
    utmCampaign: cur.ev_utm_campaign ?? e.utmCampaign,
    utmTerm: cur.ev_utm_term ?? e.utmTerm,
    utmContent: cur.ev_utm_content ?? e.utmContent,
    postId: cur.ev_post_id ?? e.postId,
    pageId: cur.ev_page_id ?? e.pageId,
    hasConversation: cur.ev_has_conversation || e.hasConversation,
    hasFbclid: cur.ev_has_fbclid || e.hasFbclid,
    linkHost: cur.ev_link_host ?? e.linkHost,
    sourceLabel: cur.ev_source_label ?? e.sourceLabel,
    tags: cur.ev_tags && cur.ev_tags.length > 0 ? cur.ev_tags : e.tags,
  };
}

/** Which brand the order belongs to: the connection's, unless the shop sells for several brands and a rule says otherwise. */
async function brandOf(tx: Db, conn: ConnectionCtx, ev: Evidence, snapshotTags: string[]): Promise<{ brandId: string; brandState: "ok" | "needs_brand"; ruleTags: Set<string> }> {
  const rules = await tx<{ match_field: string; match_value: string; target_brand_id: string; same_tenant: boolean }[]>`
    select r.match_field, r.match_value, r.target_brand_id, (b.tenant_id = ${conn.tenantId}::uuid) as same_tenant
    from pos_brand_rules r join brands b on b.id = r.target_brand_id
    where r.connection_id = ${conn.id} order by r.created_at, r.id`;
  // M14: the tags a rule of this shop names; free-text tags are kept only when they are one of these
  const ruleTags = new Set(rules.filter((r) => r.match_field === "tag").map((r) => r.match_value));
  if (rules.length === 0) return { brandId: conn.brandId, brandState: "ok", ruleTags };
  const tags = new Set([...ev.tags, ...snapshotTags]);
  // a rule whose target brand is in another tenant is never followed: nothing is written across tenants
  const hit = rules.find((r) => r.same_tenant && ((r.match_field === "page_id" && ev.pageId === r.match_value) || (r.match_field === "tag" && tags.has(r.match_value))));
  return hit ? { brandId: hit.target_brand_id, brandState: "ok", ruleTags } : { brandId: conn.brandId, brandState: "needs_brand", ruleTags };
}

/**
 * Every table hanging off an order carries its brand; when the order moves brand, they move with it, and so does its
 * refresh request. A crosswalk row that would clash with one the new brand already holds (unique brand, source, external
 * id) stays where it is: the apply never aborts on it, and `xrefBrandClashes` counts it for the diagnostic.
 */
async function moveChildrenToBrand(tx: Db, connectionId: string, orderExternalId: string, orderId: string, brandId: string): Promise<void> {
  await tx`update pos_order_status_events set brand_id = ${brandId} where order_id = ${orderId} and brand_id <> ${brandId}`;
  await tx`update pos_order_adjustments set brand_id = ${brandId} where order_id = ${orderId} and brand_id <> ${brandId}`;
  await tx`update pos_order_links set brand_id = ${brandId} where order_id = ${orderId} and brand_id <> ${brandId}`;
  await tx`update pos_order_evidence set brand_id = ${brandId} where order_id = ${orderId} and brand_id <> ${brandId}`;
  await tx`update pos_order_matches set brand_id = ${brandId} where order_id = ${orderId} and brand_id <> ${brandId}`;
  await tx`update pos_order_xref x set brand_id = ${brandId} where x.order_id = ${orderId} and x.brand_id <> ${brandId}
    and not exists (select 1 from pos_order_xref y where y.brand_id = ${brandId} and y.source = x.source and y.external_id = x.external_id)`;
  await tx`update pos_order_refresh set brand_id = ${brandId} where connection_id = ${connectionId} and order_external_id = ${orderExternalId} and brand_id <> ${brandId}`;
}

/** Crosswalk rows left on another brand than their order's because the order's brand already held the same reference. */
export async function xrefBrandClashes(tx: Db, connectionId: string): Promise<number> {
  const [r] = await tx<{ n: number }[]>`select count(*)::int as n from pos_order_xref x join pos_orders o on o.id = x.order_id
    where o.connection_id = ${connectionId} and x.brand_id <> o.brand_id`;
  return r.n;
}

/** Appends every non-empty evidence value the snapshot carries; returns how many were new. */
async function appendEvidence(tx: Db, orderId: string, brandId: string, e: Evidence, from: "list" | "detail", now: Date): Promise<number> {
  let added = 0;
  for (const [field, key] of EVIDENCE_FIELDS) {
    const value = e[key];
    if (value === null || value === "") continue;
    const rows = await tx`insert into pos_order_evidence (order_id, brand_id, field, value, source, seen_at)
      values (${orderId}, ${brandId}, ${field}, ${value}, ${from}, ${now})
      on conflict (order_id, field, value) do nothing returning id`;
    added += rows.length;
  }
  return added;
}

/** Writes the evidence columns, the route and the brand derived from them; the order's own rows follow a brand move. */
async function writeEvidenceColumns(tx: Db, cur: OrderRow, ev: Evidence, route: RouteKey, brand: { brandId: string; brandState: string; ruleTags: Set<string> }): Promise<void> {
  // M14: order tags are free text a seller types (they can hold a customer's details): only a tag a brand rule names is stored
  const tags = ev.tags.filter((t) => brand.ruleTags.has(t));
  await tx`update pos_orders set
      ev_ad_id = ${ev.adId}, ev_utm_source = ${ev.utmSource}, ev_utm_medium = ${ev.utmMedium}, ev_utm_campaign = ${ev.utmCampaign},
      ev_utm_term = ${ev.utmTerm}, ev_utm_content = ${ev.utmContent}, ev_post_id = ${ev.postId}, ev_page_id = ${ev.pageId},
      ev_has_conversation = ${ev.hasConversation}, ev_has_fbclid = ${ev.hasFbclid}, ev_link_host = ${ev.linkHost},
      ev_source_label = ${ev.sourceLabel}, ev_tags = ${tags.length > 0 ? tags : null}::text[],
      route_key = ${route}, brand_id = ${brand.brandId}, brand_state = ${brand.brandState}
    where id = ${cur.id}`;
  if (brand.brandId !== cur.brand_id) await moveChildrenToBrand(tx, cur.connection_id, cur.order_external_id, cur.id, brand.brandId);
}

/** What a re-match depends on: stage, money and evidence. A change here queues `attr_rematch`. */
const PROJECTION = [
  "order_kind", "stage", "brand_id", "brand_state", "route_key", "currency", "money_state", "merchandise_minor", "collected_minor", "retained_minor",
  "refunded_minor", "payment_kind", "ev_ad_id", "ev_utm_source", "ev_utm_medium", "ev_utm_campaign", "ev_utm_term", "ev_utm_content", "ev_post_id",
  "ev_page_id", "ev_has_conversation", "ev_has_fbclid", "ev_link_host", "ev_source_label",
] as const;
function projection(r: OrderRow | undefined): string {
  if (!r) return "";
  return JSON.stringify(PROJECTION.map((k) => {
    const v = (r as unknown as Record<string, unknown>)[k];
    return typeof v === "bigint" ? `${v}n` : v;
  }));
}

async function readRow(tx: Db, connectionId: string, orderExternalId: string, forUpdate = false): Promise<OrderRow | undefined> {
  const [r] = forUpdate
    ? await tx<OrderRow[]>`select * from pos_orders where connection_id = ${connectionId} and order_external_id = ${orderExternalId} for update`
    : await tx<OrderRow[]>`select * from pos_orders where connection_id = ${connectionId} and order_external_id = ${orderExternalId}`;
  return r;
}

/** Bounded: a currency code is short. Anything longer is kept as a type label, which normalises as an unknown currency. */
const currencyCode = (v: string | null) => (v === null ? null : v.length <= 16 ? v : "[text]");

/**
 * The money of a snapshot with every amount field it does not carry taken from the stored row (step 4: "a field the
 * snapshot does not carry is left as it was"). The stored provider numerals are put back and the whole order normalised
 * again, so only normalize.ts ever turns a provider amount into minor units, and payment kind comes from the same code.
 */
function moneyOf(raw: RawOrder, n: NormalizedOrder, cur: OrderRow | undefined, conn: ConnectionCtx): NormalizedOrder {
  if (!cur?.raw_amounts) return n;
  const fill: Record<string, unknown> = {};
  for (const f of [...Object.keys(n.rawAmounts), F.currency]) {
    const stored = cur.raw_amounts[f];
    if (!has(raw, f) && typeof stored === "string") fill[f] = stored;
  }
  if (Object.keys(fill).length === 0) return n;
  const again = normalizeOrder({ ...raw, ...fill } as RawOrder, conn);
  return "refused" in again ? n : again;
}

type EventIn = { code: number; stage: Stage; at: Date; basis: "provider" | "observed"; key: string };

/** Status events by key: `st:<code>:<provider time>` from the history, else `obs:<code>:<source_updated_at>` dated `now`. */
function statusEvents(raw: RawOrder, n: NormalizedOrder, statusCode: number | null, knownCodes: Set<number>, now: Date): EventIn[] {
  const out: EventIn[] = [];
  const upd = n.sourceUpdatedAt ? n.sourceUpdatedAt.toISOString() : "none";
  const historyCarried = has(raw, F.history);
  if (historyCarried)
    for (const h of n.statusHistory)
      out.push(h.at
        ? { code: h.code, stage: stageOf(h.code), at: h.at, basis: "provider", key: `st:${h.code}:${h.at.toISOString()}` }
        : { code: h.code, stage: stageOf(h.code), at: now, basis: "observed", key: `obs:${h.code}:${upd}` });
  if (has(raw, F.status) && statusCode !== null && !knownCodes.has(statusCode) && !out.some((e) => e.code === statusCode))
    out.push({ code: statusCode, stage: stageOf(statusCode), at: now, basis: "observed", key: `obs:${statusCode}:${upd}` });
  return out;
}

const STAGE_TIME_COLUMNS = { confirmed: "confirmed_at", shipped: "shipped_at", delivered: "delivered_at", collected: "collected_at", canceled: "canceled_at", returned: "returned_at" } as const;

/** The first time each stage was reached, from the order's events: a provider time beats an observed one; the earliest wins. */
async function stageTimes(tx: Db, orderId: string): Promise<Record<string, { at: Date; basis: "provider" | "observed"; code: number }>> {
  const rows = await tx<{ stage: string; basis: "provider" | "observed"; at: Date; status_code: number }[]>`
    select distinct on (stage) stage, basis, occurred_at as at, status_code from pos_order_status_events
    where order_id = ${orderId} and occurred_at is not null
    order by stage, (basis = 'provider') desc, occurred_at, status_code`;
  const times: Record<string, { at: Date; basis: "provider" | "observed"; code: number }> = {};
  for (const r of rows) times[r.stage] = { at: r.at, basis: r.basis, code: r.status_code };
  return times;
}

/**
 * Writes retained value and the total refunded (positive, every `rf:` row; null when none). Retained value is collected
 * merchandise plus the signed refund and return adjustments, floored at zero, except that it is null ("collected, amount
 * pending": pending reconciliation, never a guess and never zero) when
 * - a live return points to this order but its value cannot be put on it: the return points to more than one order, its
 *   money cannot be read, or it is in another currency; or
 * - the order is in stage `partial_return` and no live return order points to it (how much came back is not known).
 */
async function refreshRetained(tx: Db, orderId: string): Promise<void> {
  const [o] = await tx<{ collected_minor: bigint | null; stage: Stage; currency: string | null; connection_id: string; order_external_id: string }[]>`
    select collected_minor, stage, currency, connection_id, order_external_id from pos_orders where id = ${orderId}`;
  const adj = await tx<{ kind: string; amount_minor: bigint; event_key: string }[]>`select kind, amount_minor, event_key from pos_order_adjustments where order_id = ${orderId}`;
  const refunds = adj.filter((a) => a.event_key.startsWith("rf:"));
  const refunded = refunds.length === 0 ? null : refunds.reduce((s, a) => s - a.amount_minor, 0n);
  // returns are found by the original's order id within the same connection: an order id is unique only in its own shop
  const returns = await tx<{ order_kind: string; stage: Stage; money_state: string; merchandise_minor: bigint | null; currency: string | null; links: number }[]>`
    select r.order_kind, r.stage, r.money_state, r.merchandise_minor, r.currency,
      (select count(*)::int from pos_order_links l2 where l2.order_id = r.id and l2.kind = 'return_of') as links
    from pos_order_links l join pos_orders r on r.id = l.order_id
    where l.kind = 'return_of' and l.related_external_id = ${o.order_external_id} and r.connection_id = ${o.connection_id} and r.id <> ${orderId}`;
  const live = returns.filter((r) => r.order_kind === "return" && r.stage !== "canceled" && r.stage !== "removed");
  const unreadable = live.some((r) => r.links !== 1 || r.money_state !== "ok" || r.merchandise_minor === null || r.currency === null || r.currency !== o.currency);
  const partialUnexplained = o.stage === "partial_return" && live.length === 0;
  const retained = unreadable || partialUnexplained ? null : retainedMinor(o.collected_minor, adj.map((a) => ({ kind: a.kind, amountMinor: a.amount_minor })));
  await tx`update pos_orders set retained_minor = ${retained}, refunded_minor = ${refunded} where id = ${orderId}`;
}

/**
 * Keeps a return order's links and the return_value adjustment it puts on the order it points to: minus the return's
 * merchandise, key `ret:<return order id>`. The links follow the latest read that carries the related field (a link it no
 * longer names is removed); a read without the field keeps them. A value is put on an original only for a live return
 * that points to exactly one order, whose money is readable and in the original's currency; otherwise no value is
 * guessed and the original reads as pending reconciliation (`refreshRetained`). A canceled return gives the value back.
 * With `only`, just that original is settled and no link is changed. Returns the originals whose retained value moved.
 */
async function syncReturnValue(
  tx: Db,
  conn: ConnectionCtx,
  ret: OrderRow,
  current: string[],
  stored: string[],
  now: Date,
  only?: string,
): Promise<string[]> {
  const moved: string[] = [];
  current = [...new Set(current)];
  const isReturn = ret.order_kind === "return" && ret.stage !== "canceled" && ret.stage !== "removed" && current.length === 1;
  if (only === undefined) {
    const gone = stored.filter((x) => !current.includes(x));
    if (gone.length) await tx`delete from pos_order_links where order_id = ${ret.id} and kind = 'return_of' and related_external_id = any(${gone}::text[])`;
    for (const ext of current)
      await tx`insert into pos_order_links (order_id, brand_id, related_external_id, kind)
        values (${ret.id}, ${ret.brand_id}, ${ext}, 'return_of') on conflict (order_id, kind, related_external_id) do nothing`;
  }
  for (const ext of [...new Set([...current, ...stored])].sort()) {
    if (only !== undefined && ext !== only) continue;
    if (ext === ret.order_external_id) continue;
    // the original is locked like any order being applied; it never waits on a return's lock, so this cannot deadlock
    await lockOrder(tx, conn.id, ext);
    const orig = await readRow(tx, conn.id, ext, true);
    if (!orig) continue; // the link waits with related_order_id null until the original arrives
    if (current.includes(ext))
      await tx`update pos_order_links set related_order_id = ${orig.id} where order_id = ${ret.id} and kind = 'return_of' and related_external_id = ${ext}`;
    const key = `ret:${ret.order_external_id}`;
    const before = await tx<{ amount_minor: bigint }[]>`select amount_minor from pos_order_adjustments where order_id = ${orig.id} and event_key = ${key}`;
    let changed = false;
    const readable = ret.money_state === "ok" && ret.merchandise_minor !== null && ret.merchandise_minor > 0n && ret.currency !== null && ret.currency === orig.currency;
    if (isReturn && current.includes(ext) && readable) {
      const amount = -ret.merchandise_minor!;
      if (!before.length || before[0].amount_minor !== amount) {
        await tx`insert into pos_order_adjustments (order_id, brand_id, kind, amount_minor, currency, occurred_at, basis, event_key)
          values (${orig.id}, ${orig.brand_id}, 'return_value', ${amount}, ${ret.currency}, ${ret.placed_at ?? now}, ${ret.placed_at ? "provider" : "observed"}, ${key})
          on conflict (order_id, event_key) do update set amount_minor = excluded.amount_minor, currency = excluded.currency`;
        changed = true;
      }
    } else if (before.length) {
      // stopped (canceled, deleted, no longer a return, no longer linked) or no longer readable: no value stays on the original
      await tx`delete from pos_order_adjustments where order_id = ${orig.id} and event_key = ${key}`;
      changed = true;
    }
    await refreshRetained(tx, orig.id);
    const [after] = await tx<{ retained_minor: bigint | null }[]>`select retained_minor from pos_orders where id = ${orig.id}`;
    if (changed || after.retained_minor !== orig.retained_minor) moved.push(orig.id);
  }
  return moved;
}

/**
 * Applies one provider snapshot of one order (design 7.4), in the caller's transaction:
 * 1. normalise (a snapshot of another shop, or without an id, is refused and writes nothing);
 * 2. a stored row with a newer `source_updated_at` keeps its state, and only gains evidence it has none of (`stale`);
 * 3. equal times with a different content hash: dirty `ambiguous`, nothing else (a detail read decides; a detail read of
 *    the same time completes a list row, and a list row never overrides a detail read of the same time);
 * 4. otherwise the row is written; a field the snapshot does not carry is left as it was; evidence is write-once;
 * 5. status events and adjustments are added by key; 6. a thin list row is marked dirty `partial`;
 * 7. a change of stage, money or evidence queues `attr_rematch` for the order (database only).
 * Every observed time is the `now` argument, never the database clock.
 */
export async function applyOrderSnapshot(
  tx: Db,
  conn: ConnectionCtx,
  raw: RawOrder,
  from: "list" | "detail",
  now: Date,
): Promise<{ orderId: string | null; outcome: ApplyOutcome; dirty: boolean; rematch: boolean }> {
  if (!inTransaction(tx)) throw new Error("applyOrderSnapshot needs a transaction");
  const n = normalizeOrder(raw, conn);
  if ("refused" in n) return { orderId: null, outcome: "refused", dirty: false, rematch: false };
  await lockOrder(tx, conn.id, n.externalId);
  const cur = await readRow(tx, conn.id, n.externalId, true);
  const sha16 = n.payloadSha256.slice(0, 16);

  if (cur) {
    const cmp = compareTimes(n.sourceUpdatedAt, cur.source_updated_at);
    const equalListAfterDetail = cmp === 0 && from === "list" && cur.applied_from === "detail";
    // I1 follow-up: a 404 removed the order but a read of the SAME time now succeeds and does not itself say removed. The
    // early returns below would keep it removed until POS edits it, so it is restored here (removal only: nothing else of the
    // stored row is taken from this read, which keeps the ordering gate; a genuinely older read, cmp < 0, never restores)
    const restore = cmp === 0 && cur.removed && !(has(raw, F.removed) && n.removed) && (has(raw, F.status) ? n.statusCode : cur.status_code) !== REMOVED_STATUS;
    if (restore && n.payloadSha256 === cur.payload_sha256) {
      await restoreRemoved(tx, conn, cur, has(raw, F.status) ? n.statusCode : cur.status_code, now, sha16);
      return { orderId: cur.id, outcome: "updated", dirty: false, rematch: true };
    }
    // a list row of the same time with another body never overrides a detail read, a removal included: the drain's detail
    // read decides (it restores the order when the shop answers for it without the flag)
    if (restore && equalListAfterDetail) {
      await markDirty(tx, { id: conn.id, brandId: cur.brand_id }, n.externalId, "ambiguous", now);
      return { orderId: cur.id, outcome: "ambiguous", dirty: true, rematch: false };
    }
    if (cmp === 0 && n.payloadSha256 === cur.payload_sha256) return { orderId: cur.id, outcome: "unchanged", dirty: false, rematch: false };
    if (cmp < 0 || equalListAfterDetail) {
      // no state changes; evidence the row has none of is still merged
      const ev = mergedEvidence(cur, n.evidence);
      const brand = await brandOf(tx, conn, ev, []);
      const before = projection(cur);
      const added = await appendEvidence(tx, cur.id, brand.brandId, n.evidence, from, now);
      await writeEvidenceColumns(tx, cur, ev, classifyRoute(ev), brand);
      const after = projection(await readRow(tx, conn.id, n.externalId));
      const rematch = added > 0 || after !== before;
      if (rematch) await enqueueRematch(tx, { orderId: cur.id, brandId: brand.brandId, tenantId: conn.tenantId }, sha16);
      return { orderId: cur.id, outcome: equalListAfterDetail ? "unchanged" : "stale", dirty: false, rematch };
    }
    // a detail read of the same time decides when the stored row is a list row, or when a read was asked for (an
    // ambiguous pair, a hint): that is the drain's own re-read, so an ambiguity settles instead of staying dirty forever
    const asked = from === "detail" && cur.applied_from === "detail"
      && (await tx`select 1 from pos_order_refresh where connection_id = ${conn.id} and order_external_id = ${n.externalId} and applied_seq < requested_seq`).length > 0;
    if (cmp === 0 && !(from === "detail" && cur.applied_from === "list") && !asked) {
      await markDirty(tx, { id: conn.id, brandId: cur.brand_id }, n.externalId, "ambiguous", now);
      return { orderId: cur.id, outcome: "ambiguous", dirty: true, rematch: false };
    }
  }

  const carried = (f: string) => has(raw, f);
  const m = moneyOf(raw, n, cur, conn);
  const statusCode = !cur || carried(F.status) ? n.statusCode : cur.status_code;
  // I1: a successful read proves the order exists, so a snapshot without the flag is not removed (an earlier 404 is undone);
  // status 7 still maps to the removed stage
  const removed = carried(F.removed) ? n.removed : false;
  const stage: Stage = removed ? "removed" : stageOf(statusCode);
  const kind = !cur || n.kind !== "sale" || carried(F.related) ? n.kind : cur.order_kind;
  const ev = mergedEvidence(cur, n.evidence);
  const route = classifyRoute(ev);
  const brand = await brandOf(tx, conn, ev, n.evidence.tags);
  const rawAmounts = { ...m.rawAmounts, [F.currency]: currencyCode(m.currencyRaw) };
  const a = m.amounts;
  const keep = <T>(field: string, fresh: T, stored: T | undefined): T => (!cur || carried(field) ? fresh : (stored as T));

  let orderId: string;
  if (!cur) {
    const [ins] = await tx<{ id: string }[]>`
      insert into pos_orders (brand_id, connection_id, order_external_id, first_seen_at)
      values (${brand.brandId}, ${conn.id}, ${n.externalId}, ${now}) returning id`;
    orderId = ins.id;
  } else orderId = cur.id;
  const base: OrderRow = cur ?? ({ id: orderId, brand_id: brand.brandId, connection_id: conn.id, order_external_id: n.externalId } as OrderRow);

  await tx`update pos_orders set
      display_ref = ${keep(F.display, n.displayRef, cur?.display_ref)}, system_ref = ${keep(F.system, n.systemRef, cur?.system_ref)},
      order_kind = ${kind}, status_code = ${statusCode}, stage = ${stage}, removed = ${removed},
      placed_at = ${keep(F.placed, n.placedAt, cur?.placed_at)}, source_updated_at = ${n.sourceUpdatedAt}, time_state = ${n.timeState},
      currency = ${m.currency}, currency_raw = ${currencyCode(m.currencyRaw)}, money_state = ${m.moneyState},
      merchandise_minor = ${a.merchandise}, discount_minor = ${a.discount}, shipping_charged_minor = ${a.shippingCharged}, total_minor = ${a.total},
      cod_due_minor = ${a.codDue}, prepaid_minor = ${a.prepaid}, courier_fee_minor = ${a.courierFee}, payment_kind = ${m.paymentKind},
      raw_amounts = ${tx.json(rawAmounts as never)}, normalizer_version = ${NORMALIZER_VERSION},
      payload_sha256 = ${n.payloadSha256}, fields_seen = ${n.fieldsSeen}::text[], applied_at = ${now}, applied_from = ${from}
    where id = ${orderId}`;
  await writeEvidenceColumns(tx, base, ev, route, brand);
  const evidenceAdded = await appendEvidence(tx, orderId, brand.brandId, n.evidence, from, now);

  // status events; an observed event gives way to the provider's own time for the same code
  const known = new Set((await tx<{ status_code: number }[]>`select status_code from pos_order_status_events where order_id = ${orderId} and status_code is not null`).map((r) => r.status_code));
  for (const e of statusEvents(raw, n, statusCode, known, now)) {
    await tx`insert into pos_order_status_events (order_id, brand_id, status_code, stage, occurred_at, basis, event_key)
      values (${orderId}, ${brand.brandId}, ${e.code}, ${e.stage}, ${e.at}, ${e.basis}, ${e.key}) on conflict (order_id, event_key) do nothing`;
  }
  await tx`delete from pos_order_status_events o where o.order_id = ${orderId} and o.basis = 'observed'
    and exists (select 1 from pos_order_status_events p where p.order_id = ${orderId} and p.basis = 'provider' and p.status_code = o.status_code)`;
  const times = await stageTimes(tx, orderId);

  // collected: COD (or a deposit) once 16 is reached; prepaid once delivered or collected; never for a return, exchange or
  // replacement. 16 with an unknown payment kind or unreadable money is "collected, amount pending": no amount, never zero.
  // What stays once seen is the evidence that the order reached collection (its status event and stage time), never the
  // money: the collected amount and the `collection` adjustment are always exactly what one clean read of this snapshot
  // gives. Unknown again: the adjustment is removed; known again: it is written again, one row, under the same key.
  const deliveredOrCollected = [times.delivered, times.collected].filter((t) => t !== undefined).sort((x, y) => x.at.getTime() - y.at.getTime())[0];
  const collectEvent = kind !== "sale" ? undefined
    : m.paymentKind === "cod" || m.paymentKind === "mixed" ? times.collected
    : m.paymentKind === "prepaid" ? deliveredOrCollected
    : undefined;
  const pending = kind === "sale" && !collectEvent && times.collected !== undefined && m.paymentKind === "unknown";
  const collectedMinor = collectEvent && m.moneyState === "ok" ? a.merchandise : null;
  if (collectEvent && collectedMinor !== null && collectedMinor !== 0n && m.currency !== null) {
    const key = `col:${collectEvent.code}:${collectEvent.basis === "provider" ? collectEvent.at.toISOString() : "obs"}`;
    await tx`delete from pos_order_adjustments where order_id = ${orderId} and kind = 'collection' and event_key <> ${key}`;
    await tx`insert into pos_order_adjustments (order_id, brand_id, kind, amount_minor, currency, occurred_at, basis, event_key)
      values (${orderId}, ${brand.brandId}, 'collection', ${collectedMinor}, ${m.currency}, ${collectEvent.at}, ${collectEvent.basis}, ${key})
      on conflict (order_id, event_key) do update set kind = 'collection', amount_minor = excluded.amount_minor, currency = excluded.currency,
        occurred_at = excluded.occurred_at, basis = excluded.basis`;
  } else await tx`delete from pos_order_adjustments where order_id = ${orderId} and kind = 'collection'`;

  // refunds, each once by its provider id: `refund` when it takes what is kept to zero, else `partial_refund`. A refund
  // lowers retained value by at most what is still kept (collected merchandise less earlier refunds and returns); the rest
  // of it (the shipping refunded with it) is its own `shipping_deduction` row, key `rf:<id>:excess`, never in retained value.
  if (carried(conn.refundField) && m.moneyState === "ok" && m.currency !== null && m.refunds.length > 0) {
    const adj = await tx<{ kind: string; amount_minor: bigint; event_key: string }[]>`select kind, amount_minor, event_key from pos_order_adjustments where order_id = ${orderId}`;
    const keys = new Set(adj.map((x) => x.event_key));
    const baseValue = collectedMinor ?? a.merchandise;
    let running = baseValue === null ? null : retainedMinor(baseValue, adj.map((x) => ({ kind: x.kind, amountMinor: x.amount_minor })));
    for (const r of m.refunds) {
      const key = `rf:${r.id}`;
      if (keys.has(key) || keys.has(`${key}:excess`)) continue;
      const part = running === null || r.amount <= running ? r.amount : running;
      const excess = r.amount - part;
      const after = running === null ? null : running - part;
      const refundKind = after === null || after <= 0n ? "refund" : "partial_refund";
      const at = r.at ?? now;
      const basis = r.at ? "provider" : "observed";
      // no zero-amount row: a refund that finds nothing left to lower is all excess
      if (part > 0n)
        await tx`insert into pos_order_adjustments (order_id, brand_id, kind, amount_minor, currency, occurred_at, basis, event_key)
          values (${orderId}, ${brand.brandId}, ${refundKind}, ${-part}, ${m.currency}, ${at}, ${basis}, ${key})
          on conflict (order_id, event_key) do nothing`;
      // rows keyed `rf:<id>:excess` are refund cash paid beyond what was still kept (typically the shipping refunded with
      // the order); they are not a courier or shipping cost, and never in retained value
      if (excess > 0n)
        await tx`insert into pos_order_adjustments (order_id, brand_id, kind, amount_minor, currency, occurred_at, basis, event_key)
          values (${orderId}, ${brand.brandId}, 'shipping_deduction', ${-excess}, ${m.currency}, ${at}, ${basis}, ${`${key}:excess`})
          on conflict (order_id, event_key) do nothing`;
      keys.add(key);
      running = after;
    }
  }

  // the courier's fee is a cost: its own adjustment, never part of what is kept
  // (dated when first seen; a newer read with another fee corrects the amount, so the newest snapshot's fee stands)
  if (a.courierFee !== null && m.currency !== null) {
    const [fee] = await tx<{ id: string; amount_minor: bigint }[]>`select id, amount_minor from pos_order_adjustments where order_id = ${orderId} and event_key = 'fee:partner'`;
    if (fee && a.courierFee === 0n) await tx`delete from pos_order_adjustments where id = ${fee.id}`;
    else if (fee && fee.amount_minor !== -a.courierFee)
      await tx`update pos_order_adjustments set amount_minor = ${-a.courierFee}, currency = ${m.currency} where id = ${fee.id}`;
    else if (!fee && a.courierFee > 0n)
      await tx`insert into pos_order_adjustments (order_id, brand_id, kind, amount_minor, currency, occurred_at, basis, event_key)
        values (${orderId}, ${brand.brandId}, 'courier_fee', ${-a.courierFee}, ${m.currency}, ${now}, 'observed', 'fee:partner')
        on conflict (order_id, event_key) do nothing`;
  }

  const stageCol = (s: keyof typeof STAGE_TIME_COLUMNS) => times[s] ?? null;
  await tx`update pos_orders set
      collected_minor = ${collectedMinor}, collection_basis = ${collectEvent || pending ? "status" : "none"},
      confirmed_at = ${stageCol("confirmed")?.at ?? null}, confirmed_at_basis = ${stageCol("confirmed")?.basis ?? null},
      shipped_at = ${stageCol("shipped")?.at ?? null}, shipped_at_basis = ${stageCol("shipped")?.basis ?? null},
      delivered_at = ${stageCol("delivered")?.at ?? null}, delivered_at_basis = ${stageCol("delivered")?.basis ?? null},
      collected_at = ${stageCol("collected")?.at ?? null}, collected_at_basis = ${stageCol("collected")?.basis ?? null},
      canceled_at = ${stageCol("canceled")?.at ?? null}, canceled_at_basis = ${stageCol("canceled")?.basis ?? null},
      returned_at = ${stageCol("returned")?.at ?? null}, returned_at_basis = ${stageCol("returned")?.basis ?? null}
    where id = ${orderId}`;

  // this order as a return: its value on the order it points to (the stored links stand in when the snapshot carries none)
  const stored = (await tx<{ related_external_id: string }[]>`
    select related_external_id from pos_order_links where order_id = ${orderId} and kind = 'return_of'`).map((l) => l.related_external_id);
  const current = carried(F.related) ? [...new Set(n.relatedExternalIds)] : stored;
  const self = (await readRow(tx, conn.id, n.externalId))!;
  const originalsMoved = current.length + stored.length > 0 ? await syncReturnValue(tx, conn, self, current, stored, now) : [];
  // this order as an original: returns that arrived before it. Only this order's own link is settled here, under the lock
  // already held, so two originals of one return never wait on each other. The lookup is scoped by connection: a return
  // in another shop that names the same order number is not this order's return.
  const waiting = await tx<{ order_external_id: string }[]>`
    select distinct r.order_external_id from pos_order_links l join pos_orders r on r.id = l.order_id
    where r.connection_id = ${conn.id} and l.related_external_id = ${n.externalId} and l.kind = 'return_of' and l.order_id <> ${orderId}
    order by r.order_external_id`;
  for (const w of waiting) {
    const r = await readRow(tx, conn.id, w.order_external_id);
    if (!r) continue;
    const rel = (await tx<{ related_external_id: string }[]>`select related_external_id from pos_order_links where order_id = ${r.id} and kind = 'return_of'`).map((x) => x.related_external_id);
    await syncReturnValue(tx, conn, r, rel, rel, now, n.externalId);
  }
  await refreshRetained(tx, orderId);

  const after = await readRow(tx, conn.id, n.externalId);
  const rematch = !cur || evidenceAdded > 0 || projection(after) !== projection(cur);
  if (rematch) await enqueueRematch(tx, { orderId, brandId: brand.brandId, tenantId: conn.tenantId }, sha16);
  for (const o of originalsMoved) {
    const [orig] = await tx<{ brand_id: string }[]>`select brand_id from pos_orders where id = ${o}`;
    await enqueueRematch(tx, { orderId: o, brandId: orig.brand_id, tenantId: conn.tenantId }, sha16);
  }

  let dirty = false;
  if (from === "list" && LEDGER_FIELDS.some((f) => !carried(f))) {
    await markDirty(tx, { id: conn.id, brandId: brand.brandId }, n.externalId, "partial", now);
    dirty = true;
  }
  return { orderId, outcome: cur ? "updated" : "created", dirty, rematch };
}

/**
 * The shop says an order does not exist (its detail read answered 404): the order is removed exactly as a clean read of
 * "this order is removed" would remove it, in the caller's transaction and under the order's lock. Stage `removed`; as a
 * return it no longer puts a value on the order(s) it points to, so each original's retained value is settled again; every
 * derived column follows; the order and every original whose retained value moved are queued for a re-match. Its own money,
 * status history and evidence stay as last read. An order the ledger never held: nothing to remove.
 */
export async function markRemoved(tx: Db, conn: ConnectionCtx, orderExternalId: string, now: Date): Promise<{ orderId: string | null; changed: boolean }> {
  if (!inTransaction(tx)) throw new Error("markRemoved needs a transaction");
  await lockOrder(tx, conn.id, orderExternalId);
  const cur = await readRow(tx, conn.id, orderExternalId, true);
  if (!cur) return { orderId: null, changed: false };
  if (cur.removed && cur.stage === "removed") return { orderId: cur.id, changed: false };
  await tx`update pos_orders set removed = true, stage = 'removed', applied_at = ${now}, applied_from = 'detail' where id = ${cur.id}`;
  const self = (await readRow(tx, conn.id, orderExternalId))!;
  const links = (await tx<{ related_external_id: string }[]>`
    select related_external_id from pos_order_links where order_id = ${cur.id} and kind = 'return_of'`).map((l) => l.related_external_id);
  const originalsMoved = links.length > 0 ? await syncReturnValue(tx, conn, self, links, links, now) : [];
  await refreshRetained(tx, cur.id);
  const reason = `removed:${now.toISOString()}`;
  await enqueueRematch(tx, { orderId: cur.id, brandId: cur.brand_id, tenantId: conn.tenantId }, reason);
  for (const o of originalsMoved) {
    const [orig] = await tx<{ brand_id: string }[]>`select brand_id from pos_orders where id = ${o}`;
    await enqueueRematch(tx, { orderId: o, brandId: orig.brand_id, tenantId: conn.tenantId }, reason);
  }
  return { orderId: cur.id, changed: true };
}

/** Pancake's "deleted" status: it maps to the removed stage whatever the removed flag says. */
const REMOVED_STATUS = 7;

/**
 * I1 follow-up: the reverse of `markRemoved` for an order a later successful read of the same time proves exists. Only the
 * removal is undone: the flag, the stage re-derived from the status, the return value it gives its original back, retained
 * value, and the re-match an applied snapshot queues. Every other stored value stays (the read is not newer).
 */
async function restoreRemoved(tx: Db, conn: ConnectionCtx, cur: OrderRow, statusCode: number | null, now: Date, sha16: string): Promise<void> {
  await tx`update pos_orders set removed = false, stage = ${stageOf(statusCode)}, status_code = ${statusCode}, applied_at = ${now} where id = ${cur.id}`;
  const self = (await readRow(tx, conn.id, cur.order_external_id))!;
  const links = (await tx<{ related_external_id: string }[]>`
    select related_external_id from pos_order_links where order_id = ${cur.id} and kind = 'return_of'`).map((l) => l.related_external_id);
  const originalsMoved = links.length > 0 ? await syncReturnValue(tx, conn, self, links, links, now) : [];
  await refreshRetained(tx, cur.id);
  const reason = `restored:${sha16}:${now.toISOString()}`;
  await enqueueRematch(tx, { orderId: cur.id, brandId: cur.brand_id, tenantId: conn.tenantId }, reason);
  for (const o of originalsMoved) {
    const [orig] = await tx<{ brand_id: string }[]>`select brand_id from pos_orders where id = ${o}`;
    await enqueueRematch(tx, { orderId: o, brandId: orig.brand_id, tenantId: conn.tenantId }, reason);
  }
}

/** Asks for a fresh detail read of one order: `requested_seq + 1`. The row is dirty while `applied_seq < requested_seq`. */
export async function markDirty(tx: Db, conn: { id: string; brandId: string }, orderExternalId: string, reason: DirtyReason, now: Date): Promise<void> {
  await tx`insert into pos_order_refresh (connection_id, order_external_id, brand_id, requested_seq, applied_seq, requested_at, reason)
    values (${conn.id}, ${orderExternalId}, ${conn.brandId}, 1, 0, ${now}, ${reason})
    on conflict (connection_id, order_external_id) do update set
      requested_seq = pos_order_refresh.requested_seq + 1, requested_at = excluded.requested_at, reason = excluded.reason`;
}

/** The orders waiting for a detail read, oldest request first, with the sequence number to pass to `markApplied` after the read. */
export async function dirtyBatch(tx: Db, connectionId: string, limit: number): Promise<Array<{ orderExternalId: string; requestedSeq: bigint }>> {
  const rows = await tx<{ order_external_id: string; requested_seq: bigint }[]>`
    select order_external_id, requested_seq from pos_order_refresh
    where connection_id = ${connectionId} and applied_seq < requested_seq
    order by requested_at, order_external_id limit ${limit}`;
  return rows.map((r) => ({ orderExternalId: r.order_external_id, requestedSeq: r.requested_seq }));
}

/** Records a finished read: a request that arrived during the read (a higher seq) keeps the order dirty. */
export async function markApplied(tx: Db, connectionId: string, orderExternalId: string, seq: bigint): Promise<void> {
  await tx`update pos_order_refresh set applied_seq = greatest(applied_seq, ${seq}::bigint)
    where connection_id = ${connectionId} and order_external_id = ${orderExternalId}`;
}

/** Queues a re-match of one order (database only; no provider or Meta call). One job per order and reason, behind default reads (M13). */
export async function enqueueRematch(tx: Db, o: { orderId: string; brandId: string; tenantId: string }, reason: string): Promise<void> {
  await enqueue(tx, {
    kind: "attr_rematch",
    lane: "internal",
    brandId: o.brandId,
    tenantId: o.tenantId,
    payload: { orderId: o.orderId },
    idempotencyKey: `attr_rematch:${o.orderId}:${reason}`,
    priority: REMATCH_PRIORITY,
  });
}
