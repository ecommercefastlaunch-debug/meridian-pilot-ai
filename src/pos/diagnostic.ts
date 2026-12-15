import { withSystem, type Db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { untrustedText } from "@/lib/untrusted";
import { attributionOn } from "@/attribution/settings";
import { evidenceIds } from "@/attribution/evidence";
import type { UnknownAdReason } from "@/attribution/labels";
import { DEFAULT_AD_FIELDS, setRouteState } from "@/attribution/routes";
import { META_SOURCES, decideMatch, rematchOrder, storedReason, type MatchDecision } from "@/attribution/match";
import { loadConnection, posAdapterFor } from "./connect";
import { enqueuePosJob, enqueueReconcile, type ConnRef } from "./keys";
import { LEDGER_FIELDS, applyOrderSnapshot, loadConnectionCtx, markRemoved, xrefBrandClashes, type ConnectionCtx } from "./ledger";
import { PANCAKE_FIELDS_V1 as F, normalizeOrder, parseLossless, parsePosTime } from "./pancake/normalize";
import { classifyRoute, type RouteKey } from "./route";
import { MAX_REFS, refOk } from "./refs";
import { stageOf, type Stage } from "./status";
import type { NormalizeCtx, NormalizedOrder, RawOrder } from "./types";

/**
 * The 30-order diagnostic (sales attribution design §11; plan Task 10). As soon as the connect check passes, Ads Pilot reads
 * the shop's 30 most recent orders (one list page, then one detail read each: at most 31 reads), stores them through the
 * normal ledger path and writes a report of attribution coverage: the ads matched, the conflicts, and what tracking is
 * missing, before any history is imported. The same report runs offline over a file (`inspectFile`, used by
 * `scripts/pos-inspect.ts`), with no network and no database.
 *
 * Redaction. The report holds counts, order numbers (display references), stages, classes, ad ids, the names of ads already
 * in Ads Pilot's mirror (cleaned by `untrustedText`), currency codes and provider FIELD NAMES. It never holds a name, phone,
 * address, email, URL, link host, note, item text, raw payload or key: it is built only from the normaliser's output, which
 * has already dropped them, and every provider text it keeps (an order number, a currency code) must look like one.
 *
 * Contract (ruling T5-R1). Nothing is applied on an unproven contract: every listed order of this shop must have an id,
 * unique on the page, and its detail read must return the same order. Otherwise the connection stops at needs_attention /
 * ids_not_as_documented, the report is still written (classified from the evidence alone) and nothing else is queued.
 *
 * What it may queue (R1/R7): after a clean sample, the history import (`pos_backfill:<id>:start`) and the current slot's
 * reconcile; the ledger queues `attr_rematch` for the sampled orders it stores. Nothing with a later `run_after`.
 */
export type DiagClass = "matched" | "missing_id" | "unresolved_macro" | "invalid_format" | "unknown_ad" | "conflict" | "wrong_shop" | "non_meta";
export const DIAG_CLASSES: DiagClass[] = ["matched", "missing_id", "unresolved_macro", "invalid_format", "unknown_ad", "conflict", "wrong_shop", "non_meta"];
type ConflictReason = "ids_disagree" | "wrong_account" | "hierarchy_mismatch" | "ad_not_delivering";
const CONFLICT_REASONS: ConflictReason[] = ["ids_disagree", "wrong_account", "hierarchy_mismatch", "ad_not_delivering"];
// the owner's words live in a leaf module so the report readers can use them without reaching this file's provider imports
export { UNKNOWN_AD_LABEL, type UnknownAdReason } from "@/attribution/labels";
const UNKNOWN_REASONS: UnknownAdReason[] = ["not_in_mirror", "insights_not_synced", "delivery_unknown"];

export type Verdict = "can_confirm" | "needs_check" | "cannot_carry";
type Source = "list" | "detail" | "webhook";

export interface DiagnosticReport {
  sampleSize: number;
  contract: { idIsKey: boolean; listDetailAgree: boolean; timeForm: string; listFields: number; detailFields: number; neededFields: number };
  routes: Array<{ route: RouteKey; orders: number; fields: Record<string, number>; matched: number; verdict: Verdict }>;
  classes: Record<DiagClass, { count: number; orders: string[] }>; // orders are display references
  conflicts: Record<ConflictReason, number>;
  matchedAds: Array<{ adMetaId: string; adName: string; orders: number }>;
  money: { currencies: Record<string, number>; unknownCurrency: number; badAmount: number; samples: Array<{ displayRef: string; amount: string; placedManila: string }> };
  stages: Partial<Record<Stage, number>>;
  unknownStatusCodes: number[];
  historyHasTimes: boolean;
  payment: { cod: Record<string, number>; prepaid: Record<string, number> };
  /** Beyond the plan's shape: each unknown ad by its reason (T9-R6), worded by `UNKNOWN_AD_LABEL`. */
  unknownAds: Record<UnknownAdReason, number>;
  /**
   * Beyond the plan's shape (design §11 item 7): list against detail against webhook for the same orders. `hinted` is how
   * many sampled orders a webhook had announced; `fields` names, for each needed field, which source supplied it. A webhook
   * hint supplies the order id and nothing else (the receiver keeps nothing more).
   */
  sources: { hinted: number; fields: Record<string, Source[]> };
  /** Crosswalk rows left on another brand than their order (`xrefBrandClashes`); 0 offline. */
  crosswalkClashes: number;
  /**
   * Final review I2: what the sample shows about the contract settings only the demo writes today (`prepaidVerified`,
   * `refundField`, `kindRules`). Yes or no only, never a value. `returnsBeforeOriginal` lists the returns placed before the
   * order they point to, which suggests `order_returned_ids` runs the other way.
   */
  contractChecks: {
    prepaidSeen: boolean;
    refunds: { field: string; seen: boolean };
    exchangeSeen: boolean;
    exchangeRules: number;
    returnsBeforeOriginal: { count: number; orders: string[] };
  };
}

/** One sampled order as `buildDiagnostic` reads it. `displayRef` names a row that has no normalised order (another shop's, or a typed reference). */
export interface DiagRow {
  list: NormalizedOrder | null;
  detail: NormalizedOrder | null;
  decision: MatchDecision | null;
  refused?: "wrong_shop";
  displayRef?: string | null;
  /** A typed order number the ledger does not hold yet. */
  notImported?: boolean;
  /** A typed order number the shop says no longer exists (its detail read answered not found). */
  removed?: boolean;
}

/** The fields the ledger needs from a row (`LEDGER_FIELDS`) and the order number: "list: 9 of 12 fields". */
export const NEEDED_FIELDS: string[] = [...LEDGER_FIELDS, F.display];
/** The evidence fields counted per route, and where each lives on the normalised order. */
const EVIDENCE_COUNTS: Array<[string, (e: NormalizedOrder["evidence"]) => boolean]> = [
  ["ad_id", (e) => e.adId !== null],
  ["p_utm_source", (e) => e.utmSource !== null],
  ["p_utm_medium", (e) => e.utmMedium !== null],
  ["p_utm_campaign", (e) => e.utmCampaign !== null],
  ["p_utm_term", (e) => e.utmTerm !== null],
  ["p_utm_content", (e) => e.utmContent !== null],
  ["post_id", (e) => e.postId !== null],
  ["page_id", (e) => e.pageId !== null],
  ["conversation", (e) => e.hasConversation],
  ["fbclid", (e) => e.hasFbclid],
  ["link", (e) => e.linkHost !== null],
];
const PAYMENT_FIELDS = [F.cod, F.codFallback, F.prepaid, F.prepaidFallback, F.courierFee];
const ROUTE_ORDER: RouteKey[] = ["form", "chat", "manual", "marketplace", "unknown"];
/** A currency code shown with its text: three letters A–Z, or one of the provider's known encodings. Anything else: "(unknown)". */
const CURRENCY = /^(?:[A-Z]{3}|PHP100|VND100)$/;
const NO_REF = "(no order number)";
const MANILA_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const refText = (v: unknown): string | null => {
  const s = typeof v === "string" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null;
  return s !== null && refOk(s) ? s : null;
};
const subjectOf = (r: DiagRow) => r.detail ?? r.list;
const refOf = (r: DiagRow) => refText(subjectOf(r)?.displayRef) ?? refText(r.displayRef) ?? NO_REF;
const bump = <K extends string>(m: Partial<Record<K, number>>, k: K) => void (m[k] = (m[k] ?? 0) + 1);

type Classed = { cls: DiagClass; conflict?: ConflictReason; unknown?: UnknownAdReason; adMetaId?: string };

/**
 * A stored decision as a class. Route state never matters here: the decision was made as if the route were provisional. A
 * state the plan does not map (not a purchase, brand not settled) falls back to the evidence alone.
 */
function classOfDecision(d: MatchDecision): Classed | null {
  switch (d.state) {
    case "matched":
      return { cls: "matched", adMetaId: d.adMetaId ?? undefined };
    case "unknown_ad":
      return { cls: "unknown_ad", unknown: (UNKNOWN_REASONS as string[]).includes(d.reason ?? "") ? (d.reason as UnknownAdReason) : "not_in_mirror" };
    case "conflict":
      return { cls: "conflict", conflict: (CONFLICT_REASONS as string[]).includes(d.reason ?? "") ? (d.reason as ConflictReason) : "ids_disagree" };
    case "non_meta":
      return { cls: "non_meta" };
    case "unattributed":
      return { cls: d.reason === "unresolved_macro" ? "unresolved_macro" : d.reason === "invalid_format" ? "invalid_format" : "missing_id" };
    case "partial_level":
    case "post_only":
      // no ad id: an ad set, a campaign or a post is not an ad
      return { cls: "missing_id" };
    default:
      return null;
  }
}

/**
 * The class from the order's own evidence, with no mirror to look in (offline, or before a contract is proven): the route's
 * default ad fields; two different valid ids are a conflict, one valid id is an unknown ad, then non-Meta, then the first
 * rejected value's reason, else a missing id. The same order of checks as the matching rule.
 */
function classOfEvidence(n: NormalizedOrder): Classed {
  const route = classifyRoute(n.evidence);
  const { ids, rejected } = evidenceIds(n.evidence, DEFAULT_AD_FIELDS[route]);
  if (ids.length > 1) return { cls: "conflict", conflict: "ids_disagree" };
  if (ids.length === 1) return { cls: "unknown_ad", unknown: "not_in_mirror" };
  const source = n.evidence.utmSource?.trim().toLowerCase() ?? "";
  if (route === "marketplace" || (source !== "" && !META_SOURCES.includes(source))) return { cls: "non_meta" };
  if (rejected.length > 0) {
    const r = storedReason(rejected[0].reason);
    return { cls: r === "no_evidence" ? "missing_id" : r };
  }
  return { cls: "missing_id" };
}

function classOf(r: DiagRow): Classed {
  if (r.refused === "wrong_shop") return { cls: "wrong_shop" };
  const n = subjectOf(r);
  if (!n) return { cls: "missing_id" };
  return (r.decision && classOfDecision(r.decision)) ?? classOfEvidence(n);
}

/**
 * Whether a row's list and detail views are the same order: the same id, and no number, placing time or currency code that
 * BOTH carry with different values. A value the list leaves out is not a disagreement (a sparse list is expected; it shows
 * in `listFields`).
 */
function agrees(r: DiagRow): boolean {
  const a = r.list, b = r.detail;
  if (!a || !b) return false;
  const same = <T>(x: T | null, y: T | null) => x === null || y === null || x === y;
  return a.externalId === b.externalId && same(a.displayRef, b.displayRef) && same(a.placedAt?.getTime() ?? null, b.placedAt?.getTime() ?? null) && same(a.currencyRaw, b.currencyRaw);
}

/**
 * The id contract over the sample: every order of this shop has an id, ids are unique, and each listed order's detail read is
 * the same order. A sample with no listed order has nothing to disprove.
 */
export function contractOf(rows: DiagRow[]): { idIsKey: boolean; listDetailAgree: boolean } {
  const own = rows.filter((r) => !r.refused && !r.notImported && !r.removed);
  const idsOf = own.map((r) => subjectOf(r)?.externalId ?? null);
  const listed = own.filter((r) => r.list !== null);
  const idIsKey = idsOf.every((x) => x !== null) && new Set(idsOf).size === idsOf.length && listed.every((r) => r.detail !== null && r.detail.externalId === r.list!.externalId);
  return { idIsKey, listDetailAgree: listed.every(agrees) };
}

const fieldsOf = (orders: Array<NormalizedOrder | null>) => {
  const s = new Set<string>();
  for (const o of orders) for (const f of o?.fieldsSeen ?? []) s.add(f);
  return s;
};

/** How the shop writes its times, from the raw rows: all without a zone, all with `Z`, both, or none readable. */
export function timeFormOf(raws: RawOrder[]): "utc_no_zone" | "utc_z" | "mixed" | "unknown" {
  let z = 0, plain = 0;
  for (const r of raws)
    for (const f of [F.placed, F.updated]) {
      const v = r[f];
      if (typeof v !== "string" || parsePosTime(v) === null) continue;
      if (v.endsWith("Z")) z++;
      else plain++;
    }
  return z && plain ? "mixed" : z ? "utc_z" : plain ? "utc_no_zone" : "unknown";
}

/**
 * The report from the sampled rows (pure: no database, no network, no clock). `decision` is the matching rule's decision made
 * as if the order's route were provisional (`decideMatch(…, { treatRouteAs: "provisional" })`); a row without one is classed
 * from its evidence alone. `adNames` holds the names of ads already in the mirror. `o` carries what only the caller can see:
 * the raw time form, how many sampled orders a webhook announced, and crosswalk clashes.
 */
export function buildDiagnostic(
  rows: DiagRow[],
  adNames: Map<string, string>,
  o: { timeForm?: string; hinted?: number; crosswalkClashes?: number; refundField?: string; exchangeRules?: number; placedElsewhere?: Map<string, Date> } = {},
): DiagnosticReport {
  const classes = Object.fromEntries(DIAG_CLASSES.map((c) => [c, { count: 0, orders: [] as string[] }])) as DiagnosticReport["classes"];
  const conflicts = Object.fromEntries(CONFLICT_REASONS.map((c) => [c, 0])) as Record<ConflictReason, number>;
  const unknownAds = Object.fromEntries(UNKNOWN_REASONS.map((c) => [c, 0])) as Record<UnknownAdReason, number>;
  const adCounts = new Map<string, number>();
  const classed = rows.map((r) => ({ r, c: classOf(r) }));
  for (const { r, c } of classed) {
    classes[c.cls].count++;
    const ref = refOf(r);
    classes[c.cls].orders.push(r.notImported ? `${ref} (not imported yet)` : r.removed ? `${ref} (removed in POS)` : ref);
    if (c.conflict) conflicts[c.conflict]++;
    if (c.unknown) unknownAds[c.unknown]++;
    if (c.cls === "matched" && c.adMetaId) adCounts.set(c.adMetaId, (adCounts.get(c.adMetaId) ?? 0) + 1);
  }
  const matchedAds = [...adCounts.entries()]
    .map(([adMetaId, orders]) => ({ adMetaId, adName: untrustedText(adNames.get(adMetaId) ?? "", 80), orders }))
    .sort((a, b) => b.orders - a.orders || a.adMetaId.localeCompare(b.adMetaId));

  // the orders of this shop that were read
  const own = classed.filter(({ r }) => !r.refused && subjectOf(r) !== null) as Array<{ r: DiagRow; c: Classed }>;

  const byRoute = new Map<RouteKey, Array<{ n: NormalizedOrder; c: Classed }>>();
  for (const { r, c } of own) {
    const n = subjectOf(r)!;
    const route = classifyRoute(n.evidence);
    byRoute.set(route, [...(byRoute.get(route) ?? []), { n, c }]);
  }
  const routes: DiagnosticReport["routes"] = ROUTE_ORDER.filter((k) => byRoute.has(k)).map((route) => {
    const list = byRoute.get(route)!;
    const fields = Object.fromEntries(EVIDENCE_COUNTS.map(([k, has]) => [k, list.filter(({ n }) => has(n.evidence)).length]));
    const carriers = list.filter(({ n }) => evidenceIds(n.evidence, DEFAULT_AD_FIELDS[route]).ids.length > 0);
    const verdict: Verdict = carriers.length === 0 ? "cannot_carry" : carriers.every(({ c }) => c.cls === "matched") ? "can_confirm" : "needs_check";
    return { route, orders: list.length, fields, matched: list.filter(({ c }) => c.cls === "matched").length, verdict };
  });

  const stages: Partial<Record<Stage, number>> = {};
  const unknownCodes = new Set<number>();
  const currencies: Record<string, number> = {};
  let unknownCurrency = 0, badAmount = 0, historyEntries = 0, historyTimed = 0;
  const payment: DiagnosticReport["payment"] = { cod: {}, prepaid: {} };
  for (const { r } of own) {
    const n = subjectOf(r)!;
    const stage: Stage = n.removed ? "removed" : stageOf(n.statusCode);
    bump(stages, stage);
    if (n.statusCode !== null && stageOf(n.statusCode) === "unknown") unknownCodes.add(n.statusCode);
    bump(currencies, n.currencyRaw === null ? "(none)" : CURRENCY.test(n.currencyRaw) ? n.currencyRaw : "(unknown)");
    if (n.moneyState === "unknown_currency") unknownCurrency++;
    if (n.moneyState === "bad_amount") badAmount++;
    for (const h of n.statusHistory) {
      historyEntries++;
      if (h.at !== null) historyTimed++;
    }
    const bucket = n.amounts.prepaid !== null && n.amounts.prepaid > 0n ? payment.prepaid : n.amounts.codDue !== null && n.amounts.codDue > 0n ? payment.cod : null;
    if (bucket) for (const f of PAYMENT_FIELDS) if (n.rawAmounts[f] !== null && n.rawAmounts[f] !== undefined) bump(bucket, f);
  }
  const samples = own
    .map(({ r }) => ({ r, n: subjectOf(r)! }))
    .filter(({ n }) => n.moneyState === "ok" && n.amounts.merchandise !== null && n.currency !== null && n.placedAt !== null)
    .sort((a, b) => b.n.placedAt!.getTime() - a.n.placedAt!.getTime() || refOf(a.r).localeCompare(refOf(b.r)))
    .slice(0, 3)
    .map(({ r, n }) => ({ displayRef: refOf(r), amount: formatMoney(n.amounts.merchandise, n.currency), placedManila: MANILA_TIME.format(n.placedAt!) }));

  // I2: the contract settings the demo alone writes, as the sample shows them (yes or no; no value is kept)
  const refundField = o.refundField ?? "refunds";
  const placedOf = new Map<string, Date>(o.placedElsewhere ?? []);
  for (const { r } of own) {
    const n = subjectOf(r)!;
    if (n.placedAt) placedOf.set(n.externalId, n.placedAt);
  }
  const earlyReturns: string[] = [];
  for (const { r } of own) {
    const n = subjectOf(r)!;
    if (n.kind !== "return" || !n.placedAt) continue;
    if (n.relatedExternalIds.some((x) => (placedOf.get(x)?.getTime() ?? Number.NEGATIVE_INFINITY) > n.placedAt!.getTime())) earlyReturns.push(refOf(r));
  }
  const contractChecks: DiagnosticReport["contractChecks"] = {
    prepaidSeen: own.some(({ r }) => (subjectOf(r)!.amounts.prepaid ?? 0n) > 0n),
    refunds: { field: refundField, seen: own.some(({ r }) => subjectOf(r)!.refunds.length > 0 || subjectOf(r)!.fieldsSeen.includes(refundField)) },
    exchangeSeen: own.some(({ r }) => subjectOf(r)!.kind === "exchange" || subjectOf(r)!.kind === "replacement"),
    exchangeRules: Math.max(0, o.exchangeRules ?? 0),
    returnsBeforeOriginal: { count: earlyReturns.length, orders: earlyReturns.sort() },
  };

  const lists = rows.map((r) => r.list), details = rows.map((r) => r.detail);
  const listSeen = fieldsOf(lists), detailSeen = fieldsOf(details);
  const hinted = Math.max(0, o.hinted ?? 0);
  const sources = Object.fromEntries(NEEDED_FIELDS.map((f) => {
    const s: Source[] = [];
    if (listSeen.has(f)) s.push("list");
    if (detailSeen.has(f)) s.push("detail");
    if (f === F.id && hinted > 0) s.push("webhook");
    return [f, s];
  }));

  return {
    sampleSize: rows.length,
    contract: {
      ...contractOf(rows),
      timeForm: o.timeForm ?? "unknown",
      listFields: NEEDED_FIELDS.filter((f) => listSeen.has(f)).length,
      detailFields: NEEDED_FIELDS.filter((f) => detailSeen.has(f)).length,
      neededFields: NEEDED_FIELDS.length,
    },
    routes,
    classes,
    conflicts,
    matchedAds,
    money: { currencies, unknownCurrency, badAmount, samples },
    stages,
    unknownStatusCodes: [...unknownCodes].sort((a, b) => a - b),
    historyHasTimes: historyEntries > 0 && historyTimed === historyEntries,
    payment,
    unknownAds,
    sources: { hinted, fields: sources },
    crosswalkClashes: Math.max(0, o.crosswalkClashes ?? 0),
    contractChecks,
  };
}

const OFFLINE_CTX = (shopId: string): NormalizeCtx => ({ shopId, kindRules: [], refundField: "refunds", prepaidVerified: false });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The rows of a file: an array of orders, or a list response `{ data: [...] }`. Anything else is not an order file. */
function fileRows(text: string): RawOrder[] {
  const body = parseLossless(text);
  const rows = Array.isArray(body) ? body : isObject(body) && Array.isArray(body.data) ? body.data : null;
  if (!rows || !rows.every(isObject)) throw new Error("The file is not a list of Pancake orders");
  return rows as RawOrder[];
}

/** One raw row read as a list row: an order of this shop, or a refusal (another shop's, or one without an id). */
function listRow(raw: RawOrder, ctx: NormalizeCtx): DiagRow {
  const n = normalizeOrder(raw, ctx);
  if ("refused" in n) return n.refused === "wrong_shop" ? { list: null, detail: null, decision: null, refused: "wrong_shop", displayRef: refText(raw[F.display]) } : { list: null, detail: null, decision: null };
  return { list: n, detail: null, decision: null };
}

/**
 * The report over a local file of Pancake orders (pure: no database, no network). The file is read as list rows (there is no
 * detail to compare, so the list and detail never "agree"); with no mirror to look in, every valid ad id is an unknown ad and
 * two different valid ids are a conflict.
 */
export function inspectFile(text: string, o: { shopId: string }): DiagnosticReport {
  const raws = fileRows(text);
  const ctx = OFFLINE_CTX(o.shopId);
  return buildDiagnostic(raws.map((raw) => listRow(raw, ctx)), new Map(), { timeForm: timeFormOf(raws), refundField: ctx.refundField, exchangeRules: 0 });
}

export { MAX_REFS };

const SAMPLE_SIZE = 30;
/** One list page: room for more than the sample, so "most recent" is picked here and not by the provider's order (T2-R2). */
const LIST_PAGE_SIZE = 100;
const SAMPLE_WINDOW_MS = 30 * 86_400_000;
/** Orders of routes the diagnostic creates that were already in the ledger, re-matched under the new route (at most). */
const ROUTE_REMATCH_LIMIT = 500;

const idText = (v: unknown) => (typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null);
const timeOf = (raw: RawOrder) => (parsePosTime(raw[F.placed]) ?? parsePosTime(raw[F.updated]))?.getTime() ?? Number.NEGATIVE_INFINITY;

/** The 30 most recent rows by their own placing time (else update time), newest first; ties by id. Never the provider's order. */
function newest(rows: RawOrder[]): RawOrder[] {
  return [...rows]
    .sort((a, b) => timeOf(b) - timeOf(a) || (idText(b[F.id]) ?? "").localeCompare(idText(a[F.id]) ?? ""))
    .slice(0, SAMPLE_SIZE);
}

type Read = DiagRow & { raw: RawOrder | null; externalId: string | null; orderId?: string | null };

/**
 * Creates, through `setRouteState` (actor `system:diagnostic`), the route row of each route the stored sample shows that has
 * none: `provisional` when at least one sampled order of the route carries a valid id in the route's default ad fields, else
 * `disabled`. A route that already has a row keeps it, with one exception (final review C1): a `disabled` route that can carry
 * an ad id (its default ad fields are not empty) whose current sample carries a valid id moves to `provisional` (a new config
 * version), so a route the first sample could not support is not disabled for ever. No owner control writes `disabled`, so
 * this never undoes an owner's choice. Returns the routes created or moved (their other orders are re-matched).
 */
async function ensureRoutes(tx: Db, ctx: ConnectionCtx, orderIds: string[], now: Date): Promise<RouteKey[]> {
  const stored = await tx<{ route_key: RouteKey; ev_ad_id: string | null; ev_utm_content: string | null }[]>`
    select route_key, ev_ad_id, ev_utm_content from pos_orders where id = any(${orderIds}::uuid[]) and connection_id = ${ctx.id}`;
  const carries = new Map<RouteKey, boolean>();
  for (const o of stored) {
    const has = evidenceIds({ adId: o.ev_ad_id, utmContent: o.ev_utm_content }, DEFAULT_AD_FIELDS[o.route_key]).ids.length > 0;
    carries.set(o.route_key, (carries.get(o.route_key) ?? false) || has);
  }
  const created: RouteKey[] = [];
  for (const route of ROUTE_ORDER) {
    if (!carries.has(route)) continue;
    const [row] = await tx<{ state: string }[]>`select state from pos_routes where connection_id = ${ctx.id} and route_key = ${route} and superseded_at is null limit 1`;
    if (row) {
      if (row.state === "disabled" && DEFAULT_AD_FIELDS[route].length > 0 && carries.get(route)) {
        await setRouteState(tx, ctx.id, ctx.brandId, route, "provisional", DEFAULT_AD_FIELDS[route], "system:diagnostic", now);
        created.push(route);
      }
      continue;
    }
    const [closed] = await tx`select 1 from pos_routes where connection_id = ${ctx.id} and route_key = ${route} limit 1`;
    if (closed) continue;
    await setRouteState(tx, ctx.id, ctx.brandId, route, carries.get(route) ? "provisional" : "disabled", DEFAULT_AD_FIELDS[route], "system:diagnostic", now);
    created.push(route);
  }
  return created;
}

/**
 * The diagnostic's status write, gated as every job's is: never a disconnected or paused shop, and only while the key the run
 * read with is still the connection's key (a run with an old key never speaks for a key saved since).
 */
async function setStatusForKey(tx: Db, connectionId: string, status: "active" | "needs_attention", code: "ids_not_as_documented" | null, stamp: string | null): Promise<void> {
  await tx`update pos_connections set status = ${status}, status_code = ${code}
    where id = ${connectionId} and status not in ('disconnected', 'paused') and key_saved_at is not distinct from ${stamp}::text::timestamptz`;
}

/**
 * The diagnostic run for one connection (job `pos_diagnose`). Auto (and "Run again" without numbers), in this order:
 * (1) one list page of recent orders (basis `updated_at`, the 30 days before the backfill cutoff), the 30 most recent picked
 * by their own times, and one detail read for each row of this shop (another shop's row is counted `wrong_shop`, not read
 * again and not stored); (2) the id contract is checked, and only if it holds each detail goes through `applyOrderSnapshot`;
 * (3) BEFORE any match, the route rows the sample needs are created; (4) `rematchOrder` for each stored order (the stored
 * match uses the route's real state); (5) the report classifies each order from `decideMatch` as if its route were
 * provisional. One `pos_diagnostic_runs` row; then the history import and the current slot's reconcile after a clean
 * sample, or needs_attention / ids_not_as_documented and nothing else.
 *
 * Manual with `refs` (at most 30 order numbers): each is looked up in the ledger by its display reference and re-read by its
 * id; one the ledger does not hold is listed as missing, "(not imported yet)". It starts no import.
 *
 * Skipped while the switch is off or the connection is not active. Nothing is written when the key was replaced, or the shop
 * disconnected or paused, while it read.
 */
export async function runDiagnose(
  connectionId: string,
  now: Date,
  o: { kind?: "auto" | "manual"; refs?: string[] } = {},
): Promise<{ runId: string; contractOk: boolean; skipped?: string }> {
  const kind = o.kind ?? "auto";
  // no numbers at all (undefined or an empty list) is the normal sample
  const refs = o.refs === undefined || o.refs.length === 0 ? undefined : [...new Set(o.refs.map((r) => String(r).trim().replace(/^#/, "")).filter(refOk))].slice(0, MAX_REFS);
  // T10-R1: an automatic run needs an active shop; the owner's "Run again" also runs on a shop that needs attention, and
  // revives it when its sample proves the contract. Never a paused or disconnected shop.
  const runnable = kind === "manual" ? ["active", "needs_attention"] : ["active"];
  const pre = await withSystem(async (tx) => {
    const conn = await loadConnection(tx, connectionId);
    if (!conn || !(await attributionOn(tx, conn.brandId))) return { skipped: "off" };
    return runnable.includes(conn.status) ? { skipped: null, status: conn.status } : { skipped: "not active" };
  });
  if (pre.skipped !== null) return { runId: "", contractOk: false, skipped: pre.skipped };

  const { adapter, conn, keyStamp: stamp } = await posAdapterFor(connectionId);
  const ctx = await withSystem((tx) => loadConnectionCtx(tx, connectionId));
  if (!ctx) return { runId: "", contractOk: false, skipped: "off" };

  // 1. the reads; nothing is written while the provider is read
  const reads: Read[] = [];
  const raws: RawOrder[] = [];
  let proven = true;
  const readDetail = async (externalId: string, list: NormalizedOrder | null): Promise<Read> => {
    const raw = await adapter.getOrder(externalId);
    if (raw) raws.push(raw);
    const n = raw ? normalizeOrder(raw, ctx) : null;
    // the detail path must answer with the order asked for, of this shop
    if (raw && (idText(raw[F.id]) !== externalId || n === null || "refused" in n)) proven = false;
    return { list, detail: n && !("refused" in n) && n.externalId === externalId ? n : null, decision: null, raw, externalId };
  };
  if (refs) {
    const found = await withSystem((tx) => tx<{ order_external_id: string; display_ref: string }[]>`
      select order_external_id, display_ref from pos_orders where connection_id = ${connectionId} and display_ref = any(${refs})
      order by display_ref, order_external_id`);
    for (const ref of refs) {
      // at most MAX_REFS rows, so at most MAX_REFS detail reads, even when one number names several orders
      if (reads.length >= MAX_REFS) break;
      const hits = found.filter((f) => f.display_ref === ref);
      if (hits.length === 0) reads.push({ list: null, detail: null, decision: null, raw: null, externalId: null, displayRef: ref, notImported: true });
      for (const h of hits) {
        if (reads.length >= MAX_REFS) break;
        const r = await readDetail(h.order_external_id, null);
        reads.push(r.raw ? r : { ...r, displayRef: ref, removed: true });
      }
    }
  } else {
    const cutoff = conn.backfillCutoffAt ?? now;
    const page = await adapter.listOrders({ basis: "updated_at", from: new Date(cutoff.getTime() - SAMPLE_WINDOW_MS), to: cutoff, page: 1, pageSize: LIST_PAGE_SIZE, newestFirst: true });
    for (const raw of newest(page.orders)) {
      raws.push(raw);
      const row = listRow(raw, ctx);
      if (!row.list) {
        // another shop's row is counted and never read again; a row without an id disproves the contract
        if (row.refused !== "wrong_shop") proven = false;
        reads.push({ ...row, raw: null, externalId: null });
        continue;
      }
      reads.push(await readDetail(row.list.externalId, row.list));
    }
  }
  const c = contractOf(reads);
  const contractOk = proven && c.idIsKey && c.listDetailAgree;
  // re-reading typed numbers proves no list contract: on a shop that needs attention it reports, and applies nothing
  const apply = contractOk && (pre.status === "active" || !refs);

  // 2 to 5, and the run row, in one transaction, only while the key read with is still the connection's key
  const out = await withSystem(async (tx) => {
    const [live] = await tx`select id from pos_connections where id = ${connectionId} and status = any(${runnable})
      and key_saved_at is not distinct from ${stamp}::text::timestamptz for update`;
    if (!live) return null;
    const externalIds = reads.map((r) => r.externalId).filter((x): x is string => x !== null);
    const [h] = await tx<{ n: number }[]>`select count(*)::int as n from pos_order_refresh
      where connection_id = ${connectionId} and reason = 'hint' and order_external_id = any(${externalIds})`;
    let clashes = 0;
    if (apply) {
      // 2. through the ledger, in id order (the lock order every page transaction uses)
      const order = reads.map((r, i) => ({ r, i })).filter(({ r }) => r.externalId !== null).sort((a, b) => (a.r.externalId! < b.r.externalId! ? -1 : a.r.externalId! > b.r.externalId! ? 1 : 0));
      for (const { r } of order) {
        if (r.raw) r.orderId = (await applyOrderSnapshot(tx, ctx, r.raw, "detail", now)).orderId;
        else if (r.removed) r.orderId = (await markRemoved(tx, ctx, r.externalId!, now)).orderId;
      }
      const orderIds = reads.map((r) => r.orderId).filter((x): x is string => typeof x === "string");
      // 3. the routes, before any match
      const created = await ensureRoutes(tx, ctx, orderIds, now);
      // 4. the stored matches, under each route's real state; orders already held on a route just created or moved follow it
      for (const id of orderIds) await rematchOrder(tx, id, now);
      if (created.length > 0) {
        const others = await tx<{ id: string }[]>`select id from pos_orders where connection_id = ${connectionId} and route_key = any(${created})
          and not (id = any(${orderIds}::uuid[])) order by id limit ${ROUTE_REMATCH_LIMIT}`;
        for (const x of others) await rematchOrder(tx, x.id, now);
      }
      // 5. the report's classes, as if every route were provisional
      for (const r of reads) if (r.orderId) r.decision = await decideMatch(tx, r.orderId, { treatRouteAs: "provisional" });
      clashes = await xrefBrandClashes(tx, connectionId);
    }
    const matchedIds = [...new Set(reads.map((r) => (r.decision?.state === "matched" ? r.decision.adMetaId : null)).filter((x): x is string => x !== null))];
    const names = new Map<string, string>();
    if (matchedIds.length > 0) {
      const rows = await tx<{ meta_id: string; name: string | null }[]>`
        select distinct on (m.meta_id) m.meta_id, m.name from meta_objects m
        where m.level = 'ad' and m.meta_id = any(${matchedIds})
          and m.brand_id in (select o.brand_id from pos_orders o where o.connection_id = ${connectionId})
        order by m.meta_id, m.last_synced_at desc nulls last`;
      for (const r of rows) if (r.name) names.set(r.meta_id, r.name);
    }
    // the originals the sampled returns point to that the ledger already holds, for the link-direction check (I2)
    const related = [...new Set(reads.flatMap((r) => subjectOf(r)?.relatedExternalIds ?? []))];
    const placedElsewhere = new Map<string, Date>();
    if (related.length > 0) {
      const held = await tx<{ order_external_id: string; placed_at: Date | null }[]>`
        select order_external_id, placed_at from pos_orders where connection_id = ${connectionId} and order_external_id = any(${related})`;
      for (const x of held) if (x.placed_at) placedElsewhere.set(x.order_external_id, x.placed_at);
    }
    const report = buildDiagnostic(reads, names, {
      timeForm: timeFormOf(raws), hinted: h.n, crosswalkClashes: clashes, refundField: ctx.refundField, exchangeRules: ctx.kindRules.filter((k) => k.kind !== "return").length, placedElsewhere,
    });
    const [run] = await tx<{ id: string }[]>`insert into pos_diagnostic_runs (connection_id, brand_id, kind, state, sample_size, report)
      values (${connectionId}, ${ctx.brandId}, ${kind}, ${contractOk ? "done" : "contract_failed"}, ${reads.length}, ${tx.json(report as never)})
      returning id`;
    const ref: ConnRef = { id: ctx.id, brandId: ctx.brandId, tenantId: ctx.tenantId };
    if (!contractOk) await setStatusForKey(tx, connectionId, "needs_attention", "ids_not_as_documented", stamp);
    else if (!refs) {
      // T10-R1: the owner's run proved the contract on a shop that needed attention: it reads again
      if (pre.status !== "active") await setStatusForKey(tx, connectionId, "active", null, stamp);
      // an empty sample counts as clean: the sync's own proof checks the contract on its first page that carries orders
      // a listed sample proves the id contract on 30 orders, as the sync's own proof does on a page
      if (reads.some((r) => r.list !== null))
        await tx`update pos_connections set contract = contract || ${tx.json({ listDetailAgree: true, idField: "id" } as never)} where id = ${connectionId}`;
      // R2: after a clean sample the history import starts by itself (read-only; amounts stay hidden until confirmed)
      await enqueuePosJob(tx, ref, "pos_backfill", `pos_backfill:${connectionId}:start`);
      await enqueueReconcile(tx, ref, now, "slot");
    }
    return run.id;
  });
  if (out === null) return { runId: "", contractOk: false, skipped: "key replaced" };
  return { runId: out, contractOk };
}
