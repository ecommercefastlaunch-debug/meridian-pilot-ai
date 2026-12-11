/** Pure helpers for the brand account form; safe to use in the browser. */

/** One option in the account form; plain data so a client component can filter it. */
export interface Choice {
  id: string; metaId: string; name: string; businessId: string | null;
  currency?: string | null; status?: string | null; parent?: string | null; seenOn?: string | null;
  /** An ad account that belongs to another brand or another account. */
  takenBy?: string | null;
}

export interface BusinessChoice { id: string; label: string; member: boolean; adAccounts: number }

/**
 * The form's lists once a Business Manager is picked: only that Business Manager's ad accounts; its
 * Pages first, then other Pages (a Page in another Business Manager can still run this account's ads);
 * the pixels found on the chosen ad account first, then the Business Manager's other pixels.
 */
export function filterFor(setup: { adAccounts: Choice[]; pages: Choice[]; pixels: Choice[] }, businessId: string, adAccountMetaId: string | null) {
  const bm = businessId === "_none" ? null : businessId;
  const adAccounts = setup.adAccounts.filter((a) => a.businessId === bm);
  const pagesOwn = setup.pages.filter((p) => bm !== null && p.businessId === bm);
  const pagesOther = setup.pages.filter((p) => !(bm !== null && p.businessId === bm));
  const pixelsOnAccount = adAccountMetaId ? setup.pixels.filter((p) => p.parent === adAccountMetaId) : [];
  const onIds = new Set(pixelsOnAccount.map((p) => p.metaId));
  const pixelsOwn = setup.pixels.filter((p) => !onIds.has(p.metaId) && bm !== null && p.businessId === bm);
  return { adAccounts, pagesOwn, pagesOther, pixelsOnAccount, pixelsOwn };
}

/** Type-to-search: every word must appear somewhere in the option's text (name, ID, Business Manager), any case. */
export function matchesSearch(text: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const t = text.toLowerCase();
  return words.every((w) => t.includes(w));
}
