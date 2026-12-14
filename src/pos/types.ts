/**
 * The provider contract for sales attribution (design section 7.1). Everything outside src/pos/pancake and src/pos/sim.ts
 * talks to a point of sale only through these types. Money is bigint minor units, branded `Minor`, and only
 * src/pos/pancake/normalize.ts may make one from a provider amount.
 */
export type Minor = bigint & { readonly __minor: unique symbol };

/** A provider order as parsed JSON. Only ever built by `parseLossless`, so ids that are not safe integers are their source digits. */
export type RawOrder = Record<string, unknown> & { readonly __raw?: never };

export interface PosShopInfo {
  shopId: string;
  label: string;
  currencyRaw: string | null;
}

export interface PosListQuery {
  basis: "inserted_at" | "updated_at";
  from: Date;
  to: Date;
  page: number;
  pageSize: number;
  newestFirst?: boolean;
}

export interface PosListPage {
  orders: RawOrder[];
  page: number;
  totalPages: number;
  totalEntries: number;
}

export interface PosAdapter {
  shopInfo(): Promise<PosShopInfo>;
  listOrders(q: PosListQuery): Promise<PosListPage>;
  /** null when the provider says the order does not exist (404). */
  getOrder(orderId: string): Promise<RawOrder | null>;
}

export interface PosHooks {
  /** Called once per provider read, failures included: the endpoint template (`GET /shops/{shop}/orders`) and the HTTP status (0: no response). */
  afterCall?(endpoint: string, httpStatus: number): Promise<void>;
}

export type PosErrorKind = "auth" | "ip" | "permission" | "locked" | "rate" | "server" | "timeout" | "bad_json" | "redirect" | "other";

/**
 * Every provider failure. Its message is our own wording, `Pancake ${endpoint} failed: ${kind}`; it carries no URL, no
 * `cause` and never the provider's own message (for error 114 that message holds an IP address).
 */
export class PosApiError extends Error {
  readonly status: number;
  readonly errorCode: number | null;
  readonly endpoint: string;
  readonly kind: PosErrorKind;
  readonly retryAfterMs: number | null;
  constructor(o: { status: number; errorCode?: number | null; endpoint: string; kind: PosErrorKind; retryAfterMs?: number | null }) {
    super(`Pancake ${o.endpoint} failed: ${o.kind}`);
    this.name = "PosApiError";
    this.status = o.status;
    this.errorCode = o.errorCode ?? null;
    this.endpoint = o.endpoint;
    this.kind = o.kind;
    this.retryAfterMs = o.retryAfterMs ?? null;
  }
}

export interface KindRule {
  field: string;
  equals: string;
  kind: "return" | "exchange" | "replacement";
}

export interface NormalizeCtx {
  shopId: string;
  kindRules: KindRule[];
  refundField: string;
  prepaidVerified: boolean;
}

export interface NormalizedOrder {
  externalId: string;
  displayRef: string | null;
  systemRef: string | null;
  kind: "sale" | "return" | "exchange" | "replacement" | "unknown";
  statusCode: number | null;
  removed: boolean;
  placedAt: Date | null;
  sourceUpdatedAt: Date | null;
  timeState: "ok" | "unparsed";
  statusHistory: Array<{ code: number; at: Date | null }>;
  currency: string | null;
  currencyRaw: string | null;
  moneyState: "ok" | "unknown_currency" | "bad_amount";
  amounts: {
    merchandise: Minor | null;
    discount: Minor | null;
    shippingCharged: Minor | null;
    total: Minor | null;
    codDue: Minor | null;
    prepaid: Minor | null;
    courierFee: Minor | null;
  };
  refunds: Array<{ id: string; amount: Minor; at: Date | null }>;
  rawAmounts: Record<string, string | null>;
  paymentKind: "cod" | "prepaid" | "mixed" | "unknown";
  evidence: {
    adId: string | null;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmTerm: string | null;
    utmContent: string | null;
    postId: string | null;
    pageId: string | null;
    hasConversation: boolean;
    hasFbclid: boolean;
    linkHost: string | null;
    sourceLabel: string | null;
    tags: string[];
  };
  relatedExternalIds: string[];
  fieldsSeen: string[];
  payloadSha256: string;
}
