import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db, sys } from "./helpers";
import { at, cycleBrand, setNow } from "./cycle-helpers";
import { loadCycle } from "@/ui/autopilot-data";
import { describeCutoff, detailLine, planBadge, ranNotice, settledReason } from "@/ui/cycle/labels";
import { manilaDate } from "@/cycle/clock";
import { resetSimClock } from "@/lib/clock";
import { sha256Hex } from "@/lib/crypto";
import { proposeSkill, seedSkillFromRepo } from "@/skills/versions";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The Autopilot page's server actions refuse on the server, whatever the form posts. Each call goes through
 * runAction with a real session cookie; the role is read live from the database, never from a form field.
 * Demo data only; nothing here reaches Meta.
 */

let token = "";
class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (token ? { value: token } : undefined) }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
// lets one test stand in for the cutoff run (to stop it partway); every other call runs the real function
const cutoffHook = vi.hoisted(() => ({ fn: null as null | ((...a: unknown[]) => Promise<unknown>) }));
vi.mock("@/cycle/cutoff", async (orig) => {
  const real = await orig<typeof import("@/cycle/cutoff")>();
  return { ...real, runApprovedNow: (...a: Parameters<typeof real.runApprovedNow>) => (cutoffHook.fn ? cutoffHook.fn(...a) : real.runApprovedNow(...a)) };
});

const actions = await import("@/app/b/[brandId]/autopilot/actions");
const appActions = await import("@/app/actions");
const settingsActions = await import("@/app/actions-autopilot");
const { savePolicyVersion } = await import("@/domain/policy");

let brand = "";
let users: Record<string, string> = {};
let solo = "";

async function signInAs(userId: string) {
  token = randomUUID() + randomUUID();
  await db()`insert into sessions (user_id, token_hash, expires_at) values (${userId}, ${sha256Hex(token)}, ${new Date(Date.now() + 3_600_000)})`;
}

/** Posts the form and returns the error the page would show (the redirect's ?error=), or null. */
async function post(fn: (fd: FormData) => Promise<unknown>, fields: Record<string, string | string[]>): Promise<{ error: string | null; msg: string | null }> {
  const fd = new FormData();
  fd.set("brandId", brand);
  fd.set("returnTo", `/b/${brand}/autopilot`);
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  try {
    await fn(fd);
  } catch (e) {
    if (!(e instanceof Redirected)) throw e;
    const q = new URL(e.url, "http://x").searchParams;
    return { error: q.get("error"), msg: q.get("msg") };
  }
  throw new Error("the action did not redirect");
}

beforeAll(async () => {
  const c = await cycleBrand();
  brand = c.brand;
  users = c.ids.users;
  // an owner of this one brand only, in a tenant with several brands, and not the workspace admin
  const [u] = await db()<{ id: string }[]>`insert into users (tenant_id, email, name, password_hash, is_tenant_admin)
    values (${c.ids.tenantId}, 'solo-owner@demo.local', 'Solo owner', 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAA', false) returning id`;
  solo = u.id;
  await db()`insert into brand_memberships (brand_id, user_id, role) values (${brand}, ${solo}, 'owner')`;
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from brands where tenant_id = ${c.ids.tenantId}`;
  expect(n).toBeGreaterThan(1);
});

beforeEach(() => {
  token = "";
});

describe("Autopilot page actions refuse on the server", () => {
  it("a viewer posting approve is refused and nothing is recorded", async () => {
    await signInAs(users.viewer);
    const before = await db()<{ n: number }[]>`select count(*)::int as n from plan_review_events where brand_id = ${brand}`;
    const r = await post(actions.approveAction, { actionId: randomUUID(), role: "owner" });
    expect(r.error).toBe("Viewers can't review plans");
    const after = await db()<{ n: number }[]>`select count(*)::int as n from plan_review_events where brand_id = ${brand}`;
    expect(after[0].n).toBe(before[0].n);
  });

  it("an operator posting enableCycle is refused and the cycle stays paused", async () => {
    await db()`update cycle_settings set enabled = false where brand_id = ${brand}`;
    await signInAs(users.operator);
    const r = await post(actions.enableCycleAction, { role: "owner" });
    expect(r.error).toMatch(/^Only the owner can turn on the daily cycle/);
    const [s] = await db()<{ enabled: boolean }[]>`select enabled from cycle_settings where brand_id = ${brand}`;
    expect(s.enabled).toBe(false);
    await db()`update cycle_settings set enabled = true where brand_id = ${brand}`;
  });

  it("an operator posting runApprovedNow is refused", async () => {
    await signInAs(users.operator);
    const r = await post(actions.runApprovedNowAction, { role: "owner" });
    expect(r.error).toBe("Only the owner can run approved actions now");
  });

  it("an operator posting saveAuthorization is refused and no authorization is added", async () => {
    await signInAs(users.operator);
    const before = await db()<{ n: number }[]>`select count(*)::int as n from cycle_authorizations where brand_id = ${brand}`;
    const r = await post(actions.saveAuthorizationAction, {
      role: "owner", adAccountId: "act_demo_ph", actions: ["pause"], dailyBudget: "999999", testDaily: "1", expiresOn: "2099-01-01",
    });
    expect(r.error).toBe("Only the owner can grant spending authority");
    const after = await db()<{ n: number }[]>`select count(*)::int as n from cycle_authorizations where brand_id = ${brand}`;
    expect(after[0].n).toBe(before[0].n);
  });

  it("saving an authorization says tonight's plan is skipped because its limits changed (I8)", async () => {
    await signInAs(users.owner);
    const r = await post(actions.saveAuthorizationAction, {
      adAccountId: "act_demo_ph", actions: ["pause", "budget_decrease", "resume", "budget_increase", "launch_test", "schedule_test"], dailyBudget: "5000", testDaily: "300", reserve: "100", expiresOn: "2099-01-01",
    });
    expect(r.error).toBeNull();
    expect(r.msg).toMatch(/^Standing authorization saved \(policy version [0-9a-f]{8}\)\. Tonight's plan, if one was already made, is skipped at 10 PM because its limits changed; the next noon plan uses the new limits\.$/);
  });

  it("a number of days without a cost per purchase to stop above is refused (I5)", async () => {
    await signInAs(users.owner);
    const before = await db()<{ n: number }[]>`select count(*)::int as n from cycle_authorizations where brand_id = ${brand}`;
    const r = await post(actions.saveAuthorizationAction, {
      adAccountId: "act_demo_ph", actions: ["pause"], dailyBudget: "5000", testDaily: "300", reserve: "100", stopCppDays: "3", expiresOn: "2099-01-01",
    });
    expect(r.error).toBe("Set the cost per purchase to stop above, or leave the number of days empty");
    const after = await db()<{ n: number }[]>`select count(*)::int as n from cycle_authorizations where brand_id = ${brand}`;
    expect(after[0].n).toBe(before[0].n);
  });

  it("the brand limits form leaves the per-account amounts alone and saves everything else", async () => {
    await signInAs(users.owner);
    const amounts = async () => (await db()<{ d: string | null; r: string | null; a: string | null; t: string | null }[]>`
      select daily_budget_minor::text d, reserve_minor::text r, test_allocation_minor::text a, test_daily_minor::text t from autopilot_settings where brand_id = ${brand}`)[0];
    const before = await amounts();
    // a stale form (or a hand-made post) still sends the four amounts the cycle reads from each account's authorization
    const r = await post(settingsActions.saveAutopilotSettingsAction, {
      currency: "PHP", markets: "PH", accountIds: "act_demo_ph", creativeSources: "drive", dailyBudget: "9999", reserve: "999", testAllocation: "2222", testDaily: "444",
      testMaxSpend: "1500", testMaxDays: "6", minPurchases: "4", lagHours: "48", scaleStep: "15", cooldown: "72", allowReverse: "on",
    });
    expect(r.error).toBeNull();
    expect(await amounts()).toEqual(before);
    const [s] = await db()<{ test_max_spend_minor: bigint; test_max_days: number; min_purchases: number; conversion_lag_hours: number; scale_step_pct: number; scale_cooldown_hours: number; allow_reverse: boolean }[]>`
      select test_max_spend_minor, test_max_days, min_purchases, conversion_lag_hours, scale_step_pct, scale_cooldown_hours, allow_reverse from autopilot_settings where brand_id = ${brand}`;
    expect(s).toEqual({ test_max_spend_minor: 150000n, test_max_days: 6, min_purchases: 4, conversion_lag_hours: 48, scale_step_pct: 15, scale_cooldown_hours: 72, allow_reverse: true });
    // P2-R39 and M1: the message says what saving does to tonight's plan
    expect(r.msg).toBe("Limits saved. The next noon plan uses them. Tonight's plan keeps the amounts it was made with, except that a planned test is removed at the next re-check if you changed Days per test or lowered Most one test spends; disapprove anything else you no longer want.");
    // the server refuses fewer than 3 days per test (the form's minimum too)
    const two = await post(settingsActions.saveAutopilotSettingsAction, {
      currency: "PHP", markets: "PH", accountIds: "act_demo_ph", creativeSources: "drive", testMaxSpend: "1500", testMaxDays: "2", minPurchases: "4", lagHours: "48", scaleStep: "15", cooldown: "72",
    });
    expect(two.error).toBe("Days per test must be a whole number from 3 to 30");
    expect((await db()<{ d: number }[]>`select test_max_days as d from autopilot_settings where brand_id = ${brand}`)[0].d).toBe(6);
  });

  it("only the owner can switch on acting on Meta's activity log; it starts off, saving stamps the switch-on time, unticking turns it off (F1)", async () => {
    const sw = async () => (await db()<{ on: boolean; since: Date | null }[]>`select use_activity_log as on, use_activity_log_since as since from autopilot_settings where brand_id = ${brand}`)[0];
    // every brand starts off, existing rows included: the column defaults to false and nothing fills it in
    const [col] = await db()<{ column_default: string; is_nullable: string }[]>`select column_default, is_nullable from information_schema.columns
      where table_name = 'autopilot_settings' and column_name = 'use_activity_log'`;
    expect(col).toEqual({ column_default: "false", is_nullable: "NO" });
    expect(await sw()).toEqual({ on: false, since: null });
    const form = { currency: "PHP", markets: "PH", accountIds: "act_demo_ph", creativeSources: "drive", testMaxSpend: "1500", testMaxDays: "6", minPurchases: "4", lagHours: "48", scaleStep: "15", cooldown: "72" };
    for (const who of [users.operator, users.approver, users.viewer]) {
      await signInAs(who);
      const r = await post(settingsActions.saveAutopilotSettingsAction, { ...form, useActivityLog: "on" });
      expect(r.error).toBeTruthy();
      expect(await sw()).toEqual({ on: false, since: null });
    }
    await signInAs(users.owner);
    await setNow(at("2027-01-05", "09:00"));
    expect((await post(settingsActions.saveAutopilotSettingsAction, { ...form, useActivityLog: "on" })).error).toBeNull();
    const on = await sw();
    expect(on.on).toBe(true);
    expect(Math.abs(on.since!.getTime() - at("2027-01-05", "09:00").getTime())).toBeLessThan(5_000); // the application clock
    // saving again with it still ticked keeps the switch-on time
    await setNow(at("2027-01-06", "09:00"));
    expect((await post(settingsActions.saveAutopilotSettingsAction, { ...form, useActivityLog: "on" })).error).toBeNull();
    expect(await sw()).toEqual(on);
    // unticked (absent from the form) is off, and the time is cleared
    expect((await post(settingsActions.saveAutopilotSettingsAction, form)).error).toBeNull();
    expect(await sw()).toEqual({ on: false, since: null });
    await resetSimClock(db());
  });

  it("an owner of one brand in a multi-brand tenant cannot change the global media-buyer guidance", async () => {
    await sys((tx) => seedSkillFromRepo(tx));
    const ref = "references/reporting.md";
    const text = readFileSync(path.join(process.cwd(), "skills", "media-buyer", ref), "utf8");
    const v = await sys((tx) => proposeSkill(tx, "media-buyer", { [ref]: `${text}\nSpend at most 5 percent more.\n` }, "agent:research"));
    expect(v.status).toBe("proposed");
    await signInAs(solo);
    const r = await post(actions.promoteSkillAction, { versionId: v.id, role: "owner" });
    expect(r.error).toBe("Only a tenant admin who owns this brand can change the media-buyer guidance"); // I8: says who may, as checked
    const [row] = await db()<{ status: string }[]>`select status from skill_versions where id = ${v.id}`;
    expect(row.status).toBe("proposed");
    // the workspace admin (owner of every demo brand) may
    await signInAs(users.owner);
    const ok = await post(actions.promoteSkillAction, { versionId: v.id });
    expect(ok.error).toBeNull();
    expect(ok.msg).toMatch(/is now in use from the next noon plan/);
  });
});

describe("Refresh now and missed refresh slots", () => {
  const D = "2027-01-20";
  const run = (routine: string, hhmm: string, finished: string | null, date = D) =>
    db()`insert into cycle_runs (brand_id, routine, slot, caller, status, started_at, finished_at, result)
      values (${brand}, ${routine}, ${at(date, hhmm)}, 'duet', ${finished ? "done" : "running"}, ${at(date, hhmm)}, ${finished ? at(date, finished) : null}, ${db().json({ slot: at(date, hhmm).toISOString(), accounts: [{ id: "act_demo_ph", status: "done" }], partial: false, flagged: [] })})
      on conflict (brand_id, routine, slot) do nothing`;

  beforeAll(async () => {
    await db()`update cycle_settings set enabled_at = ${at("2027-01-19", "20:00")}, enabled = true where brand_id = ${brand}`;
    for (const [r, t, d] of [["publish", "20:00", "2027-01-19"], ["cutoff", "22:00", "2027-01-19"], ["learning", "23:00", "2027-01-19"]] as const) await run(r, t, t.replace(/:00$/, ":03"), d);
    // 12:00 refresh and the noon plan never ran; the 6 PM refresh did
    for (const [r, t] of [["refresh", "00:00"], ["refresh", "06:00"], ["morning_summary", "08:00"], ["refresh", "18:00"]] as const) await run(r, t, t.replace(/:00$/, ":03"));
    await setNow(at(D, "20:30"));
  });
  afterAll(async () => {
    await resetSimClock(db());
  });

  it("a later finished refresh hides the missed noon refresh; the missed noon plan stays", async () => {
    const c = await sys((tx) => loadCycle(tx, brand, at(D, "20:30")));
    const missed = c.missed.map((m) => `${m.routine}@${m.slot.toISOString()}`);
    expect(missed).toContain(`plan@${at(D, "12:00").toISOString()}`);
    expect(missed).not.toContain(`refresh@${at(D, "12:00").toISOString()}`);
  });

  it("Refresh now in a slot that already finished says when, and when the next one is", async () => {
    await signInAs(users.owner);
    const r = await post(actions.refreshNowAction, {});
    expect(r.error).toBeNull();
    expect(r.msg).toBe("Already refreshed at 6:03 PM. The next refresh is at 12:00 AM.");
  });
});

describe("Run approved actions now: what the owner is told", () => {
  it("counts not-confirmed and awaiting read-back apart from sent and failed", () => {
    const a = (exec_status: string, reason: string | null = null) => ({ id: randomUUID(), kind: "pause", exec_status, reason });
    const text = describeCutoff({ slot: "x", plans: [{ planId: "p", account: "act", version: 1, result: "partial", actions: [
      a("executed"), a("dispatched"), a("ambiguous", "Meta did not answer in time"), a("failed", "Ad set not found"), a("skipped", "Changed on Meta"), a("deferred", "Rate limited"),
    ] }] });
    expect(text).toBe("Tonight's plan: 1 sent; 1 sent, awaiting read-back; 1 not confirmed (Meta did not answer in time); 1 skipped (Changed on Meta); 1 failed (Ad set not found); 1 waiting to retry before 11:59 PM (Rate limited).");
  });

  describe("a run that throws", () => {
    const D = "2027-02-03";
    let actionId = "";
    beforeAll(async () => {
      await setNow(at(D, "22:30"));
      const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by)
        values (${brand}, 'act_demo_ph', ${D}::date, 1, 'executing', 'PHP', ${at(D, "20:00")}, ${at(D, "22:00")}, 'test') returning id`;
      const [x] = await db()<{ id: string }[]>`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, idempotency_key)
        values (${p.id}, ${brand}, 'act_demo_ph', 'pause', 'adset', 'demo_adset_legacy', ${`plan:test:${randomUUID()}`}) returning id`;
      actionId = x.id;
      expect(manilaDate(at(D, "22:30"))).toBe(D);
    });
    afterAll(async () => {
      cutoffHook.fn = null;
      await resetSimClock(db());
    });

    it("before sending anything: nothing was changed", async () => {
      cutoffHook.fn = async () => { throw new Error("connection reset"); };
      await signInAs(users.owner);
      const r = await post(actions.runApprovedNowAction, {});
      expect(r.error).toBe("That did not work. Nothing was changed.");
    });

    it("after some actions were sent: the run stopped partway", async () => {
      cutoffHook.fn = async () => {
        await db()`update plan_actions set exec_status = 'executed' where id = ${actionId}`;
        throw new Error("connection reset");
      };
      await signInAs(users.owner);
      const r = await post(actions.runApprovedNowAction, {});
      expect(r.error).toBe("The run stopped partway. Check each action's receipt below.");
    });
  });
});

describe("an action whose day is over", () => {
  it("drops the promise to try again before 11:59 PM and keeps the cause", () => {
    const r = "Meta asked us to slow down. It is tried again before 11:59 PM.";
    expect(settledReason(r, true)).toBe("Meta asked us to slow down.");
    expect(settledReason(r, false)).toBe(r);
    expect(settledReason("It is tried again before 11:59 PM.", true)).toBeNull();
    expect(settledReason("Changed on Meta since the plan was made.", true)).toBe("Changed on Meta since the plan was made.");
  });
});

describe("a finished plan's badge and an action's detail line (R30)", () => {
  it("says \"Finished, nothing sent\" when nothing ran, and \"Ran\" when something did", () => {
    expect(planBadge("done", [{ execStatus: "skipped" }, { execStatus: "cancelled" }])).toEqual({ label: "Finished, nothing sent", tone: "neutral" });
    expect(planBadge("done", [])).toEqual({ label: "Finished, nothing sent", tone: "neutral" });
    expect(planBadge("done", [{ execStatus: "skipped" }, { execStatus: "executed" }])).toEqual({ label: "Ran", tone: "ok" });
    expect(planBadge("review", [])).toEqual({ label: "Pending review", tone: "warn" });
    // a change that may have reached Meta is never "nothing sent"
    expect(planBadge("done", [{ execStatus: "ambiguous" }, { execStatus: "skipped" }])).toEqual({ label: "Finished, not confirmed", tone: "warn" });
    expect(planBadge("done", [{ execStatus: "dispatched" }])).toEqual({ label: "Finished, not confirmed", tone: "warn" });
  });

  it("shows the same reason once", () => {
    const why = "Object is monitor-only; opt it into management first";
    expect(detailLine(["Meta lib_adset_main", why, why])).toBe(`Meta lib_adset_main · ${why}`);
    expect(detailLine([null, why, undefined, why])).toBe(why);
    expect(detailLine(["Meta x", "Paused", "Changed on Meta"])).toBe("Meta x · Paused · Changed on Meta");
  });
});

describe("brand-wide Autopilot is gone (I1)", () => {
  const brandMode = async () => (await db()<{ mode: string; autopilot_actions: string[] }[]>`
    select pv.mode, pv.autopilot_actions from policies p join policy_versions pv on pv.id = p.current_version_id where p.brand_id = ${brand} and p.scope = 'brand'`)[0];
  it("the owner posting mode=autopilot on the settings page is refused and the brand stays in approval mode", async () => {
    await signInAs(users.owner);
    const before = await brandMode();
    const r = await post(appActions.savePolicyAction, { returnTo: `/b/${brand}/settings/automation`, mode: "autopilot", currency: "PHP", dailyEnvelope: "5000", autopilotActions: ["pause", "change_budget", "launch_test"] });
    expect(r.error).toBe("Brand-wide Autopilot is no longer available. Use the daily cycle's account authorization on the Autopilot page.");
    expect(await brandMode()).toEqual(before);
  });

  it("an approval-mode save cannot smuggle in actions that run without approval", async () => {
    await signInAs(users.owner);
    const r = await post(appActions.savePolicyAction, { returnTo: `/b/${brand}/settings/automation`, mode: "approval", currency: "PHP", dailyEnvelope: "5000", autopilotActions: ["pause", "change_budget"] });
    expect(r.error).toBeNull();
    expect(await brandMode()).toEqual({ mode: "approval", autopilot_actions: [] });
  });

  it("no other caller can save a brand (or campaign) Autopilot version either; the account authorization still can", async () => {
    const input = { mode: "autopilot" as const, autopilotActions: ["pause"], currency: "PHP", dailyEnvelopeMinor: 500_000n };
    await expect(sys((tx) => savePolicyVersion(tx, brand, "brand", null, input, users.owner))).rejects.toThrow(/Brand-wide Autopilot is no longer available/);
    await expect(sys((tx) => savePolicyVersion(tx, brand, "campaign", "demo_campaign_x", input, users.owner))).rejects.toThrow(/Brand-wide Autopilot is no longer available/);
    const v = await sys(async (tx) => {
      const out = await savePolicyVersion(tx, brand, "account", "act_demo_ph", input, users.owner);
      throw Object.assign(new Error("rollback"), { out });
    }).catch((e: Error & { out?: { mode: string } }) => e.out);
    expect(v?.mode).toBe("autopilot");
  });
});

describe("the finished plan's notice (I6)", () => {
  const closes = new Date("2026-12-12T14:00:00Z"); // 10:00 PM Manila
  const act = (execStatus: string, receiptAt: string | null) => ({ execStatus, receipt: receiptAt ? { at: receiptAt, outcome: execStatus } : null });
  const plan = (actions: Array<{ execStatus: string; receipt: Record<string, unknown> | null }>, cutoffFinishedAt: Date | null = null) =>
    ({ reviewClosesAt: closes, cutoffFinishedAt, actions }) as unknown as Parameters<typeof ranNotice>[0];

  it("skipped and failed actions carry receipts but are not \"Ran\"", () => {
    expect(ranNotice(plan([act("skipped", "2026-12-12T14:00:30Z"), act("failed", "2026-12-12T14:01:00Z")]))).toBe("Review closed at 10:00 PM. Nothing was sent.");
  });

  it("the time comes from executed receipts only", () => {
    expect(ranNotice(plan([act("executed", "2026-12-12T14:02:00Z"), act("failed", "2026-12-12T14:09:00Z")]))).toBe("Ran at 10:02 PM");
  });

  it("only changes not confirmed: sent, not confirmed", () => {
    expect(ranNotice(plan([act("ambiguous", "2026-12-12T14:03:00Z"), act("skipped", "2026-12-12T14:05:00Z")]))).toBe("Sent at 10:03 PM, not confirmed");
    expect(ranNotice(plan([act("dispatched", null)], new Date("2026-12-12T14:04:00Z")))).toBe("Sent at 10:04 PM, not confirmed");
  });

  it("executed without a receipt time falls back to the cutoff's finish", () => {
    expect(ranNotice(plan([act("executed", null)], new Date("2026-12-12T14:06:00Z")))).toBe("Ran at 10:06 PM");
    expect(ranNotice(plan([act("executed", null)]))).toBe("Ran");
  });
});

describe("the morning summary's outcome tag (I8)", () => {
  it("takes its tone from the outcome constants, not a copy of their wording", async () => {
    const { outcomeTone, finishedOutcome } = await import("@/cycle/outcome");
    for (const statuses of [["executed"], ["ambiguous"], ["skipped"], []]) {
      const o = finishedOutcome(statuses);
      expect(outcomeTone(o.label)).toBe(o.tone);
    }
    expect(outcomeTone("Not started before the time limit")).toBe("neutral");
  });
});

