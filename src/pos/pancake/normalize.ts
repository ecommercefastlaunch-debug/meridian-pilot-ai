import { hashObject } from "@/lib/crypto";
import { PosApiError, type Minor, type NormalizeCtx, type NormalizedOrder, type RawOrder } from "@/pos/types";

/**
 * Turns a Pancake order into the ledger's NormalizedOrder (design sections 6.2 to 6.4, 7.1 and 8.1). This is the only
 * module that may multiply or divide a provider amount. It keeps no customer data: it reads the allow-listed fields
 * below and nothing else, and a link is reduced to its host, five utm parameters and whether it carried fbclid.
 */
export const NORMALIZER_VERSION = 1;

/**
 * The Pancake field names version 1 reads. UNVERIFIED against a live shop: tests/fixtures/pos/orders.json is the offline
 * contract, and the connect diagnostic checks them on the shop's own sample. `removed` and the three refund entry names
 * are not in the plan's list either (no provider field is documented for them).
 */
export const PANCAKE_FIELDS_V1 = {
  id: "id",
  display: "display_id",
  system: "system_id",
  shop: "shop_id",
  status: "status",
  history: "status_history",
  historyStatus: "status",
  historyAt: "updated_at",
  placed: "inserted_at",
  updated: "updated_at",
  removed: "is_removed",
  currency: "order_currency",
  merchandise: "total_price_after_sub_discount",
  price: "total_price",
  discount: "total_discount",
  shipping: "shipping_fee",
  cod: "cod",
  codFallback: "money_to_collect",
  prepaid: "prepaid",
  prepaidFallback: "transfer_money",
  courierFee: "partner_fee",
  adId: "ad_id",
  utmSource: "p_utm_source",
  utmMedium: "p_utm_medium",
  utmCampaign: "p_utm_campaign",
  utmTerm: "p_utm_term",
  utmContent: "p_utm_content",
  postId: "post_id",
  pageId: "page_id",
  conversation: "conversation_id",
  link: "link",
  source: "order_sources_name",
  tags: "tags",
  tagName: "name",
  related: "order_returned_ids",
  refundId: "id",
  refundAmount: "amount",
  refundAt: "inserted_at",
} as const;

/** ev_tags holds at most 50 entries (Task 1 ruling): the first 50, in the provider's order, are kept; the text is kept whole. */
export const MAX_TAGS = 50;

const F = PANCAKE_FIELDS_V1;
const AMOUNT_FIELDS = [F.merchandise, F.price, F.discount, F.shipping, F.cod, F.codFallback, F.prepaid, F.prepaidFallback, F.courierFee] as const;
const TOP_LEVEL_FIELDS: string[] = [
  F.id, F.display, F.system, F.shop, F.status, F.history, F.placed, F.updated, F.removed, F.currency, ...AMOUNT_FIELDS, F.adId, F.utmSource,
  F.utmMedium, F.utmCampaign, F.utmTerm, F.utmContent, F.postId, F.pageId, F.conversation, F.link, F.source, F.tags, F.related,
];
const UTM = ["source", "medium", "campaign", "term", "content"] as const;

const badJson = () => new PosApiError({ status: 0, endpoint: "parse", kind: "bad_json" });

/** The significant digits of a number written in decimal or exponent form (sign, point, exponent and outer zeros removed). */
function significantDigits(text: string): string {
  const mantissa = text.split(/[eE]/)[0].replace(/^[-+]/, "").replace(".", "");
  return mantissa.replace(/^0+/, "").replace(/0+$/, "");
}

/**
 * JSON.parse that loses nothing. An integer token that is not a safe integer becomes its source digits as a string (ids
 * survive); any other number that cannot be held exactly, or an unsafe number whose source text is not available, throws
 * PosApiError kind 'bad_json'. Never rounds.
 */
export function parseLossless(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown => {
    if (typeof value !== "number") return value;
    const source = context?.source;
    if (source === undefined) {
      if (Number.isSafeInteger(value) || (Number.isFinite(value) && !Number.isInteger(value))) return value;
      throw badJson();
    }
    if (/^-?\d+$/.test(source)) return Number.isSafeInteger(value) ? value : source;
    if (Number.isFinite(value) && significantDigits(String(value)) === significantDigits(source)) return value;
    throw badJson();
  };
  try {
    return JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown);
  } catch (err) {
    if (err instanceof PosApiError) throw err;
    throw badJson();
  }
}

const CURRENCIES = new Map<string, { currency: string; mul: bigint; div: bigint }>([
  ["PHP", { currency: "PHP", mul: 100n, div: 1n }], // whole pesos
  ["PHP100", { currency: "PHP", mul: 1n, div: 1n }], // centavos
  ["VND", { currency: "VND", mul: 1n, div: 1n }], // whole dong (no minor unit)
  ["VND100", { currency: "VND", mul: 1n, div: 100n }], // dong x 100
]);

/**
 * One provider amount in the order's currency code, as Ads Pilot minor units. Accepts an integer JSON number or a string of
 * digits, never negative; `PHP` x100, `PHP100` as is, `VND` as is, `VND100` /100 only when exact. Any other or missing code:
 * unknown_currency.
 */
export function normalizeMoney(amount: unknown, currencyRaw: unknown): { minor: Minor; currency: string } | { state: "unknown_currency" | "bad_amount" } {
  const unit = typeof currencyRaw === "string" ? CURRENCIES.get(currencyRaw) : undefined;
  if (!unit) return { state: "unknown_currency" };
  let n: bigint;
  // no provider sign convention is verified: a negative amount is refused, never read as a deduction
  if (typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0) n = BigInt(amount);
  else if (typeof amount === "string" && /^\d+$/.test(amount)) n = BigInt(amount);
  else return { state: "bad_amount" };
  if (n % unit.div !== 0n) return { state: "bad_amount" };
  return { minor: ((n * unit.mul) / unit.div) as Minor, currency: unit.currency };
}

const TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z?$/;

/** A Pancake time, read as UTC whether or not it ends in `Z`. Anything else (another form, an impossible date) is null, never "now". */
export function parsePosTime(v: unknown): Date | null {
  if (typeof v !== "string") return null;
  const m = TIME.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || t.getUTCHours() !== h || t.getUTCMinutes() !== mi || t.getUTCSeconds() !== s) return null;
  return t;
}

const present = (v: unknown) => v !== undefined && v !== null && v !== "";
/** An id or code as text, exactly as given: a non-empty string, or a safe integer's digits. */
function idText(v: unknown): string | null {
  if (typeof v === "string") return v === "" ? null : v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  return null;
}
function intOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "string" && /^-?\d{1,15}$/.test(v)) return Number(v);
  return null;
}
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The parts of a landing link that may be kept: host, the five allow-listed utm parameters, whether fbclid was there. */
function readLink(v: unknown): { host: string | null; fbclid: boolean; utm: Partial<Record<(typeof UTM)[number], string>> } {
  if (typeof v !== "string" || v === "") return { host: null, fbclid: false, utm: {} };
  try {
    const u = new URL(v);
    const utm: Partial<Record<(typeof UTM)[number], string>> = {};
    for (const k of UTM) {
      const val = u.searchParams.get(`utm_${k}`);
      if (val) utm[k] = val;
    }
    return { host: u.hostname || null, fbclid: u.searchParams.has("fbclid"), utm };
  } catch {
    return { host: null, fbclid: /[?&#]fbclid=/i.test(v), utm: {} };
  }
}

/** The raw text of an amount field for the diagnostic: a number or a numeral only, else a type label (provider text never rides along). */
function rawAmount(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "[number]";
  if (typeof v === "string") return /^-?\d+(\.\d+)?$/.test(v) ? v : "[text]";
  if (typeof v === "object") return "[object]";
  return `[${typeof v}]`;
}

type Money = { ok: true; amounts: NormalizedOrder["amounts"]; refunds: NormalizedOrder["refunds"]; currency: string } | { ok: false; state: "unknown_currency" | "bad_amount" };

function readMoney(raw: RawOrder, ctx: NormalizeCtx, unparsed: () => void): Money {
  const code = raw[F.currency];
  const values = new Map<string, Minor | undefined>();
  let currency: string | null = null;
  const probe = normalizeMoney(0, code);
  if ("state" in probe) return { ok: false, state: "unknown_currency" };
  currency = probe.currency;
  for (const f of AMOUNT_FIELDS) {
    if (!present(raw[f])) {
      values.set(f, undefined);
      continue;
    }
    const m = normalizeMoney(raw[f], code);
    if ("state" in m) return { ok: false, state: m.state };
    values.set(f, m.minor);
  }
  const refunds: NormalizedOrder["refunds"] = [];
  const list = raw[ctx.refundField];
  if (present(list)) {
    if (!Array.isArray(list)) return { ok: false, state: "bad_amount" };
    for (const r of list) {
      if (!isObject(r)) return { ok: false, state: "bad_amount" };
      const id = idText(r[F.refundId]);
      const m = normalizeMoney(r[F.refundAmount], code);
      if (id === null || "state" in m) return { ok: false, state: "bad_amount" };
      const at = parsePosTime(r[F.refundAt]);
      if (present(r[F.refundAt]) && !at) unparsed();
      refunds.push({ id, amount: m.minor, at });
    }
  }
  const v = (f: string) => values.get(f) ?? null;
  const price = v(F.price);
  const discount = v(F.discount);
  // merchandise is never guessed: the after-discount price, else price minus discount (absent discount: 0), else null
  const merchandise = v(F.merchandise) ?? (price === null ? null : ((price - (discount ?? 0n)) as Minor));
  // a discount larger than the price is not a sale we can value
  if (merchandise !== null && merchandise < 0n) return { ok: false, state: "bad_amount" };
  const shippingCharged = v(F.shipping);
  const total = merchandise === null ? null : ((merchandise + (shippingCharged ?? 0n)) as Minor);
  return {
    ok: true,
    currency,
    refunds,
    amounts: {
      merchandise,
      discount,
      shippingCharged,
      total,
      // money_to_collect is only ever COD due
      codDue: v(F.cod) ?? v(F.codFallback),
      prepaid: v(F.prepaid) ?? v(F.prepaidFallback),
      courierFee: v(F.courierFee),
    },
  };
}

function paymentKind(a: NormalizedOrder["amounts"], prepaidVerified: boolean): NormalizedOrder["paymentKind"] {
  if (a.prepaid !== null && a.prepaid > 0n) {
    // which fields prove a captured prepayment is UNVERIFIED until the shop's diagnostic confirms them (design 10.2)
    if (!prepaidVerified || a.total === null) return "unknown";
    return a.prepaid >= a.total ? "prepaid" : "mixed";
  }
  if (a.codDue !== null && a.codDue > 0n) return "cod";
  return "unknown";
}

/** A Pancake order in the ledger's shape, or a refusal: an order of another shop, or one without an id. */
export function normalizeOrder(raw: RawOrder, ctx: NormalizeCtx): NormalizedOrder | { refused: "wrong_shop" | "no_id" } {
  if (present(raw[F.shop]) && idText(raw[F.shop]) !== ctx.shopId) return { refused: "wrong_shop" };
  const externalId = idText(raw[F.id]);
  if (externalId === null) return { refused: "no_id" };

  let timeState: NormalizedOrder["timeState"] = "ok";
  const unparsed = () => void (timeState = "unparsed");
  const time = (v: unknown) => {
    const t = parsePosTime(v);
    if (present(v) && !t) unparsed();
    return t;
  };
  const placedAt = time(raw[F.placed]);
  const sourceUpdatedAt = time(raw[F.updated]);
  const statusHistory: NormalizedOrder["statusHistory"] = [];
  const history = raw[F.history];
  if (Array.isArray(history))
    for (const h of history) {
      if (!isObject(h)) continue;
      const code = intOrNull(h[F.historyStatus]);
      if (code !== null) statusHistory.push({ code, at: time(h[F.historyAt]) });
    }

  const related = raw[F.related];
  const relatedExternalIds = Array.isArray(related) ? related.map(idText).filter((x): x is string => x !== null) : [];
  let kind: NormalizedOrder["kind"] = "sale";
  if (relatedExternalIds.length > 0) kind = "return";
  else {
    const rule = ctx.kindRules.find((r) => idText(raw[r.field]) === r.equals);
    if (rule) kind = rule.kind;
  }

  const currencyRaw = typeof raw[F.currency] === "string" && raw[F.currency] !== "" ? (raw[F.currency] as string) : null;
  const money = readMoney(raw, ctx, unparsed);
  const empty = { merchandise: null, discount: null, shippingCharged: null, total: null, codDue: null, prepaid: null, courierFee: null };
  const amounts = money.ok ? money.amounts : empty;
  const rawAmounts: Record<string, string | null> = {};
  for (const f of AMOUNT_FIELDS) {
    const v = raw[f];
    rawAmounts[f] = rawAmount(v);
  }

  const link = readLink(raw[F.link]);
  const utm = (field: string, k: (typeof UTM)[number]) => idText(raw[field]) ?? link.utm[k] ?? null;
  const tags: string[] = [];
  const rawTags = raw[F.tags];
  if (Array.isArray(rawTags))
    for (const t of rawTags) {
      if (tags.length >= MAX_TAGS) break;
      const name = isObject(t) ? t[F.tagName] : t;
      if (typeof name === "string" && name !== "") tags.push(name);
    }

  const removed = raw[F.removed];
  return {
    externalId,
    displayRef: idText(raw[F.display]),
    systemRef: idText(raw[F.system]),
    kind,
    statusCode: intOrNull(raw[F.status]),
    removed: removed === true || removed === 1 || removed === "true",
    placedAt,
    sourceUpdatedAt,
    timeState,
    statusHistory,
    currency: money.ok ? money.currency : null,
    currencyRaw,
    moneyState: money.ok ? "ok" : money.state,
    amounts,
    refunds: money.ok ? money.refunds : [],
    rawAmounts,
    paymentKind: money.ok ? paymentKind(amounts, ctx.prepaidVerified) : "unknown",
    evidence: {
      adId: idText(raw[F.adId]),
      utmSource: utm(F.utmSource, "source"),
      utmMedium: utm(F.utmMedium, "medium"),
      utmCampaign: utm(F.utmCampaign, "campaign"),
      utmTerm: utm(F.utmTerm, "term"),
      utmContent: utm(F.utmContent, "content"),
      postId: idText(raw[F.postId]),
      pageId: idText(raw[F.pageId]),
      hasConversation: idText(raw[F.conversation]) !== null,
      hasFbclid: link.fbclid,
      linkHost: link.host,
      sourceLabel: typeof raw[F.source] === "string" && raw[F.source] !== "" ? (raw[F.source] as string) : null,
      tags,
    },
    relatedExternalIds,
    fieldsSeen: [...TOP_LEVEL_FIELDS, ctx.refundField].filter((f, i, all) => all.indexOf(f) === i && raw[f] !== undefined).sort(),
    payloadSha256: hashObject(raw),
  };
}
