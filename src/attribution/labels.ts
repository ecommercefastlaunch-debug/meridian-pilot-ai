/**
 * Owner-facing words shared by the diagnostic (src/pos/diagnostic.ts, which re-exports them) and the report readers. A leaf
 * module on purpose: it imports nothing, so a reader can use these words without reaching the provider client.
 */
export type UnknownAdReason = "not_in_mirror" | "insights_not_synced" | "delivery_unknown";

/** The owner's words for each reason an ad is unknown (ruling T9-R6: three reasons, each labelled apart). */
export const UNKNOWN_AD_LABEL: Record<UnknownAdReason, string> = {
  not_in_mirror: "Not in Ads Pilot yet",
  insights_not_synced: "Waiting for Meta's numbers",
  delivery_unknown: "Ads Pilot cannot confirm the ad was running that day",
};

/** Ruling FW-R1: the headline ratios' labels (orders matched to Meta ads), and the label of every whole-shop total. */
export const MATCHED_CPP = "Collected CPP (orders matched to Meta ads)";
export const MATCHED_ROAS = "Collected ROAS (orders matched to Meta ads)";
export const WHOLE_SHOP = "Whole shop, all sources";

/** Final review M4: what a Pending COD amount is made of, and why it is withheld when an amount cannot be read. */
export type PendingCodBasis = "cod_due" | "merchandise" | "mixed";
export const PENDING_COD_BASIS: Record<PendingCodBasis, string> = {
  cod_due: "COD due",
  merchandise: "merchandise value",
  mixed: "COD due, or the merchandise value where COD due is missing",
};
export const PENDING_COD_UNREADABLE = "an amount could not be read";
/** Final review M5: a scope with no orders has no settled share. */
export const NO_ORDERS = "No orders";

/** Final review M12: Disconnect erases the key, so the owner types this word first (the server checks it). */
export const DISCONNECT_WORD = "DISCONNECT";
export const DISCONNECT_TYPED = `Type ${DISCONNECT_WORD} to erase this shop's key and stop reading it.`;
/** Final review M11: what the "Use Pancake for sales and profit" control does not change. */
export const AUTOPILOT_KEEPS_CRM = "Autopilot's decisions keep using the CRM figures until you approve that separately.";
