"use server";

import { withBrandScope } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { UserError } from "@/lib/errors";
import { field, runAction } from "@/server/action-runner";
import { correctMatch } from "@/attribution/match";

/**
 * The owner's one action in the Review unmatched drawer (sales attribution plan, Task 15; design §12.5): settle a conflict by
 * choosing one of the ad ids the order itself carried, or leave it unmatched. `runAction` re-checks the session and that the
 * user is an OWNER of the brand; the actor's role comes from the session, never from the form, and `correctMatch` refuses an
 * order of another brand, an ad the order did not carry and an ad outside the shop's ad accounts. It changes only Ads Pilot's
 * own record of the match (nothing on Meta or in the shop) and queues nothing beyond what `correctMatch` does.
 */
export async function correctMatchAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const orderId = field(fd, "orderId");
    const choice = field(fd, "choice");
    const pick: { adMetaId: string } | "unattributed" | null = choice === "unattributed" ? "unattributed" : /^ad:\d{1,30}$/.test(choice) ? { adMetaId: choice.slice(3) } : null;
    if (pick === null) throw new UserError("Choose one of the ads on the order, or leave it unmatched.");
    await withBrandScope([brandId], async (tx) => correctMatch(tx, brandId, orderId, pick, { id: u.id, role: u.roles[brandId] }, await appNow(tx)));
    return pick === "unattributed" ? "The order is left unmatched." : "The order now counts for the ad you chose.";
  });
}
