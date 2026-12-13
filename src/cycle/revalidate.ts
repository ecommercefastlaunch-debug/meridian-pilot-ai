import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { overdelivered } from "@/domain/budget";
import { effectivePolicy } from "@/domain/policy";
import { ALREADY_WITH_AUDIENCE, BROAD_NOT_RUNNING, candidateByKey, candidateVersion, FUNDED_STATES, offeredCandidate, OPEN_STATES, reconcileTests, sourceOff, versionComparable, type Candidate } from "@/autopilot/discovery";
import { approvedAudiences, AUDIENCE_GONE, BROAD, broadTestOpen, otherAudienceUsed, secondAudienceAllowed, SECOND_AUDIENCE_OFF, taken, type AudienceOption } from "./audiences";
import { CLAIMS_REVIEW_CYCLE } from "@/launch/batch";
import { getSettings } from "@/autopilot/settings";
import { activeAuthorization, NO_STANDING_AUTHORIZATION } from "./authorization";
import { manilaDate, nextPlanLabel } from "./clock";
import { movesInputFor, organicLine } from "./evidence";
import { reviewIncreases } from "./increases";
import { cycleLock } from "./invalidate";
import { allowedMoves, type AllowedMove, type CandidateLine, type Hold, type MovesInput } from "./moves";
import { toAction, toPlan, type PlanActionRow, type PlanRow } from "./plans";
import { recordNotRun, safely } from "./records";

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
 * judged here: the cutoff's own checks skip those with their own reasons. Two exceptions: with no active authorization (the
 * owner revoked it, or it expired) every spend-adding action is removed with the cutoff's own reason, word for word; and a
 * launch to a second audience is removed when the authorization no longer includes "test_audience" (the owner's opt-in).
 *
 * The judging runs in a savepoint: if it fails, nothing is removed for it, the hash/existence recheck still stands, and the
 * caller is told why (the refresh notes it; the cutoff sends no spend-adding action until a later call revalidates).
 */

/** The actions revalidation judges: those that add spend. */
const JUDGED_KINDS = ["budget_increase", "resume", "launch_test"];
const OPEN_REVIEW = ["pending", "approved"];
const UNDISPATCHED = ["not_dispatched", "deferred"];
const DEFAULT_REASON = "today's rules no longer offer it";

/** The creative a launch was planned on is not the one there now (its version differs from the stored one). */
export const SOURCE_CHANGED = "The creative changed after the plan";
/** The post a launch was planned on can no longer be used (gone from the library, unavailable, or gone on Meta). */
export const POST_GONE = "The post is no longer available";
/** The Drive creative a launch was planned on can no longer be used (its file, video or copy variant is gone or replaced). */
export const CREATIVE_GONE = "The creative is no longer available";
/** The planned copy variant was screened again and no longer passes. */
export const CLAIMS_FAILED = "The copy no longer passes the claims check";

/**
 * Whether a candidate is still the creative an action was planned on, from our own tables: null when it is, else why not.
 * The version is re-derived (candidateVersion): none means the source is not usable now. A stored version is compared
 * only when it can show a change: an empty one (an action stored before versions existed) never matches "any version"
 * and never removes by itself, a Drive file without a video or a content hash is versioned by its row id, which
 * never changes, so for it only "gone" can be told, not "changed", and a post whose library row holds other posts too
 * and that has no organic record of its own (SHARED_POST, then or now) has no details of its own to compare; with an
 * organic record it is compared like any post (candidateVersion).
 */
export async function sourceCheck(tx: Db, brandId: string, c: Pick<Candidate, "source" | "asset_id" | "video_id" | "variant_id" | "post_id">, stored: string | null): Promise<string | null> {
  // a source is used only while the owner keeps it switched on in Limits (Drive files, Page posts and Instagram alike)
  const off = sourceOff(c.source, (await getSettings(tx, brandId)).creativeSources);
  if (off) return off;
  const version = await candidateVersion(tx, brandId, c);
  if (version === null) return c.source !== "drive" ? POST_GONE : await driveGone(tx, c);
  const unversioned = !versionComparable(stored) || !versionComparable(version) || (c.source === "drive" && !c.video_id && stored === `asset:${c.asset_id}`);
  return unversioned || version === stored ? null : SOURCE_CHANGED;
}

const minor = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v)) || (typeof v === "number" && Number.isInteger(v)) ? BigInt(v) : null;
const removal = (why: string, now: Date) => `No longer qualifies: ${why.trim().replace(/\.+$/, "")}. The next plan is made at ${nextPlanLabel(now)}.`;

const LEVEL_WORD: Record<string, string> = { campaign: "campaign", adset: "ad set", ad: "ad" };

/** Plans a refresh judges: not one that has started executing (the cutoff owns that one). */
const REFRESH_STATUSES = ["draft", "published", "review_closed"];

export interface Revalidation {
  /** Actions removed: by the hash/existence recheck, then by the re-derivation. */
  removed: Array<{ actionId: string; reason: string }>;
  /** Why the re-derivation failed (nothing was removed for it); null when it ran. */
  error: string | null;
}

/**
 * Without `planId` (the 18:00 refresh): today's draft, published and review_closed plans. With `planId` (the cutoff): that plan
 * only, in any state up to executing, and on success its `revalidated_at` is set, so later calls the same night do not judge
 * it again (an action deferred mid-dispatch is never re-derived).
 */
export async function revalidatePlans(tx: Db, brandId: string, now: Date, opts: { planId?: string } = {}): Promise<Revalidation> {
  await cycleLock(tx, brandId);
  const removed = await recheckPlans(tx, brandId, now); // objects that changed or vanished since the plan was made
  try {
    const judgedOut = await savepoint(tx, async (sp) => {
      const out: Revalidation["removed"] = [];
      await reconcileTests(sp, brandId, now);
      await reviewIncreases(sp, brandId, now);
      const plans = (opts.planId
        ? await sp`select * from daily_plans where id = ${opts.planId} and brand_id = ${brandId} and status in ('published', 'review_closed', 'executing')`
        : await sp`select * from daily_plans where brand_id = ${brandId} and cycle_date = ${manilaDate(now)} and status = any(${REFRESH_STATUSES}) order by ad_account_meta_id, id`).map(toPlan);
      for (const plan of plans) {
        const actions = (await sp`select * from plan_actions where plan_id = ${plan.id} order by priority, created_at, id`).map(toAction);
        const judged = actions.filter((a) => JUDGED_KINDS.includes(a.kind) && OPEN_REVIEW.includes(a.reviewStatus) && UNDISPATCHED.includes(a.execStatus));
        const verdicts = judged.length ? await judge(sp, brandId, plan, actions, judged, now) : [];
        for (const [a, why] of verdicts) {
          // the cutoff's own reason for a missing authorization is kept word for word, so the 10 PM result says the same
          const reason = why === NO_STANDING_AUTHORIZATION ? why : removal(why, now);
          const [hit] = await sp`update plan_actions set review_status = 'invalidated', invalid_reason = ${reason}
            where id = ${a.id} and review_status in ('pending', 'approved') and exec_status in ('not_dispatched', 'deferred') returning id`;
          if (hit) out.push({ actionId: a.id, reason });
        }
      }
      if (opts.planId) await sp`update daily_plans set revalidated_at = ${now} where id = ${opts.planId}`;
      return out;
    });
    const all = [...removed, ...judgedOut];
    await recordRemoved(tx, brandId, all, now);
    return { removed: all, error: null };
  } catch (e) {
    await recordRemoved(tx, brandId, removed, now);
    return { removed, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Each removed action gets its record ("removed", with its reason), each in its own savepoint: records never change what runs. */
async function recordRemoved(tx: Db, brandId: string, removed: Revalidation["removed"], now: Date): Promise<void> {
  for (const r of removed) await safely(tx, brandId, `cycle-not:${r.actionId}`, (sp) => recordNotRun(sp, brandId, r.actionId, "removed", r.reason, now));
}

/** Runs fn in a savepoint of the caller's transaction (or in a new transaction on the pool), so its failure rolls back only itself. */
function savepoint<T>(db: Db, fn: (sp: Db) => Promise<T>): Promise<T> {
  return "begin" in db ? (db.begin((t) => fn(t as Db)) as Promise<T>) : (db.savepoint((t) => fn(t as Db)) as Promise<T>);
}

/**
 * Flags today's open actions whose object changed or vanished on Meta since the plan was made. Reads only our own tables.
 * At 18:00 tonight's plan is still a draft (it is published at 20:00), so drafts are checked too. Takes the cycle lock,
 * like every other change to tonight's plan, so it never races a submit, an edit or the cutoff.
 */
export async function recheckPlans(tx: Db, brandId: string, now: Date): Promise<Array<{ actionId: string; reason: string }>> {
  await cycleLock(tx, brandId);
  // "present": the structure sync lists only live objects (an archived or deleted one is simply not returned), so an
  // object that the latest complete sync of its account did not see is gone from Meta
  const rows = await tx<{ id: string; level: string | null; pre: { stateHash?: string | null } | null; o_hash: string | null; o_status: string | null; present: boolean }[]>`
    select a.id, a.level, a.preconditions as pre, o.state_hash as o_hash, o.status as o_status,
      (o.id is not null and not coalesce(ss.last_success_at >= ss.last_attempt_at and o.last_synced_at < ss.last_attempt_at, false)) as present
    from plan_actions a join daily_plans p on p.id = a.plan_id
    left join meta_objects o on o.brand_id = a.brand_id and o.meta_id = a.meta_id
    left join sync_state ss on ss.brand_id = a.brand_id and ss.ad_account_meta_id = a.ad_account_meta_id and ss.kind = 'structure'
    where a.brand_id = ${brandId} and p.cycle_date = ${manilaDate(now)} and p.status in ('draft', 'published', 'review_closed')
      and a.review_status in ('pending', 'approved') and a.exec_status in ('not_dispatched', 'deferred') and a.meta_id is not null`;
  const flagged: Array<{ actionId: string; reason: string }> = [];
  for (const r of rows) {
    let reason: string | null = null;
    if (!r.present || r.o_status === "ARCHIVED" || r.o_status === "DELETED") reason = `This ${LEVEL_WORD[r.level ?? ""] ?? "object"} no longer exists on Meta`;
    else if (r.pre?.stateHash && r.o_hash !== r.pre.stateHash) reason = "Changed on Meta since the plan was made";
    if (!reason) continue;
    await tx`update plan_actions set review_status = 'invalidated', invalid_reason = ${reason} where id = ${r.id}`;
    flagged.push({ actionId: r.id, reason });
  }
  await recordRemoved(tx, brandId, flagged, now);
  return flagged;
}

/** The judged actions of one plan that no longer qualify, each with why. */
async function judge(tx: Db, brandId: string, plan: PlanRow, all: PlanActionRow[], judgedIn: PlanActionRow[], now: Date): Promise<Array<[PlanActionRow, string]>> {
  const account = plan.adAccountMetaId;
  const auth = await activeAuthorization(tx, brandId, account, now);
  // no authorization (revoked, expired): every spend-adding action is removed, with the reason the cutoff gives for it
  if (!auth) return judgedIn.map((a) => [a, NO_STANDING_AUTHORIZATION]);
  // a launch to a second audience needs the owner's opt-in on the account's authorization now ("test_audience", off by
  // default): without it the launch is removed, whatever else changed
  const audienceOff = secondAudienceAllowed(auth) ? [] : judgedIn.filter((a) => a.kind === "launch_test" && (a.audienceRef ?? "broad") !== "broad");
  const off: Array<[PlanActionRow, string]> = audienceOff.map((a) => [a, SECOND_AUDIENCE_OFF]);
  const judged = judgedIn.filter((a) => !audienceOff.includes(a));
  if (judged.length === 0) return off;
  // other authority is the cutoff's to judge, with its own reasons: re-deriving under other limits would not compare like with like
  const policy = await effectivePolicy(tx, brandId, account);
  const [ctl] = await tx<{ stopped: boolean }[]>`select automation_stopped as stopped from automation_controls where brand_id = ${brandId}`;
  const s = await getSettings(tx, brandId);
  if (!auth || auth.id !== plan.authorizationId || (policy.account?.id ?? "none") !== (plan.policyVersionId ?? "missing") || ctl?.stopped || s.status === "stopped") return off;
  const testsStopped = s.discoveryStopped || (s.suppressTestsUntil !== null && s.suppressTestsUntil > now);
  // an ad set left out of management, or outside the authorized campaigns, is the cutoff's to skip (its management and scope checks)
  const outOfScope = new Set((await tx<{ meta_id: string }[]>`
    select o.meta_id from meta_objects o left join meta_objects c on c.brand_id = o.brand_id and c.meta_id = o.campaign_meta_id and c.level = 'campaign'
    where o.brand_id = ${brandId} and o.meta_id = any(${judged.map((a) => a.metaId).filter((x): x is string => !!x)})
      and (o.management <> 'managed' or coalesce(c.management, 'managed') <> 'managed'
        or (${auth.campaign_ids ?? null}::text[] is not null and not (coalesce(o.campaign_meta_id, '') = any(${auth.campaign_ids ?? []}::text[]))))`).map((r) => r.meta_id));
  const mine = judged.filter((a) => (a.kind === "launch_test" ? !testsStopped : !outOfScope.has(a.metaId ?? "")));
  if (mine.length === 0) return off;

  let input: MovesInput;
  try {
    input = await movesInputFor(tx, brandId, account, now);
  } catch (e) {
    if (e instanceof UserError) return [...off, ...mine.map((a): [PlanActionRow, string] => [a, e.message])];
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

  // the plan's own launches, each judged on its own candidate (by its key, never a sibling row of the same creative) and on
  // the version it was planned on, in the plan's order. An action stored before keys existed (no candidate key) is not
  // judged here and takes no room: the cutoff resolves it by the unique verified match or skips it (LEGACY_ACTION).
  const launches = mine.filter((a) => a.kind === "launch_test");
  // the slot route each launch was planned on (its move's metrics, stored as the action's evidence), so it is re-derived in
  // the same share of the slots
  const routes = new Map((await tx<{ id: string; route: string | null }[]>`select id, evidence->>'route' as route from plan_actions where id = any(${launches.map((a) => a.id)})`).map((r) => [r.id, r.route]));
  const candidates: CandidateLine[] = [];
  const gone = new Map<string, string>(); // action id -> why its own candidate no longer qualifies
  const legacy = new Set<string>();
  for (const a of launches) {
    if (!a.candidateKey) { legacy.add(a.id); continue; }
    const c = await candidateByKey(tx, brandId, a.candidateKey);
    const verdict = await launchVerdict(tx, brandId, plan, a, c);
    if (typeof verdict === "string") { gone.set(a.id, verdict); continue; }
    const assetId = a.assetId ?? ((a.proposed ?? {}).assetId as string | null | undefined) ?? null;
    const postId = a.postId ?? ((a.proposed ?? {}).postId as string | null | undefined) ?? null;
    const shown = (a.proposed ?? {}).name;
    // the action's own key, source and version, so the re-derived move id is the stored one
    candidates.push({
      key: a.candidateKey, sourceType: a.sourceType === "post" || a.sourceType === "instagram" ? a.sourceType : "drive", sourceRef: a.sourceRef ?? (assetId ?? postId)!,
      assetVersion: a.assetVersion ?? "", offerId: ((a.proposed ?? {}).offerId as string | null | undefined) ?? null,
      assetId, postId: assetId ? null : postId, name: typeof shown === "string" ? shown : a.candidateKey, rank: candidates.length + 1, why: a.reason ?? "",
      hypothesis: a.hypothesis ?? "",
      // the action's own audience (one stored before audiences is broad), so the re-derived move id is the stored one
      audienceRef: verdict.ref, audienceName: verdict.name, funnel: verdict.funnel,
      // the route it was planned on (an action stored before routes is ranked), so it is re-derived in the same slot share
      route: routes.get(a.id) === "explore" ? "explore" : "ranked", organic: null, publishedAt: c ? organicLine(c).publishedAt : null,
      // re-derived on its own reviewed start (the noon slot, or the one an owner chose), so its end is judged like with like
      ...(a.startAt && a.endAt ? { startAt: a.startAt } : {}),
    });
  }

  // what the plan itself holds is not committed yet: its deferred tests and its held reservations are given back
  const keys = launches.filter((a) => !legacy.has(a.id)).map((a) => a.idempotencyKey).filter((k): k is string => !!k);
  const [{ deferred }] = await tx<{ deferred: bigint }[]>`select coalesce(sum(daily_budget_minor), 0)::bigint as deferred from discovery_tests
    where brand_id = ${brandId} and ad_account_meta_id = ${account} and idempotency_key = any(${keys}) and state = any(${FUNDED_STATES})`;
  const proposals = all.filter((a) => UNDISPATCHED.includes(a.execStatus) && a.proposalId).map((a) => a.proposalId!);
  const [{ held }] = await tx<{ held: bigint }[]>`select coalesce(sum(daily_delta_minor), 0)::bigint as held from budget_reservations
    where brand_id = ${brandId} and status = 'held' and proposal_id = any(${proposals})`;
  const cash = input.cash && "roomMinor" in input.cash && BigInt(held) > 0n ? { ...input.cash, roomMinor: input.cash.roomMinor + overdelivered(BigInt(held), input.cash.daysToExpiry) } : input.cash;

  const r = allowedMoves({ ...input, scaling, tests, candidates, otherScalingCommittedMinor: other, committedTestMinor: input.committedTestMinor - BigInt(deferred), cash });
  const out: Array<[PlanActionRow, string]> = [...off];
  for (const a of mine) {
    if (legacy.has(a.id)) continue; // the cutoff's to resolve
    const why = gone.get(a.id);
    if (why) { out.push([a, why]); continue; } // its own candidate no longer qualifies
    const misfit = fits(a, r.moves, input.testMaxDays);
    if (misfit === true) continue;
    if (typeof misfit === "string") { out.push([a, misfit]); continue; }
    const name = a.kind === "launch_test" ? ((a.proposed ?? {}).name as string | undefined) ?? null : names.get(a.metaId ?? "") ?? null;
    out.push([a, holdFor(r.holds, name, a.kind === "launch_test")?.reason ?? DEFAULT_REASON]);
  }
  return out;
}

/** Why a Drive candidate has no version now: its copy variant was replaced, waits for a person or failed screening, or the creative is gone. */
async function driveGone(tx: Db, c: Pick<Candidate, "video_id" | "variant_id">): Promise<string> {
  if (!c.video_id || !c.variant_id) return CREATIVE_GONE;
  const [v] = await tx<{ superseded: boolean; screening: string }[]>`select superseded_by is not null as superseded, internal_screening as screening from variants where id = ${c.variant_id}`;
  if (v?.superseded) return SOURCE_CHANGED;
  if (v?.screening === "needs_review") return CLAIMS_REVIEW_CYCLE;
  if (v?.screening === "failed") return CLAIMS_FAILED;
  return CREATIVE_GONE;
}

/**
 * Why a launch's own candidate no longer qualifies (a string), or the audience it is judged with. It qualifies when noon's rule
 * still offers that (candidate, audience) pair, or when it is testing through this action's own test (a launch already
 * attempted and deferred: never removed, and not re-versioned, since its test was made on the creative as it was then).
 * Noon's rule per pair: the broad audience for an offered candidate; an approved audience for a candidate whose broad test
 * in this account still runs, while that audience is still approved; neither pair tested or planned by another action. An
 * offered candidate must still be the version planned. An action stored before audiences is broad.
 */
async function launchVerdict(tx: Db, brandId: string, plan: PlanRow, a: PlanActionRow, c: Candidate | null): Promise<string | AudienceOption> {
  const goneReason = a.sourceType === "post" || a.sourceType === "instagram" ? POST_GONE : CREATIVE_GONE;
  if (!c) return goneReason;
  const ref = a.audienceRef ?? "broad";
  let audience: AudienceOption = BROAD;
  if (ref !== "broad") {
    const opt = (await approvedAudiences(tx, brandId, plan.adAccountMetaId, c.offer_id)).find((o) => o.ref === ref);
    // shown as the action stored it when the audience is gone (the line is then removed for that reason anyway)
    audience = opt ?? { ref, strategy: "interest", funnel: "prospecting", name: "an approved audience", sourceRowId: null };
  }
  const ownTest = async () => (await tx`select 1 from discovery_tests where brand_id = ${brandId} and idempotency_key = ${a.idempotencyKey ?? ""} and candidate_id = ${c.id}`).length > 0;
  if (c.status === "testing" && (await ownTest())) return audience;
  if (ref === "broad") {
    if (c.status === "testing") return DEFAULT_REASON;
    if (!offeredCandidate(c)) return c.status === "blocked" && c.blocked_reason ? c.blocked_reason : DEFAULT_REASON;
  } else {
    if (c.status === "blocked" && c.blocked_reason) return c.blocked_reason;
    if (c.status !== "testing" || !(await broadTestOpen(tx, brandId, plan.adAccountMetaId, c.id, OPEN_STATES))) return BROAD_NOT_RUNNING;
    if (audience.sourceRowId === null) return AUDIENCE_GONE;
    if (await otherAudienceUsed(tx, brandId, c, { exceptKey: a.idempotencyKey, today: plan.cycleDate })) return ALREADY_WITH_AUDIENCE;
  }
  if (await taken(tx, brandId, c, ref, { exceptKey: a.idempotencyKey, today: plan.cycleDate })) return ALREADY_WITH_AUDIENCE;
  return (await sourceCheck(tx, brandId, c, a.assetVersion)) ?? audience;
}

/** A planned test removed because "Days per test" changed after noon (its re-derived end differs from the reviewed one). */
export const DAYS_CHANGED = "Days per test changed after the plan";
/** A planned test removed because "Most one test spends" was lowered below its stored pause point after noon. */
export const MAX_LOWERED = "The most one test spends was lowered after the plan";

/**
 * The action is still offered, at no more than its stored amount and with the same end date; a launch planned with a calendar
 * also keeps its reviewed start and end (the re-derived move starts at the stored start) and a pause point no higher than
 * today's "Most one test spends" allows. A different end is put down to "Days per test" when today's end is set by it (whole
 * days from the start) or is later than the reviewed one (the authorization's last day only ever caps an end); one capped
 * closer by the last day is not. A launch stored before the calendar existed (no stored end) is judged as before. True when
 * it fits, false when a hold (or the default) explains it, or the reason it was removed.
 */
function fits(a: PlanActionRow, moves: AllowedMove[], testMaxDays: number): boolean | string {
  const m = moves.find((x) => x.moveId === a.moveId);
  if (!m) return false;
  const stored = minor((a.proposed ?? {}).dailyBudgetMinor);
  const now = minor(m.proposed.dailyBudgetMinor);
  if (stored !== null && (now === null || stored > now)) return false;
  if (a.kind === "launch_test" && a.endAt) {
    if (a.startAt?.toISOString() !== m.proposed.startAt) return false;
    if (a.endAt.toISOString() !== m.proposed.endAt) {
      const end = Date.parse(String(m.proposed.endAt));
      const byDays = a.startAt !== null && end - a.startAt.getTime() === testMaxDays * 86_400_000;
      return byDays || end > a.endAt.getTime() ? DAYS_CHANGED : false;
    }
    const pause = minor(m.proposed.maxCommitmentMinor);
    if (a.maxCommitmentMinor !== null && pause !== null && pause < a.maxCommitmentMinor) return MAX_LOWERED;
  }
  return ((a.proposed ?? {}).endTime ?? null) === (m.proposed.endTime ?? null);
}

/** The hold that explains why an object is no longer offered: its own, else (for a test) the testing one, else a breached stop. */
function holdFor(holds: Hold[], name: string | null, launch: boolean): Hold | undefined {
  return (name ? holds.find((h) => h.subject === name) : undefined) ?? (launch ? holds.find((h) => h.subject === "Testing") : undefined) ?? holds.find((h) => h.subject === "Stopped");
}
