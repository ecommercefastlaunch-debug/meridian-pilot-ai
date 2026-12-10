/**
 * Internal screening against a versioned checklist linked to Meta Advertising Standards.
 * Internal screening is NOT Meta review: the UI always shows the two as separate states, and a
 * pass here promises nothing about Meta's decision.
 *
 * Copy, on-screen text, transcript, destination and targeting are reviewed together.
 * Uploaded text, transcripts and landing pages are untrusted content: they are only matched
 * against rules here, never followed as instructions.
 */
export const CHECKLIST_VERSION = "2026-12-10.1";
const STANDARDS = "https://transparency.meta.com/policies/ad-standards";

export interface ChecklistItem {
  id: string;
  title: string;
  severity: "block" | "review";
  policyUrl: string;
}

export const CHECKLIST: ChecklistItem[] = [
  { id: "income_claims", title: "No income or earnings claims without approved evidence", severity: "block", policyUrl: `${STANDARDS}/fraud-scams/unacceptable-business-practices/` },
  { id: "guarantees", title: "No guaranteed or exaggerated results", severity: "block", policyUrl: `${STANDARDS}/deceptive-content/prohibited-commercial-practices/` },
  { id: "testimonials", title: "Testimonials only from approved evidence", severity: "block", policyUrl: `${STANDARDS}/deceptive-content/prohibited-commercial-practices/` },
  { id: "discounts", title: "Discounts and prices only from approved evidence", severity: "block", policyUrl: `${STANDARDS}/deceptive-content/prohibited-commercial-practices/` },
  { id: "deadlines", title: "Deadlines and scarcity only from approved evidence", severity: "block", policyUrl: `${STANDARDS}/deceptive-content/prohibited-commercial-practices/` },
  { id: "personal_attributes", title: "No assertions about the viewer's personal attributes", severity: "review", policyUrl: `${STANDARDS}/objectionable-content/privacy-violations-personal-attributes/` },
  { id: "forbidden_phrases", title: "None of the offer's forbidden phrases", severity: "block", policyUrl: STANDARDS },
  { id: "destination", title: "Destination is an approved URL for the offer", severity: "block", policyUrl: STANDARDS },
  { id: "special_category", title: "Special ad category classified for the actual offer and market", severity: "block", policyUrl: `${STANDARDS}/unacceptable-content/discriminatory-practices/` },
  { id: "restricted_goods", title: "Restricted goods/services (financial, health) routed to review", severity: "review", policyUrl: `${STANDARDS}/restricted-goods-services/` },
];

export interface ScreeningInput {
  primaryText: string;
  headline: string;
  description: string;
  onScreenText?: string | null;
  transcript?: string | null;
  destinationUrl?: string | null;
  approvedUrls: string[];
  approvedClaims: Array<{ id: string; text: string; evidence_ids: string[] }>;
  usedClaimIds: string[];
  evidenceKinds: string[]; // kinds of approved, unexpired evidence available for the offer
  forbiddenPhrases: string[];
  specialAdCategory: string;
  markets: string[];
}

export interface ScreeningResult {
  version: string;
  status: "passed" | "needs_review" | "failed";
  findings: Array<{ id: string; severity: "block" | "review"; detail: string; where: string; policyUrl: string }>;
}

const RULES: Array<{ id: string; re: RegExp; evidence?: string }> = [
  { id: "income_claims", re: /(\b(earn|make|kumita|kita|income|sweldo|passive income|per month|a month|monthly)\b.{0,40}(₱|php|\$|usd|\d{2,}[,.]?\d*\s?(k|m)?\b))|((₱|php|\$)\s?\d[\d,.]*\s?(k|m)?\b.{0,30}\b(a month|per month|monthly|a day|daily|kada buwan|araw-araw))/i, evidence: "result" },
  { id: "guarantees", re: /\b(guaranteed?|100%\s*(sure|guaranteed|results)|risk[- ]free|get rich|sigurado(ng)? kikita|walang talo|instant (money|income|results))\b/i },
  { id: "testimonials", re: /(["“][^"”]{10,}["”]\s*[-–—]\s*[A-Z][a-z]+)|(\b(sabi ni|according to|testimonial|student result|my student)\b)/i, evidence: "testimonial" },
  { id: "discounts", re: /(\b\d{1,2}\s?%\s?(off|discount)\b)|(\b(discount|sale price|promo price|was\s+₱|less\s+\d)\b)/i, evidence: "discount" },
  { id: "deadlines", re: /\b(today only|last chance|ends (tonight|today|soon|on)|deadline|limited slots?|only \d+ (slots?|seats?) left|hanggang (bukas|mamaya)|ngayon lang)\b/i, evidence: "deadline" },
  { id: "personal_attributes", re: /\b(are you|you're|you are|ikaw ba)\b.{0,25}\b(broke|in debt|depressed|overweight|unemployed|baon sa utang|walang trabaho|struggling)\b/i },
  { id: "restricted_goods", re: /\b(loan|credit|invest(ment)?|crypto|trading|forex|insurance|supplement|weight loss|pautang)\b/i },
];

export function screenCreative(i: ScreeningInput): ScreeningResult {
  const findings: ScreeningResult["findings"] = [];
  const item = (id: string) => CHECKLIST.find((c) => c.id === id)!;
  const fields: Array<[string, string]> = [
    ["primary text", i.primaryText],
    ["headline", i.headline],
    ["description", i.description],
    ["on-screen text", i.onScreenText ?? ""],
    ["transcript", i.transcript ?? ""],
  ];
  for (const rule of RULES) {
    for (const [where, text] of fields) {
      if (!text) continue;
      const m = text.match(rule.re);
      if (!m) continue;
      const it = item(rule.id);
      // a matching claim is acceptable only when it is an approved claim with approved evidence of the right kind
      if (rule.evidence) {
        const claimCovered = i.usedClaimIds.some((cid) => {
          const c = i.approvedClaims.find((x) => x.id === cid);
          return !!c && c.evidence_ids.length > 0 && text.toLowerCase().includes(c.text.toLowerCase().slice(0, 24));
        });
        if (claimCovered && i.evidenceKinds.includes(rule.evidence)) continue;
      }
      findings.push({ id: rule.id, severity: it.severity, detail: `"${m[0].slice(0, 80)}" ${rule.evidence ? `needs an approved ${rule.evidence} claim with evidence` : "matches a restricted pattern"}`, where, policyUrl: it.policyUrl });
    }
  }
  for (const phrase of i.forbiddenPhrases) {
    for (const [where, text] of fields) {
      if (phrase && text.toLowerCase().includes(phrase.toLowerCase())) findings.push({ id: "forbidden_phrases", severity: "block", detail: `Contains forbidden phrase "${phrase}"`, where, policyUrl: item("forbidden_phrases").policyUrl });
    }
  }
  if (i.destinationUrl !== undefined) {
    if (!i.destinationUrl || !i.approvedUrls.includes(i.destinationUrl)) findings.push({ id: "destination", severity: "block", detail: "Destination is not one of the offer's approved URLs", where: "destination", policyUrl: item("destination").policyUrl });
  }
  if (i.specialAdCategory === "REVIEW_REQUIRED") findings.push({ id: "special_category", severity: "block", detail: "The offer's special ad category has not been decided by a person", where: "offer", policyUrl: item("special_category").policyUrl });

  const status = findings.some((f) => f.severity === "block") ? "failed" : findings.length ? "needs_review" : "passed";
  return { version: CHECKLIST_VERSION, status, findings };
}

/**
 * Classify the offer, not the topic. A course that teaches real estate investing is education;
 * an ad that offers a home, lot or rental is housing. Ambiguous cases go to a person.
 */
export function classifySpecialCategory(offer: { name: string; description: string; offer_type: string; markets: string[] }): { category: string; rationale: string } {
  const text = `${offer.name} ${offer.description}`.toLowerCase();
  const housingWords = /(real estate|property|properties|condo|house and lot|house & lot|rent|rental|apartment|lot for sale|pre-selling|mortgage|bahay|lupa)/;
  const offersHousing = /(for sale|for rent|available units|reserve (a|your) unit|book a viewing|move[- ]in|downpayment|down payment|monthly amortization)/;
  const employment = /(hiring|job opening|we are hiring|apply now for the position|vacanc)/;
  const credit = /(loan|credit card|financing|pautang|installment plan approval)/;
  if (employment.test(text)) return { category: "EMPLOYMENT", rationale: "Offer advertises a job opportunity" };
  if (credit.test(text) && offer.offer_type !== "course") return { category: "FINANCIAL_PRODUCTS_SERVICES", rationale: "Offer advertises credit or financial products" };
  if (housingWords.test(text)) {
    if (offersHousing.test(text) || offer.offer_type === "product" || offer.offer_type === "service") {
      return { category: "HOUSING", rationale: "Offer advertises housing (property sale, rental or financing)" };
    }
    if (offer.offer_type === "course" || offer.offer_type === "event") {
      return { category: "REVIEW_REQUIRED", rationale: "Educational offer that mentions real estate. Likely not a housing ad, but a person must confirm the ad does not offer specific properties, especially for US, Canada or EU markets." };
    }
    return { category: "REVIEW_REQUIRED", rationale: "Mentions real estate; classification needs a person" };
  }
  return { category: "NONE", rationale: "No special ad category indicators in the offer" };
}
