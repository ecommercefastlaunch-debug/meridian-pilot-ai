/**
 * Our own words for a Pancake connection that needs attention (sales attribution plan, Task 5). A module of its own, with no
 * import at all, so a screen can print them without loading the connection store or the provider client.
 */
export type PosStatusCode = "key_refused" | "ip_not_allowed" | "permission_missing" | "locked" | "ids_not_as_documented" | "contract_violation" | "unreachable";

/** Our own plain words for each status code. Never the provider's message (for error 114 that holds an IP address). */
export const POS_STATUS_TEXT: Record<PosStatusCode, string> = {
  key_refused: "Pancake refused the API key. Replace the key.",
  ip_not_allowed: "Pancake does not accept calls from this computer's network address. Allow it in the key's IP list in Pancake, or remove the IP limit.",
  permission_missing: "The API key is missing a permission Ads Pilot needs to read the shop and its orders. Give the key those view permissions in Pancake.",
  locked: "Pancake locked the key for a few minutes after refused attempts. Ads Pilot will try again by itself.",
  ids_not_as_documented: "Order ids do not behave as documented, so nothing was imported.",
  contract_violation: "Pancake answered in a way Ads Pilot does not expect, so syncing stopped and nothing was guessed.",
  unreachable: "Ads Pilot could not reach Pancake.",
};
