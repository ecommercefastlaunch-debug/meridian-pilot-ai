/**
 * The one cleaner for untrusted text shown by the server (creative and asset names, hooks and captions, audience names, ad
 * set names, lessons): a post's or file's words are data, never markup or a way to send someone elsewhere. It removes control
 * characters; links with a scheme, with "www." or as a bare domain with a real-looking ending or a path (example.ph,
 * EXAMPLE.COM, shop.example.com/buy; "Dr.Wells", "Dr.Me" and "now.Shop" are words); handles and e-mail addresses
 * (anything with "@"); and phone numbers. Quotes and angle brackets become a plain apostrophe, spacing is collapsed, and the
 * result is at most `max` characters (cut with "…"). File names stay (a media file's extension is not a domain:
 * "hook-v1.mp4" is kept). Empty when nothing is left.
 */
export function untrustedText(t: string | null | undefined, max: number): string {
  const s = (t ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\S*(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/gi, " ")
    .replace(/\S*@\S*/g, " ")
    .replace(BARE_DOMAIN, (m) => (bareLink(m) ? " " : m))
    .replace(PHONE, " ")
    .replace(/["<>`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * A bare word that is a host name: a dot and a real-looking ending from a short list (with an optional two-letter country
 * part, as in "com.ph"), or any two-letter-or-longer ending followed by a path ("example.test/buy"). A dot between two words
 * ("Dr.Wells", "St.Louis") and a media file's extension are not links.
 */
const MEDIA = "mp4|mov|m4v|webm|avi|mkv|jpe?g|png|gif|webp|heic|svg|txt|pdf|docx?";
const TLD = "com|net|org|ph|co|io|me|ly|app|shop|store|site|online|info|biz|xyz|link|gg|tv|page";
const BARE_DOMAIN = new RegExp(
  `\\S*[a-z0-9-]\\.(?:(?:${TLD})(?:\\.[a-z]{2})?(?![a-z0-9-])|(?!(?:${MEDIA})(?![a-z0-9-]))[a-z]{2,}(?=/))\\S*`, "gi");
/**
 * A bare word the BARE_DOMAIN pattern matched is a link when it has a path after the domain, or when its dotted host part
 * (the letters and digits joined by dots, as "example.ph" in "Order:example.ph", "Visit-example.ph" or "(example.com)") is written in
 * one case, all lowercase or all uppercase, as a typed address is. Only the host is judged, so a word glued in front of it
 * does not save it. A mixed-case host ("now.Shop" in "Buy now.Shop today", "Dr.Me", "Mr.Co") is two words glued by a dot or
 * a name, and is kept; so is a Title-case address ("Example.com"), which reads as a name.
 */
const HOST = /[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)+/gu;
const ENDING = new RegExp(`\\.(?:${TLD})(?:\\.[a-z]{2})?$`, "i");
/**
 * Every dotted run of the token whose ending is on the list is judged ("Mr.Smith-example.ph" judges "example.ph", not "Mr.Smith"):
 * the token is a link when any of them is written in one case. With no such run, the first dotted run is judged.
 */
function bareLink(token: string): boolean {
  if (token.includes("/")) return true;
  const runs = token.match(HOST) ?? [];
  const listed = runs.filter((r) => ENDING.test(r));
  const oneCase = (h: string) => h === h.toLowerCase() || h === h.toUpperCase();
  if (listed.length) return listed.some(oneCase);
  return oneCase(runs[0] ?? token);
}
/** Seven or more digits, with an optional + and spaces, dots, dashes or brackets between groups (never an amount like 1,500.00). */
const PHONE = /(?<![\w,.])(?!\d{4}-\d{2}-\d{2})\+?\(?\d{1,4}\)?(?:[\s.-]\(?\d{2,4}\)?){2,3}(?![\w,])|(?<![\w,.])\+?\d{7,15}(?![\w,.])/g;
