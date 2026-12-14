/**
 * Pancake status codes and the stages they map to (design 10.1). Version 1 is the code constant below; per-connection
 * overrides are not built (none of the four uncertain codes, 11, 12, 13 and 20, affects kept purchases or money).
 */
export type Stage =
  | "placed" | "confirmed" | "shipped" | "delivered" | "collected" | "returning" | "partial_return" | "returned" | "canceled" | "removed" | "unknown";

export const STATUS_MAP_V1: Record<number, Stage> = {
  0: "placed", // New
  17: "placed", // Waiting for confirmation
  11: "placed", // Restocking
  20: "placed", // Purchased
  1: "confirmed", // Confirmed
  12: "confirmed", // Wait for printing
  13: "confirmed", // Printed
  8: "confirmed", // Packaging
  9: "confirmed", // Waiting for pick up
  2: "shipped", // Shipped
  3: "delivered", // Received
  16: "collected", // Collected money: shown as "Collected (per POS status)"
  4: "returning", // Returning
  15: "partial_return", // Partial return
  5: "returned", // Returned
  6: "canceled", // Canceled
  7: "removed", // Deleted recently
};

/** The stage of a status code; a missing or unlisted code is `unknown` ("Status not recognised"), never a guess. */
export function stageOf(code: number | null): Stage {
  if (code === null || !Object.hasOwn(STATUS_MAP_V1, code)) return "unknown";
  return STATUS_MAP_V1[code];
}

/** The groups the screens show. Each order is in exactly one, by its current stage. */
export type Group = "Placed" | "Confirmed" | "Shipped" | "Delivered" | "Collected" | "Canceled" | "Returned" | "Status not recognised";

export const GROUP_OF: Record<Stage, Group> = {
  placed: "Placed",
  confirmed: "Confirmed",
  shipped: "Shipped",
  delivered: "Delivered",
  collected: "Collected",
  returning: "Returned", // line "on the way back"
  partial_return: "Returned", // line "partly returned"
  returned: "Returned",
  canceled: "Canceled",
  removed: "Canceled", // line "deleted in POS"
  unknown: "Status not recognised",
};
