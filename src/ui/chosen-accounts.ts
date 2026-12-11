// Pure: used by the server scope and the top bar's account checkboxes.

/**
 * The ad accounts a page shows, from the top bar's checkboxes: one id, or several joined with commas
 * ("act_1,act_2"). Ids that are not this brand's are dropped, never trusted; nothing left means all.
 */
export function chosenAccounts<A extends { metaId: string }>(accounts: A[], wanted: string | null | undefined): A[] {
  const ids = new Set((wanted ?? "").split(",").map((v) => v.trim()).filter(Boolean));
  const picked = accounts.filter((a) => ids.has(a.metaId));
  return picked.length ? picked : accounts;
}

/** The value the top bar saves: empty for all accounts, otherwise the chosen ids joined with commas. */
export function chosenValue(all: string[], picked: string[]): string {
  const keep = all.filter((id) => picked.includes(id));
  return keep.length === 0 || keep.length === all.length ? "" : keep.join(",");
}
