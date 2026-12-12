import { createHash, randomBytes } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, setNow } from "./cycle-helpers";
import { exchange, issueCode, principalFor, registerClient, type McpPrincipal, type Scope } from "@/mcp/oauth";
import { handleRpc, toolList } from "@/mcp/server";
import type { DemoIds } from "@/demo/seed";

/**
 * Duet's connector tools for the daily cycle. Thin wrappers: every cycle:operate tool needs the scope AND the
 * token user's live owner role on the brand; cycle_status needs schedule:read. Arguments are data and never widen
 * what the token can do. Demo data only: nothing here writes to a real Meta account.
 */
const D = "2026-12-12";
const NOON = at(D, "12:00");
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CYCLE_TOOLS = ["cycle_status", "refresh_data", "publish_morning_summary", "get_decision_evidence", "submit_plan", "publish_evening_review", "run_cutoff", "run_daily_learning"];

let brand: string;
let acct: string;
let ids: DemoIds;

type CallResult = { result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> }; error?: { message: string } };
const call = async (p: McpPrincipal, name: string, args: unknown = {}) =>
  (await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, p)) as CallResult;
/** audit_log is append-only, so each case reads only the rows written after this id. */
const lastAuditId = async () => (await db()<{ id: string }[]>`select coalesce(max(id), 0)::text as id from audit_log`)[0].id;
const text = (r: CallResult) => r.result?.content[0]?.text ?? r.error?.message ?? "";

/** A real token through the OAuth path, so roles are the user's live memberships on the consented brands. */
async function connect(userId: string, brandIds: string[], scopes: Scope[]): Promise<McpPrincipal> {
  const c = await registerClient({ client_name: "Duet", redirect_uris: [REDIRECT] });
  const verifier = randomBytes(32).toString("base64url");
  const code = await sys((tx) => issueCode(tx, { clientId: c.client_id, userId, tenantId: ids.tenantId, brandIds, scopes, codeChallenge: createHash("sha256").update(verifier).digest("base64url"), redirectUri: REDIRECT, resource: null }));
  const t = await exchange(new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: REDIRECT }));
  return (await principalFor(`Bearer ${t.access_token}`))!;
}

let owner: McpPrincipal;
let ownerReadOnly: McpPrincipal;

beforeAll(async () => {
  ({ brand, acct, ids } = await cycleBrand());
  owner = await connect(ids.users.owner, [brand], ["schedule:read", "cycle:operate"]);
  ownerReadOnly = await connect(ids.users.owner, [brand], ["schedule:read"]);
}, 120_000);

beforeEach(async () => {
  await db()`truncate plan_review_events`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from cycle_summaries where brand_id = ${brand}`;
});

describe("Duet connector tools", () => {
  it("a token without cycle:operate cannot run the cutoff", async () => {
    await setNow(at(D, "22:30"));
    const r = await call(ownerReadOnly, "run_cutoff", {});
    expect(r.result?.isError).toBe(true);
    expect(text(r)).toContain("cycle:operate");
    expect(await db()`select 1 from cycle_runs where brand_id = ${brand}`).toHaveLength(0);
  });

  it("tools/list includes the eight cycle tools", async () => {
    const r = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, owner)) as { result: { tools: Array<{ name: string }> } };
    const names = r.result.tools.map((t) => t.name);
    for (const n of CYCLE_TOOLS) expect(names).toContain(n);
    expect(names.filter((n) => CYCLE_TOOLS.includes(n))).toHaveLength(8);
  });

  it("submit_plan through MCP rejects a fabricated budget", async () => {
    await setNow(NOON);
    const r = await call(owner, "submit_plan", { account: acct, summary: "Raise the budget.", actions: [{ move_id: "budget_increase:x", note: "set 9999" }] });
    expect(r.result?.isError).toBeFalsy();
    const out = r.result!.structuredContent as { rejected: Array<{ move_id: string; reason: string }>; plan: { id: string } };
    expect(out.rejected).toEqual([{ move_id: "budget_increase:x", reason: "Not an allowed move today" }]);
    expect(await db()`select 1 from plan_actions where plan_id = ${out.plan.id}`).toHaveLength(0);
    const [run] = await db()<{ caller: string; routine: string }[]>`select caller, routine from cycle_runs where brand_id = ${brand} and routine = 'plan'`;
    expect(run).toMatchObject({ caller: "duet", routine: "plan" });
  });

  it("submit_plan refuses input that does not fit the plan shape and stores nothing", async () => {
    await setNow(NOON);
    const tooMany = Array.from({ length: 13 }, (_, k) => ({ move_id: `pause:${k}` }));
    const r = await call(owner, "submit_plan", { account: acct, summary: "x", actions: tooMany });
    expect(r.result?.isError).toBe(true);
    expect(text(r)).toMatch(/actions/);
    expect(await db()`select 1 from daily_plans where brand_id = ${brand}`).toHaveLength(0);
  });

  it("the connector has no approve or disapprove tool", async () => {
    expect(toolList().map((t) => t.name).some((n) => /approv/.test(n))).toBe(false);
    expect(toolList().map((t) => t.name).some((n) => /approv|disapprov|authoriz|limit|setting/.test(n))).toBe(false);
    const r = await call(owner, "approve_action", { action_id: "x" });
    expect(r.error?.message).toMatch(/Unknown tool/);
  });

  it("an approver or operator token with cycle:operate is refused with the owner message", async () => {
    await setNow(at(D, "22:30"));
    for (const userId of [ids.users.approver, ids.users.operator]) {
      const p = await connect(userId, [brand], ["schedule:read", "cycle:operate"]);
      const r = await call(p, "run_cutoff", {});
      expect(r.result?.isError).toBe(true);
      expect(text(r)).toContain("Only the brand owner can run the daily cycle");
    }
    expect(await db()`select 1 from cycle_runs where brand_id = ${brand}`).toHaveLength(0);
  });

  it("a brand name outside the token's brands is refused, and several brands need a name", async () => {
    await setNow(NOON);
    const r = await call(owner, "cycle_status", { brand: "Client Brand" });
    expect(r.result?.isError).toBe(true);
    expect(text(r)).not.toContain("Client Brand (DEMO)");
    const byId = await call(owner, "run_cutoff", { brand: ids.brands.client });
    expect(byId.result?.isError).toBe(true);

    const two = await connect(ids.users.owner, [brand, ids.brands.shop], ["schedule:read", "cycle:operate"]);
    const unnamed = await call(two, "cycle_status", {});
    expect(unnamed.result?.isError).toBe(true);
    expect(text(unnamed)).toMatch(/^Name the brand: /);
    expect(text(unnamed)).toContain("RD Masterclass (DEMO)");
    expect(text(unnamed)).toContain("BEX Shop (DEMO)");
    const named = await call(two, "cycle_status", { brand: "  rd   MASTERCLASS (demo) " });
    expect(named.result?.isError).toBeFalsy();
    expect(named.result!.structuredContent).toMatchObject({ brand_id: brand });
  });

  it("cycle_status works with schedule:read only, for any member role", async () => {
    await setNow(NOON);
    const viewer = await connect(ids.users.viewer, [brand], ["schedule:read"]);
    for (const p of [ownerReadOnly, viewer]) {
      const r = await call(p, "cycle_status", {});
      expect(r.result?.isError).toBeFalsy();
      const s = r.result!.structuredContent as { enabled: boolean; live: boolean; next_slots: unknown[]; missed_slots: unknown[]; plans: unknown[] };
      expect(s.enabled).toBe(true);
      expect(s.live).toBe(true);
      expect(s.next_slots.length).toBeGreaterThan(0);
      expect(Array.isArray(s.missed_slots)).toBe(true);
      expect(s.plans).toEqual([]);
    }
  });

  it("the audit row for a run_cutoff call holds ids, the slot and the result only", async () => {
    await setNow(at(D, "22:30"));
    const since = await lastAuditId();
    const r = await call(owner, "run_cutoff", { brand: " rd masterclass  (DEMO)" });
    expect(r.result?.isError).toBeFalsy();
    const rows = await db()<{ brand_id: string; actor: string; detail: Record<string, unknown> }[]>`select brand_id, actor, detail from audit_log where action = 'mcp.cycle.run_cutoff' and id > ${since}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].brand_id).toBe(brand);
    expect(rows[0].actor).toBe(`user:${ids.users.owner}`);
    expect(Object.keys(rows[0].detail).sort()).toEqual(["slot", "status"]);
    expect(rows[0].detail).toEqual({ slot: at(D, "22:00").toISOString(), status: "ok" });
    const [run] = await db()<{ caller: string }[]>`select caller from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(run.caller).toBe("duet");
  });

  it("a call outside its window is refused with the reason", async () => {
    await setNow(at(D, "15:00"));
    const since = await lastAuditId();
    const r = await call(owner, "run_cutoff", {});
    expect(r.result?.isError).toBe(true);
    expect(text(r)).toBe("The cutoff opens at 10:00 PM Manila time.");
    expect(await db()`select 1 from cycle_runs where brand_id = ${brand}`).toHaveLength(0);
    const [a] = await db()<{ detail: Record<string, unknown> }[]>`select detail from audit_log where action = 'mcp.cycle.run_cutoff' and id > ${since}`;
    expect(a.detail).toEqual({ slot: null, status: "refused" });
  });

  it("tool annotations are honest (R21)", async () => {
    const r = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, owner)) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }> } };
    const table = Object.fromEntries(r.result.tools.filter((t) => CYCLE_TOOLS.includes(t.name)).map((t) => [t.name, [t.annotations.readOnlyHint, t.annotations.destructiveHint]]));
    expect(table).toEqual({
      cycle_status: [true, false],
      get_decision_evidence: [true, false],
      refresh_data: [false, false],
      publish_morning_summary: [false, false],
      submit_plan: [false, false],
      publish_evening_review: [false, false],
      run_daily_learning: [false, false],
      run_cutoff: [false, true],
    });
  });

  it("operate tools take an exact brand name or id only (R22c)", async () => {
    await setNow(at(D, "22:30"));
    for (const name of ["a", "Masterclass", "RD Masterclass"]) {
      const r = await call(owner, "run_cutoff", { brand: name });
      expect(r.result?.isError).toBe(true);
      expect(text(r)).toContain("RD Masterclass (DEMO)");
    }
    expect(await db()`select 1 from cycle_runs where brand_id = ${brand}`).toHaveLength(0);
    expect((await call(owner, "run_cutoff", { brand })).result?.isError).toBeFalsy();
    // cycle_status may still find a brand by part of its name
    expect((await call(owner, "cycle_status", { brand: "masterclass" })).result?.isError).toBeFalsy();
  });

  it("while the cycle is paused, submit_plan and publish_evening_review say nothing will run (R22b)", async () => {
    const PAUSED = "The daily cycle is paused; nothing will run at 10 PM";
    await db()`update cycle_settings set enabled = false where brand_id = ${brand}`;
    try {
      await setNow(NOON);
      const sub = await call(owner, "submit_plan", { account: acct, summary: "Hold today.", actions: [] });
      expect(sub.result?.isError).toBeFalsy();
      expect(text(sub)).toContain(PAUSED);
      await setNow(at(D, "20:05"));
      const pub = await call(owner, "publish_evening_review", {});
      expect(pub.result?.isError).toBeFalsy();
      expect(text(pub)).toContain(PAUSED);
    } finally {
      await db()`update cycle_settings set enabled = true where brand_id = ${brand}`;
    }
    await setNow(NOON);
    const live = await call(owner, "cycle_status", {});
    expect(text(live)).not.toContain(PAUSED);
  });

  it("the noon plan and the evening publish are recorded as Duet's runs", async () => {
    await setNow(NOON);
    expect((await call(owner, "submit_plan", { account: acct, summary: "Nothing to change today.", actions: [] })).result?.isError).toBeFalsy();
    await setNow(at(D, "20:05"));
    const pub = await call(owner, "publish_evening_review", {});
    expect(pub.result?.isError).toBeFalsy();
    const runs = await db()<{ routine: string; caller: string; status: string }[]>`select routine, caller, status from cycle_runs where brand_id = ${brand} order by routine`;
    expect(runs).toEqual([{ routine: "plan", caller: "duet", status: "done" }, { routine: "publish", caller: "duet", status: "done" }]);
    const status = await call(owner, "cycle_status", {});
    const plans = (status.result!.structuredContent as { plans: Array<{ account: string; status: string }> }).plans;
    expect(plans).toEqual([expect.objectContaining({ account: acct, status: "published" })]);
  });
});
