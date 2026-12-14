/**
 * What counts as a Meta id on a POS order (design §8.1). A value is a valid id only when the WHOLE string is 10 to 20
 * digits and does not start with 0 (controller ruling T9-R5: Meta ids never do); anything else is rejected with a named reason and never repaired: an unresolved macro is not guessed, a number
 * inside other text is not cut out, and the CRM import's looser pattern is not reused. Pure functions, no database.
 */
export type IdReject = "empty" | "unresolved_macro" | "embedded" | "invalid_format" | "too_long" | "zero";

const META_ID = /^[1-9][0-9]{9,19}$/;
/** `{{ad.id}}` as written, or URL-encoded once or twice (`%7B%7B`, `%257B%257B`). */
const MACRO = /\{\{|\}\}|%7B%7B|%7D%7D|%257B%257B|%257D%257D/i;
/** A run of at least ten digits: an id-looking number inside other text. */
const DIGIT_RUN = /[0-9]{10,}/;

export function checkMetaId(v: string | null | undefined): { ok: true; id: string } | { ok: false; reason: IdReject } {
  if (v === null || v === undefined || v === "") return { ok: false, reason: "empty" };
  if (META_ID.test(v)) return { ok: true, id: v };
  if (MACRO.test(v)) return { ok: false, reason: "unresolved_macro" };
  // all digits but not an id: all zeros, too long, or too short / a leading zero
  if (/^[0-9]+$/.test(v)) return /^0+$/.test(v) ? { ok: false, reason: "zero" } : v.length > 20 ? { ok: false, reason: "too_long" } : { ok: false, reason: "invalid_format" };
  if (DIGIT_RUN.test(v)) return { ok: false, reason: "embedded" };
  return { ok: false, reason: "invalid_format" };
}

/** The ad-id fields a route may name, and where each lives on the normalised evidence. */
export const AD_ID_FIELDS = ["ad_id", "p_utm_content"] as const;
export type AdIdField = (typeof AD_ID_FIELDS)[number];

/**
 * The valid ad ids among the fields the route names (`adFields` ⊆ ["ad_id", "p_utm_content"], in that order), distinct,
 * and every rejected value with its reason. A field the route does not name is not read at all; an absent value is not a
 * rejection.
 */
export function evidenceIds(e: { adId: string | null; utmContent: string | null }, adFields: string[]): { ids: string[]; rejected: Array<{ field: string; reason: IdReject }> } {
  const ids: string[] = [];
  const rejected: Array<{ field: string; reason: IdReject }> = [];
  for (const field of AD_ID_FIELDS) {
    if (!adFields.includes(field)) continue;
    const v = field === "ad_id" ? e.adId : e.utmContent;
    if (v === null) continue;
    const c = checkMetaId(v);
    if (c.ok) {
      if (!ids.includes(c.id)) ids.push(c.id);
    } else rejected.push({ field, reason: c.reason });
  }
  return { ids, rejected };
}

/** A post id as Meta writes it: `<page id>_<post id>`, or a bare id. Anything else (a macro, text) is not a post id. */
export function checkPostId(v: string | null | undefined): string | null {
  return typeof v === "string" && /^[0-9]{5,20}(_[0-9]{5,20})?$/.test(v) && !/^0+(_0+)?$/.test(v) ? v : null;
}
