import { beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { activeAuthorization, cycleState, enableCycle, pauseCycle, saveCycleAuthorization, type CycleAuthorizationInput } from "@/cycle/authorization";
import { effectivePolicy, loadPolicyVersion, savePolicyVersion } from "@/domain/policy";

/** Standing authorization and live mode. Demo adapter only; nothing here touches Meta. */
const PHP = (n: number) => BigInt(n * 100);
let ids: DemoIds;
let brand: string;
let shop: string;
let owner: { id: string; role: string };
let operator: { id: string; role: string };
let base: CycleAuthorizationInput;
const now = new Date();

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.client;
  shop = ids.brands.shop;
  owner = { id: ids.users.owner, role: "owner" };
  operator = { id: ids.users.owner, role: "operator" };
  base = {
    adAccountId: "act_demo_client", actions: ["pause", "budget_decrease", "launch_test"], campaignIds: null,
    dailyBudgetMinor: PHP(5000), currency: "PHP", testDailyMinor: PHP(300), stopCppMinor: null, stopCppDays: null, stopRoasBp: null,
    expiresAt: new Date(now.getTime() + 30 * 86400_000),
  };
});

describe("standing authorization", () => {
  it("refuses a non-Manila account", async () => {
    await expect(sys((tx) => saveCycleAuthorization(tx, shop, { ...base, adAccountId: "act_demo_us", currency: "USD" }, owner))).rejects.toThrow("Daily cycle needs a Manila-time account");
  });
  it("refuses another currency", async () => {
    await expect(sys((tx) => saveCycleAuthorization(tx, brand, { ...base, currency: "USD" }, owner))).rejects.toThrow("Use the account's currency (PHP)");
  });
  it("an operator cannot grant authority", async () => {
    await expect(sys((tx) => saveCycleAuthorization(tx, brand, base, operator))).rejects.toThrow(/owner/i);
  });
  it("is not live until enabled and authorized, and enabling writes no policy", async () => {
    expect((await sys((tx) => cycleState(tx, brand, now))).live).toBe(false);
    const before = (await db()<{ n: number }[]>`select count(*)::int as n from policy_versions where brand_id = ${brand}`)[0].n;
    await sys((tx) => enableCycle(tx, brand, owner));
    expect((await db()<{ n: number }[]>`select count(*)::int as n from policy_versions where brand_id = ${brand}`)[0].n).toBe(before);
    expect((await sys((tx) => cycleState(tx, brand, now))).live).toBe(false);
    await sys((tx) => saveCycleAuthorization(tx, brand, base, owner));
    const st = await sys((tx) => cycleState(tx, brand, now));
    expect(st.live).toBe(true);
    expect(st.accounts.find((a) => a.id === "act_demo_client")).toMatchObject({ manila: true });
  });
  it("writes an account version and a brand version in approval mode with the summed envelope", async () => {
    const auth = await sys((tx) => activeAuthorization(tx, brand, "act_demo_client", now));
    expect(auth).not.toBeNull();
    const acct = await sys((tx) => loadPolicyVersion(tx, brand, "account", "act_demo_client"));
    expect(acct!.id).toBe(auth!.policy_version_id);
    expect(acct!.mode).toBe("autopilot");
    expect(acct!.autopilot_actions.sort()).toEqual(["change_budget", "launch_test", "pause", "schedule_delivery"]);
    expect(acct!.daily_envelope_minor).toBe(PHP(5000));
    const b = await sys((tx) => loadPolicyVersion(tx, brand, "brand"));
    expect(b!.mode).toBe("approval");
    expect(b!.autopilot_actions).toEqual([]);
    expect(b!.daily_envelope_minor).toBe(PHP(5000));
    expect(b!.experiment_allocation_minor).toBe(PHP(1000));
    expect(b!.currency).toBe("PHP");
    const eff = await sys((tx) => effectivePolicy(tx, brand, "act_demo_client", null, now));
    expect(eff.mode).toBe("approval");
  });
  it("stores the test daily amount when the brand has autopilot settings", async () => {
    await db()`insert into autopilot_settings (brand_id) values (${brand}) on conflict do nothing`;
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...base, testDailyMinor: PHP(250) }, owner));
    const [s] = await db()<{ test_daily_minor: bigint }[]>`select test_daily_minor from autopilot_settings where brand_id = ${brand}`;
    expect(s.test_daily_minor).toBe(PHP(250));
    const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    expect(n).toBe(1);
  });
  it("enable and pause move autopilot status without Meta or policy", async () => {
    await sys((tx) => enableCycle(tx, brand, owner));
    expect((await db()<{ status: string }[]>`select status from autopilot_settings where brand_id = ${brand}`)[0].status).toBe("running");
    await sys((tx) => pauseCycle(tx, brand, owner.id, "owner paused"));
    expect((await db()<{ status: string }[]>`select status from autopilot_settings where brand_id = ${brand}`)[0].status).toBe("paused");
    expect((await sys((tx) => cycleState(tx, brand, now))).live).toBe(false);
    await expect(sys((tx) => enableCycle(tx, brand, operator))).rejects.toThrow(/owner/i);
  });
  it("an observe-mode brand is raised to approval", async () => {
    await sys((tx) => savePolicyVersion(tx, brand, "brand", null, { mode: "observe", autopilotActions: [], currency: "PHP" }, owner.id));
    await sys((tx) => saveCycleAuthorization(tx, brand, base, owner));
    expect((await sys((tx) => loadPolicyVersion(tx, brand, "brand")))!.mode).toBe("approval");
    const [a] = await db()`select 1 from audit_log where brand_id = ${brand} and action = 'cycle.brand_mode_raised'`;
    expect(a).toBeTruthy();
  });
  it("an expired authorization is not active", async () => {
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...base, expiresAt: new Date(now.getTime() - 60_000) }, owner));
    expect(await sys((tx) => activeAuthorization(tx, brand, "act_demo_client", now))).toBeNull();
  });
});
