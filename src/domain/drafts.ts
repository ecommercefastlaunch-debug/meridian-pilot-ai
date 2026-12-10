import type { Db } from "@/lib/db";
import { parseDecimalToMinor } from "@/lib/money";
import { effectivePolicy } from "./policy";

/**
 * The "New campaign" draft: one resumable record per person and brand, edited in three steps.
 * Nothing in a draft reaches Meta. Submitting runs the existing launch planner, which creates
 * everything paused, reads it back and waits for an explicit activation.
 */
export interface DraftData {
  offerId?: string;
  adAccountId?: string;
  dailyBudget?: string;
  durationDays?: string;
  destinationUrl?: string;
  variantIds?: string[];
  name?: string;
  nameEdited?: boolean;
}

export interface Draft {
  id: string;
  step: number;
  data: DraftData;
  updated_at: Date;
  status: string;
  launch_id: string | null;
}

export const DRAFT_FIELDS = ["offerId", "adAccountId", "dailyBudget", "durationDays", "destinationUrl", "variantIds", "name"] as const;
export type DraftField = (typeof DRAFT_FIELDS)[number];
/** The step where each field is edited, so a validation error can link straight to it. */
export const FIELD_STEP: Record<DraftField, 1 | 2 | 3> = { offerId: 1, adAccountId: 1, dailyBudget: 1, durationDays: 3, destinationUrl: 3, variantIds: 2, name: 3 };

export async function openDraft(db: Db, brandId: string, userId: string, draftId?: string | null): Promise<Draft | null> {
  if (draftId) {
    const [d] = await db<Draft[]>`select id, step, data, updated_at, status, launch_id from campaign_drafts where id = ${draftId} and brand_id = ${brandId} and created_by = ${userId}`;
    if (d) return d;
  }
  const [d] = await db<Draft[]>`select id, step, data, updated_at, status, launch_id from campaign_drafts where brand_id = ${brandId} and created_by = ${userId} and status = 'open' order by updated_at desc limit 1`;
  return d ?? null;
}

/** Merge only the fields a step submitted, so going Back or Next never loses what other steps hold. */
export function mergeDraft(prev: DraftData, submitted: Partial<Record<DraftField, string | string[]>>, fields: DraftField[]): DraftData {
  const next: DraftData = { ...prev };
  for (const f of fields) {
    const v = submitted[f];
    if (f === "variantIds") next.variantIds = Array.isArray(v) ? v.filter(Boolean) : v ? [v] : [];
    else if (f === "name") {
      const name = typeof v === "string" ? v.trim().slice(0, 200) : "";
      next.name = name || undefined;
      next.nameEdited = !!name;
    } else {
      const s = typeof v === "string" ? v.trim().slice(0, 300) : "";
      (next as Record<string, unknown>)[f] = s || undefined;
    }
  }
  return next;
}

export async function saveDraft(db: Db, brandId: string, userId: string, draftId: string | null, data: DraftData, step: number): Promise<string> {
  const s = Math.min(3, Math.max(1, Math.round(step)));
  if (draftId) {
    const [d] = await db<{ id: string }[]>`update campaign_drafts set data = ${db.json(data as never)}, step = ${s}, updated_at = now()
      where id = ${draftId} and brand_id = ${brandId} and created_by = ${userId} and status = 'open' returning id`;
    if (d) return d.id;
  }
  const [d] = await db<{ id: string }[]>`insert into campaign_drafts (brand_id, created_by, step, data) values (${brandId}, ${userId}, ${s}, ${db.json(data as never)}) returning id`;
  return d.id;
}

export interface DraftOffer {
  id: string;
  name: string;
  approved_urls: string[];
  default_page_meta_id: string | null;
  conversion_event: string | null;
  markets: string[];
  special_ad_category: string;
}
export interface DraftVariant {
  id: string;
  label: string;
  video_id: string;
  offer_id: string | null;
}
export interface DraftAccount {
  metaId: string;
  name: string | null;
  currency: string | null;
  timezone: string | null;
  connection: string;
}

export interface Resolved {
  offer: DraftOffer | null;
  account: DraftAccount | null;
  currency: string | null;
  budgetMinor: bigint | null;
  usesAllocation: boolean;
  durationDays: number;
  destination: string | null;
  variants: DraftVariant[];
  name: string;
  errors: Partial<Record<DraftField, string>>;
}

/** A readable default: offer, creative count and date. People can rename it on the Review step. */
export function suggestName(offer: DraftOffer | null, variants: DraftVariant[], today: string): string {
  const d = new Date(`${today}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const what = variants.length === 0 ? "test" : variants.length === 1 ? variants[0].label : `${variants.length} creatives`;
  return `${offer?.name ?? "New campaign"} · ${what} · ${d}`;
}

/**
 * Check a draft against the brand's own settings. Nothing is guessed: a missing Page, landing page,
 * conversion event, market or budget is an error that names what is missing and where to set it.
 * Special ad categories come only from the offer; an offer still marked "review required" blocks.
 */
export function resolveDraft(
  data: DraftData,
  ctx: { offers: DraftOffer[]; accounts: DraftAccount[]; variants: DraftVariant[]; allocationMinor: bigint | null; leadForm: boolean; today: string },
): Resolved {
  const errors: Resolved["errors"] = {};
  const offer = ctx.offers.find((o) => o.id === data.offerId) ?? (ctx.offers.length === 1 ? ctx.offers[0] : null);
  if (!offer) errors.offerId = ctx.offers.length ? "Choose the offer this campaign sells." : "Add an offer with approved claims in Settings, Brand and offers.";
  else {
    const missing = [
      !offer.default_page_meta_id ? "a Facebook Page" : null,
      !ctx.leadForm && !offer.conversion_event ? "a conversion event" : null,
      !offer.markets.length ? "a market (country)" : null,
      !offer.approved_urls.length && !ctx.leadForm ? "an approved landing page" : null,
    ].filter(Boolean);
    if (missing.length) errors.offerId = `The offer "${offer.name}" needs ${missing.join(", ")}. Set it in Settings, Brand and offers; it is never guessed.`;
    else if (offer.special_ad_category === "REVIEW_REQUIRED") errors.offerId = `Confirm the special ad category for "${offer.name}" in Settings before launching.`;
  }

  const active = ctx.accounts.filter((a) => a.connection === "active");
  const account = active.find((a) => a.metaId === data.adAccountId) ?? (active.length === 1 ? active[0] : null);
  if (!account) errors.adAccountId = active.length ? "Choose the ad account. Its currency and time zone apply to the budget and schedule." : "No connected ad account. Reconnect Meta in Connections.";
  const currency = account?.currency ?? null;

  let budgetMinor: bigint | null = null;
  let usesAllocation = false;
  if (data.dailyBudget && !currency) {
    errors.dailyBudget = "Choose the ad account first: the budget is in its currency.";
  } else if (data.dailyBudget) {
    try {
      budgetMinor = currency ? parseDecimalToMinor(data.dailyBudget, currency) : null;
      if (budgetMinor === null || budgetMinor <= 0n) errors.dailyBudget = "Enter a daily budget above zero.";
    } catch {
      errors.dailyBudget = "Enter the budget as a number, for example 1500.00.";
    }
  } else if (ctx.allocationMinor) {
    budgetMinor = ctx.allocationMinor;
    usesAllocation = true;
  } else errors.dailyBudget = "Enter a daily budget. No test allocation is set, so none is assumed.";

  const durationDays = data.durationDays ? Number(data.durationDays) : 7;
  if (!Number.isInteger(durationDays) || durationDays < 3 || durationDays > 30) errors.durationDays = "Run the test for 3 to 30 days.";

  let destination: string | null = null;
  if (offer && offer.approved_urls.length > 1) {
    destination = offer.approved_urls.find((u) => u === data.destinationUrl) ?? null;
    if (!destination) errors.destinationUrl = "This offer has several approved landing pages. Choose one under Advanced.";
  } else if (offer) destination = offer.approved_urls[0] ?? null;

  const variants = ctx.variants.filter((v) => data.variantIds?.includes(v.id));
  if (!variants.length) errors.variantIds = "Pick at least one ready creative.";
  else if (variants.length !== (data.variantIds?.length ?? 0)) errors.variantIds = "A picked creative is no longer ready. Pick again.";
  else if (offer && variants.some((v) => v.offer_id && v.offer_id !== offer.id)) errors.variantIds = "A picked creative was written for a different offer.";

  const name = data.nameEdited && data.name ? data.name : suggestName(offer, variants, ctx.today);
  if (name.length > 200) errors.name = "Keep the name under 200 characters.";
  return { offer, account, currency, budgetMinor, usesAllocation, durationDays, destination, variants, name, errors };
}

/** Load everything a draft is checked against, for one brand. */
export async function draftContext(db: Db, brandId: string, preset: { leadForm: boolean }) {
  const offers = await db<DraftOffer[]>`select id, name, approved_urls, default_page_meta_id, conversion_event, markets, special_ad_category from offers where brand_id = ${brandId} and archived_at is null order by name`;
  const variants = await db<DraftVariant[]>`select x.id, x.label, x.video_id, v.offer_id from variants x join videos v on v.id = x.video_id
    where x.brand_id = ${brandId} and v.status = 'ready' and x.internal_screening = 'passed' and x.meta_review <> 'rejected' order by v.created_at desc, x.label`;
  const policy = await effectivePolicy(db, brandId);
  return { offers, variants, allocationMinor: policy.brand?.experiment_allocation_minor ?? null, leadForm: preset.leadForm };
}
