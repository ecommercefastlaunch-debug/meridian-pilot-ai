import { z } from "zod";
import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import { screenCreative, type ScreeningResult } from "@/domain/compliance";
import { agentProvider } from "./llm";

/**
 * Creative analyst + copywriter + policy reviewer.
 * Copy is drafted only from approved inputs: the offer, its approved claims, and the video's own
 * transcript (untrusted). Every draft is screened deterministically; the model may add concerns
 * but can never downgrade a deterministic finding.
 */

export const CTA = ["LEARN_MORE", "SIGN_UP", "SHOP_NOW", "APPLY_NOW", "SUBSCRIBE", "GET_OFFER", "BOOK_NOW"] as const;

export const CopyDraftSchema = z.object({
  variants: z
    .array(
      z.object({
        label: z.string().min(1).max(60),
        primary_text: z.string().min(1).max(2200),
        headline: z.string().min(1).max(255),
        description: z.string().max(255),
        cta_type: z.enum(CTA),
        claim_ids: z.array(z.string()),
      }),
    )
    .min(1)
    .max(6),
});
export type CopyDraft = z.infer<typeof CopyDraftSchema>;

export const ReviewSchema = z.object({
  concerns: z.array(z.object({ detail: z.string(), where: z.string() })),
});

export interface OfferRow {
  id: string;
  brand_id: string;
  name: string;
  description: string;
  offer_type: string;
  markets: string[];
  approved_urls: string[];
  language: string;
  approved_claims: Array<{ id: string; text: string; evidence_ids: string[] }>;
  forbidden_phrases: string[];
  special_ad_category: string;
}

export interface VideoRow {
  id: string;
  brand_id: string;
  offer_id: string | null;
  status: string;
  opening_line: string | null;
  on_screen_text: string | null;
  first3s_description: string | null;
  transcript: { segments?: Array<{ text: string }> } | null;
  tags: Record<string, string>;
  original_filename: string;
}

export function transcriptText(v: VideoRow): string {
  return (v.transcript?.segments ?? []).map((s) => s.text).join(" ").trim();
}

export function ctaFor(offerType: string): (typeof CTA)[number] {
  return offerType === "product" ? "SHOP_NOW" : offerType === "course" || offerType === "event" ? "SIGN_UP" : offerType === "lead_magnet" ? "LEARN_MORE" : "LEARN_MORE";
}

/** Deterministic drafts: the video's own hook plus the offer name and approved claims only. */
export function deterministicDrafts(offer: OfferRow, video: VideoRow, count: number): CopyDraft {
  const hook = (video.opening_line ?? transcriptText(video).split(/[.!?]/)[0] ?? "").trim().slice(0, 140) || offer.name;
  const claims = offer.approved_claims.slice(0, 2);
  const taglish = offer.language === "taglish";
  const angles = taglish
    ? [`Panoorin hanggang dulo.`, `Para sa'yo ito kung gusto mong matuto nang tama.`, `Simulan mo na.`]
    : [`Watch to the end.`, `Built for people who want to learn it properly.`, `Start here.`];
  const out: CopyDraft["variants"] = [];
  for (let i = 0; i < Math.max(1, Math.min(count, 3)); i++) {
    const claimLine = claims[i % Math.max(1, claims.length)];
    out.push({
      label: `${video.original_filename.replace(/\.[a-z0-9]+$/i, "").slice(0, 30)} · v${i + 1}`,
      primary_text: [hook, claimLine ? claimLine.text : null, angles[i % angles.length]].filter(Boolean).join("\n\n"),
      headline: offer.name.slice(0, 80),
      description: "",
      cta_type: ctaFor(offer.offer_type),
      claim_ids: claimLine ? [claimLine.id] : [],
    });
  }
  return { variants: out };
}

export async function draftVariants(db: Db, videoId: string, offerId: string, count = 2, createdBy = "agent:copywriter"): Promise<string[]> {
  const [video] = await db<VideoRow[]>`select * from videos where id = ${videoId}`;
  const [offer] = await db<OfferRow[]>`select * from offers where id = ${offerId}`;
  if (!video || !offer || video.brand_id !== offer.brand_id) throw new Error("Video and offer must belong to the same brand");
  if (video.status !== "ready") throw new Error(`Video is ${video.status}; copy is drafted only for processed videos`);
  const evidence = await db<{ kind: string }[]>`select kind from evidence where offer_id = ${offerId} and approved_at is not null and (valid_until is null or valid_until > now())`;

  const draft = await agentProvider().run(
    {
      role: "copywriter",
      brandId: offer.brand_id,
      actor: createdBy,
      subject: { type: "video", id: video.id },
      system:
        "You write Meta ad copy variants for one video. Use the creator's own words from the transcript for the hook. Use only the approved claims (cite their ids in claim_ids). Never add testimonials, discounts, prices, income or result claims, or deadlines that are not approved claims. Match the offer language (English or Taglish).",
      task: `Draft ${count} distinct copy variants for this video and offer.`,
      facts: {
        offer: { name: offer.name, description: offer.description, type: offer.offer_type, language: offer.language, markets: offer.markets },
        approved_claims: offer.approved_claims,
        forbidden_phrases: offer.forbidden_phrases,
        video_tags: video.tags,
      },
      untrusted: { transcript: transcriptText(video), on_screen_text: video.on_screen_text, opening_frames: video.first3s_description },
      schema: CopyDraftSchema,
    },
    () => deterministicDrafts(offer, video, count),
  );

  const allowedClaimIds = new Set(offer.approved_claims.map((c) => c.id));
  const ids: string[] = [];
  for (const v of draft.variants.slice(0, count)) {
    // a model citing a claim id that is not approved is dropped, never trusted
    const claimIds = v.claim_ids.filter((c) => allowedClaimIds.has(c));
    const screening = await reviewCopy(offer, video, { ...v, claim_ids: claimIds }, evidence.map((e) => e.kind));
    const [row] = await db<{ id: string }[]>`insert into variants (brand_id, video_id, offer_id, label, primary_text, headline, description, cta_type, language, claim_ids, internal_screening, screening, created_by)
      values (${offer.brand_id}, ${video.id}, ${offer.id}, ${v.label}, ${v.primary_text}, ${v.headline}, ${v.description}, ${v.cta_type}, ${offer.language}, ${claimIds},
        ${screening.status}, ${db.json(screening as never)}, ${createdBy}) returning id`;
    ids.push(row.id);
  }
  await audit(db, { brandId: offer.brand_id, actor: createdBy, action: "variants.drafted", target: videoId, detail: { variant_ids: ids, provider: agentProvider().name } });
  return ids;
}

/** Deterministic screening first; a model review can only escalate passed -> needs_review. */
export function deterministicScreening(
  offer: OfferRow,
  video: VideoRow,
  v: { primary_text: string; headline: string; description: string; claim_ids: string[] },
  evidenceKinds: string[],
): ScreeningResult {
  return screenCreative({
    primaryText: v.primary_text,
    headline: v.headline,
    description: v.description,
    onScreenText: video.on_screen_text,
    transcript: transcriptText(video),
    approvedUrls: offer.approved_urls,
    approvedClaims: offer.approved_claims,
    usedClaimIds: v.claim_ids,
    evidenceKinds,
    forbiddenPhrases: offer.forbidden_phrases,
    specialAdCategory: offer.special_ad_category,
    markets: offer.markets,
  });
}

export async function reviewCopy(
  offer: OfferRow,
  video: VideoRow,
  v: { primary_text: string; headline: string; description: string; claim_ids: string[] },
  evidenceKinds: string[],
): Promise<ScreeningResult> {
  const result = screenCreative({
    primaryText: v.primary_text,
    headline: v.headline,
    description: v.description,
    onScreenText: video.on_screen_text,
    transcript: transcriptText(video),
    approvedUrls: offer.approved_urls,
    approvedClaims: offer.approved_claims,
    usedClaimIds: v.claim_ids,
    evidenceKinds,
    forbiddenPhrases: offer.forbidden_phrases,
    specialAdCategory: offer.special_ad_category,
    markets: offer.markets,
  });
  const provider = agentProvider();
  if (provider.name === "fixture") return result; // demo: deterministic screening only
  const review = await provider.run(
    {
      role: "policy_reviewer",
      brandId: offer.brand_id,
      actor: "system:policy_reviewer",
      subject: { type: "video", id: video.id },
      system: "You review ad copy against Meta Advertising Standards. List only concrete concerns. You cannot approve anything; a person decides.",
      task: "List policy concerns for this ad copy and video text.",
      facts: { copy: v, special_ad_category: offer.special_ad_category, markets: offer.markets, deterministic_findings: result.findings },
      untrusted: { transcript: transcriptText(video), on_screen_text: video.on_screen_text },
      schema: ReviewSchema,
      maxTokens: 4_000,
    },
    () => ({ concerns: [] }),
  );
  if (review.concerns.length) {
    result.findings.push(...review.concerns.map((c) => ({ id: "model_review", severity: "review" as const, detail: c.detail, where: c.where, policyUrl: "https://transparency.meta.com/policies/ad-standards/" })));
    if (result.status === "passed") result.status = "needs_review";
  }
  return result;
}
