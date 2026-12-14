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
  /** Ad sets: the targeting Meta stored (read back after a write; includes Advantage audience settings). */
  targeting?: Record<string, unknown> | null;
  startTime?: Date | null;
  endTime?: Date | null;
  reviewFeedback?: Record<string, unknown> | null;
  issuesInfo?: unknown[] | null;
  pageMetaId?: string | null;
  linkUrl?: string | null;
  updatedTime?: Date | null;
  /** Ads only: the creative the ad uses, and when the ad was made. */
  creativeMetaId?: string | null;
  createdTime?: Date | null;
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
  /** All clicks (any part of the ad). Optional: older fixtures do not report it. */
  clicks?: bigint | null;
  actions: Record<string, number>;
  actionValuesMinor: Record<string, string>;
  unavailable: string[];
}

export interface WindowReach {
  objectMetaId: string;
  reach: bigint | null;
  frequencyMilli: bigint | null;
}

/** One exact reach window (reach is de-duplicated by Meta only within the window asked for). */
export interface ReachWindow {
  since: string;
  until: string;
}
export type WindowReachRow = WindowReach & ReachWindow;

/** How a daily Insights read is made and resumed. Every field is optional: with none, a report is submitted and polled. */
export interface InsightsReadOptions {
  /** auto (default): one plain GET when `expectedRows` says the result is small, else an asynchronous report. */
  mode?: "auto" | "sync" | "async";
  /** Rows the last read of this report returned, scaled to this date range. Unknown means "not small". */
  expectedRows?: number;
  /** A report run submitted earlier for exactly this request and not read to the end: it is polled, not submitted again. */
  pendingRunId?: string | null;
  /** Called with Meta's report id right after a report is submitted, so an interrupted read can resume it. */
  onReportStarted?: (reportRunId: string) => Promise<void>;
  /** Called when a report was read to the end, or when Meta said it failed or no longer has it. */
  onReportSettled?: (reportRunId: string, outcome: "done" | "failed") => Promise<void>;
  /** Stop waiting at this time (epoch ms). The run stays pending; the next call with `pendingRunId` resumes it. */
  deadlineMs?: number;
  /** How the read went, for choosing next time. */
  onRead?: (info: { mode: "sync" | "async"; ms: number; rows: number }) => void;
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
  /** Lifetime budget for the ad set; needs an end time. Never set together with a daily budget. */
  lifetimeBudgetMinor?: bigint | null;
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
  /** A video ad: the uploaded video id. */
  videoId?: string | null;
  /** Video ads: the cover image hash (an uploaded image). Image ads: the ad image itself. */
  imageHash?: string | null;
  /** Reuse an existing Page post as the ad (keeps the post's id and engagement). Copy fields are then ignored. */
  objectStoryId?: string | null;
  /**
   * Reuse an Instagram post as the ad from its own media id; needs `instagramUserId`. Never together with `objectStoryId`,
   * `videoId` or `imageHash` (no Facebook id is derived from it, nothing is uploaded). Copy fields are then ignored.
   */
  sourceInstagramMediaId?: string | null;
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


// ------------------------------------------------------------------------------- creative library (read only)

export type MediaKey = { kind: "video" | "image"; key: string };

export interface CreativeInfo {
  metaId: string;
  accountMetaId: string;
  name: string;
  status: string | null;
  objectType: string | null;
  primaryText: string | null;
  headline: string | null;
  description: string | null;
  ctaType: string | null;
  linkUrl: string | null;
  objectStoryId: string | null;
  effectiveObjectStoryId: string | null;
  /** The Instagram media the creative reuses (source_instagram_media_id), when it reuses one. */
  sourceInstagramMediaId?: string | null;
  /**
   * The Page the story belongs to, when the adapter knows it. Meta's story ids are "<page id>_<post id>" with numeric
   * ids, so the part before the first "_" is the Page; the demo's Page ids contain "_" themselves and say it here.
   */
  storyPageId?: string | null;
  videoId: string | null;
  imageHash: string | null;
  /** Video ads: the hash of the cover image set on the video (read back to verify the chosen cover). */
  coverHash?: string | null;
  thumbnailUrl: string | null;
  /** Every image and video the creative can show (carousel cards, asset feed options). */
  media: MediaKey[];
  /** More than one image or video: Meta does not split its results per asset. */
  isMultiAsset: boolean;
}

export interface MediaImage {
  hash: string;
  name: string;
  url: string | null;
  width: number | null;
  height: number | null;
  originalWidth: number | null;
  originalHeight: number | null;
  createdTime: Date | null;
}

export interface MediaVideo {
  id: string;
  title: string;
  thumbnailUrl: string | null;
  durationMs: number | null;
  createdTime: Date | null;
}

export interface PagePost {
  id: string;
  pageMetaId: string;
  message: string | null;
  createdTime: Date | null;
  pictureUrl: string | null;
  mediaType: "video" | "image" | "other";
  videoId: string | null;
  permalink: string | null;
  /** From promotable_posts (include_inline=true): dark posts created inside ads have isPublished false. */
  isPublished?: boolean | null;
  isHidden?: boolean | null;
  eligibleForPromotion?: boolean | null;
  promotableId?: string | null;
  ctaType?: string | null;
  ctaLink?: string | null;
}

/** A post that can no longer be used: Meta says it is gone, or this connection may not read it. */
export interface PostGone {
  missing: "deleted" | "inaccessible";
  detail: string;
}

/** A custom or lookalike audience in an ad account. Counts are Meta's own approximate bounds (-1 or null = not given). */
export interface CustomAudienceInfo {
  id: string;
  name: string;
  subtype: string;
  approxLower: number | null;
  approxUpper: number | null;
  /** 200 ready; 300 too small; >= 400 not usable (Meta delivery_status). */
  deliveryStatus: number | null;
  /** 200 normal; 441 still being populated (ads can run); others are warnings or errors. */
  operationStatus: number | null;
  operationDetail: string | null;
  originAudienceId: string | null;
  ratio: number | null;
  retentionDays: number | null;
  pixelId: string | null;
  /** Customer-file (CRM list) audiences are never used unless the brand approved that list. */
  customerFile: boolean;
  /** The event the rule filters on, for website audiences (e.g. Purchase). */
  ruleEvent: string | null;
}

/** An interest from Meta's Targeting Search. Only ids that came back from Meta are ever used. */
export interface InterestResult {
  id: string;
  name: string;
  path: string[];
  audienceSize: number | null;
}

/** Meta's delivery estimate, shown only as Meta gives it; null values mean Meta gave none. */
export interface DeliveryEstimate {
  ready: boolean;
  mau: number | null;
  dau: number | null;
  lower: number | null;
  upper: number | null;
}

export interface LookalikeSpec { name: string; originAudienceId: string; ratio: number; startingRatio?: number; clientRef: string }
export interface WebsiteAudienceSpec { name: string; pixelId: string; retentionDays: number; event: string | null; clientRef: string }

/** A fresh, short-lived download address for a media file (Meta's CDN; it carries no token). */
export interface MediaSource {
  url: string;
  /** "original" only when Meta returns the uploaded file itself; videos come back as Meta's rendition. */
  quality: "original" | "rendition";
  mime: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
}

export interface HistoryPage<T> extends Page<T> {
  /** How many rows the whole list has, when Meta says (summary=total_count); null when it doesn't. */
  total?: number | null;
  /** Rows Meta returned on this page before any were skipped (defaults to items.length); progress counts these against total. */
  read?: number;
  /** Something Meta would not return, said in plain words (for the coverage report). */
  note?: string | null;
  /** Ad sets and campaigns of the listed ads (archived ones included), read in the same call. */
  parents?: MetaObjectSnapshot[];
}

// ------------------------------------------------------------------------------- organic inventory (read only)

export type OrganicPlatform = "facebook" | "instagram";
export type OrganicFormat = "image" | "video" | "carousel" | "other";

/** A published Page post or an Instagram media of the linked professional account. Captions are untrusted text. */
export interface OrganicPost {
  platform: OrganicPlatform;
  /** The Page post id or the Instagram media id, exactly as Meta gave it (immutable). */
  sourceId: string;
  /** The Page id or the Instagram account id. */
  ownerId: string;
  ownerName: string | null;
  format: OrganicFormat;
  /** Instagram's FEED, REELS or STORY; null for Facebook posts. */
  productType: string | null;
  caption: string | null;
  permalink: string | null;
  thumbnailUrl: string | null;
  /** The video or image the story shows, when Meta names it (two stories may show the same one). */
  mediaRef: string | null;
  /**
   * Instagram carousel cards. Facebook albums come back as `carousel` with NO children (subattachments are not read):
   * never use the child count for Facebook.
   */
  children: Array<{ id: string; format: "image" | "video" }>;
  publishedAt: Date | null;
  updatedAt: Date | null;
  isPublished: boolean | null;
  ctaType: string | null;
  ctaLink: string | null;
  eligibleForPromotion: boolean | null;
  ineligibleReason: string | null;
  /**
   * The single Instagram media read only (`getInstagramMedia`): the owner Meta itself reports for the media (`owner{id}`),
   * null when Meta does not return it (its availability is UNVERIFIED). `ownerId` stays the account the read was asked for.
   */
  metaOwnerId?: string | null;
}

/** Organic numbers of one post. `reach` is the denominator. null means Meta gave none (never zero); its name is in `unavailable`. */
export interface OrganicNumbers {
  sourceId: string;
  reach: bigint | null;
  views: bigint | null;
  /**
   * NOT the same measure on both platforms: Facebook is reactions only (post_reactions_by_type_total); Instagram is
   * total interactions (likes, comments, saves and shares). Compare engagements only within one platform.
   */
  engagements: bigint | null;
  saves: bigint | null;
  shares: bigint | null;
  clicks: bigint | null;
  unavailable: string[];
}

/** The organic figures, in the order `unavailable` lists them. */
export const ORGANIC_FIGURES = ["reach", "views", "engagements", "saves", "shares", "clicks"] as const;
export type OrganicFigure = (typeof ORGANIC_FIGURES)[number];
/**
 * Our figure → Meta's Page post insight metric (UNVERIFIED names). Facebook has no saves metric, and shares are not an
 * insight (only a post field this build does not read), so both are always unavailable for Facebook.
 */
export const FB_POST_METRICS: Readonly<Partial<Record<OrganicFigure, string>>> = { reach: "post_impressions_unique", views: "post_video_views", engagements: "post_reactions_by_type_total", clicks: "post_clicks" };
/** Our figure → Meta's Instagram media insight metric (UNVERIFIED names). Instagram has no clicks metric here. */
export const IG_MEDIA_METRICS: Readonly<Partial<Record<OrganicFigure, string>>> = { reach: "reach", views: "views", engagements: "total_interactions", saves: "saved", shares: "shares" };

/** The figures asked of Meta for a post: those the platform has, and views only for videos. Both adapters use this. */
export function askedFigures(platform: OrganicPlatform, format: OrganicFormat): OrganicFigure[] {
  const map = platform === "facebook" ? FB_POST_METRICS : IG_MEDIA_METRICS;
  return ORGANIC_FIGURES.filter((k) => map[k] && (k !== "views" || format === "video"));
}

/** A Facebook post attachment's media_type ("video", "photo", "album", anything else) as an organic format. */
export function attachmentFormat(mediaType: unknown): OrganicFormat {
  return mediaType === "video" ? "video" : mediaType === "photo" ? "image" : mediaType === "album" ? "carousel" : "other";
}

/**
 * The one mapping from a post's format and media to what a single-post read shows (PagePost): a video is "video" with its
 * video id, a photo or an album is "image" with no video id, anything else "other". Both the live single-post read and a
 * post's version from its organic record use it, so an unchanged post maps the same on both sides; both adapters use it.
 */
export function postMedia(format: OrganicFormat, mediaRef: string | null): { mediaType: "video" | "image" | "other"; videoId: string | null } {
  if (format === "video") return { mediaType: "video", videoId: mediaRef };
  return { mediaType: format === "image" || format === "carousel" ? "image" : "other", videoId: null };
}

// ------------------------------------------------------------------------------- account activity log (read only)

/**
 * One entry of Meta's account activity log (`GET act_x/activities`). Every text field is untrusted and length-bounded by
 * the adapter. Who made the edit (actor id or name) is never requested, and no object or application name is read.
 */
export interface AccountActivity {
  /** ISO, from event_time. */
  eventTime: string;
  /** Raw event_type, untrusted, at most 80 characters. */
  eventType: string;
  objectId: string | null;
  objectType: string | null;
  /** A second signal only (its meaning is UNVERIFIED): it never decides whose change an entry was. */
  applicationId: string | null;
  /** Raw JSON string, untrusted, at most 2,000 characters. */
  extraData: string | null;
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

  getInsightsDaily(adAccountId: string, level: InsightRow["level"], since: string, until: string, opts?: InsightsReadOptions): Promise<InsightRow[]>;
  getWindowReach(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<WindowReach[]>;
  /** Several exact reach windows for one level in one query. Each row says which window it belongs to. */
  getWindowReachMulti(adAccountId: string, level: InsightRow["level"], windows: ReachWindow[]): Promise<WindowReachRow[]>;

  uploadVideo(adAccountId: string, input: VideoUploadInput): Promise<{ videoId: string }>;
  getVideoStatus(videoId: string): Promise<{ status: "processing" | "ready" | "error"; detail?: string }>;
  createCampaign(adAccountId: string, spec: CampaignSpec): Promise<{ id: string }>;
  createAdSet(adAccountId: string, spec: AdSetSpec): Promise<{ id: string }>;
  createCreative(adAccountId: string, spec: CreativeSpec): Promise<{ id: string }>;
  /** Upload image bytes to the account's image library. Content-addressed: the same bytes return the same hash. */
  uploadImage(adAccountId: string, input: { bytes: Buffer; name: string }): Promise<{ hash: string; url: string | null }>;
  /** Read one creative back (copy, media, cover, story ids) to verify what Meta stored. */
  getCreative(adAccountId: string, creativeId: string): Promise<CreativeInfo>;
  createAd(adAccountId: string, spec: AdSpec): Promise<{ id: string }>;
  setStatus(level: ObjectLevel, metaId: string, status: "ACTIVE" | "PAUSED"): Promise<void>;
  setDailyBudget(level: "campaign" | "adset", metaId: string, dailyBudgetMinor: bigint): Promise<void>;
  /** Ad set native schedule (start_time / end_time, ISO 8601 with offset). Start can only change before delivery starts. */
  setAdSetSchedule(adsetId: string, startTime: string | null, endTime: string | null): Promise<void>;
  getPreview(creativeId: string, adFormat: string): Promise<{ html: string } | null>;

  /** Every ad in the account whatever its status (active, paused, archived, deleted where Meta still returns them). */
  listAdsHistory(adAccountId: string, cursor: string | null): Promise<HistoryPage<MetaObjectSnapshot>>;
  listCreatives(adAccountId: string, cursor: string | null): Promise<HistoryPage<CreativeInfo>>;
  listAdImages(adAccountId: string, cursor: string | null): Promise<HistoryPage<MediaImage>>;
  listAdVideos(adAccountId: string, cursor: string | null): Promise<HistoryPage<MediaVideo>>;
  /** Promotable posts of a Page, dark (ad-created) posts included. Needs pages_read_engagement; throws a permission error without it. */
  listPagePosts(pageId: string, cursor: string | null): Promise<HistoryPage<PagePost>>;
  /** One post, to validate reuse right before it is used. */
  getPost(pageId: string, postId: string): Promise<PagePost | PostGone>;
  listCustomAudiences(adAccountId: string, cursor: string | null): Promise<Page<CustomAudienceInfo>>;
  getCustomAudience(audienceId: string): Promise<CustomAudienceInfo>;
  /** Meta Targeting Search (type=adinterest). */
  searchInterests(adAccountId: string, q: string): Promise<InterestResult[]>;
  /** adinterestvalid by id: names change, ids are checked. */
  validateInterests(adAccountId: string, ids: string[]): Promise<Array<{ id: string; name: string; valid: boolean; audienceSize: number | null }>>;
  createLookalike(adAccountId: string, spec: LookalikeSpec): Promise<{ id: string }>;
  createWebsiteAudience(adAccountId: string, spec: WebsiteAudienceSpec): Promise<{ id: string }>;
  findAudienceByClientRef(adAccountId: string, clientRef: string): Promise<string | null>;
  /** The ad set's targeting as Meta describes it (targetingsentencelines). */
  getTargetingSentence(adsetId: string): Promise<string[]>;
  deliveryEstimate(adAccountId: string, targeting: Record<string, unknown>, optimizationGoal: string, promotedObject: Record<string, string> | null): Promise<DeliveryEstimate | null>;
  /** Where to download a media file now, or null when Meta no longer serves it. */
  mediaSource(adAccountId: string, kind: "video" | "image", key: string): Promise<MediaSource | null>;

  /** A Page's published posts (never dark or deleted ones), read with the Page's own token. Needs pages_read_engagement. */
  listPublishedPosts(pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>>;
  /** The media of the Instagram professional account linked to the Page. Needs instagram_basic. */
  listInstagramMedia(igUserId: string, pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>>;
  /** One Instagram media, or why it can no longer be used. */
  getInstagramMedia(igUserId: string, pageId: string, mediaId: string): Promise<OrganicPost | PostGone>;
  /** A post's organic numbers. A missing permission throws (never zeros). */
  getOrganicNumbers(platform: OrganicPlatform, ownerId: string, pageId: string, sourceId: string, format: OrganicFormat): Promise<OrganicNumbers>;

  /**
   * One page of the ad account's activity log, Meta's default window (one week, per Meta's docs). A cursor is followed only
   * when Meta returned one (an UNVERIFIED parameter). A next page without a cursor throws a PagingFault.
   */
  listAccountActivity(adAccountId: string, cursor: string | null): Promise<Page<AccountActivity>>;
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
