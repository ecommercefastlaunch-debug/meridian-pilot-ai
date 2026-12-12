import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys, DemoAdapter } from "./helpers";
import { makePausedLaunch, proposalStatus } from "./flows";
import type { DemoIds } from "@/demo/seed";
import { createProposal, decideProposal, ApprovalError } from "@/domain/proposals";
import { executeProposal } from "@/domain/executor";
import { savePolicyVersion, type PolicyInput } from "@/domain/policy";
import { decideAndQueue, manualAction, requestLaunchActivation } from "@/domain/workflow";
import { syncStructure } from "@/domain/sync";

let ids: DemoIds;
let launch: Awaited<ReturnType<typeof makePausedLaunch>>;
const owner = () => ({ id: ids.users.owner, role: "owner" as const });
const approver = () => ({ id: ids.users.approver, role: "approver" as const });

const basePolicy: PolicyInput = {
  mode: "approval", autopilotActions: [], currency: "PHP", targetCostMinor: 150_000n, dailyEnvelopeMinor: 300_000n, experimentAllocationMinor: 100_000n,
  maxIncreaseMinor: 50_000n, maxIncreasePctBp: 10_000, minSpendMinor: 100_000n, minConversions: 3, cooldownHours: 24, attributionMaturityHours: 72, maxDataAgeMinutes: 180,
};
const setPolicy = (p: Partial<PolicyInput>) => sys((tx) => savePolicyVersion(tx, ids.brands.masterclass, "brand", null, { ...basePolicy, ...p }, ids.users.owner));
const adsets = async () => (await db()<{ meta_id: string; daily_budget_minor: bigint }[]>`select mo.meta_id, mo.daily_budget_minor from meta_objects mo join launch_steps ls on ls.meta_id = mo.meta_id where ls.launch_id = ${launch.launchId} and ls.step_key like 'adset:%' order by mo.meta_id`);

beforeAll(async () => {
  ids = await freshDemo();
  launch = await makePausedLaunch(ids);
});

describe("approvals", () => {
  it("only owners/approvers decide, never the proposer, and only the version they saw", async () => {
    const p = await proposalStatus(launch.proposalId);
    await expect(sys((tx) => decideProposal(tx, launch.proposalId, { id: ids.users.operator, role: "operator" }, "approve", p.input_hash))).rejects.toThrow(ApprovalError);
    await expect(sys((tx) => decideProposal(tx, launch.proposalId, { id: ids.users.approver, role: "approver" }, "approve", "stale-hash"))).rejects.toThrow(/changed after you opened it/);
    const { proposal } = await sys((tx) => createProposal(tx, { brandId: ids.brands.masterclass, action: "pause", targetMetaId: "demo_ad_legacy", params: {}, rationale: "x", evidence: {}, dataWindow: {}, spendAtRiskMinor: 0n, currency: "PHP", ruleRef: "manual", proposedBy: `user:${ids.users.approver}` }));
    await expect(sys((tx) => decideProposal(tx, proposal.id, approver(), "approve", proposal.input_hash))).rejects.toThrow(/your own proposal/);
  });

  it("an approval expires when the inputs change (policy version) before execution", async () => {
    const p = await proposalStatus(launch.proposalId);
    await sys((tx) => decideAndQueue(tx, launch.proposalId, approver(), "approve", p.input_hash));
    await setPolicy({ notes: "changed after approval" });
    await drain(undefined, 10, ["activate_launch"]);
    expect((await proposalStatus(launch.proposalId)).status).toBe("expired");
    const [l] = await db()<{ status: string }[]>`select status from launches where id = ${launch.launchId}`;
    expect(l.status).toBe("created_paused");
  });

  it("activates the whole group after approval of the fresh proposal: ads, ad sets, then campaign", async () => {
    const fresh = await sys((tx) => requestLaunchActivation(tx, launch.launchId));
    expect(fresh.id).not.toBe(launch.proposalId);
    await sys((tx) => decideAndQueue(tx, fresh.id, approver(), "approve", fresh.input_hash));
    const res = await drain(undefined, 10, ["activate_launch"]);
    expect(res.map((r) => r.outcome)).toEqual(["succeeded"]);
    expect((await proposalStatus(fresh.id)).status).toBe("executed");
    const objs = await db()<{ status: string }[]>`select mo.status from meta_objects mo join launch_steps ls on ls.meta_id = mo.meta_id where ls.launch_id = ${launch.launchId} and ls.step_key not like 'video:%' and ls.step_key not like 'creative:%'`;
    expect(objs.every((o) => o.status === "ACTIVE")).toBe(true);
    const [r] = await db()<{ status: string; daily_delta_minor: bigint }[]>`select status, daily_delta_minor from budget_reservations where proposal_id = ${fresh.id}`;
    expect(r).toMatchObject({ status: "committed", daily_delta_minor: 100_000n });
    const [e] = await db()<{ status: string }[]>`select status from experiments where id = (select experiment_id from launches where id = ${launch.launchId})`;
    expect(e.status).toBe("running");
  });
});

describe("budget authority", () => {
  it("concurrent jobs cannot double-authorise a budget", async () => {
    // managed exposure is now PHP 1,000/day; envelope PHP 1,400 leaves room for one +PHP 300 only
    await setPolicy({ dailyEnvelopeMinor: 140_000n });
    const [a, b] = await adsets();
    const mk = (target: string) => sys((tx) => createProposal(tx, { brandId: ids.brands.masterclass, action: "change_budget", targetMetaId: target, adAccountId: "act_demo_ph", params: { new_daily_budget_minor: (a.daily_budget_minor + 30_000n).toString() }, rationale: "test", evidence: {}, dataWindow: {}, spendAtRiskMinor: 30_000n, currency: "PHP", ruleRef: "test", proposedBy: "user:test" }));
    const [pa, pb] = [(await mk(a.meta_id)).proposal, (await mk(b.meta_id)).proposal];
    const results = await Promise.all([executeProposal(pa.id, { kind: "user", id: ids.users.owner, role: "owner" }), executeProposal(pb.id, { kind: "user", id: ids.users.owner, role: "owner" })]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual(["blocked", "executed"]);
    const blocked = results.find((r) => r.status === "blocked")!;
    expect(blocked.detail).toMatch(/brand limit/);
    const held = await db()`select 1 from budget_reservations where status = 'held'`;
    expect(held.length).toBe(0);
  });

  it("blank limits grant nothing", async () => {
    await setPolicy({ dailyEnvelopeMinor: null });
    const [a] = await adsets();
    const { proposal } = await sys((tx) => createProposal(tx, { brandId: ids.brands.masterclass, action: "change_budget", targetMetaId: a.meta_id, adAccountId: "act_demo_ph", params: { new_daily_budget_minor: (a.daily_budget_minor + 1_000n).toString() }, rationale: "t", evidence: {}, dataWindow: {}, spendAtRiskMinor: 1_000n, currency: "PHP", ruleRef: "t", proposedBy: "user:test" }));
    const r = await executeProposal(proposal.id, { kind: "user", id: ids.users.owner, role: "owner" });
    expect(r.status).toBe("blocked");
    expect(r.detail).toMatch(/blank limits never grant/);
    await setPolicy({});
  });
});

describe("manual edits and human pauses", () => {
  it("a manual edit in Ads Manager invalidates a pending write and sets a manual override", async () => {
    const [, b] = await adsets();
    const { proposal } = await sys((tx) => createProposal(tx, { brandId: ids.brands.masterclass, action: "change_budget", targetMetaId: b.meta_id, adAccountId: "act_demo_ph", params: { new_daily_budget_minor: (b.daily_budget_minor + 5_000n).toString() }, rationale: "agent idea", evidence: {}, dataWindow: {}, spendAtRiskMinor: 5_000n, currency: "PHP", ruleRef: "mb.scale.under_target", proposedBy: "agent:media_buyer" }));
    await DemoAdapter.humanEdit(db(), b.meta_id, { daily_budget: "45000" });
    await syncStructure(ids.brands.masterclass, "act_demo_ph");
    expect((await proposalStatus(proposal.id)).status).toBe("superseded");
    const [o] = await db()<{ manual_override_until: Date | null; daily_budget_minor: bigint }[]>`select manual_override_until, daily_budget_minor from meta_objects where meta_id = ${b.meta_id}`;
    expect(o.daily_budget_minor).toBe(45_000n);
    expect(o.manual_override_until!.getTime()).toBeGreaterThan(Date.now());
    const r = await executeProposal(proposal.id, { kind: "agent", id: "media_buyer" });
    expect(r.status).toBe("failed"); // superseded proposals never execute
  });

  it("an edit between validation and the write is caught by the live check", async () => {
    const [a] = await adsets();
    const res = await sys((tx) => manualAction(tx, owner(), ids.brands.masterclass, "pause", { metaId: a.meta_id, level: "adset", adAccountId: "act_demo_ph" }, {}, "owner pause"));
    expect(res.queued).toBe(true);
    await DemoAdapter.humanEdit(db(), a.meta_id, { daily_budget: "77000" });
    await drain(undefined, 10, ["execute_proposal"]);
    const p = await proposalStatus(res.proposal.id);
    expect(p.status).toBe("blocked");
    expect(p.status_reason).toMatch(/Conflicting edit/);
  });

  it("never auto-resumes a human-paused ad", async () => {
    const [ad] = await db()<{ meta_id: string }[]>`select ls.meta_id from launch_steps ls where ls.launch_id = ${launch.launchId} and ls.step_key like 'ad:%' limit 1`;
    await DemoAdapter.humanEdit(db(), ad.meta_id, { status: "PAUSED" });
    await syncStructure(ids.brands.masterclass, "act_demo_ph");
    const [o] = await db()<{ pause_reason: string }[]>`select pause_reason from meta_objects where meta_id = ${ad.meta_id}`;
    expect(o.pause_reason).toBe("human");
    // brand-wide Autopilot no longer exists (I1): agents run only owner-approved proposals, the way the daily
    // cycle records its standing authorization. Even approved, an agent never resumes a person's pause.
    await db()`update meta_objects set manual_override_until = null where meta_id = ${ad.meta_id}`;
    const { proposal } = await sys((tx) => createProposal(tx, { brandId: ids.brands.masterclass, action: "resume", targetMetaId: ad.meta_id, adAccountId: "act_demo_ph", params: {}, rationale: "agent wants it back", evidence: {}, dataWindow: {}, spendAtRiskMinor: 0n, currency: "PHP", ruleRef: "t", proposedBy: "agent:cycle" }));
    await sys((tx) => decideProposal(tx, proposal.id, owner(), "approve", proposal.input_hash, "standing authorization"));
    const r = await executeProposal(proposal.id, { kind: "agent", id: "cycle" });
    expect(r.status).toBe("blocked");
    expect(r.detail).toMatch(/never resumed automatically/);
  });
});

describe("positive-spend guards", () => {
  const scaleProposal = async () => {
    const [a] = await adsets();
    await db()`update meta_objects set manual_override_until = null`;
    return (await sys((tx) => createProposal(tx, { brandId: ids.brands.masterclass, action: "change_budget", targetMetaId: a.meta_id, adAccountId: "act_demo_ph", params: { new_daily_budget_minor: (a.daily_budget_minor + 1_000n).toString(), nonce: String(Math.random()) }, rationale: "t", evidence: {}, dataWindow: {}, spendAtRiskMinor: 1_000n, currency: "PHP", ruleRef: "t", proposedBy: "user:test" }))).proposal;
  };
  const ownerExec = (id: string) => executeProposal(id, { kind: "user", id: ids.users.owner, role: "owner" });

  it("blocks on stale data", async () => {
    await db()`update sync_state set last_success_at = now() - interval '5 hours' where ad_account_meta_id = 'act_demo_ph'`;
    const r = await ownerExec((await scaleProposal()).id);
    expect(r.status).toBe("blocked");
    expect(r.detail).toMatch(/Stale/);
    await db()`update sync_state set last_success_at = now() where ad_account_meta_id = 'act_demo_ph'`;
  });

  it("blocks on tracking failure", async () => {
    await db()`insert into tracking_health (brand_id, signal, status, detail) values (${ids.brands.masterclass}, 'crm:paid_enrollment', 'down', 'Manually marked down: test') on conflict (brand_id, signal) do update set status = 'down', detail = excluded.detail`;
    const r = await ownerExec((await scaleProposal()).id);
    expect(r.status).toBe("blocked");
    expect(r.detail).toMatch(/Tracking down/);
    await db()`delete from tracking_health where brand_id = ${ids.brands.masterclass}`;
  });

  it("blocks on unknown currency", async () => {
    await db()`update meta_assets set currency = null where meta_id = 'act_demo_ph'`;
    const r = await ownerExec((await scaleProposal()).id);
    expect(r.status).toBe("blocked");
    expect(r.detail).toMatch(/currency is unknown/);
    await db()`update meta_assets set currency = 'PHP' where meta_id = 'act_demo_ph'`;
  });

  it("blocks on expired grants (revoked token) and asks to reconnect", async () => {
    await DemoAdapter.injectFault(db(), "rev", { type: "token_revoked" });
    const { checkConnection } = await import("@/domain/sync");
    expect(await checkConnection(ids.connectionId)).toBe("revoked");
    const r = await ownerExec((await scaleProposal()).id);
    expect(r.status).toBe("blocked");
    expect(r.detail).toMatch(/reconnect required/);
    const [a] = await db()<{ title: string }[]>`select title from alerts where kind = 'reconnect' and status = 'open' and brand_id = ${ids.brands.masterclass}`;
    expect(a.title).toMatch(/reconnect/i);
    await DemoAdapter.clearFaults(db());
    // a revoked connection never heals itself; it stays revoked until a person reconnects
    expect(await checkConnection(ids.connectionId)).toBe("revoked");
    await db()`update meta_connections set status = 'active' where id = ${ids.connectionId}`; // what the OAuth reconnect does
    expect(await checkConnection(ids.connectionId)).toBe("active");
    expect((await db()`select 1 from alerts where kind = 'reconnect' and status = 'open'`).length).toBe(0);
  });
});
