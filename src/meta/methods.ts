import type { MetaAdapter } from "./types";

/**
 * Every adapter method, read or write. The record is keyed by the adapter interface, so a method added to MetaAdapter must
 * be classified here before this compiles. The cutoff's refresh refuses anything not listed as a read (src/cycle/freshness.ts),
 * and every method listed as a write is journaled at the adapter boundary (src/meta/journal.ts).
 */
export const ADAPTER_METHODS: Record<Exclude<keyof MetaAdapter, "kind">, "read" | "write"> = {
  debugToken: "read", discoverAssets: "read", getAccount: "read", verifyIdentity: "read", verifyDataset: "read",
  listObjects: "read", getObject: "read", findByClientRef: "read", getInsightsDaily: "read", getWindowReach: "read", getWindowReachMulti: "read",
  uploadVideo: "write", getVideoStatus: "read", createCampaign: "write", createAdSet: "write", createCreative: "write", uploadImage: "write",
  getCreative: "read", createAd: "write", setStatus: "write", setDailyBudget: "write", setAdSetSchedule: "write", getPreview: "read",
  listAdsHistory: "read", listCreatives: "read", listAdImages: "read", listAdVideos: "read", listPagePosts: "read", getPost: "read",
  listCustomAudiences: "read", getCustomAudience: "read", searchInterests: "read", validateInterests: "read", createLookalike: "write",
  createWebsiteAudience: "write", findAudienceByClientRef: "read", getTargetingSentence: "read", deliveryEstimate: "read", mediaSource: "read",
  listPublishedPosts: "read", listInstagramMedia: "read", getInstagramMedia: "read", getOrganicNumbers: "read",
  listAccountActivity: "read",
};

/** The adapter methods that write to Meta. */
export const WRITE_METHODS = (Object.keys(ADAPTER_METHODS) as Array<keyof typeof ADAPTER_METHODS>).filter((k) => ADAPTER_METHODS[k] === "write");
