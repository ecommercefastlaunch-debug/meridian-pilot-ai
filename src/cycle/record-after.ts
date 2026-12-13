import { withSystem } from "@/lib/db";
import { log } from "@/lib/log";
import { getProposal } from "@/domain/proposals";
import { settleIncrease, unrecordedAlert } from "./increases";
import { toAction, type PlanActionRow } from "./plans";

/**
 * After a budget change is confirmed executed (by the cutoff, or by a later read-back of an unknown write), in its own
 * transaction, after the change's own settlement committed: an increase is recorded with its frozen baseline, and a
 * reverse marks the increase it undid. The change already ran, so nothing here can undo its settlement: a record that is
 * refused or fails is told to the owner (`cycle_increase_unrecorded`), the action stays executed, and the planner holds
 * that ad set ("no verified record"). Never throws.
 */
export async function recordAfterExecuted(brandId: string, a: PlanActionRow, proposalId: string, now: Date): Promise<void> {
  if (a.kind !== "budget_increase" && a.kind !== "budget_decrease") return;
  let refused: string | null;
  try {
    refused = await withSystem(async (tx) => {
      const [row] = await tx`select * from plan_actions where id = ${a.id}`;
      const p = await getProposal(tx, proposalId);
      return row && p ? settleIncrease(tx, brandId, toAction(row), p, now) : "The executed action or its proposal is missing";
    });
  } catch (e) {
    refused = e instanceof Error ? e.message : String(e);
  }
  if (!refused) return;
  try {
    await withSystem((tx) => unrecordedAlert(tx, brandId, a.adAccountMetaId, a, refused!));
  } catch (e) {
    log.warn("recordAfterExecuted: could not raise cycle_increase_unrecorded", { brandId, action: a.id, proposal: proposalId, reason: refused, error: e instanceof Error ? e.message : String(e) });
  }
}
