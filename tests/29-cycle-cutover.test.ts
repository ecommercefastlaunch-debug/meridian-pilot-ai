import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/lib/env";
import { db, drain, freshDemo, seedLegacyBrandAutopilot, sys, tick } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { setAgentProvider, type AgentProvider } from "@/agents/llm";
import { ask } from "@/autopilot/chat";
import { saveEconomics } from "@/autopilot/economics";
import { saveSettings } from "@/autopilot/settings";
import { enqueue } from "@/jobs/queue";
import { advanceSimClock } from "@/lib/clock";
import { GET, POST } from "@/app/api/cron/tick/route";

/** Chat answers in the request here (the agent runtime), not on the Mac. */
const useApiChat = () => { process.env.CHAT_PROVIDER = "api"; resetEnvCache(); };

/**
 * Cutover: nothing on a timer can make an AI decision or change ads. Demo adapter only; no live spend.
 */
const PHP = (n: number) => BigInt(n * 100);
const RETIRED = ["autopilot_cycle", "media_buyer", "rules_evaluate", "media_buyer_review", "evaluate_experiments", "routine_run", "schedule_monitor", "sync_structure", "sync_insights", "notion_sync"];
let ids: DemoIds;
let brand: string;
let owner: { id: string; role: "owner" };
const scripted = (out: unknown): AgentProvider => ({ name: "anthropic", run: async <T,>() => out as T });

beforeAll(async () => {
  useApiChat();
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, `user:${ids.users.owner}`));
  await sys((tx) => saveSettings(tx, brand, { accountIds: ["act_demo_ph"], offerIds: [ids.offers.masterclass], currency: "PHP", markets: ["PH"], dailyBudgetMinor: PHP(3000), reserveMinor: PHP(300), testAllocationMinor: PHP(900), testDailyMinor: PHP(300), testMaxSpendMinor: PHP(1200) }, "test"));
  await seedLegacyBrandAutopilot(brand, owner.id); // a running pre-0013 autopilot used to get a cycle job from tick
});
afterEach(() => setAgentProvider(null));

describe("the scheduler", () => {
  it("tick schedules no decision or Meta sync jobs", async () => {
    await db()`delete from jobs`; // the demo seed ran its own first sync
    await tick();
    await advanceSimClock(db(), 3 * 3600_000);
    await tick(new Date(Date.now() + 3 * 3600_000));
    const kinds = (await db()<{ kind: string }[]>`select distinct kind from jobs`).map((r) => r.kind);
    for (const k of RETIRED) expect(kinds).not.toContain(k);
    expect(kinds).toContain("retention");
  });
});

describe("old queued jobs", () => {
  it.each(["autopilot_cycle", "media_buyer", "rules_evaluate", "media_buyer_review", "routine_run"])("a queued %s job completes with a skip and changes nothing", async (kind) => {
    const before = (await db()<{ n: number }[]>`select count(*)::int as n from proposals`)[0].n;
    await sys((tx) => enqueue(tx, { kind, lane: "agent", brandId: brand, payload: { brandId: brand, routineId: ids.users.owner }, idempotencyKey: `cutover:${kind}` }));
    await drain(undefined, 5, [kind]);
    const [j] = await db()<{ status: string; result: { skipped?: string } | null }[]>`select status, result from jobs where idempotency_key = ${"cutover:" + kind}`;
    expect(j.status).toBe("succeeded");
    expect(j.result).toEqual({ skipped: "Replaced by the daily cycle" });
    expect((await db()<{ n: number }[]>`select count(*)::int as n from proposals`)[0].n).toBe(before);
  });
});

describe("chat", () => {
  it("refuses recurring schedules even when the model proposes one", async () => {
    setAgentProvider(scripted({ reply: "Every day at 9 I will find a test.", question: null, actions: [{ type: "schedule_find_test", time: "09:00", timezone: "Asia/Manila" }] }));
    const r = await ask(brand, owner, { threadId: null, clientId: "cutover-chat-0001", text: "every day at 9 find a new ad to test", context: { account: "act_demo_ph" } });
    expect(r.actions[0].kind).toBe("schedule_find_test");
    expect(r.actions[0].status).toBe("refused");
    expect(r.actions[0].statusReason).toBe("Recurring tasks now run in the daily cycle. Tonight's plan is on the Autopilot page.");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from assistant_routines`)[0].n).toBe(0);
  });
});

describe("the cron route", () => {
  it("is gone", async () => {
    for (const h of [GET, POST]) {
      const r = await h();
      expect(r.status).toBe(410);
      expect(await r.json()).toEqual({ error: "Scheduling moved to the daily cycle (Duet)." });
    }
  });
});
