import type { Stage } from "@/pos/status";

/**
 * Collected, retained and kept (design 10.3). Pure functions over amounts the normaliser already turned into minor units:
 * nothing here multiplies or divides a provider amount, and nothing here turns a missing amount into zero.
 */

/** The adjustment kinds that lower what the shop keeps of a sale. Courier fees and shipping are costs, never in here. */
export const RETAINED_KINDS: ReadonlySet<string> = new Set(["refund", "partial_refund", "return_value"]);

/**
 * Collected merchandise plus the refund, partial_refund and return_value adjustments (each negative), never below zero: a
 * full refund removes the purchase, and shipping refunded with it is not merchandise. Null when nothing is collected, or
 * when the collected amount could not be read: "collected, amount pending" is never zero.
 */
export function retainedMinor(collectedMinor: bigint | null, adjustments: Array<{ kind: string; amountMinor: bigint }>): bigint | null {
  if (collectedMinor === null) return null;
  let v = collectedMinor;
  for (const a of adjustments) if (RETAINED_KINDS.has(a.kind)) v += a.amountMinor;
  return v < 0n ? 0n : v;
}

/** Stages in which a collected sale still counts: delivered only for a prepaid order (COD is collected at 16, not 3). */
const KEPT_STAGES: Record<string, ReadonlySet<Stage>> = {
  cod: new Set<Stage>(["collected", "partial_return"]),
  mixed: new Set<Stage>(["collected", "partial_return"]),
  prepaid: new Set<Stage>(["delivered", "collected", "partial_return"]),
};

/**
 * A kept purchase: a `sale` order that is collected, still in a fulfilled stage, and whose retained value is above zero.
 * A delivered COD order is "pending COD", not kept; a refund to zero, a return or a cancellation ends a kept purchase; an
 * unknown payment kind is never kept (its collection is pending reconciliation).
 */
export function isKept(o: { orderKind: string; stage: Stage; paymentKind: string; retainedMinor: bigint | null; collectedMinor: bigint | null }): boolean {
  if (o.orderKind !== "sale") return false;
  if (o.collectedMinor === null || o.retainedMinor === null || o.retainedMinor <= 0n) return false;
  return KEPT_STAGES[o.paymentKind]?.has(o.stage) ?? false;
}
