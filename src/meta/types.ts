/**
 * The adapter contract. The dashboard never calls this directly: only jobs (reads) and the
 * deterministic execution service (writes) do. Models never receive a token or this interface.
 */
export type ObjectLevel = "campaign" | "adset" | "ad" | "creative";
export type AssetKind = "business" | "ad_account" | "page" | "ig_account" | "dataset" | "lead_form";

export interface TokenInfo {
  valid: boolean;
  userId: string | null;
  userName: string | null;
  scopes: string[];
  expiresAt: Date | null;
  dataAccessExpiresAt: Date | null;
  type: "user" | "system_user";
}

export interface DiscoveredAsset {
  kind: AssetKind;
  metaId: string;
  name: string;
  businessMetaId?: string | null;
  parentMetaId?: string | null;
  relationship?: "owned" | "client" | "shared" | "personal";
  currency?: string | null;
  timezoneName?: string | null;
  accountStatus?: number | null;
  disableReason?: number | null;
  tasks?: string[];
  canAdvertise?: boolean | null;
  details?: Record<string, unknown>;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface MetaObjectSnapshot {
  level: ObjectLevel;
  metaId: string;
  accountMetaId: string;
  parentMetaId: string | null;
  campaignMetaId: string | null;
  name: string;
  objective?: string | null;
  status: string | null;
  effectiveStatus: string | null;
  dailyBudgetMinor: bigint | null;
  lifetimeBudgetMinor: bigint | null;
  budgetRemainingMinor?: bigint | null;
  spendCapMinor?: bigint | null;
  bidStrategy?: string | null;
  optimizationGoal?: string | null;
  conversionEvent?: string | null;
  specialAdCategories?: string[];
  placements?: Record<string, unknown>;
  startTime?: Date | null;
  endTime?: Date | null;
  reviewFeedback?: Record<string, unknown> | null;
  issuesInfo?: unknown[] | null;
  pageMetaId?: string | null;
  linkUrl?: string | null;
  updatedTime?: Date | null;
}

export interface AccountInfo {
  metaId: string;
  name: string;
  currency: string;
  timezoneName: string;
  accountStatus: number;
  disableReason: number | null;
  spendCapMinor: bigint | null;
  amountSpentMinor: bigint | null;
}

export interface InsightRow {
  level: "account" | "campaign" | "adset" | "ad";
  objectMetaId: string;
  date: string; // YYYY-MM-DD account-local
  currency: string;
  spendMinor: bigint | null;
  impressions: bigint | null;
  reach: bigint | null;
  outboundClicks: bigint | null;
  linkClicks: bigint | null;
  landingPageViews: bigint | null;
  video3sPlays: bigint | null;
  videoThruplays: bigint | null;
  videoP25: bigint | null;
  videoP50: bigint | null;
  videoP75: bigint | null;
  videoP95: bigint | null;
  videoP100: bigint | null;
  actions: Record<string, number>;
  actionValuesMinor: Record<string, string>;
  unavailable: string[];
}

export interface WindowReach {
  objectMetaId: string;
  reach: bigint | null;
  frequencyMilli: bigint | null;
}

export interface CampaignSpec {
  name: string;
  objective: string; // e.g. OUTCOME_SALES, OUTCOME_LEADS
  specialAdCategories: string[];
  specialAdCategoryCountries?: string[];
  buyingType?: "AUCTION";
  dailyBudgetMinor?: bigint | null; // set only for campaign-level (CBO) budgets
  bidStrategy?: string;
  clientRef: string;
}

export interface AdSetSpec {
  name: string;
  campaignId: string;
  dailyBudgetMinor?: bigint | null; // ad-set level budget (ABO)
  optimizationGoal: string; // OFFSITE_CONVERSIONS, LEAD_GENERATION, ...
  billingEvent: string; // IMPRESSIONS
  promotedObject: Record<string, string>; // {pixel_id, custom_event_type} or {page_id}
  targeting: Record<string, unknown>;
  startTime?: string;
  endTime?: string;
  clientRef: string;
}

export interface CreativeSpec {
  name: string;
  pageId: string;
  instagramUserId?: string | null;
  videoId: string;
  thumbnailUrl?: string | null;
  primaryText: string;
  headline: string;
  description: string;
  ctaType: string;
  linkUrl: string;
  /** Meta url_tags, e.g. utm_source=facebook&utm_content={{ad.id}} (dynamic parameters). */
  urlTags?: string;
  clientRef: string;
}

export interface AdSpec {
  name: string;
  adsetId: string;
  creativeId: string;
  clientRef: string;
}

export interface VideoUploadInput {
  name: string;
  /** A short-lived signed URL readable by Meta (file_url) or a local path for chunked upload. */
  fileUrl?: string;
  filePath?: string;
  sizeBytes: number;
  clientRef: string;
}

export interface MetaAdapter {
  readonly kind: "demo" | "graph";
  debugToken(): Promise<TokenInfo>;
  /** Paginated discovery; pass the returned cursor back to continue (checkpointed by the job). */
  discoverAssets(kind: AssetKind, cursor: string | null, parentMetaId?: string): Promise<Page<DiscoveredAsset>>;
  getAccount(adAccountId: string): Promise<AccountInfo>;
  /** Verify that a Page (and optional IG identity) can be used to advertise from this ad account. */
  verifyIdentity(adAccountId: string, pageId: string, igId?: string | null): Promise<{ ok: boolean; detail: string }>;
  verifyDataset(adAccountId: string, datasetId: string): Promise<{ ok: boolean; detail: string; lastFiredAt?: Date | null }>;

  listObjects(adAccountId: string, level: ObjectLevel, cursor: string | null): Promise<Page<MetaObjectSnapshot>>;
  getObject(level: ObjectLevel, metaId: string): Promise<MetaObjectSnapshot>;
  /** Find an object created with this client reference (name tag) to reconcile ambiguous writes. */
  findByClientRef(adAccountId: string, level: ObjectLevel | "video", clientRef: string): Promise<string | null>;

  getInsightsDaily(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<InsightRow[]>;
  getWindowReach(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<WindowReach[]>;

  uploadVideo(adAccountId: string, input: VideoUploadInput): Promise<{ videoId: string }>;
  getVideoStatus(videoId: string): Promise<{ status: "processing" | "ready" | "error"; detail?: string }>;
  createCampaign(adAccountId: string, spec: CampaignSpec): Promise<{ id: string }>;
  createAdSet(adAccountId: string, spec: AdSetSpec): Promise<{ id: string }>;
  createCreative(adAccountId: string, spec: CreativeSpec): Promise<{ id: string }>;
  createAd(adAccountId: string, spec: AdSpec): Promise<{ id: string }>;
  setStatus(level: ObjectLevel, metaId: string, status: "ACTIVE" | "PAUSED"): Promise<void>;
  setDailyBudget(level: "campaign" | "adset", metaId: string, dailyBudgetMinor: bigint): Promise<void>;
  /** Ad set native schedule (start_time / end_time, ISO 8601 with offset). Start can only change before delivery starts. */
  setAdSetSchedule(adsetId: string, startTime: string | null, endTime: string | null): Promise<void>;
  getPreview(creativeId: string, adFormat: string): Promise<{ html: string } | null>;
}

export function adsManagerUrl(adAccountId: string, level: ObjectLevel | "account", metaId?: string): string {
  const act = adAccountId.replace(/^act_/, "");
  const base = `https://adsmanager.facebook.com/adsmanager/manage`;
  switch (level) {
    case "campaign":
      return `${base}/campaigns?act=${act}&selected_campaign_ids=${metaId}`;
    case "adset":
      return `${base}/adsets?act=${act}&selected_adset_ids=${metaId}`;
    case "ad":
      return `${base}/ads?act=${act}&selected_ad_ids=${metaId}`;
    default:
      return `${base}/campaigns?act=${act}`;
  }
}
