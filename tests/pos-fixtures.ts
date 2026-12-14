import { readFileSync } from "node:fs";
import path from "node:path";
import { SHOP_A } from "./pos-helpers";
import type { NormalizeCtx, RawOrder } from "@/pos/types";
import { parseLossless } from "@/pos/pancake/normalize";

/**
 * Synthetic Pancake orders for the sales attribution tests (Task 2). Written once and not edited again: a later task keeps
 * its own helpers in its own test file. Nothing here is real; the repository is public.
 */

/** A 17-digit order id: more than a JavaScript number can hold exactly. */
export const BIG_ID = "12345678901234567";

/** Normalising for shop A: no kind rules, refunds under `refunds`, prepaid fields not verified. */
export const NCTX_A: NormalizeCtx = { shopId: SHOP_A, kindRules: [], refundField: "refunds", prepaidVerified: false };

const DEFAULT_TIME = "2026-12-01T04:00:00";

/**
 * A synthetic Pancake order: shop A, `order_currency` "PHP", status 0, `inserted_at` and `updated_at` zone-less UTC
 * (2026-12-01 04:00, noon in Manila), overridden by `o`. Built through parseLossless, as a provider response is.
 */
export function order(o: Partial<Record<string, unknown>> & { id: string }): RawOrder {
  return parseLossless(JSON.stringify({ shop_id: SHOP_A, order_currency: "PHP", status: 0, inserted_at: DEFAULT_TIME, updated_at: DEFAULT_TIME, ...o })) as RawOrder;
}

/**
 * The 30 list rows of tests/fixtures/pos/orders.json (the offline contract for Pancake's field names), read through
 * parseLossless. Rows 1-8: form orders of AD_A (ad_id and p_utm_content); 9-15: AD_B (row 15 in currency "XXX"); 16-18:
 * a link and no id; 19-20: an unresolved `{{ad.id}}`; 21: ad_id "abc"; 22-23: ads never in a mirror; 24-25: ad_id AD_A
 * with p_utm_content AD_B; 26: a Shopee order; 27-29: no link, no utm, no conversation; 30: shop B. Every row carries the
 * planted MARKER_ customer fields.
 */
export function fixtureOrders(): RawOrder[] {
  return parseLossless(readFileSync(path.resolve(import.meta.dirname, "fixtures", "pos", "orders.json"), "utf8")) as RawOrder[];
}
