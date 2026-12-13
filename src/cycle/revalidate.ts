import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { overdelivered } from "@/domain/budget";
import { effectivePolicy } from "@/domain/policy";
import { FUNDED_STATES, reconcileTests } from "@/autopilot/discovery";
import { getSettings } from "@/autopilot/settings";
import { activeAuthorization } from "./authorization";
import { manilaDate, nextPlanLabel } from "./clock";
import { movesInputFor } from "./evidence";
import { reviewIncreases } from "./increases";
import { cycleLock } from "./invalidate";
import { allowedMoves, type AllowedMove, type CandidateLine, type Hold, type MovesInput } from "./moves";
import { toAction, toPlan, type PlanActionRow, type PlanRow } from "./plans";
import { recheckPlans } from "./refresh";

/**
 * Revalidation (finish-core decision 7): at the 18:00 refresh and inside the cutoff before the first dispatch, the stored plan
 * is re-derived from today's evidence with the planner the noon plan used (allowedMoves over movesInputFor), and every
 * spend-adding action that no longer qualifies is removed with the reason. It only removes: it never touches a pause or a
 * decrease, never changes an amount, an ad or an end date, never inserts a row, and leaves the owner's disapprovals alone.
 *
 * Like with like: the plan's own actions are not yet executed, so the re-derivation does not count them as committed (its
 * deferred tests and held reservations are given back), and an increase funded by a pause in the same plan is re-derived
 * with that pause assumed, as at noon. Moves the plan did not pick are left out, so a move that only became available since
 * noon (a cooldown ended, a new candidate) never takes room from one that was picked. A launch is judged on its own
 * candidate, not on its place in the ranking. Authority (a changed or missing authorization, a stop, stopped tests) is not
 * judged here: the cutoff's own checks skip those with their own reasons.
 */

/** The actions revalidation judges: those that add spend. */
const JUDGED_KINDS = ["budget_increase", "resume", "launch_test"];
const OPEN_REVIEW = ["pending", "approved"];
const UNDISPATCHED = ["not_dispatched", "deferred"];
const DEFAULT_REASON = "today's rules no longer offer it";

const minor = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v)) || (typeof v === "number" && Number.isInteger(v)) ? BigInt(v) : null;
const removal = (why: string, now: Date) => `No longer qualifies: ${why.trim().replace(/\.+$/, "")}. The next plan is made at ${nextPlanLabel(now)}.`;

export async function revalidatePlans(tx: Db, brandId: string, now: Date): Promise<Array<{ actionId: string; reason: string }>> {
  await cycleLock(tx, brandId);
  const removed = await recheckPlans(tx, brandId, now); // objects that changed or vanished since the plan was made
  await reconcileTests(tx, brandId, now);
  await reviewIncreases(tx, brandId, now);

  const plans = (await tx`select * from daily_plans where brand_id = ${brandId} and cycle_date = ${manilaDate(now)}
    and status in ('draft', 'published', 'review_closed', 'executing') order by ad_account_meta_id, id`).map(toPlan);
  for (const plan of plans) {
    const actions = (await tx`select * from plan_actions where plan_id = ${plan.id} order by priority, created_at, id`).map(toAction);
    const judged = actions.filter((a) => JUDGED_KINDS.includes(a.kind) && OPEN_REVIEW.includes(a.reviewStatus) && UNDISPATCHED.includes(a.execStatus));
    if (judged.length === 0) continue;
    const verdicts = await judge(tx, brandId, plan, actions, judged, now);
    for (const [a, why] of verdicts) {
      const reason = removal(why, now);
      const [hit] = await tx`update plan_actions set review_status = 'invalidated', invalid_reason = ${reason}
        where id = ${a.id} and review_status in ('pending', 'approved') and exec_status in ('not_dispatched', 'deferred') returning id`;
      if (hit) removed.push({ actionId: a.id, reason });
    }
  }
  return removed;
}

/** The judged actions of one plan that no longer qualify, each with why. */
async function judge(tx: Db, brandId: string, plan: PlanRow, all: PlanActionRow[], judged: PlanActionRow[], now: Date): Promise<Array<[PlanActionRow, string]>> {
  const account = plan.adAccountMetaId;
  // authority is the cutoff's to judge, with its own reasons: re-deriving under other limits would not compare like with like
  const auth = await activeAuthorization(tx, brandId, account, now);
  const policy = await effectivePolicy(tx, brandId, account);
  const [ctl] = await tx<{ stopped: boolean }[]>`select automation_stopped as stopped from automation_controls where brand_id = ${brandId}`;
  const s = await getSettings(tx, brandId);
  if (!auth || auth.id !== plan.authorizationId || (policy.account?.id ?? "none") !== (plan.policyVersionId ?? "missing") || ctl?.stopped || s.status === "stopped") return [];
  const testsStopped = s.discoveryStopped || (s.suppressTestsUntil !== null && s.suppressTestsUntil > now);
  // an ad set left out of management, or outside the authorized campaigns, is the cutoff's to skip (its management and scope checks)
  const outOfScope = new Set((await tx<{ meta_id: string }[]>`
    select o.meta_id from meta_objects o left join meta_objects c on c.brand_id = o.brand_id and c.meta_id = o.campaign_meta_id and c.level = 'campaign'
    where o.brand_id = ${brandId} and o.meta_id = any(${judged.map((a) => a.metaId).filter((x): x is string => !!x)})
      and (o.management <> 'managed' or coalesce(c.management, 'managed') <> 'managed'
        or (${auth.campaign_ids ?? null}::text[] is not null and not (coalesce(o.campaign_meta_id, '') = any(${auth.campaign_ids ?? []}::text[]))))`).map((r) => r.meta_id));
  const mine = judged.filter((a) => (a.kind === "launch_test" ? !testsStopped : !outOfScope.has(a.metaId ?? "")));
  if (mine.length === 0) return [];

  let input: MovesInput;
  try {
    input = await movesInputFor(tx, brandId, account, now);
  } catch (e) {
    if (e instanceof UserError) return mine.map((a) => [a, e.message]);
    throw e;
  }
  const names = new Map<string, string>([...input.scaling.map((l) => [l.adsetMetaId, l.name] as const), ...input.tests.filter((t) => t.adsetMetaId).map((t) => [t.adsetMetaId!, t.name] as const)]);

  // the plan's own pauses free their budgets, as at noon (an executed one may not be in the mirror yet). A pause that will not
  // run (disapproved, skipped, failed) still counts here: the cutoff then skips what it funds as unfunded, with that reason.
  const pausedByPlan = new Set(all.filter((a) => a.kind === "pause" && a.metaId).map((a) => a.metaId!));
  const picked = new Set(mine.filter((a) => a.kind !== "launch_test" && a.metaId).map((a) => a.metaId!));
  let other = input.otherScalingCommittedMinor;
  const scaling: MovesInput["scaling"] = [];
  for (const l of input.scaling) {
    if (pausedByPlan.has(l.adsetMetaId)) continue;
    if (picked.has(l.adsetMetaId)) scaling.push(l);
    else other += l.dailyBudgetMinor; // not picked: it still spends, but is not re-derived
  }
  const tests = input.tests.filter((t) => t.adsetMetaId && picked.has(t.adsetMetaId));

  // the plan's own launches, on their own candidates, in the plan's order
  const launches = mine.filter((a) => a.kind === "launch_test");
  const candidates: CandidateLine[] = [];
  const ineligible = new Set<string>();
  for (const a of launches) {
    const assetId = a.assetId ?? ((a.proposed ?? {}).assetId as string | null | undefined) ?? null;
    const postId = a.postId ?? ((a.proposed ?? {}).postId as string | null | undefined) ?? null;
    const [c] = await tx<{ key: string }[]>`
      select key from discovery_candidates where brand_id = ${brandId} and status = 'eligible'
        and ((source = 'drive' and asset_id = ${assetId}) or (source = 'post' and post_id = ${postId}))
        and (ad_account_meta_id is null or ad_account_meta_id = ${account})
        and (offer_id is null or cardinality(${s.offerIds}::uuid[]) = 0 or offer_id = any(${s.offerIds}::uuid[]))
      limit 1`;
    if (!c) { ineligible.add(a.id); continue; }
    const shown = (a.proposed ?? {}).name;
    const name = typeof shown === "string" ? shown : c.key;
    candidates.push({ assetId, postId: assetId ? null : postId, name, rank: candidates.length + 1, why: a.reason ?? "" });
  }

  // what the plan itself holds is not committed yet: its deferred tests and its held reservations are given back
  const keys = launches.map((a) => a.idempotencyKey).filter((k): k is string => !!k);
  const [{ deferred }] = await tx<{ deferred: bigint }[]>`select coalesce(sum(daily_budget_minor), 0)::bigint as deferred from discovery_tests
    where brand_id = ${brandId} and ad_account_meta_id = ${account} and idempotency_key = any(${keys}) and state = any(${FUNDED_STATES})`;
  const proposals = all.filter((a) => UNDISPATCHED.includes(a.execStatus) && a.proposalId).map((a) => a.proposalId!);
  const [{ held }] = await tx<{ held: bigint }[]>`select coalesce(sum(daily_delta_minor), 0)::bigint as held from budget_reservations
    where brand_id = ${brandId} and status = 'held' and proposal_id = any(${proposals})`;
  const cash = input.cash && "roomMinor" in input.cash && BigInt(held) > 0n ? { ...input.cash, roomMinor: input.cash.roomMinor + overdelivered(BigInt(held), input.cash.daysToExpiry) } : input.cash;

  const r = allowedMoves({ ...input, scaling, tests, candidates, otherScalingCommittedMinor: other, committedTestMinor: input.committedTestMinor - BigInt(deferred), cash });
  const out: Array<[PlanActionRow, string]> = [];
  for (const a of mine) {
    if (ineligible.has(a.id)) { out.push([a, DEFAULT_REASON]); continue; } // its candidate is no longer eligible here
    if (fits(a, r.moves)) continue;
    const name = a.kind === "launch_test" ? ((a.proposed ?? {}).name as string | undefined) ?? null : names.get(a.metaId ?? "") ?? null;
    out.push([a, holdFor(r.holds, name, a.kind === "launch_test")?.reason ?? DEFAULT_REASON]);
  }
  return out;
}

/** The action is still offered, at no more than its stored amount and with the same end date. */
function fits(a: PlanActionRow, moves: AllowedMove[]): boolean {
  const m = moves.find((x) => x.moveId === a.moveId);
  if (!m) return false;
  const stored = minor((a.proposed ?? {}).dailyBudgetMinor);
  const now = minor(m.proposed.dailyBudgetMinor);
  if (stored !== null && (now === null || stored > now)) return false;
  return ((a.proposed ?? {}).endTime ?? null) === (m.proposed.endTime ?? null);
}

/** The hold that explains why an object is no longer offered: its own, else (for a test) the testing one, else a breached stop. */
function holdFor(holds: Hold[], name: string | null, launch: boolean): Hold | undefined {
  return (name ? holds.find((h) => h.subject === name) : undefined) ?? (launch ? holds.find((h) => h.subject === "Testing") : undefined) ?? holds.find((h) => h.subject === "Stopped");
}
