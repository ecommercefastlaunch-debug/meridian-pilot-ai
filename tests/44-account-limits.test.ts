import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, baseAuthorization, cycleBrand, cycleSeed, secondAccount, setNow } from "./cycle-helpers";
import { saveCycleAuthorization, type CycleAuthorization, type CycleAuthorizationInput } from "@/cycle/authorization";
import { decisionEvidence } from "@/cycle/evidence";
import { effectivePolicy } from "@/domain/policy";
import { accountSlots, testCreative } from "@/autopilot/discovery";
import { CONFIRM_TEST_AMOUNT } from "@/cycle/moves";
import { createProposal, decideProposal } from "@/domain/proposals";
import { executeProposal } from "@/domain/executor";

/**
 * The per-test daily amount and the reserve belong to each account's standing authorization, not to the brand.
 * Demo data only; nothing here reads or writes Meta.
 */
const D = "2026-12-12";
const NOW = at(D, "12:00");
const PHP = (n: number) => BigInt(Math.round(n * 100));
const MIGRATIONS = path.join(process.cwd(), "migrations");
let brand: string;
let acct: string;
let B: string;
let owner: { id: string; role: "owner" };
let base: CycleAuthorizationInput;
let seed: ReturnType<typeof cycleSeed>;

beforeEach(async () => {
  const c = await cycleBrand();
  ({ brand, acct, owner } = c);
  B = await secondAccount(brand);
  base = baseAuthorization(acct);
  await setNow(NOW);
  seed = cycleSeed(brand, acct, c.ids, at(D, "11:30"));
  for (let k = 1; k <= 5; k++) await seed.candidate(`Hook ${k}`, 10 - k);
  await sys((tx) => saveCycleAuthorization(tx, brand, { ...base, adAccountId: B, testDailyMinor: PHP(500), reserveMinor: PHP(400) }, owner));
});

describe("per-account test amount and reserve", () => {
  it("saving account B does not change account A's test amount or the brand settings", async () => {
    await db()`update autopilot_settings set test_daily_minor = 77700 where brand_id = ${brand}`;
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...base, adAccountId: B, testDailyMinor: PHP(500), reserveMinor: PHP(400) }, owner));
    const [a] = await db()`select test_daily_minor, reserve_minor from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    expect([BigInt(a.test_daily_minor), BigInt(a.reserve_minor)]).toEqual([PHP(300), PHP(100)]);
    const [s] = await db()`select test_daily_minor from autopilot_settings where brand_id = ${brand}`;
    expect(BigInt(s.test_daily_minor)).toBe(77700n);
  });

  it("two accounts with different test amounts each fill their own slots", async () => {
    const ea = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    const eb = await sys((tx) => decisionEvidence(tx, brand, B, NOW));
    expect(ea.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => m.proposed.dailyBudgetMinor)).toEqual(["30000", "30000", "30000"]);
    expect(eb.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => m.proposed.dailyBudgetMinor)).toEqual(["50000", "50000"]);
    expect(ea.ledger.unassignedMinor).toBe("10000");
    expect(eb.ledger.unassignedMinor).toBe("0");
  });

  it("the reserve is counted once per account", async () => {
    expect((await sys((tx) => decisionEvidence(tx, brand, acct, NOW))).settings.reserveMinor).toBe("10000");
    expect((await sys((tx) => decisionEvidence(tx, brand, B, NOW))).settings.reserveMinor).toBe("40000");
    expect(BigInt((await effectivePolicy(db(), brand, acct)).brand!.reserve_minor)).toBe(50000n);
  });

  it("an account without a confirmed test amount gets no new test", async () => {
    await db()`update cycle_authorizations set test_daily_minor = null where brand_id = ${brand} and ad_account_meta_id = ${B} and revoked_at is null`;
    const e = await sys((tx) => decisionEvidence(tx, brand, B, NOW));
    expect(e.allowedMoves.filter((m) => m.kind === "launch_test")).toEqual([]);
    expect(e.holds).toContainEqual(expect.objectContaining({ subject: "Testing", reason: "Confirm the test amount for this account" }));
  });

  it("the backfill fills only a brand with one active authorization in the settings' currency", async () => {
    const body = await readFile(path.join(MIGRATIONS, "0014_finish_core.sql"), "utf8");
    const backfill = `${body.split("-- backfill")[1].split(";")[0]};`;
    await db()`update autopilot_settings set test_daily_minor = 77700 where brand_id = ${brand}`;
    await db()`update cycle_authorizations set test_daily_minor = null, reserve_minor = null where brand_id = ${brand}`;
    await sys((tx) => tx.unsafe(backfill));
    const both = await db()<{ t: string | null; r: string | null }[]>`
      select test_daily_minor::text t, reserve_minor::text r from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
    expect(both).toEqual([{ t: null, r: null }, { t: null, r: null }]);

    await db()`update cycle_authorizations set revoked_at = now() where brand_id = ${brand} and ad_account_meta_id = ${B} and revoked_at is null`;
    await sys((tx) => tx.unsafe(backfill));
    const [a] = await db()<{ t: string | null; r: string | null }[]>`
      select test_daily_minor::text t, reserve_minor::text r from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    expect(a).toEqual({ t: "77700", r: "10000" });
  });

  it("one account's running tests never use another account's test room, in any currency", async () => {
    await seed.discoveryTest({ adset: "as_b1", campaign: "c_b1", state: "testing", daily: PHP(900), startedAt: at("2026-12-10", "10:00"), key: "al:b1", account: B });
    await seed.discoveryTest({ adset: "as_us1", campaign: "c_us1", state: "testing", daily: PHP(900), startedAt: at("2026-12-10", "10:00"), key: "al:usd", account: "act_demo_us" });
    await db()`update discovery_tests set currency = 'USD' where idempotency_key = 'al:usd'`;
    await seed.discoveryTest({ adset: "as_a_usd", campaign: "c_a_usd", state: "testing", daily: PHP(900), startedAt: at("2026-12-10", "10:00"), key: "al:a-usd" });
    await db()`update discovery_tests set currency = 'USD' where idempotency_key = 'al:a-usd'`; // same account, other currency: not this ledger
    const [a] = await db()<CycleAuthorization[]>`select * from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    expect(await sys((tx) => accountSlots(tx, brand, acct, "PHP", a, NOW))).toMatchObject({ allocationMinor: 100000n, committedMinor: 0n, perTestMinor: 30000n, openSlots: 3 });
  });

  it("I7: a ready-to-scale test whose ad set is paused or past its end holds no test slot", async () => {
    const [a] = await db()<CycleAuthorization[]>`select * from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    for (const k of ["live", "paused", "ended"]) {
      await seed.adset(`as_r_${k}`, `c_r_${k}`, `Winner ${k}`, PHP(300));
      await seed.discoveryTest({ adset: `as_r_${k}`, campaign: `c_r_${k}`, state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-04", "10:00"), key: `al:r-${k}` });
    }
    await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED' where meta_id = 'as_r_paused'`;
    await db()`update meta_objects set end_time = ${at("2026-12-10", "10:00")} where meta_id = 'as_r_ended'`;
    // only the winner that can still spend is funded: PHP 300 of the PHP 1,000 test room, 2 slots open
    expect(await sys((tx) => accountSlots(tx, brand, acct, "PHP", a, NOW))).toMatchObject({ committedMinor: PHP(300), openSlots: 2 });
    // before its end it still holds its slot
    expect(await sys((tx) => accountSlots(tx, brand, acct, "PHP", a, at("2026-12-10", "09:00")))).toMatchObject({ committedMinor: PHP(600), openSlots: 1 });
  });

  describe("the standing path's own guards (final wave, hardening)", () => {
    /** A cycle launch on the standing path, as the cutoff makes it: the account's authorization, never the brand settings. */
    const standingLaunch = async (dailyMinor: bigint, key: string) => {
      const asset = await seed.candidate(`Guarded ${key}`, 99);
      const [auth] = await db()<{ id: string; approved_by: string }[]>`select id, approved_by from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
      const [{ key: candidateKey }] = await db()<{ key: string }[]>`select key from discovery_candidates where brand_id = ${brand} and asset_id = ${asset}`;
      return sys((tx) => testCreative(tx, brand, { candidateKey, dailyMinor, key, actor: "agent:cycle",
        standing: { authorizationId: auth.id, adAccountId: acct, approvedBy: auth.approved_by, note: "n", ruleRef: "cycle:guard" } }));
    };
    const testsMade = async (key: string) => (await db()<{ n: number }[]>`select count(*)::int as n from discovery_tests where idempotency_key = ${key}`)[0].n;
    const setAuth = (patch: { test_daily_minor?: bigint | null; currency?: string | null }) => db()`update cycle_authorizations set ${db()(patch as never)}
      where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;

    it("no confirmed test amount: refused, whatever the brand settings say", async () => {
      await setAuth({ test_daily_minor: null });
      await expect(standingLaunch(PHP(300), "g:null-amount")).rejects.toThrow(CONFIRM_TEST_AMOUNT);
      expect(await testsMade("g:null-amount")).toBe(0);
    });

    it("more than the account's per-test amount: refused", async () => {
      await expect(standingLaunch(PHP(300.01), "g:over")).rejects.toThrow("That is more than this account's per-test amount of PHP 300.00 a day");
      expect(await testsMade("g:over")).toBe(0);
    });

    it("an authorization in another currency than the account, or in none: refused", async () => {
      await setAuth({ currency: "USD" });
      await expect(standingLaunch(PHP(300), "g:usd")).rejects.toThrow("The standing authorization is in USD; this account reports in PHP");
      await setAuth({ currency: null });
      await expect(standingLaunch(PHP(300), "g:none")).rejects.toThrow("The standing authorization has no currency: save it again in Setup");
      expect(await testsMade("g:usd") + await testsMade("g:none")).toBe(0);
    });

    it("an ad set whose campaign is not in the mirror: the executor's preflight blocks the agent", async () => {
      await seed.adset("as_orphan", "c_orphan", "Orphan ad set", PHP(300), { campaign: false });
      const { proposal } = await sys((tx) => createProposal(tx, { brandId: brand, action: "pause", targetMetaId: "as_orphan", adAccountId: acct, params: {}, rationale: "cycle",
        evidence: {}, dataWindow: {}, spendAtRiskMinor: 0n, currency: "PHP", ruleRef: "t", proposedBy: "agent:cycle" }));
      await sys((tx) => decideProposal(tx, proposal.id, owner, "approve", proposal.input_hash, "standing authorization"));
      const r = await executeProposal(proposal.id, { kind: "agent", id: "cycle" });
      expect(r.status).toBe("blocked");
      expect((r as { reasons: string[] }).reasons).toContain("Its campaign is monitor-only; opt the campaign into management first");
    });
  });

  it("rollback drops what 0014 added", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0014_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const COLS = "select count(*)::int n from information_schema.columns where table_name = 'cycle_authorizations' and column_name in ('test_daily_minor', 'reserve_minor')";
    const ITEM = "select count(*)::int n from information_schema.columns where table_name = 'discovery_tests' and column_name = 'schedule_item_id'";
    expect((await db().unsafe<{ n: number }[]>(COLS))[0].n).toBe(2);
    expect((await db().unsafe<{ n: number }[]>(ITEM))[0].n).toBe(1);
    const RECORDS = "select to_regclass('increase_records') is not null as present";
    const REVALIDATED = "select count(*)::int n from information_schema.columns where table_name = 'daily_plans' and column_name = 'revalidated_at'";
    expect((await db().unsafe<{ n: number }[]>(REVALIDATED))[0].n).toBe(1);
    expect((await db().unsafe<{ present: boolean }[]>(RECORDS))[0].present).toBe(true);
    class Rollback extends Error {}
    // M3 / F23: with history the rollback refuses and changes nothing; the cases below run it on a database without any
    // (inside a transaction that is rolled back)
    const noHistory = (tx: { unsafe: (q: string) => Promise<unknown> }) =>
      tx.unsafe("delete from increase_records; update discovery_tests set state = 'testing' where state in ('scheduled', 'unknown')");
    // one increase record on file (seeded, removed after): the rollback refuses
    await seed.adset("as_rb_0014", "c_rb_0014", "Rollback guard", PHP(300));
    const { proposalId: rbProposal } = await seed.increase({ adset: "as_rb_0014", previous: PHP(300), next: PHP(450), effectiveAt: at(D, "10:00"),
      baseline: { from: "2026-12-01", to: "2026-12-03", spend: PHP(900), purchases: 3 } });
    try {
      await expect(db().begin(async (tx) => {
        await tx.unsafe(down);
      })).rejects.toThrow("Increase records exist, or a test is scheduled or unknown; this rollback would lose them. Keep migration 0014.");
    } finally {
      await db()`delete from increase_records where proposal_id = ${rbProposal}`;
    }
    expect((await db().unsafe<{ n: number }[]>(COLS))[0].n).toBe(2);
    expect((await db().unsafe<{ present: boolean }[]>(RECORDS))[0].present).toBe(true);
    const head = (await readFile(path.join(MIGRATIONS, "rollback", "0014_down.sql"), "utf8")).split("begin;")[0];
    expect(head).toContain("0017_down.sql, then 0016_down.sql, then 0015_down.sql, then this file");
    await expect(db().begin(async (tx) => {
      await noHistory(tx);
      await tx.unsafe(down);
      expect((await tx.unsafe<{ n: number }[]>(COLS))[0].n).toBe(0);
      expect((await tx.unsafe<{ n: number }[]>(ITEM))[0].n).toBe(0);
      expect((await tx.unsafe<{ present: boolean }[]>(RECORDS))[0].present).toBe(false);
      expect((await tx.unsafe<{ n: number }[]>(REVALIDATED))[0].n).toBe(0);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
    expect((await db().unsafe<{ n: number }[]>(COLS))[0].n).toBe(2);
    expect((await db().unsafe<{ n: number }[]>(ITEM))[0].n).toBe(1);
    expect((await db().unsafe<{ present: boolean }[]>(RECORDS))[0].present).toBe(true);
    expect((await db().unsafe<{ n: number }[]>(REVALIDATED))[0].n).toBe(1);

    // the brand settings get back the test amount and reserve of the brand's single active authorization in their currency
    const settings = (tx: typeof db extends () => infer T ? T : never) => tx<{ t: string | null; r: string }[]>`
      select test_daily_minor::text t, reserve_minor::text r from autopilot_settings where brand_id = ${brand}`;
    await db()`update autopilot_settings set test_daily_minor = 30000, reserve_minor = 10000 where brand_id = ${brand}`;
    await db()`update cycle_authorizations set test_daily_minor = 55500, reserve_minor = 22200 where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    const settingsAfterDown = async () => {
      let out: Array<{ t: string | null; r: string }> = [];
      await expect(db().begin(async (tx) => {
        await noHistory(tx);
        await tx.unsafe(down);
        out = await settings(tx as never);
        throw new Rollback();
      })).rejects.toBeInstanceOf(Rollback);
      return out;
    };
    // two active authorizations (accounts A and B): which one the brand meant is unknown, so the settings stay as they are
    expect(await settingsAfterDown()).toEqual([{ t: "30000", r: "10000" }]);
    await db()`update cycle_authorizations set revoked_at = now() where brand_id = ${brand} and ad_account_meta_id = ${B} and revoked_at is null`;
    expect(await settingsAfterDown()).toEqual([{ t: "55500", r: "22200" }]);
  });
});
