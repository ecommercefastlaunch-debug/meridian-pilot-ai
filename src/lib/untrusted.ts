/**
 * The one cleaner for untrusted text shown by the server (creative and asset names, hooks and captions, audience names, ad
 * set names, lessons): a post's or file's words are data, never markup or a way to send someone elsewhere. It removes control
 * characters; links with a scheme, with "www." or as a bare domain (shop.example.com/buy); handles and e-mail addresses
 * (anything with "@"); and phone numbers. Quotes and angle brackets become a plain apostrophe, spacing is collapsed, and the
 * result is at most `max` characters (cut with "…"). File names stay (a media file's extension is not a domain:
 * "hook-v1.mp4" is kept). Empty when nothing is left.
 */
export function untrustedText(t: string | null | undefined, max: number): string {
  const s = (t ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\S*(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/gi, " ")
    .replace(/\S*@\S*/g, " ")
    .replace(BARE_DOMAIN, " ")
    .replace(PHONE, " ")
    .replace(/["<>`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** A word that is a host name (letters, digits and dashes, a dot, a two-letter-or-longer ending), with or without a path. */
const MEDIA = "mp4|mov|m4v|webm|avi|mkv|jpe?g|png|gif|webp|heic|svg|txt|pdf|docx?";
const BARE_DOMAIN = new RegExp(`\\S*[a-z0-9-]\\.(?!(?:${MEDIA})(?![a-z0-9-]))[a-z]{2,}(?![a-z0-9-])(?:[/:?#]\\S*)?\\S*`, "gi");
/** Seven or more digits, with an optional + and spaces, dots, dashes or brackets between groups (never an amount like 1,500.00). */
const PHONE = /(?<![\w,.])(?!\d{4}-\d{2}-\d{2})\+?\(?\d{1,4}\)?(?:[\s.-]\(?\d{2,4}\)?){2,3}(?![\w,])|(?<![\w,.])\+?\d{7,15}(?![\w,.])/g;
