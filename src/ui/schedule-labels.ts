/** Owner-facing names for schedule states. "Delivering" is only ever shown with observed Insights evidence. */
export const ITEM_LABEL: Record<string, string> = {
  draft: "Draft (Claude preparing)",
  awaiting_capacity: "Waiting for a free slot",
  review_pending: "Awaiting your approval",
  queued: "Approved, sending to Meta",
  paused_draft_verified: "Paused draft verified (activation off)",
  meta_scheduled: "Meta schedule confirmed",
  eligible: "Eligible to deliver",
  delivering: "Delivering (seen in Insights)",
  completed: "Completed",
  missed: "Missed window",
  held: "Held for you",
  cancelled: "Cancelled",
  failed: "Failed",
  excluded: "Excluded",
};
export const ITEM_TONE: Record<string, "ok" | "warn" | "stop" | "neutral"> = {
  draft: "neutral", awaiting_capacity: "neutral", review_pending: "warn", queued: "warn", paused_draft_verified: "neutral", meta_scheduled: "ok", eligible: "ok",
  delivering: "ok", completed: "neutral", missed: "stop", held: "stop", cancelled: "neutral", failed: "stop", excluded: "neutral",
};
export const BATCH_LABEL: Record<string, string> = {
  preparing: "Claude preparing", awaiting_approval: "Awaiting approval", approved: "Approved", scheduling: "Sending to Meta", scheduled: "Scheduled",
  partially_failed: "Partly failed", cancelled: "Cancelled", completed: "Completed", failed: "Failed",
};
