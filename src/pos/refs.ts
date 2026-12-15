import { untrustedText } from "@/lib/untrusted";

/**
 * Order numbers typed by the owner or read from Pancake: what may be kept. A small module on purpose (no adapter, ledger or
 * matching import), shared by the diagnostic and the owner's "Run again", so the server actions do not load the diagnostic.
 */

/** At most this many order numbers per "Run again", and so per manual diagnostic. */
export const MAX_REFS = 30;
/** An order number as shops write them. Anything else is not shown: provider text never rides into the report. */
const REF = /^[0-9A-Za-z_#-]{1,32}$/;
/** A Philippine mobile number written as plain digits: 09 + 9 digits, 639 + 9 digits, or +639 + 9 digits. */
const PH_MOBILE = /^(?:09|\+?639)\d{9}$/;
/**
 * An order number fit to keep (ruling T10-R2): order-number characters only, never a Philippine mobile form, and, unless it
 * is plain digits, nothing the untrusted-text cleaner would remove (a number with phone-style separators, such as
 * 0917-123-4567). Plain digit strings of any other shape (1234567890, 123456789012) are order numbers and are kept.
 */
export const refOk = (s: string) => REF.test(s) && !PH_MOBILE.test(s) && (/^[0-9]+$/.test(s) || untrustedText(s, 64) === s);
