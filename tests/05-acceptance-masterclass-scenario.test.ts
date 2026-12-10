import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys, DemoAdapter } from "./helpers";
import { makeRunningExperiment, resync } from "./flows";
import type { DemoIds } from "@/demo/seed";
import { importCrmEvents } from "@/domain/crm";
import { evaluateAndRecord } from "@/domain/experiments";
import { evaluateTrackingHealth } from "@/domain/measurement";
import { runMediaBuyer } from "@/agents/media-buyer";
import { manualAction } from "@/domain/workflow";

/**
 * Spec acceptance scenario (fictional amounts): PHP 1,000/day test envelope for two masterclass
 * hooks, success metric = cost per paid enrollment. Hook A gets more clicks, Hook B more
 * registrations, and payment tracking is down.
 */
let ids: DemoIds;
let x: Awaited<ReturnType<typeof makeRunningExperiment>>;
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

beforeAll(async () => {
  ids = await freshDemo();
  x = await makeRunningExperiment(ids, 7);
  await DemoAdapter.setAdProfile(db(), x.adA, { ctrBp: 260, regRateBp: 700 }); // more clicks
  await DemoAdapter.setAdProfile(db(), x.adB, { ctrBp: 110, regRateBp: 3800 }); // more registrations
  await resync(ids);
  // payments stopped arriving 4 days ago while ads kept spending
  await sys((tx) => importCrmEvents(tx, ids.brands.masterclass, { source: "paymongo-demo", events: [
    { external_id: "pay-1", event_type: "paid_enrollment", occurred_at: daysAgo(6.5), value: "1997.00", currency: "PHP", ad_id: x.adB },
  ] }));
  await sys((tx) => evaluateTrackingHealth(tx, ids.brands.masterclass, "crm:paid_enrollment", "paid_enrollment", 48));
});

describe("acceptance: two masterclass hooks, payment tracking down", () => {
  it("the experiment runs inside the PHP 1,000/day test envelope", async () => {
    const [r] = await db()<{ daily_delta_minor: bigint; currency: string; status: string }[]>`select daily_delta_minor, currency, status from budget_reservations where proposal_id = ${x.proposalId} or proposal_id in (select proposal_id from launches where id = ${x.launchId})`;
    expect(r).toMatchObject({ daily_delta_minor: 100_000n, currency: "PHP", status: "committed" });
    const [e] = await db()<{ success_metric: string; method: string }[]>`select success_metric, method from experiments where id = ${x.experimentId}`;
    expect(e).toEqual({ success_metric: "cost_per_paid_enrollment", method: "directional" });
  });

  it("detects that payment tracking is down", async () => {
    const [t] = await db()<{ status: string }[]>`select status from tracking_health where brand_id = ${ids.brands.masterclass} and signal = 'crm:paid_enrollment'`;
    expect(t.status).toBe("down");
  });

  it("shows both observations, marks evidence incomplete and alerts with a tracking check", async () => {
    const a = await sys((tx) => evaluateAndRecord(tx, x.experimentId));
    expect(a.decision).toBe("evidence_incomplete");
    expect(a.evidenceComplete).toBe(false);
    const A = a.observations.find((o) => o.adIds.includes(x.adA))!;
    const B = a.observations.find((o) => o.adIds.includes(x.adB))!;
    expect(A.outboundClicks).toBeGreaterThan(B.outboundClicks);
    expect(B.registrations).toBeGreaterThan(A.registrations);
    expect(A.paidEnrollments).toBeNull(); // unknown, not zero
    expect(a.narrative.join(" ")).toMatch(/Clicks alone never decide/);
    const [alert] = await db()<{ severity: string; body: string; suggested_action: string }[]>`select severity, body, suggested_action from alerts where kind = 'evidence_incomplete' and status = 'open'`;
    expect(alert.severity).toBe("critical");
    expect(alert.body).toMatch(/Scaling is blocked/);
    expect(alert.suggested_action).toMatch(/tracking/i);
  });

  it("blocks scaling while evidence is incomplete", async () => {
    const mb = await sys((tx) => runMediaBuyer(tx, ids.brands.masterclass));
    const scale = await db()`select 1 from proposals where rule_ref = 'mb.scale.under_target'`;
    expect(scale.length).toBe(0);
    expect(mb.notes.join(" ")).toMatch(/not measurable|blocked while tracking is down/);
    const [adset] = await db()<{ meta_id: string; daily_budget_minor: bigint }[]>`select meta_id, daily_budget_minor from meta_objects where meta_id = (select parent_meta_id from meta_objects where meta_id = ${x.adB})`;
    const r = await sys((tx) => manualAction(tx, { id: ids.users.owner, role: "owner" }, ids.brands.masterclass, "change_budget", { metaId: adset.meta_id, level: "adset", adAccountId: "act_demo_ph" }, { new_daily_budget_minor: (adset.daily_budget_minor + 10_000n).toString() }, "owner wants to scale B"));
    await drain(undefined, 5, ["execute_proposal"]);
    const [p] = await db()<{ status: string; status_reason: string }[]>`select status, status_reason from proposals where id = ${r.proposal.id}`;
    expect(p.status).toBe("blocked");
    expect(p.status_reason).toMatch(/Tracking down: crm:paid_enrollment/);
  });

  it("re-evaluates the original rule when fresh data matures, keeping the full history", async () => {
    // tracking is repaired and the backlog of payments arrives (all older than the 72h maturity window)
    const events = [
      ...Array.from({ length: 9 }, (_, i) => ({ external_id: `b-${i}`, event_type: "paid_enrollment" as const, occurred_at: daysAgo(4 + (i % 3) * 0.3), value: "1997.00", currency: "PHP", ad_id: x.adB })),
      { external_id: "a-1", event_type: "paid_enrollment" as const, occurred_at: daysAgo(4.2), value: "1997.00", currency: "PHP", utm_content: `ad_${x.adA}`.replace("ad_", "") },
      { external_id: "x-1", event_type: "paid_enrollment" as const, occurred_at: daysAgo(4.1), value: "1997.00", currency: "PHP" }, // unmatched: counted, never attributed
    ];
    const imp = await sys((tx) => importCrmEvents(tx, ids.brands.masterclass, { source: "paymongo-demo", events: [...events, { external_id: "live-1", event_type: "paid_enrollment", occurred_at: daysAgo(0.1), value: "1997.00", currency: "PHP", ad_id: x.adB }] }));
    expect(imp.unmatched).toBe(1);
    expect(await sys((tx) => evaluateTrackingHealth(tx, ids.brands.masterclass, "crm:paid_enrollment", "paid_enrollment", 48))).toBe("healthy");
    // before the scheduled end the rule keeps collecting: no peeking
    const mid = await sys((tx) => evaluateAndRecord(tx, x.experimentId));
    expect(mid.decision).toBe("collecting");
    expect(mid.evidenceComplete).toBe(true);
    // after the end date, the same pre-registered rule decides
    await db()`update experiments set ends_at = now() - interval '1 hour' where id = ${x.experimentId}`;
    const end = await sys((tx) => evaluateAndRecord(tx, x.experimentId));
    expect(["winner", "inconclusive"]).toContain(end.decision);
    const B = end.observations.find((o) => o.adIds.includes(x.adB))!;
    const A = end.observations.find((o) => o.adIds.includes(x.adA))!;
    expect(B.paidEnrollments).toBe(10); // 9 from the backlog + 1 from before the outage
    expect(A.paidEnrollments).toBe(1);
    if (end.decision === "winner") expect(end.winnerVariantId).toBe(B.variantId);
    const history = await db()<{ detail: { decision: string } }[]>`select detail from audit_log where action = 'experiment.evaluated' and target = ${x.experimentId} order by id`;
    expect(history.map((h) => h.detail.decision)).toEqual(["evidence_incomplete", "collecting", end.decision]);
    const [f] = await db()<{ kind: string; supporting_ad_ids: string[]; uncertainty: string; counterexamples: unknown[] }[]>`select kind, supporting_ad_ids, uncertainty, counterexamples from findings where experiment_id = ${x.experimentId}`;
    expect(f.supporting_ad_ids).toEqual(expect.arrayContaining([x.adA, x.adB]));
    expect(f.uncertainty).toMatch(/P\(best\)/);
    // decided once: re-running cannot pick a different winner
    const again = await sys((tx) => evaluateAndRecord(tx, x.experimentId));
    const [e] = await db()<{ status: string; winner_variant_id: string | null }[]>`select status, winner_variant_id from experiments where id = ${x.experimentId}`;
    expect(e.status).toBe("completed");
    expect(e.winner_variant_id).toBe(end.winnerVariantId);
    void again;
  });
});
