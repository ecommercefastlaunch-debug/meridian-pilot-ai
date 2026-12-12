import { z } from "zod";
import { withBrandScope, withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { log } from "@/lib/log";
import { UserError } from "@/lib/errors";
import { audit } from "@/domain/audit";
import { addDaysLocal } from "@/domain/slots";
import { cycleState } from "@/cycle/authorization";
import { MANILA, manilaAt, manilaDate, slotFor, type Routine } from "@/cycle/clock";
import { runCutoff } from "@/cycle/cutoff";
import { decisionEvidence } from "@/cycle/evidence";
import { runDailyLearning } from "@/cycle/learning";
import { currentPlans, PlanSubmission, publishPlans, submitPlan } from "@/cycle/plans";
import { refreshData } from "@/cycle/refresh";
import { beginRun, DAILY, finishRun, missedSlots } from "@/cycle/runs";
import { publishMorningSummary } from "@/cycle/summary";
import type { McpPrincipal } from "./oauth";

/**
 * The daily cycle's connector tools, called by Duet (a Claude scheduled agent) at each Manila slot. Each is a thin
 * wrapper around a cycle function, which owns every rule, window and Meta call. A cycle:operate tool needs BOTH the
 * token scope and the token user's live owner role on that brand (Ruling R20); cycle_status needs schedule:read and
 * any member role. A brand argument only picks among the brands the token was consented for. Arguments are data:
 * they never widen what the token can do, and the plan is validated against the moves the rules allow today.
 * There is deliberately no approve, disapprove, edit, cancel, authorization, limit or settings tool.
 */

class Refused extends Error {}

type ToolScope = "schedule:read" | "cycle:operate";
type Status = "ok" | "refused" | "error";

export const NO_OPERATE_SCOPE = "This connection was not allowed to run the daily cycle (cycle:operate). Reconnect and tick it.";
export const NOT_OWNER = "Only the brand owner can run the daily cycle";
export const CYCLE_PAUSED_NOTE = "The daily cycle is paused; nothing will run at 10 PM";
const NO_READ_SCOPE = "This connection was not granted schedule:read. Reconnect and allow it.";

interface Ctx {
  p: McpPrincipal;
  brandId: string;
  brand: string;
  now: Date;
  /** When the HTTP request started, on the wall clock (ms): the cutoff's time limit counts from here. */
  startedAtMs: number;
  /** The slot this call belongs to, once its window is known (for the audit row). */
  slot: Date | null;
  /** An ad account id named by the call, kept for the audit row. */
  account: string | null;
}

interface CycleTool {
  description: string;
  input: z.ZodObject;
  scope: ToolScope;
  readOnly: boolean;
  /** May change existing ads on Meta (only the cutoff: pauses and budget changes within the standing authorization). */
  destructive: boolean;
  /** Reaches Meta (reads for refresh, writes within the standing authorization for the cutoff). */
  openWorld: boolean;
  run(ctx: Ctx, input: Record<string, unknown>): Promise<unknown>;
}

const brandArg = z.string().max(120).optional().describe("The brand's full name (or id). Needed only when this connection has more than one brand.");
const accountArg = z.string().min(1).max(64).describe("Ad account id, e.g. act_123");
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The window this routine accepts a call in; outside it the call is refused with the reason. */
function windowFor(ctx: Ctx, routine: Routine): { slot: Date; cycleDate: string } {
  const s = slotFor(routine, ctx.now);
  if ("refused" in s) throw new Refused(s.refused);
  ctx.slot = s.slot;
  return s;
}

/**
 * Records a call of a routine whose cycle function keeps no run of its own (summary, plan, publish), keyed by
 * (brand, routine, slot) with caller duet. A finished run is never downgraded; a repeat call adds to its result.
 */
async function recorded<T>(ctx: Ctx, routine: Routine, slot: Date, step: (prior: Record<string, unknown>) => Promise<{ value: T; status: "done" | "partial"; result: Record<string, unknown> }>): Promise<T> {
  const begun = await withSystem((tx) => beginRun(tx, ctx.brandId, routine, slot, "duet"));
  const prior = (begun.run.result ?? {}) as Record<string, unknown>;
  try {
    const out = await step(prior);
    const status = begun.finished && begun.run.status === "done" ? "done" : out.status;
    await withSystem((tx) => finishRun(tx, begun.run.id, status, out.result));
    return out.value;
  } catch (e) {
    if (!begun.finished) {
      const refused = e instanceof Refused || e instanceof UserError;
      await withSystem((tx) => finishRun(tx, begun.run.id, refused ? "refused" : "failed", prior, e instanceof Error ? e.message : String(e)));
    }
    throw e;
  }
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A note for replies about tonight's plan when the cycle is paused (Ruling R22b), else nothing. */
async function pausedNote(ctx: Ctx): Promise<{ paused?: string }> {
  const state = await withSystem((tx) => cycleState(tx, ctx.brandId, ctx.now));
  return state.enabled ? {} : { paused: CYCLE_PAUSED_NOTE };
}

const clockLabel = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: MANILA, hour: "numeric", minute: "2-digit", hour12: true }).format(d);

/** The next slot of each routine after now. */
function nextSlots(now: Date) {
  const today = manilaDate(now);
  const next = new Map<Routine, Date>();
  for (const date of [today, addDaysLocal(today, 1)]) {
    for (const d of DAILY) {
      const at = manilaAt(date, d.time);
      if (at > now && !next.has(d.routine)) next.set(d.routine, at);
    }
  }
  return [...next.entries()].sort((a, b) => a[1].getTime() - b[1].getTime()).map(([routine, at]) => ({ routine, slot: at.toISOString(), manila: `${manilaDate(at)} ${clockLabel(at)}` }));
}

export const CYCLE_TOOLS: Record<string, CycleTool> = {
  cycle_status: {
    description: "Daily cycle status for one brand: whether it is enabled and live, the next slots, slots missed in the last 24 hours, today's runs, and today's plans with each action's review and run state. Read-only.",
    input: z.object({ brand: brandArg }),
    scope: "schedule:read",
    readOnly: true,
    destructive: false,
    openWorld: false,
    async run(ctx) {
      return withBrandScope([ctx.brandId], async (tx) => {
        const state = await cycleState(tx, ctx.brandId, ctx.now);
        const missed = await missedSlots(tx, ctx.brandId, ctx.now);
        const today = manilaDate(ctx.now);
        const plans = await currentPlans(tx, ctx.brandId, today);
        const runs = await tx<{ routine: string; slot: Date; caller: string | null; status: string; finished_at: Date | null; error: string | null }[]>`
          select routine, slot, caller, status, finished_at, error from cycle_runs where brand_id = ${ctx.brandId} and slot >= ${manilaAt(today, "00:00")} order by slot, routine`;
        return {
          brand: ctx.brand, brand_id: ctx.brandId, now: ctx.now.toISOString(), manila_date: today,
          enabled: state.enabled, live: state.live,
          accounts: state.accounts.map((a) => ({ id: a.id, manila_time_zone: a.manila, authorized: !!a.authorization, authorization_expires_at: a.authorization?.expires_at ?? null })),
          next_slots: nextSlots(ctx.now),
          missed_slots: missed.map((m) => ({ routine: m.routine, slot: m.slot.toISOString(), manila: `${manilaDate(m.slot)} ${clockLabel(m.slot)}` })),
          runs,
          plans: plans.map((p) => ({
            plan_id: p.id, account: p.adAccountMetaId, version: p.version, status: p.status, summary: p.summary, published_at: p.publishedAt, review_closes_at: p.reviewClosesAt,
            projected_spend_minor: p.projectedSpendMinor, currency: p.currency,
            actions: p.actions.map((a) => ({ id: a.id, kind: a.kind, review_status: a.reviewStatus, exec_status: a.execStatus, skip_reason: a.skipReason })),
          })),
          note: "Review belongs to the owner, in the app. This connection cannot approve, disapprove or edit plan actions.",
        };
      });
    },
  },
  refresh_data: {
    description: "The 00:00, 06:00, 12:00 and 18:00 Manila refresh: syncs every granted ad account from Meta (read-only), runs housekeeping and, at 18:00, re-checks tonight's plan. Never changes ads. A repeat call for the same slot resumes it.",
    input: z.object({ brand: brandArg }),
    scope: "cycle:operate",
    readOnly: false,
    destructive: false,
    openWorld: true,
    async run(ctx) {
      windowFor(ctx, "refresh");
      return refreshData(ctx.brandId, ctx.now, { caller: "duet" });
    },
  },
  publish_morning_summary: {
    description: "The 8 AM summary (accepted 8 AM to noon Manila): data coverage, yesterday's spend and results, what last night's plan did, and anything that needs attention. Stores it and queues it for Notion. Never changes ads.",
    input: z.object({ brand: brandArg }),
    scope: "cycle:operate",
    readOnly: false,
    destructive: false,
    openWorld: false,
    async run(ctx) {
      const w = windowFor(ctx, "morning_summary");
      return recorded(ctx, "morning_summary", w.slot, async () => {
        const s = await withSystem((tx) => publishMorningSummary(tx, ctx.brandId, ctx.now));
        return { value: s, status: "done", result: { date: s.date, exceptions: s.exceptions.length } };
      });
    },
  },
  get_decision_evidence: {
    description: "Evidence for the noon plan of one ad account (accepted noon to 8 PM Manila): performance windows, economics, the testing ledger, ranked creatives, prior lessons and the moves the rules allow today. Pick from allowedMoves for submit_plan. Changes nothing.",
    input: z.object({ brand: brandArg, account: accountArg }),
    scope: "cycle:operate",
    readOnly: true,
    destructive: false,
    openWorld: false,
    async run(ctx, i) {
      const account = String(i.account);
      ctx.account = account;
      const w = windowFor(ctx, "plan");
      return recorded(ctx, "plan", w.slot, async (prior) => {
        const ev = await withSystem((tx) => decisionEvidence(tx, ctx.brandId, account, ctx.now));
        const submitted = list(prior.submitted);
        const evidence = [...new Set([...list(prior.evidence).map(String), account])];
        return { value: ev, status: submitted.length ? "done" : "partial", result: { ...prior, evidence, submitted } };
      });
    },
  },
  submit_plan: {
    description: "Submit the noon plan for one ad account (accepted noon to 8 PM Manila, once per account per day): a short summary and the move ids you picked from get_decision_evidence's allowedMoves. Only moves the rules allow today are kept; amounts and targets come from the rules, never from this call. The owner reviews it after it is published at 8 PM. Never changes ads.",
    input: PlanSubmission.extend({ brand: brandArg }),
    scope: "cycle:operate",
    readOnly: false,
    destructive: false,
    openWorld: false,
    async run(ctx, i) {
      const sub = PlanSubmission.parse(i);
      ctx.account = sub.account;
      const w = windowFor(ctx, "plan");
      return recorded(ctx, "plan", w.slot, async (prior) => {
        const r = await withSystem((tx) => submitPlan(tx, ctx.brandId, sub, ctx.now, "duet"));
        const [stored] = await withSystem((tx) => tx<{ n: number }[]>`select count(*)::int as n from plan_actions where plan_id = ${r.plan.id}`);
        const submitted = [...list(prior.submitted), { account: sub.account, planId: r.plan.id, status: r.plan.status, actions: stored.n, rejected: r.rejected.length }];
        return {
          value: { plan: r.plan, actions_kept: stored.n, rejected: r.rejected, next: "The plan is published for the owner's review at 8 PM. This connection cannot approve or disapprove it.", ...(await pausedNote(ctx)) },
          status: "done",
          result: { ...prior, evidence: list(prior.evidence), submitted },
        };
      });
    },
  },
  publish_evening_review: {
    description: "The 8 PM publish (accepted 8 PM to 11:59 PM Manila): publishes today's draft plans for the owner's review and notifies them in the app. Review lasts until the later of 10 PM and two hours after publishing. Never changes ads.",
    input: z.object({ brand: brandArg }),
    scope: "cycle:operate",
    readOnly: false,
    destructive: false,
    openWorld: false,
    async run(ctx) {
      const w = windowFor(ctx, "publish");
      return recorded(ctx, "publish", w.slot, async (prior) => {
        const plans = await withSystem((tx) => publishPlans(tx, ctx.brandId, ctx.now, "duet"));
        const ids = [...list(prior.plans).map(String), ...plans.map((p) => p.id)];
        return {
          value: {
            published: plans.map((p) => ({ plan_id: p.id, account: p.adAccountMetaId, version: p.version, review_closes_at: p.reviewClosesAt })),
            note: plans.length ? "Published for the owner's review." : "Nothing new to publish.",
            ...(await pausedNote(ctx)),
          },
          status: "done",
          result: { plans: ids },
        };
      });
    },
  },
  run_cutoff: {
    description: "The 10 PM cutoff (accepted from 10 PM to 11:59 PM Manila): closes review and runs what the owner did not disapprove, only within the owner's standing authorization. A plan still in review is left for a later call. A repeat call returns the stored result or resumes what is unfinished; nothing is sent to Meta twice.",
    input: z.object({ brand: brandArg }),
    scope: "cycle:operate",
    readOnly: false,
    destructive: true,
    openWorld: true,
    async run(ctx) {
      windowFor(ctx, "cutoff");
      return runCutoff(ctx.brandId, ctx.now, { caller: "duet", startedAtMs: ctx.startedAtMs });
    },
  },
  run_daily_learning: {
    description: "The 11 PM learning pass (accepted 11 PM to 8 AM Manila): revisits past decisions whose conversion lag has passed, records outcomes and queues the day's research. Never changes ads.",
    input: z.object({ brand: brandArg }),
    scope: "cycle:operate",
    readOnly: false,
    destructive: false,
    openWorld: false,
    async run(ctx) {
      windowFor(ctx, "learning");
      return runDailyLearning(ctx.brandId, ctx.now, { caller: "duet" });
    },
  },
};

export const isCycleTool = (name: string) => Object.hasOwn(CYCLE_TOOLS, name);

export function cycleToolList() {
  return Object.entries(CYCLE_TOOLS).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: z.toJSONSchema(t.input, { target: "draft-7", io: "input" }),
    annotations: { readOnlyHint: t.readOnly, destructiveHint: t.destructive, idempotentHint: true, openWorldHint: t.openWorld },
  }));
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Exactly one brand among those the token was consented for and the user still holds a role on. With exact set
 * (every cycle:operate tool, Ruling R22c) only the full name, ignoring case and spaces, or the brand id matches;
 * read-only cycle_status also accepts part of a name.
 */
async function resolveBrand(p: McpPrincipal, brand: string | undefined, exact: boolean): Promise<{ id: string; name: string }> {
  const ids = [...p.roles.keys()];
  if (!ids.length) throw new Refused("This connection has no brands you can still access.");
  const rows = await withSystem((tx) => tx<{ id: string; name: string }[]>`select id, name from brands where id = any(${ids}) order by name`);
  const names = rows.map((r) => r.name).join(", ");
  if (!brand || !norm(brand)) {
    if (rows.length === 1) return rows[0];
    throw new Refused(`Name the brand: ${names}`);
  }
  const want = norm(brand);
  const full = rows.filter((r) => r.id === brand.trim() || norm(r.name) === want);
  const cand = full.length || exact ? full : rows.filter((r) => norm(r.name).includes(want));
  if (cand.length === 1) return cand[0];
  if (cand.length === 0) throw new Refused(`No brand on this connection has that name. Name the brand: ${names}`);
  throw new Refused(`Name the brand: ${cand.map((r) => r.name).join(", ")}`);
}

const jsonSafe = (v: unknown) => JSON.parse(JSON.stringify(v ?? null, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/**
 * One tools/call of a cycle tool: scope, brand, live role, input, window, then the cycle function. Every call is
 * audited as mcp.cycle.<tool> with the brand, the slot and the result status, plus the ad account id when one was
 * named. Nothing else from the arguments or the result is logged.
 */
export async function callCycleTool(name: string, p: McpPrincipal, args: unknown, startedAtMs: number = Date.now()): Promise<Record<string, unknown>> {
  const tool = CYCLE_TOOLS[name];
  const raw = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  let ctx: Ctx | null = null;
  let brandId: string | null = null;
  const finish = async (status: Status, body: Record<string, unknown>) => {
    const account = ctx?.account && ID.test(ctx.account) ? { account: ctx.account } : {};
    await withSystem((tx) => audit(tx, { brandId, tenantId: p.tenantId, actor: `user:${p.userId}`, action: `mcp.cycle.${name}`, detail: { slot: ctx?.slot?.toISOString() ?? null, status, ...account } }))
      .catch((e) => log.error("mcp cycle audit failed", { tool: name, error: e }));
    return body;
  };
  const refuse = (message: string) => finish("refused", { isError: true, content: [{ type: "text", text: message }] });

  // the brand first, so even a refused call is attributed to the brand it named (only ever one the token can see)
  let brand: { id: string; name: string } | null = null;
  let brandProblem: string | null = null;
  try {
    brand = await resolveBrand(p, typeof raw.brand === "string" ? raw.brand.slice(0, 120) : undefined, tool.scope === "cycle:operate");
    brandId = brand.id;
  } catch (e) {
    if (!(e instanceof Refused)) {
      log.error("mcp cycle brand lookup failed", { tool: name, error: e });
      return finish("error", { isError: true, content: [{ type: "text", text: "The tool failed on the server. Try again, or use the Autopilot page." }] });
    }
    brandProblem = e.message;
  }

  if (!p.scopes.has(tool.scope)) return refuse(tool.scope === "cycle:operate" ? NO_OPERATE_SCOPE : NO_READ_SCOPE);
  if (!brand) return refuse(brandProblem ?? "Name the brand.");
  const role = p.roles.get(brand.id);
  if (!role) return refuse("This connection has no brands you can still access.");
  if (tool.scope === "cycle:operate" && role !== "owner") return refuse(NOT_OWNER);

  const parsed = tool.input.safeParse(raw);
  if (!parsed.success) return refuse(`Invalid arguments: ${parsed.error.issues.map((x) => `${x.path.join(".") || "input"}: ${x.message}`).join("; ")}`);

  ctx = { p, brandId: brand.id, brand: brand.name, now: await withSystem((tx) => appNow(tx)), startedAtMs, slot: null, account: null };
  try {
    const safe = jsonSafe(await tool.run(ctx, parsed.data as Record<string, unknown>));
    return finish("ok", { content: [{ type: "text", text: JSON.stringify(safe, null, 2) }], structuredContent: safe });
  } catch (e) {
    if (e instanceof Refused || e instanceof UserError) return refuse(e.message);
    log.error("mcp cycle tool failed", { tool: name, error: e });
    return finish("error", { isError: true, content: [{ type: "text", text: "The tool failed on the server. Try again, or use the Autopilot page." }] });
  }
}
