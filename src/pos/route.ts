import type { NormalizedOrder } from "@/pos/types";

/**
 * How an order entered the shop (design 8.3), from the evidence on the order alone. Deterministic and versioned: the
 * ledger stores the result in `pos_orders.route_key`; per-connection route settings live in src/attribution/routes.ts.
 * How a given shop marks each kind is UNVERIFIED until its diagnostic has been read.
 */
export type RouteKey = "form" | "chat" | "manual" | "marketplace" | "unknown";

export const ROUTE_RULE_VERSION = 1;

/** A shop order source naming a marketplace. */
export const MARKETPLACE_SOURCES = /shopee|lazada|tiktok/i;

/**
 * Version 1, first rule that holds: a marketplace source → `marketplace`; a conversation → `chat`; a landing link host or
 * any utm value → `form`; none of these → `manual`. An ad id, a post id, a page id, fbclid or a tag alone is not a route.
 */
export function classifyRoute(e: NormalizedOrder["evidence"]): RouteKey {
  if (e.sourceLabel !== null && MARKETPLACE_SOURCES.test(e.sourceLabel)) return "marketplace";
  if (e.hasConversation) return "chat";
  if (e.linkHost !== null || [e.utmSource, e.utmMedium, e.utmCampaign, e.utmTerm, e.utmContent].some((v) => v !== null && v !== "")) return "form";
  return "manual";
}
