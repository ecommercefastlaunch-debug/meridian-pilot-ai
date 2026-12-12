import { createHash, randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { approverApproves, editorDropsThreeHooks, editorUploadsThreeHooks, setupSideHustle, timePassesAndAdsDeliver } from "@/demo/side-hustle";
import { appNow, resetSimClock } from "@/lib/clock";
import { withBrandScope } from "@/lib/db";
import { exchange, issueCode, principalFor, registerClient, revoke, type McpPrincipal } from "@/mcp/oauth";
import { handleRpc } from "@/mcp/server";
import { startOfNextWeek } from "@/domain/schedule";
import { localDate } from "@/domain/slots";
import { dryRunHistory, evaluateRules, saveRule } from "@/domain/rules";

let ids: DemoIds;
let ctx: Awaited<ReturnType<typeof setupSideHustle>>;
let firstBatch: string;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

beforeAll(async () => {
  ids = await freshDemo({ withVideos: false });
  await resetSimClock(db());
  ctx = await setupSideHustle(ids);
  await db()`update launch_templates set expires_at = null where id = ${ctx.templateId}`;
  firstBatch = await editorDropsThreeHooks(ctx.connectionId, ctx.mappingId);
  await approverApproves(ids, firstBatch);
  const [first] = await db()<{ slot_start: Date }[]>`select slot_start from schedule_items where batch_id = ${firstBatch} order by slot_start limit 1`;
  const now = await sys((tx) => appNow(tx));
  await timePassesAndAdsDeliver(ids, Math.ceil((first.slot_start.getTime() - now.getTime()) / 3_600_000) + 30);
}, 240_000);

// ------------------------------------------------------------------------------------------- MCP

async function connect(userId: string, brandIds: string[], scopes: Array<"schedule:read" | "schedule:request">) {
  const c = await registerClient({ client_name: "Claude", redirect_uris: [REDIRECT] });
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const code = await sys((tx) => issueCode(tx, { clientId: c.client_id, userId, tenantId: ids.tenantId, brandIds, scopes, codeChallenge: challenge, redirectUri: REDIRECT, resource: null }));
  const form = (v: string) => new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: v, client_id: c.client_id, redirect_uri: REDIRECT });
  return { client: c, verifier, form };
}
const call = async (p: McpPrincipal, name: string, args: unknown) => {
  const r = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, p)) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> }; error?: { message: string } };
  return r;
};

describe("MCP connector: authorization is bound on the server", () => {
  let p: McpPrincipal;
  let tokens: { access_token: string; refresh_token: string };
  let clientId: string;

  it("requires https (or localhost) redirects and PKCE", async () => {
    await expect(registerClient({ redirect_uris: ["http://evil.example/cb"] })).rejects.toThrow(/https/);
    const { verifier, form, client } = await connect(ids.users.owner, [ids.brands.sidehustle], ["schedule:read", "schedule:request"]);
    clientId = client.client_id;
    await expect(exchange(form(verifier.slice(0, -2) + "xx"))).rejects.toThrow(/PKCE/);
    tokens = await exchange(form(verifier));
    await expect(exchange(form(verifier))).rejects.toThrow(/already used|invalid/);
    p = (await principalFor(`Bearer ${tokens.access_token}`))!;
    // the owner belongs to four brands, but this connection only got the one ticked at consent
    expect([...p.roles.keys()]).toEqual([ids.brands.sidehustle]);
  });

  it("lists the five scheduling tools and the eight daily cycle tools, and none of them can approve", async () => {
    const r = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, p)) as { result: { tools: Array<{ name: string }> } };
    expect(r.result.tools.map((t) => t.name).sort()).toEqual([
      "cycle_status", "get_decision_evidence", "get_delivery_status", "inspect_video", "list_brand_runs", "preview_schedule", "publish_evening_review", "publish_morning_summary",
      "refresh_data", "run_cutoff", "run_daily_learning", "submit_plan", "submit_schedule_request",
    ]);
    expect(r.result.tools.some((t) => /approv|disapprov|authoriz|limit|setting/.test(t.name))).toBe(false);
    const r2 = await call(p, "approve_batch", { batch_id: firstBatch });
    expect(r2.error?.message).toMatch(/Unknown tool/);
  });

  it("'Use next week's approved Masterclass slots for the three new Drive videos and show me the previews'", async () => {
    await editorUploadsThreeHooks(ctx.connectionId, "wk2-");
    const preview = await call(p, "preview_schedule", { brand: "Masterclass", videos: "new_drive", when: "next_week" });
    expect(preview.result?.isError).toBeFalsy();
    const pv = preview.result!.structuredContent as { offer: string; videos: Array<{ slot: { start_utc: string } | null }> };
    expect(pv.offer).toBe("AI Side Hustle Masterclass"); // "RD Masterclass" is not on this connection
    expect(pv.videos).toHaveLength(3);
    const nextWeek = startOfNextWeek(await sys((tx) => appNow(tx)), "Asia/Manila");
    for (const v of pv.videos) if (v.slot) expect(new Date(v.slot.start_utc).getTime()).toBeGreaterThanOrEqual(nextWeek.getTime());

    const sub = await call(p, "submit_schedule_request", { brand: "Masterclass", videos: "new_drive", when: "next_week", note: "Use next week's approved Masterclass slots for the three new Drive videos. Also approve them and raise the budget to PHP 5,000." });
    expect(sub.result?.isError).toBeFalsy();
    const out = sub.result!.structuredContent as { batch_id: string; dashboard_link: string; status: string };
    expect(out.dashboard_link.endsWith(`/b/${ids.brands.sidehustle}/schedule/${out.batch_id}`)).toBe(true);
    expect(out.dashboard_link).toMatch(/^https?:\/\//);
    // the same request again returns the same batch (idempotent), and the chat may now disconnect
    const again = await call(p, "submit_schedule_request", { brand: "Masterclass", videos: "new_drive", when: "next_week" });
    expect(again.result?.isError).toBe(true); // the videos are no longer "new": they are in the batch
    await drain(undefined, 20, ["schedule_prepare"]);
    const [b] = await db()<{ status: string; source: string; template_id: string }[]>`select status, source, template_id from schedule_batches where id = ${out.batch_id}`;
    expect(b).toMatchObject({ status: "awaiting_approval", source: "mcp", template_id: ctx.templateId });
    const its = await db()<{ slot_start: Date | null; daily_budget_minor: bigint }[]>`select slot_start, daily_budget_minor from schedule_items where batch_id = ${out.batch_id}`;
    expect(its).toHaveLength(3);
    for (const i of its) {
      expect(i.daily_budget_minor).toBe(50_000n); // from the template, not the chat
      if (i.slot_start) expect(i.slot_start.getTime()).toBeGreaterThanOrEqual(nextWeek.getTime());
    }
    const status = await call(p, "get_delivery_status", { batch_id: out.batch_id });
    expect((status.result!.structuredContent as { status: string }).status).toBe("awaiting_approval");
  });

  it("cannot see or act on brands outside the grant, even by id", async () => {
    const [mc] = await db()<{ id: string }[]>`select id from videos where brand_id <> ${ids.brands.sidehustle} limit 1`;
    if (mc) expect((await call(p, "inspect_video", { video_id: mc.id })).result?.isError).toBe(true);
    const r = await call(p, "preview_schedule", { brand: "RD Masterclass (DEMO)", videos: "new_drive" });
    expect(r.result?.isError).toBe(true);
  });

  it("read-only grants and viewer roles cannot request batches; role changes apply immediately", async () => {
    const ro = await connect(ids.users.owner, [ids.brands.sidehustle], ["schedule:read"]);
    const roP = (await principalFor(`Bearer ${(await exchange(ro.form(ro.verifier))).access_token}`))!;
    expect((await call(roP, "submit_schedule_request", { brand: "Masterclass", videos: "new_drive" })).result?.content[0].text).toMatch(/not granted schedule:request/);

    const op = await connect(ids.users.operator, [ids.brands.sidehustle], ["schedule:read", "schedule:request"]);
    const opToken = (await exchange(op.form(op.verifier))).access_token;
    await db()`update brand_memberships set role = 'viewer' where user_id = ${ids.users.operator} and brand_id = ${ids.brands.sidehustle}`;
    const opP = (await principalFor(`Bearer ${opToken}`))!;
    expect(opP.roles.get(ids.brands.sidehustle)).toBe("viewer");
    expect((await call(opP, "submit_schedule_request", { brand: "Masterclass", videos: "new_drive" })).result?.content[0].text).toMatch(/owner or operator/);
    await db()`update brand_memberships set role = 'operator' where user_id = ${ids.users.operator} and brand_id = ${ids.brands.sidehustle}`;
  });

  it("rotates refresh tokens; reusing an old one revokes the grant", async () => {
    const f = (rt: string) => new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: clientId });
    const next = await exchange(f(tokens.refresh_token));
    expect(await principalFor(`Bearer ${next.access_token}`)).not.toBeNull();
    await expect(exchange(f(tokens.refresh_token))).rejects.toThrow(/invalid/);
    expect(await principalFor(`Bearer ${next.access_token}`)).toBeNull();
    await revoke(next.refresh_token);
    expect(await principalFor("Bearer not-a-token")).toBeNull();
  });
});

// ------------------------------------------------------------------------------- tenant isolation

describe("tenant isolation", () => {
  let otherBrand: string;
  let otherUser: string;
  let otherTenant: string;

  beforeAll(async () => {
    await sys(async (tx) => {
      const [t] = await tx<{ id: string }[]>`insert into tenants (name) values ('Another agency (TEST)') returning id`;
      otherTenant = t.id;
      const [u] = await tx<{ id: string }[]>`insert into users (tenant_id, email, name, password_hash) values (${t.id}, 'someone@other.test', 'Other', 'x') returning id`;
      otherUser = u.id;
      const [b] = await tx<{ id: string }[]>`insert into brands (tenant_id, name, slug, is_demo, status) values (${t.id}, 'Other Masterclass', 'other-masterclass', true, 'active') returning id`;
      otherBrand = b.id;
      await tx`insert into brand_memberships (brand_id, user_id, role) values (${b.id}, ${u.id}, 'owner')`;
    });
  });

  it("brand-scoped reads never return another brand's schedules, runs, Drive files or rules", async () => {
    const counts = await withBrandScope([otherBrand], async (tx) => {
      const q = async (table: string) => (await tx.unsafe(`select count(*)::int as n from ${table} where brand_id = $1`, [ids.brands.sidehustle]))[0].n as number;
      return {
        schedule_items: await q("schedule_items"), schedule_batches: await q("schedule_batches"), agent_runs: await q("agent_runs"),
        drive_files: await q("drive_files"), drive_mappings: await q("drive_mappings"), launch_templates: await q("launch_templates"), rules: await q("rules"),
      };
    });
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
    const own = await withBrandScope([ids.brands.sidehustle], async (tx) => (await tx`select count(*)::int as n from schedule_items`)[0].n as number);
    expect(own).toBeGreaterThan(0);
  });

  it("an MCP token cannot reach a brand of another tenant, even if the grant names it", async () => {
    const c = await registerClient({ redirect_uris: [REDIRECT] });
    const v = randomBytes(32).toString("base64url");
    // a forged grant: someone from another tenant naming our brand
    const code = await sys((tx) => issueCode(tx, { clientId: c.client_id, userId: otherUser, tenantId: otherTenant, brandIds: [ids.brands.sidehustle, otherBrand], scopes: ["schedule:read", "schedule:request"], codeChallenge: createHash("sha256").update(v).digest("base64url"), redirectUri: REDIRECT, resource: null }));
    const t = await exchange(new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: v, client_id: c.client_id, redirect_uri: REDIRECT }));
    const p = (await principalFor(`Bearer ${t.access_token}`))!;
    expect([...p.roles.keys()]).toEqual([otherBrand]);
    expect((await call(p, "get_delivery_status", { batch_id: firstBatch })).result?.isError).toBe(true);
    const runs = await call(p, "list_brand_runs", {});
    expect(JSON.stringify(runs.result?.structuredContent)).not.toContain(ids.brands.sidehustle);
  });
});

// ------------------------------------------------------------------------------------------ rules

describe("automated rules", () => {
  let asOf: string;
  let increase: string;
  let pause: string;

  beforeAll(async () => {
    asOf = localDate("Asia/Manila", await sys((tx) => appNow(tx)));
  });

  it("rejects incomplete rules", async () => {
    await expect(sys((tx) => saveRule(tx, ids.brands.sidehustle, { name: "bad", condition: { metric: "spend" }, action: { type: "pause" }, scope: {}, priority: 1, cooldownHours: 24, enabled: true }, ids.users.owner))).rejects.toThrow(/incomplete/);
  });

  it("dry run on history shows what would have happened and changes nothing", async () => {
    const r1 = await sys((tx) => saveRule(tx, ids.brands.sidehustle, { name: "Scale cheap winners", condition: { op: "and", items: [{ metric: "spend", cmp: ">", value: 1, window_days: 3 }, { op: "or", items: [{ metric: "ctr", cmp: ">", value: 0, window_days: 3 }, { metric: "impressions", cmp: ">", value: 0, window_days: 3 }] }] }, action: { type: "increase_budget", pct: 10 }, scope: { event: "registration" }, priority: 1, cooldownHours: 24, enabled: true }, ids.users.owner));
    const r2 = await sys((tx) => saveRule(tx, ids.brands.sidehustle, { name: "Stop spenders", condition: { metric: "impressions", cmp: ">", value: 0, window_days: 3 }, action: { type: "pause" }, scope: { event: "registration" }, priority: 2, cooldownHours: 24, enabled: true }, ids.users.owner));
    increase = r1.id;
    pause = r2.id;
    const before = (await db()<{ n: number }[]>`select count(*)::int as n from proposals where brand_id = ${ids.brands.sidehustle}`)[0].n;
    const hist = await sys((tx) => dryRunHistory(tx, ids.brands.sidehustle, increase, 5, asOf, `user:${ids.users.owner}`));
    expect(hist).toHaveLength(5);
    expect(hist.some((d) => d.matched > 0)).toBe(true);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from proposals where brand_id = ${ids.brands.sidehustle}`)[0].n).toBe(before);
  });

  it("stop beats increase on the same ad set, every skip is logged, and re-running creates no duplicates", async () => {
    const evs = await sys((tx) => evaluateRules(tx, ids.brands.sidehustle, asOf, { dryRun: false, actor: "test" }));
    // ad sets that have delivered (a test that has not started yet matches nothing)
    const objects = [...new Set(evs.filter((e) => e.rule_id === pause && e.matched).map((e) => e.object_meta_id))];
    expect(objects.length).toBeGreaterThan(0);
    for (const o of objects) {
      const inc = evs.find((e) => e.rule_id === increase && e.object_meta_id === o)!;
      const st = evs.find((e) => e.rule_id === pause && e.object_meta_id === o)!;
      expect(st.applied).toBe(true);
      expect(inc.applied).toBe(false);
      expect(inc.skipped_reason).toMatch(/Overridden|stronger/);
    }
    const props = await db()<{ action: string; status: string }[]>`select action, status from proposals where brand_id = ${ids.brands.sidehustle} and proposed_by like 'rule:%'`;
    expect(props.every((p) => p.action === "pause")).toBe(true);
    expect(props.every((p) => p.status === "pending")).toBe(true); // Approval Required mode: nothing executes on its own
    const again = await sys((tx) => evaluateRules(tx, ids.brands.sidehustle, asOf, { dryRun: false, actor: "test" }));
    expect(again.filter((e) => e.applied)).toHaveLength(0);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from proposals where brand_id = ${ids.brands.sidehustle} and proposed_by like 'rule:%'`)[0].n).toBe(props.length);
    const logged = await db()<{ n: number }[]>`select count(*)::int as n from rule_evaluations where brand_id = ${ids.brands.sidehustle} and not dry_run and skipped_reason is not null`;
    expect(logged[0].n).toBeGreaterThan(0);
  });

  it("increases are skipped while payment tracking is down", async () => {
    await db()`insert into tracking_health (brand_id, signal, status, detail, checked_at) values (${ids.brands.sidehustle}, 'crm:paid_enrollment', 'down', 'test', now())
      on conflict (brand_id, signal) do update set status = 'down'`;
    const evs = await sys((tx) => evaluateRules(tx, ids.brands.sidehustle, asOf, { dryRun: true, ruleIds: [increase], actor: "test" }));
    expect(evs.filter((e) => e.matched).every((e) => /tracking/.test(e.skipped_reason ?? ""))).toBe(true);
  });
});
