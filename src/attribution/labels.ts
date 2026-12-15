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
