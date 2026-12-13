# Finish Ads Pilot, Part 1: Core Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the daily cycle follow a launched test through delivery, judgment, promotion and a measured increase, inside per-account limits, with one profit verdict and no write on stale or worsened evidence.

**Architecture:** Everything stays inside the existing cycle (`src/cycle/`), discovery (`src/autopilot/`), ledger and executor (`src/domain/`). New pieces are small and read-only toward Meta except where the 10 PM cutoff already writes: a database-only `reconcileTests`, a typed `increase_records` table, one pure `assessIncrease`, a `revalidatePlans` that only removes, and a bounded sync inside the cutoff. All clocks read `appNow`, so the simulated adapter and a fake clock prove every case offline.

**Tech Stack:** Next.js (App Router), TypeScript, Postgres (`postgres` tagged templates, RLS), zod, vitest (serial, database `meta_ads_autopilot_test`), Playwright, the simulated Meta adapter (`src/meta/demo-adapter.ts`).

**Spec:** `docs/superpowers/specs/2026-12-13-finish-core-design.md` (design, decisions 1–8) and `docs/superpowers/specs/2026-12-13-finish-ads-pilot-brief.md` (the owner's brief; "Constraints for every step" and steps 1–6 bind this plan).

## Global Constraints

- Use the simulated Meta adapter, synthetic data, a disposable local test database and a fake clock. Block outbound Meta traffic in tests. Fail if a live adapter is constructed, even with credentials present. No live smoke command, live spending, production data, secrets, deployment, remote migrations or destructive resets.
- Duet supplies the existing schedule and one noon selection per account. No cloud worker, second scheduler, extra AI planning pass, new model API dependency or reactivation of `runCycle`. Keep the eight Manila routines and their times. Never compress review, replay an expired day or bypass Duet consent.
- The model receives sanitized data and allowed move IDs. It never sees the Meta token, never calls Meta, sets executable amounts, grants authority or changes policy. Only the server re-derives, prices, authorizes and dispatches reviewed actions. Never expose a generic Graph tool.
- One owner-approved authorization governs the account, actions, managed scope, assets, currency, exposure, stop limits and expiry. Use the strictest applicable limit. Only the owner explicitly expands authority. Missing authority means zero new exposure.
- Never change, pause or add ads to unmanaged campaigns. Enforce management checks at selection and immediately before every write.
- Use additive migrations, tenant isolation, safe backfills, reversible flags and idempotency keys. Existing uncertain records stay on hold. Preserve history and pending disapprovals. All new spending capabilities start disabled. Never assume a numeric limit from a fixture.
- Revalidation only removes or defers reviewed actions. Never substitute a different ad, change a price or add a new executable action after review.
- Money is integer minor units (bigint). Round only for display.
- One migration: `migrations/0014_finish_core.sql` with `migrations/rollback/0014_down.sql`. Tasks 4, 7 and 10 each append the statements they name, in the idempotent style of 0013 (`add column if not exists`, `create table if not exists`). New tables copy 0013's block: `enable` and `force row level security`, policy `brand_isolation`, grants to `mab_app` when the role exists. The local test database is rebuilt from all migrations at the start of every vitest run (`tests/global-setup.ts`, `--reset`), so no manual migrate step is needed.
- `advanceTests` and `runCycle` are never called from `src/cycle/`. Refresh, summary, plan, publish and learning never write to Meta; `tests/32` "never writes to Meta, even at 18:00" must keep passing.
- Commits go on `feat/finish-core`. Stage only the files the task names; never add `AGENTS.md`. Every message is a plain sentence and ends with the line `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
- Gate for every task: `npm run typecheck` and the task's vitest files pass. Task 14 also runs `npm test`, `npm run build` and `npm run test:e2e`. When an assertion fails, fix the owning module or the test's seed data, never the rule.

## Review Focus

1. **A launch that only partly reached Meta (timeout, failed second object, crash before the receipt), then a duplicate call.** The test is `unknown` or `failed`, never `testing`; nothing is sent twice; its slot is freed exactly once. Tested in Tasks 7 and 8.
2. **A person edits a budget between an increase and its reversal.** The old amount is restored only when the live budget still equals what the increase set; otherwise hold. Tested in Task 10.
3. **Evidence worsens between noon and 10 PM while the object's state hash is unchanged, or the data is older than the limit and the refresh fails.** No added exposure; pauses and decreases still run. Tested in Tasks 12 and 13.
4. **Boundary arithmetic.** Marginal CPP exactly at the maximum, zero or negative lift (never "CPP 0"), zero contribution, sub-cent differences; bigint or cross-products only. Tested in Task 9.
5. **Two accounts, currencies or offers under one brand, and amounts that were never confirmed.** Saving account B never changes account A; commitments and the reserve are counted once per account; a null amount means no new exposure. Tested in Tasks 4, 5, 6 and 11.

---

## File map

| Path | Responsibility |
| --- | --- |
| `migrations/0014_finish_core.sql`, `migrations/rollback/0014_down.sql` | Per-account amounts, new test states, `increase_records` |
| `src/lib/clock.ts` | `clockOf`: the one time source |
| `src/cycle/authorization.ts`, `src/cycle/evidence.ts`, `src/cycle/moves.ts` | Per-account amounts, cash room, records and verdicts in the plan |
| `src/autopilot/discovery.ts` | `accountSlots`, `reconcileTests`, new states |
| `src/domain/budget.ts`, `src/domain/guards.ts`, `src/domain/executor.ts` | Cash ceiling, campaign management check, end-date write |
| `src/autopilot/economics.ts` | `assessIncrease` (versioned, exact) |
| `src/cycle/increases.ts` | Increase records, frozen baseline, review |
| `src/cycle/unknown-writes.ts` | Read-back settlement of unknown writes |
| `src/cycle/revalidate.ts`, `src/cycle/freshness.ts`, `src/cycle/cutoff.ts`, `src/cycle/refresh.ts` | Revalidation and the bounded cutoff sync |
| `src/cycle/learning.ts`, `src/cycle/summary.ts`, `src/ui/cycle/*.tsx` | Read the shared verdict |
| `tests/42`–`48`, extended `tests/30`–`35`, `41`, `tests/cycle-helpers.ts` | Tests |

---

### Task 1: Offline guard for every test (brief constraints, step 1)

**Files:**
- Modify: `tests/setup-env.ts`, `src/lib/env.ts`, `src/meta/graph-adapter.ts`
- Test: `tests/42-offline-guard.test.ts`

**Interfaces:**
- Produces: env key `META_LIVE_ADAPTER: z.enum(["allowed", "forbidden"]).default("allowed")`; `export const LIVE_ADAPTER_FORBIDDEN = "A live Meta adapter cannot be constructed here"` from `src/meta/graph-adapter.ts`.

- [ ] **Step 1: Write the failing test**

```ts
it("blocks outbound Meta traffic", async () => {
  for (const u of ["https://graph.facebook.com/v24.0/me", "https://www.facebook.com/x", "https://scontent.fbcdn.net/a.jpg", "https://graph.instagram.com/me"])
    await expect(fetch(u)).rejects.toThrow("Outbound Meta traffic is blocked in tests");
});
it("refuses to construct a live adapter, even with a token present", () => {
  expect(() => new GraphAdapter("EAAB-looks-real")).toThrow(LIVE_ADAPTER_FORBIDDEN);
  expect(() => new GraphAdapter("TOKEN", undefined, async () => new Response("{}"))).not.toThrow(); // tests/06 injects its own fetch
});
```

- [ ] **Step 2:** Run `npx vitest run tests/42-offline-guard.test.ts`. Expected: FAIL (`LIVE_ADAPTER_FORBIDDEN` is not exported).
- [ ] **Step 3:** Implement. `tests/setup-env.ts` sets `process.env.META_LIVE_ADAPTER = "forbidden"` and replaces `globalThis.fetch` with a wrapper that rejects with `Error("Outbound Meta traffic is blocked in tests: <host>")` when the request's hostname matches `/(^|\.)(facebook\.com|fbcdn\.net|instagram\.com)$/`, and otherwise calls the original. The `GraphAdapter` constructor throws `new Error(LIVE_ADAPTER_FORBIDDEN)` when `env().META_LIVE_ADAPTER === "forbidden"` and no `fetchImpl` was passed.
- [ ] **Step 4:** Run `npx vitest run tests/42-offline-guard.test.ts tests/06-auth-and-inbound.test.ts tests/15-meta-guard.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit the four files: "Tests: block outbound Meta traffic and refuse a live adapter".

### Task 2: One time source (brief step 1; decision 8)

**Files:**
- Modify: `src/lib/clock.ts`, `src/domain/sync.ts`, `src/domain/objects.ts`, `src/domain/budget.ts`, `src/domain/guards.ts`, `src/domain/proposals.ts`, `src/domain/policy.ts`, `src/domain/executor.ts`, `src/launch/publish.ts`, `src/cycle/cutoff.ts`, `src/cycle/authorization.ts`, `src/autopilot/decisions.ts`, `tests/cycle-helpers.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/41-cycle-day.test.ts`, `docs/daily-cycle.md`
- Test: `tests/43-time-source.test.ts`

**Interfaces:**
- Consumes: `appNow(db: Db): Promise<Date>`.
- Produces: `clockOf(db: Db, now?: Date): Promise<Date>` in `src/lib/clock.ts` (returns `now` when given, else `appNow(db)`); test helper `stampSync(brand: string, acct: string, when: Date): Promise<void>` in `tests/cycle-helpers.ts` (upserts `sync_state.last_success_at = when` for `structure` and `insights`).
- Rule: none of the values below is stamped or compared with SQL `now()`, `new Date()` or `Date.now()`; each uses one `clockOf` read per transaction.

  | File | What changes |
  | --- | --- |
  | `sync.ts` | `markAttempt`, `markSuccess`: `last_attempt_at`, `last_success_at`. `storeInsightRow(tx, brandId, adAccountId, currency, r, fetchedAt: Date)` (new last parameter; every caller passes `await appNow(tx)`); the `insights_window` upsert's `fetched_at` |
  | `objects.ts` | `applySnapshot`: `last_synced_at`, and the base of `manual_override_until` |
  | `budget.ts` | `reserveBudget(tx, r, now?: Date)`, `budgetHeadroom(tx, r, now?: Date)` default to `clockOf`; `liveOwners` compares `o.end_time > ${now}`; `settleReservation` stamps `settled_at` |
  | `guards.ts`, `proposals.ts`, `policy.ts` | `preflight` (`i.now`), `hasValidApproval(db, p, now?)`, `effectivePolicy(db, brandId, adAccountId?, campaignId?, now?)` default to `clockOf`; `decideProposal` stamps `decided_at` and computes the approval expiry from it |
  | `executor.ts`, `publish.ts` | one `now` per validate transaction, passed to `preflight`, `reserveBudget`, `accountLocalDate(tz, now)`; `proposals.executed_at = ${now}` |
  | `cutoff.ts`, `authorization.ts`, `decisions.ts` | receipts' `at` is the action's clock; `cycle_authorizations.created_at = ${now}`; `DecisionInput.createdAt?: Date` (the cutoff passes its clock), `evaluated_at` |

- [ ] **Step 1: Write the failing tests** (`cycleBrand()` in `beforeAll`)

```ts
it("sync stamps follow the application clock", async () => {
  const six = at("2026-12-20", "18:00"); await setNow(six);
  await syncStructure(brand, acct); await syncInsights(brand, acct);
  const rows = await db()<{ last_attempt_at: Date; last_success_at: Date }[]>`select last_attempt_at, last_success_at from sync_state where brand_id = ${brand} and ad_account_meta_id = ${acct}`;
  expect(rows).toHaveLength(2);
  for (const r of rows) for (const t of [r.last_attempt_at, r.last_success_at]) expect(Math.abs(t.getTime() - six.getTime())).toBeLessThan(60_000);
  const [i] = await db()<{ f: Date }[]>`select max(fetched_at) as f from insights_daily where ad_account_meta_id = ${acct}`;
  expect(Math.abs(i.f.getTime() - six.getTime())).toBeLessThan(60_000);
});
it("data synced at 18:00 is 240 minutes old at 22:00 and blocks a spend action", async () => {
  await setNow(at("2026-12-20", "22:00"));
  const reasons = await sys(async (tx) => preflight(tx, { ctx: await accountContext(tx, brand, acct), action: "change_budget", actor: { kind: "agent", id: "cycle" }, policy: await effectivePolicy(tx, brand, acct), target: null }));
  expect(reasons).toContain("Stale structure data (last good sync 240 min ago, limit 180 min)");
  expect(reasons).toContain("Stale insights data (last good sync 240 min ago, limit 180 min)");
});
```

  In `tests/41` "the midnight boundary…", add for the increase the 23:50 cutoff ran: `expect(reservation.account_date).toBe(D)` (from `budget_reservations` by the action's `proposal_id`, `account_date::text`) and `expect(Math.abs(proposal.executed_at.getTime() - at(D, "23:50").getTime())).toBeLessThan(5 * 60_000)`.

- [ ] **Step 2:** Run `npx vitest run tests/43-time-source.test.ts tests/41-cycle-day.test.ts`. Expected: FAIL (stamps are the wall clock; no stale reason; `account_date` is the real date).
- [ ] **Step 3:** Implement the table above. In `tests/34` `resetMeta`, replace `greatest(now(), ${TEN})` with `${at(D, "21:30")}` (use `stampSync`). In `tests/41`, drop the header comment about the day lying before the wall clock. In `docs/daily-cycle.md` "Known limits of the demo", delete the first two bullets (they describe the two clocks).
- [ ] **Step 4:** Run `npm test`. Cases that move the simulated clock and then act on data stamped earlier now see it as stale; they can only be in `tests/09`, `22`, `34`, `36`, `40` and `41`. In each such case add `await syncStructure(brand, acct); await syncInsights(brand, acct);` right after the clock move (what a real refresh does) and change nothing else. Expected: PASS, apart from failures already present before this task.
- [ ] **Step 5:** Commit: "One time source: sync stamps, freshness, reservations and execution read the application clock".

### Task 3: Reproduce the failures offline (brief step 1)

**Files:**
- Modify: `tests/cycle-helpers.ts`, `tests/32b-cycle-evidence.test.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/35-cycle-learning.test.ts`, `tests/41-cycle-day.test.ts`

**Interfaces:**
- Consumes: `stampSync` (Task 2), `refreshData`, `runCutoff`, `movesInputFor`, `allowedMoves`, `runDailyLearning`.
- Produces in `tests/cycle-helpers.ts`:
  - `cycleSeed(...).postCandidate(name: string, rank: number, postId: string): Promise<string>`: a `library_assets` row plus a `discovery_candidates` row with `source 'post'`, `post_id`, `asset_id`, status `eligible`; returns the asset id.
  - `secondAccount(brand: string): Promise<"act_demo_ash">`: moves the demo account `act_demo_ash` (PHP, Asia/Manila) to this brand with `update asset_grants set brand_id = ${brand}, verification_status = 'verified' where kind = 'ad_account' and meta_id = 'act_demo_ash'` (an ad account maps to one brand only).
- Every `it.fails` below keeps its setup outside the failing assertion and carries a comment naming the one line expected to fail. The named task flips it to `it`.

- [ ] **Step 1: Record the baseline.** Run `npm run typecheck && npm test`. Put the counts (files, tests, failures by name) in this task's commit message body. Do not fix unrelated failures.
- [ ] **Step 2: Write the reproductions**

  | File | Test | Assertion | Flipped by |
  | --- | --- | --- | --- |
  | `34` | `it("a post-only launch move is skipped at the cutoff and writes nothing")` | action `execStatus "skipped"`, `skipReason "This creative is not ready to test"`, `c.writes` equals `[]` | passes today (existing protection) |
  | `34` | `it.fails("a post-only launch move reaches the launch with its asset")` | same plan; `execStatus "executed"` | Part 2 (brief step 7); stays `it.fails` in Part 1 |
  | `32b` | `it.fails("a structured previous budget written by the cycle is read back")` | after `recordDecision({ key: "cycle:x", kind: "increase", oldValue: { dailyBudgetMinor: "100000" }, newValue: { dailyBudgetMinor: "120000" }, proposalId })` on the scaling ad set: `(await movesInputFor(tx, brand, acct, NOW)).scaling[0].previousBudgetMinor` is `100000n` | Task 10 |
  | `34` | `it.fails("a launched test is linked to its Meta ids and leaves launching")` | cutoff runs a launch; `refreshData(brand, at(NEXT, "06:00"), …)`; the test row has `adset_meta_id = receipt.adset` and `state` in `["scheduled", "testing"]` | Task 7 |
  | `34` | `it("data from the 18:00 refresh is 240 minutes old at 22:00: the increase is blocked as stale, the pauses still run")` | `stampSync(brand, acct, at(D, "18:00"))`; both pauses `executed`; the increase `skipped` with `skipReason` matching `/Stale structure data \(last good sync 240 min ago, limit 180 min\)/`; no write on `READY` | passes after Task 2 (proves finding B); changed by Task 13 |
  | `34` | `it.fails("the cutoff refreshes 240-minute-old data itself, then the increase runs")` | same setup; the increase `executed` | Task 13 |
  | `34` | `it.fails("an unchanged ad set with worse purchases since noon is not raised at 22:00")` | plan: pause `LOSER` and increase `READY`; after publish, `update insights_daily set actions = '{"purchase":0}' where object_meta_id = ${READY}` (put back in `finally`); the increase is not `executed` and `c.writes` has no `setDailyBudget:demo_co_ready` | Task 12 |
  | `35` | `it.fails("planner and learning give the same verdict for PHP 4,000 and 12 purchases")` | planner: no `budget_increase` move for the ad set; learning: `outcome_label` is not `"supported"` | Task 11 |
  | `41` | `describe("several Manila days")` → `it.fails("an eligible creative is launched and followed with no seeded test row")` | day 1 through `routine()`: refreshes, noon plan with only the `launch_test` move, publish, cutoff; day 2 refreshes; then `select state, adset_meta_id, started_at from discovery_tests where created_by = 'agent:cycle'` gives `state "testing"`, `adset_meta_id` and `started_at` not null. This describe never calls `cycleSeed().discoveryTest` | Task 7 (this assertion); Task 14 extends the trace |

  For the post-only cases: `postCandidate("Post only", 99, "demo_page_rd_555")`, then submit and publish the move `launch_test:demo_page_rd_555`.

- [ ] **Step 3:** Run `npx vitest run tests/32b-cycle-evidence.test.ts tests/34-cycle-cutoff.test.ts tests/35-cycle-learning.test.ts tests/41-cycle-day.test.ts`. Expected: PASS (each `it.fails` fails on its named line; the two `it` cases pass).
- [ ] **Step 4:** Commit the five files: "Reproduce the audit findings as failing tests".

### Task 4: Per-account test amount and reserve (brief step 2; decision 1)

**Files:**
- Create: `migrations/0014_finish_core.sql`, `migrations/rollback/0014_down.sql`
- Modify: `src/cycle/authorization.ts`, `src/cycle/evidence.ts`, `src/cycle/moves.ts`, `src/app/b/[brandId]/autopilot/actions.ts`, `src/ui/cycle/setup.tsx`, `scripts/seed-cycle-demo.ts`, `tests/cycle-helpers.ts`, `tests/30-cycle-authority.test.ts`, `tests/31-cycle-moves.test.ts`
- Test: `tests/44-account-limits.test.ts`

**Interfaces:**
- Migration statements added by this task: `alter table cycle_authorizations add column if not exists test_daily_minor bigint check (test_daily_minor is null or test_daily_minor > 0)`; the same for `reserve_minor bigint check (reserve_minor is null or reserve_minor >= 0)`; then, after a `-- backfill` marker, one `update` that copies `autopilot_settings.test_daily_minor` and `reserve_minor` into an authorization only when it is the brand's single authorization with `revoked_at is null and (expires_at is null or expires_at > now())`, its `currency` equals `autopilot_settings.currency`, and its own `test_daily_minor is null`. `0014_down.sql` (in `begin; … commit;`) drops both columns and deletes `'0014_finish_core.sql'` from `schema_migrations`.
- Produces:
  - `CycleAuthorizationInput` gains `reserveMinor: bigint`; `CycleAuthorization` gains `test_daily_minor: bigint | null` and `reserve_minor: bigint | null`.
  - `saveCycleAuthorization` stores both on the row and on the account policy version (`reserveMinor`); refuses `reserveMinor < 0n || reserveMinor >= dailyBudgetMinor` with "The reserve must be less than the daily budget"; sets the brand policy's `reserveMinor` to the sum of `reserve_minor` over the brand's active authorizations in that currency; no longer writes `autopilot_settings`.
  - From `moves.ts`: `export const CONFIRM_TEST_AMOUNT = "Confirm the test amount for this account"`, `export const CONFIRM_RESERVE = "Confirm the reserve for this account"`. `MovesInput.reserveMinor: bigint | null` and `testDailyMinor: bigint | null` come from the authorization. Null test amount: no `launch_test`, hold `{ subject: "Testing", reason: CONFIRM_TEST_AMOUNT }`. Null reserve: every budget increase, promotion and resume is held with `CONFIRM_RESERVE`; pauses and decreases are still offered. `PHP_TEST_DAILY_MINOR` and the hold "Set a test amount in … first" are removed.
  - `DecisionEvidence.settings.reserveMinor` and `testDailyMinor` show the authorization's values.

- [ ] **Step 1: Write the failing tests** (`cycleBrand()`, then `const B = await secondAccount(brand)`; five `cycleSeed().candidate(...)`; `base = baseAuthorization(acct)`, the input `cycleBrand()` saves, now exported from `tests/cycle-helpers.ts`)

```ts
it("saving account B does not change account A's test amount or the brand settings", async () => {
  await db()`update autopilot_settings set test_daily_minor = 77700 where brand_id = ${brand}`;
  await sys((tx) => saveCycleAuthorization(tx, brand, { ...base, adAccountId: B, testDailyMinor: PHP(500), reserveMinor: PHP(400) }, owner));
  const [a] = await db()`select test_daily_minor, reserve_minor from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
  expect([BigInt(a.test_daily_minor), BigInt(a.reserve_minor)]).toEqual([PHP(300), PHP(100)]);
  const [s] = await db()`select test_daily_minor from autopilot_settings where brand_id = ${brand}`;
  expect(BigInt(s.test_daily_minor)).toBe(77700n);
});
it("two accounts with different test amounts each fill their own slots", async () => {
  const ea = await sys((tx) => decisionEvidence(tx, brand, acct, NOW)); const eb = await sys((tx) => decisionEvidence(tx, brand, B, NOW));
  expect(ea.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => m.proposed.dailyBudgetMinor)).toEqual(["30000", "30000", "30000"]);
  expect(eb.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => m.proposed.dailyBudgetMinor)).toEqual(["50000", "50000"]);
  expect(ea.ledger.unassignedMinor).toBe("10000"); expect(eb.ledger.unassignedMinor).toBe("0");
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
it("the backfill fills only a brand with one active authorization in the settings' currency", async () => { /* null both columns on A and B; re-run the text after "-- backfill": both stay null. Revoke B, re-run: A gets 77700 and 10000 */ });
it("rollback drops what 0014 added", async () => { /* in a transaction: run 0014_down.sql minus begin/commit; information_schema has no cycle_authorizations.test_daily_minor; roll back */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/44-account-limits.test.ts`. Expected: FAIL (`reserveMinor` is not a known property; column `test_daily_minor` does not exist).
- [ ] **Step 3:** Implement. The form "Authorize this account" in `setup.tsx` gains one input `name="reserve"` labelled "Keep unassigned, a day" (required, 0 allowed); `saveAuthorizationAction` reads it with `amountOf(fd, "reserve", currency, "Reserve", true)`. `cycleBrand()` and `scripts/seed-cycle-demo.ts` pass `reserveMinor: PHP(100)`.
- [ ] **Step 4:** Change the existing tests that encode the old behaviour: `tests/30` "stores the test daily amount when the brand has autopilot settings" becomes "stores the test amount and reserve on the authorization and leaves the brand settings alone" (assert the row's two columns and an unchanged `autopilot_settings.test_daily_minor`); `tests/31` "wrong currency gives no tests" expects the hold reason `"Confirm the test amount for this account"`; the `input()` helper in `tests/31` keeps `reserve` and `testDaily` as bigint or null.
- [ ] **Step 5:** Run `npx vitest run tests/44-account-limits.test.ts tests/30-cycle-authority.test.ts tests/31-cycle-moves.test.ts tests/32b-cycle-evidence.test.ts tests/33-cycle-plans.test.ts`. Expected: PASS.
- [ ] **Step 6:** Commit: "Per-account test amount and reserve on the standing authorization".

### Task 5: Bind execution to the account, its currency and managed scope (brief step 2)

**Files:**
- Modify: `src/autopilot/discovery.ts`, `src/cycle/evidence.ts`, `src/domain/guards.ts`, `tests/cycle-helpers.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/44-account-limits.test.ts`

**Interfaces:**
- Consumes: `CycleAuthorization.test_daily_minor`, `CONFIRM_TEST_AMOUNT` (Task 4), `FUNDED_STATES`.
- Produces:
  - `accountSlots(tx: Db, brandId: string, adAccountId: string, currency: string, auth: Pick<CycleAuthorization, "daily_budget_minor" | "test_daily_minor">): Promise<{ allocationMinor: bigint; committedMinor: bigint; perTestMinor: bigint | null; openSlots: number }>` in `discovery.ts`. Allocation is 20% of the authorization's daily budget; committed is the sum of `daily_budget_minor` over this brand's tests in `FUNDED_STATES` with this account and this currency. `evidence.ts` uses it for `committedTestMinor` and the ledger.
  - With `req.standing`, `testCreative` and `createTest` use the authorization, never the brand settings: the cap is `test_daily_minor` (null throws `DiscoveryError(CONFIRM_TEST_AMOUNT)`), room is `accountSlots`, the brand-currency comparison is skipped, an authorization whose `currency` differs from the account's throws `DiscoveryError("The standing authorization is in <X>; this account reports in <Y>")`, and `max_spend_minor` is `dailyMinor * BigInt(testMaxDays)`, lowered to `testMaxSpendMinor` when the brand settings are in the account's currency. Without `standing` nothing changes.
  - `preflight` adds, for an agent and a target that is not a campaign: the campaign's mirror row must exist with `management = 'managed'` in this brand, else the reason `"Its campaign is monitor-only; opt the campaign into management first"`.
  - `evidence.ts` leaves out a test or scaling ad set whose own row or campaign row is not `managed`, with the hold `"<name> or its campaign is not managed by Ads Pilot, so it is left alone."`; its budget still counts as committed.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/44
it("one account's running tests never use another account's test room, in any currency", async () => {
  await seed.discoveryTest({ adset: "as_b1", campaign: "c_b1", state: "testing", daily: PHP(900), startedAt: at("2026-12-10", "10:00"), key: "al:b1", account: B });
  await seed.discoveryTest({ adset: "as_us1", campaign: "c_us1", state: "testing", daily: PHP(900), startedAt: at("2026-12-10", "10:00"), key: "al:usd", account: "act_demo_us" });
  await db()`update discovery_tests set currency = 'USD' where idempotency_key = 'al:usd'`;
  await seed.discoveryTest({ adset: "as_a_usd", campaign: "c_a_usd", state: "testing", daily: PHP(900), startedAt: at("2026-12-10", "10:00"), key: "al:a-usd" });
  await db()`update discovery_tests set currency = 'USD' where idempotency_key = 'al:a-usd'`; // same account, other currency: not this ledger
  const [a] = await db()`select * from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
  expect(await sys((tx) => accountSlots(tx, brand, acct, "PHP", a))).toMatchObject({ allocationMinor: 100000n, committedMinor: 0n, perTestMinor: 30000n, openSlots: 3 });
});
// tests/34, describe "account and scope (finish-core)"
it("a cycle test launches in the account's currency even when the brand setting names another currency, and another account's tests do not block it", async () => {
  /* autopilot_settings.currency = 'USD'; a PHP 900 testing row in act_demo_ash; published([pause TEST, launch]); cutoff → the launch action is "executed"; every write in c.writes is for an object of acct */ });
it("an ad set whose campaign is monitor-only is not offered at noon and not written at 10 PM", async () => {
  await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]); // the pause funds the increase
  await db()`update meta_objects set management = 'monitor_only' where meta_id = 'demo_co_c_ready'`; // put back to 'managed' in finally
  const c = countingFactory(); await cutoff(TEN, c.factory);
  expect(byMove(await actionsNow(), moveOf("budget_increase", READY)).skipReason).toContain("Its campaign is monitor-only; opt the campaign into management first");
  expect(c.writes).toEqual(["setStatus:demo_co_lose"]); // only the pause
  const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  expect(ev.allowedMoves.some((m) => m.metaId === READY)).toBe(false);
  expect(ev.holds.some((h) => h.reason.endsWith("is not managed by Ads Pilot, so it is left alone."))).toBe(true);
});
it("a revoked authorization means nothing is written", async () => {
  await published([moveOf("pause", TEST), moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
  await db()`update cycle_authorizations set revoked_at = ${at(D, "21:00")} where brand_id = ${brand} and revoked_at is null`; // restored in finally
  const c = countingFactory(); await cutoff(TEN, c.factory);
  for (const a of await actionsNow()) expect(a).toMatchObject({ execStatus: "skipped", skipReason: "This account has no standing authorization" });
  expect(c.writes).toEqual([]);
});
```

- [ ] **Step 2:** Run `npx vitest run tests/44-account-limits.test.ts tests/34-cycle-cutoff.test.ts`. Expected: FAIL (`accountSlots` is not exported; the launch is skipped because the testing budget is in USD; the increase on the monitor-only campaign runs).
- [ ] **Step 3:** Implement. `cycleSeed().adset` now also inserts the campaign row and sets `management = 'managed'` on both, so seeded ad sets stay in scope.
- [ ] **Step 4:** Run those two files plus `tests/22-autopilot-discovery.test.ts tests/32b-cycle-evidence.test.ts tests/33-cycle-plans.test.ts tests/40-autopilot-actions.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "Bind test launches to the authorized account and currency, and check the campaign's management before every write".

### Task 6: Hard cash ceiling (brief step 2; decision 2)

**Files:**
- Modify: `src/domain/budget.ts`, `src/cycle/authorization.ts`, `src/cycle/evidence.ts`, `src/cycle/moves.ts`, `src/app/b/[brandId]/autopilot/actions.ts`, `src/ui/cycle/setup.tsx`, `docs/meta-capabilities.md`, `tests/34-cycle-cutoff.test.ts`
- Test: `tests/45-cash-ceiling.test.ts`

**Interfaces:**
- Consumes: `effectivePolicy(...).account?.lifetime_envelope_minor` (existing column on `policy_versions`), `activeAuthorization`, `clockOf`.
- Produces in `budget.ts`:
  - `export const OVERDELIVERY_BP = 17_500n` (Meta may spend up to 175% of a daily budget on one day; from documentation, not verified live).
  - `interface LiabilityOwner { metaId: string; dailyBudgetMinor: bigint; startTime: Date | null; endTime: Date | null }`
  - `remainingDays(o: Pick<LiabilityOwner, "startTime" | "endTime">, now: Date, expiresAt: Date | null, tz: string): number | null`: account-local days from today (or the start day, if later) through the day of `min(endTime, expiresAt)` inclusive; 0 when that moment has passed; null when both are null.
  - `worstCaseLiability(i: { spentMinor: bigint; owners: LiabilityOwner[]; heldDailyMinor: bigint; now: Date; expiresAt: Date | null; tz: string }): { ok: true; liabilityMinor: bigint } | { ok: false; reason: string }`: `spentMinor + Σ over owners unique by metaId of dailyBudgetMinor * OVERDELIVERY_BP * days / 10_000n + heldDailyMinor * OVERDELIVERY_BP * daysToExpiry / 10_000n`. Not ok with `"The cash ceiling cannot be guaranteed: <metaId> has no end date and the authorization has no last day"`.
  - `cashCeiling(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<{ ceilingMinor: bigint | null; liabilityMinor: bigint; roomMinor: bigint | null; daysToExpiry: number | null; blocked: string | null }>`. Spent is `insights_daily.spend_minor` of the account's managed budget owners (each at its own level) from the authorization's first account-local day through today. Owners are managed budget owners that are active or scheduled. Held is the account's `held` reservations. A null ceiling returns `roomMinor: null, blocked: null`.
  - `reserveBudget` refuses, inside its lock and before inserting, when `blocked` is set, or when `dailyDeltaMinor * OVERDELIVERY_BP * days / 10_000n > roomMinor` (`days` from `r.window` clipped to the expiry, else `daysToExpiry`), with `"Cash ceiling: this could add up to <need>, and only <room> of your <ceiling> limit is left"`.
- `CycleAuthorizationInput` gains `lifetimeEnvelopeMinor: bigint | null`, stored as the account policy version's `lifetimeEnvelopeMinor`. `MovesInput.cash: { roomMinor: bigint; daysToExpiry: number } | { blocked: string } | null`, built by `evidence.ts` from `cashCeiling` (null when `ceilingMinor` is null; `{ blocked }` when `blocked` is set). `allowedMoves` charges each spend-adding move `amount * OVERDELIVERY_BP * days / 10_000n` against the room in the order it offers them (a promotion charges its whole new budget to the expiry; a test charges `min(maxDays, daysToExpiry)` days) and holds what does not fit, or everything spend-adding when `blocked`, with the same "Cash ceiling: …" sentence.

- [ ] **Step 1: Write the failing tests** (`now = at("2026-12-12", "12:00")`, `tz = "Asia/Manila"`, `end = (d: string) => at(d, "23:59")`)

```ts
it("overdelivery: each owner once, at 175% of its daily budget for every remaining account day", () => {
  const o = { metaId: "a", dailyBudgetMinor: 100_000n, startTime: null, endTime: end("2026-12-13") };
  expect(worstCaseLiability({ spentMinor: 0n, owners: [o, { ...o }], heldDailyMinor: 0n, now, expiresAt: end("2026-12-31"), tz })).toEqual({ ok: true, liabilityMinor: 350_000n });
});
it("an owner without an end date is bounded by the authorization's last day", () => {
  expect(worstCaseLiability({ spentMinor: 0n, owners: [{ metaId: "a", dailyBudgetMinor: 100_000n, startTime: null, endTime: null }], heldDailyMinor: 0n, now, expiresAt: end("2026-12-14"), tz })).toEqual({ ok: true, liabilityMinor: 525_000n });
});
it("no end date and no last day cannot be guaranteed", () => {
  expect(worstCaseLiability({ spentMinor: 0n, owners: [{ metaId: "a", dailyBudgetMinor: 100_000n, startTime: null, endTime: null }], heldDailyMinor: 0n, now, expiresAt: null, tz }))
    .toEqual({ ok: false, reason: "The cash ceiling cannot be guaranteed: a has no end date and the authorization has no last day" });
});
it("midnight: 23:50 still counts today, 00:10 does not", () => {
  expect(remainingDays({ startTime: null, endTime: end("2026-12-13") }, at("2026-12-12", "23:50"), null, tz)).toBe(2);
  expect(remainingDays({ startTime: null, endTime: end("2026-12-13") }, at("2026-12-13", "00:10"), null, tz)).toBe(1);
});
it("delayed spend: spend reported later raises the liability by exactly that amount", async () => { /* cashCeiling before; update one insights_daily row of a managed ad set by +50_000; liabilityMinor after - before === 50_000n */ });
it("a null ceiling is not a block", async () => { expect(await sys((tx) => cashCeiling(tx, brand, acct, now))).toMatchObject({ ceilingMinor: null, roomMinor: null, blocked: null }); });
it("exact equality fits; one centavo more is held with the reason", () => {
  /* tests/31's input() gains `cash` (default null). allowedMoves(input({ cash: { roomMinor: 84_000n, daysToExpiry: 2 }, after: { spend: 4000, purchases: 15 } })) offers the +PHP 240 raise
     (24_000 × 1.75 × 2 = 84_000); with roomMinor 83_999n it is a hold whose reason starts "Cash ceiling:" */ });
// tests/34
it("the cutoff refuses an increase that would break the cash ceiling, and writes nothing for it", async () => { /* published([pause LOSER, budget_increase READY]); then update the account policy version's lifetime_envelope_minor to 1; cutoff → the increase's skipReason starts "Cash ceiling:", no setDailyBudget:demo_co_ready in c.writes */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/45-cash-ceiling.test.ts`. Expected: FAIL (`worstCaseLiability` is not exported).
- [ ] **Step 3:** Implement. The form gains one optional input `name="cashCeiling"` labelled "Most it may spend in total until the last day"; empty means null. Replace the "Change budget" row's limit note in `docs/meta-capabilities.md` with: "Daily budgets are averages. Ads Pilot assumes up to 175% of the daily budget on any one day (`OVERDELIVERY_BP` in `src/domain/budget.ts`), the stricter of the two figures Meta documents (75% in the v24 changelog, 25% on the budgets page). From documentation, not verified live." `cycleBrand()` and the seed script pass `lifetimeEnvelopeMinor: null`.
- [ ] **Step 4:** Run `npx vitest run tests/45-cash-ceiling.test.ts tests/34-cycle-cutoff.test.ts tests/31-cycle-moves.test.ts tests/03-slice3-activation-and-limits.test.ts`. Expected: PASS. `tests/03` "concurrent jobs cannot double-authorise a budget" is the existing proof that two simultaneous increases get one slot; it must still pass unchanged.
- [ ] **Step 5:** Commit: "Enforce the authorization's cash ceiling against worst-case remaining spend".

### Task 7: Reconcile test state from verified delivery (brief step 3; decision 3)

**Files:**
- Modify: `migrations/0014_finish_core.sql`, `migrations/rollback/0014_down.sql`, `src/autopilot/discovery.ts`, `src/cycle/refresh.ts`, `src/cycle/cutoff.ts`, `src/cycle/expire.ts`, `src/cycle/moves.ts`, `tests/31-cycle-moves.test.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/41-cycle-day.test.ts`, `tests/44-account-limits.test.ts`

**Interfaces:**
- Migration statements added: drop and re-create `discovery_tests_state_check` with the old ten states plus `'scheduled'` and `'unknown'`; `alter table discovery_tests add column if not exists schedule_item_id uuid references schedule_items(id) on delete set null`. Down: `update discovery_tests set state = 'launching' where state in ('scheduled', 'unknown')`, restore the old check, drop the column.
- Consumes: `judge`, `testEvidence`, `thresholds`, `currentEconomics`, `batchFootprint` (`src/cycle/expire.ts`), `monitorSchedules`.
- Produces in `discovery.ts`:
  - `OPEN_STATES = ["launching", "scheduled", "unknown", "testing", "awaiting_attribution", "ready_to_scale", "scaling"]`; `FUNDED_STATES = ["launching", "scheduled", "unknown", "testing", "ready_to_scale"]`.
  - `reconcileTests(tx: Db, brandId: string, now: Date, opts?: { testId?: string }): Promise<{ changed: Array<{ testId: string; from: string; to: string; reason: string }> }>`. It takes no adapter: it reads only this database and writes only `discovery_tests` and `discovery_candidates`. It never approves, proposes, funds or launches. Each change is one `update … where id = … and state = <from>`, so a repeat changes nothing. First matching row wins:

  | # | From | Verified fact | To | Also sets |
  | --- | --- | --- | --- | --- |
  | 1 | launching | the batch's first schedule item has `adset_meta_id` and status `meta_scheduled` or `eligible` | scheduled | campaign, ad set and ad ids; `schedule_item_id` |
  | 2 | launching, scheduled | item status `delivering` | testing | the ids; `started_at = item.slot_start` |
  | 3 | launching, scheduled, testing | item status `completed` | awaiting_attribution | the ids; `started_at = slot_start`; `paused_at = slot_end` |
  | 4 | launching, scheduled | item `failed`, `cancelled` or `missed`, and `batchFootprint` has no `unsure` step | failed | `state_reason = item.status_reason`; candidate `blocked` with that reason |
  | 5 | launching, scheduled | as row 4 but with an `unsure` step, or the plan action with this `idempotency_key` is `ambiguous` | unknown | `state_reason = "Part of this test may be on Meta; check it in Ads Manager"` |
  | 6 | testing | the mirror's ad set is `PAUSED` | awaiting_attribution | `paused_at` = `executed_at` of the latest executed pause proposal on it, else `now` |
  | 7 | testing, awaiting_attribution | `judge(...)` returns a verdict with `pause === false` | the verdict's state | `state_reason`; `decided_at = now`; candidate `tested` for `inconclusive` and `stopped` |
  | 8 | scheduled, testing, ready_to_scale, scaling | the mirror's ad set is `ARCHIVED` or `DELETED`, or the test is `scaling` and the ad set is `PAUSED` | stopped | `paused_at`, `decided_at = now`; candidate `tested` |

- `refreshData` runs, when not out of time: `monitorSchedules`, then `reconcileTests`, then `refreshCandidates`, then `tick`. The cutoff calls `reconcileTests(tx, brandId, now, { testId })` after it settles a launch action as executed, failed or ambiguous. `withdrawAction` matches tests in `('launching', 'unknown')`. Stop-condition pauses in `moves.ts` also cover `scheduled` tests that have an ad set id.

- [ ] **Step 1: Write the failing tests** in `tests/34`, `describe("test lifecycle (finish-core)")`. Flip to `it`: "a launched test is linked to its Meta ids and leaves launching" (`34`) and "an eligible creative is launched and followed with no seeded test row" (`41`). Add:

```ts
it("a failed second object: the test fails, frees its slot once, and is never sent again", async () => {
  await DemoAdapter.injectFault(db(), "adset", { type: "write_invalid", op: "createAdSet", times: 1, message: "Invalid targeting" });
  await published([moveOf("pause", TEST), await launchMove()]); const c = countingFactory(); await cutoff(TEN, c.factory);
  const [t] = await db()`select id, state from discovery_tests where brand_id = ${brand} and created_by = 'agent:cycle' order by created_at desc limit 1`;
  expect(t.state).toBe("failed");
  const [auth] = await db()`select * from cycle_authorizations where brand_id = ${brand} and revoked_at is null`;
  const committed = async () => (await sys((tx) => accountSlots(tx, brand, acct, "PHP", auth))).committedMinor;
  const after = await committed();
  expect((await sys((tx) => reconcileTests(tx, brand, at(D, "22:10")))).changed).toEqual([]);
  expect(await committed()).toBe(after);
  const n = c.writes.length; await cutoff(at(D, "22:20"), c.factory); expect(c.writes.length).toBe(n);
});
it("an expired test moves to awaiting attribution at its confirmed end", async () => { /* launch; setNow past the item's slot_end; refreshData; state "awaiting_attribution", started_at = slot_start, paused_at = slot_end */ });
it("restart: a launch whose receipt was lost is linked from the stored schedule item, with no write", async () => { /* launch; set the plan action back to 'dispatched' with dispatched_at 11 minutes earlier and the test to 'launching' with null ids; next cutoff call + refreshData; action "executed", test linked; writes unchanged */ });
it("a repeated refresh changes nothing the second time", async () => { /* reconcileTests twice at the same now → second changed is [] */ });
it("no lifecycle refresh writes to Meta", async () => { /* countingFactory over refreshData at 00:00, 06:00, 12:00, 18:00 of NEXT after a launch → writes [] */ });
```

  Change `tests/34` "C1: Meta stops answering after a test was switched on…": both `expect(….state).toBe("launching")` (lines 965 and 973) become `toBe("unknown")`. In `tests/31` add "a stop breach also pauses a scheduled test". In `tests/44` extend the rollback test: after the down script no `discovery_tests.schedule_item_id` exists.

- [ ] **Step 2:** Run `npx vitest run tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts`. Expected: FAIL (`reconcileTests` is not exported; states stay `launching`).
- [ ] **Step 3:** Implement the table. Do not call or edit `advanceTests`.
- [ ] **Step 4:** Run `npx vitest run tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts tests/31-cycle-moves.test.ts tests/32-cycle-refresh.test.ts tests/32b-cycle-evidence.test.ts tests/44-account-limits.test.ts tests/22-autopilot-discovery.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "Follow launched tests from verified delivery: scheduled, testing, awaiting attribution, failed and unknown".

### Task 8: Promotion states its end date, and unknown writes settle by read-back (brief step 3; decision 4)

**Files:**
- Create: `src/cycle/unknown-writes.ts`
- Modify: `src/cycle/moves.ts`, `src/cycle/evidence.ts`, `src/cycle/cutoff.ts`, `src/cycle/refresh.ts`, `src/domain/executor.ts`, `src/autopilot/discovery.ts`, `src/ui/cycle/labels.ts`, `src/ui/cycle/action-card.tsx`, `tests/31-cycle-moves.test.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/41-cycle-day.test.ts`

**Interfaces:**
- Consumes: `MetaAdapter.setAdSetSchedule(adsetId: string, startTime: string | null, endTime: string | null)`, `reconcileTests` (Task 7), `settleReservation`, `applySnapshot`.
- Produces:
  - `TestLine` gains `adsetStatus: string | null` and `endTime: Date | null` (the mirror's `status` and `end_time`); `MovesInput` gains `authorizationExpiresAt: Date | null`. In `moves.ts`, "paused" means `adsetStatus === "PAUSED"` (not `pausedAt`).
  - A promotion's completing move (the `budget_increase`, or the `resume` when there is no raise) carries `previous.endTime` (ISO string or null) and `proposed.endTime = authorizationExpiresAt.toISOString()`, and its reason ends "Its end date moves to <YYYY-MM-DD>, the last day of your authorization." With `authorizationExpiresAt` null no promotion is offered: hold `"Promotion needs the last day of your authorization, to set the ad set's end date"`.
  - `proposalShape` (cutoff) adds `new_end_time` to the proposal params when `proposed.endTime` is a string. `executeProposal`, for an ad set target with `params.new_end_time`: `change_budget` calls `setDailyBudget` then `setAdSetSchedule(id, null, new_end_time)`; `resume` calls `setAdSetSchedule` then `setStatus`. `export function desiredMatches(p: ProposalRow, snap: MetaObjectSnapshot): boolean` also requires `snap.endTime?.toISOString() === params.new_end_time`.
  - `reconcileTests` row 9: `ready_to_scale`, `testing` or `awaiting_attribution`, with an `executed` plan action whose `evidence.rule = 'promote'`, `evidence.testId` is this test and `proposed.endTime` is set → `scaling`. Row 10: `unknown`, with no `unsure` step left and every footprint id absent, `ARCHIVED`, `DELETED` or `PAUSED` in the mirror → `failed`.
  - `reconcileUnknownWrites(brandId: string, now: Date, factory: AdapterFactory): Promise<{ settled: Array<{ proposalId: string; outcome: "executed" | "failed" }>; stillUnknown: number }>` in `unknown-writes.ts`. Reads only (`getObject`, `findByClientRef`). For each `ambiguous` pause, resume or budget proposal of the brand: when the read-back satisfies `desiredMatches`, the proposal is `executed`, its held reservation `committed`, its plan action `executed` with a receipt whose `outcome` is `"reconciled"`; when the read succeeds and does not match, the proposal is `failed` ("Read back later: the change is not on Meta"), the reservation `released`, the plan action `failed`; when the read fails, nothing changes. For each launch step of the brand's cycle batches left `in_flight` or `ambiguous` without an id: `findByClientRef` → found: store the id, mark `done`, apply the snapshot; not found: mark `failed`. `refreshData` calls it before `reconcileTests`.
  - `endDateLine(previous: Record<string, unknown> | null, proposed: Record<string, unknown> | null): string | null` in `labels.ts`: null without `proposed.endTime`; else `"End date: none → Jan 12"` or `"End date: Dec 17 → Jan 12"` (Manila dates). The action card shows it under the before-and-after line.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/31
it("a promotion states the end date it sets", () => {
  const exp = new Date("2027-01-12T15:59:59Z");
  const r = allowedMoves(input({ tests: [test({ state: "ready_to_scale", verdict: { state: "ready_to_scale", reason: "Ready to scale.", pause: false }, endTime: new Date("2026-12-17T02:00:00Z") })], authorizationExpiresAt: exp }));
  const m = r.moves.find((x) => x.kind === "budget_increase")!;
  expect(m.previous.endTime).toBe("2026-12-17T02:00:00.000Z"); expect(m.proposed.endTime).toBe(exp.toISOString());
  expect(m.reason).toMatch(/Its end date moves to 2027-01-12, the last day of your authorization\.$/);
});
it("without a last day on the authorization, promotion is not offered", () => { /* authorizationExpiresAt: null → no budget_increase; hold reason "Promotion needs the last day of your authorization, to set the ad set's end date" */ });
// tests/34
it("a promotion extends the end date, reads it back, and only then is the test scaling; its slot is freed once", async () => {
  /* published([pause LOSER, budget_increase READY]); cutoff; demo_meta_state end_time of READY equals the authorization's expires_at; discovery_tests state "scaling";
     accountSlots committed dropped by exactly 30000n; a second cutoff call: writes unchanged, state still "scaling", committed unchanged */ });
it("a promotion whose end date does not read back is not scaling", async () => { /* hookFactory: setAdSetSchedule throws MetaApiError("invalid", "x"); action "failed"; state "ready_to_scale" */ });
it("an unknown budget write is settled by a later read-back and never sent again", async () => {
  /* hookFactory: setDailyBudget applies then throws MetaApiError("ambiguous"); the next two getObject calls throw "transient" → action "ambiguous", reservation "held".
     reconcileUnknownWrites(brand, at(NEXT, "00:05"), plainFactory) → settled [{ proposalId, outcome: "executed" }]; reservation "committed"; action "executed"; receipt.outcome "reconciled"; no new write */ });
it("an unknown write that did not apply is released", async () => { /* same, but the write never applied → outcome "failed", reservation "released", action "failed" */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/31-cycle-moves.test.ts tests/34-cycle-cutoff.test.ts`. Expected: FAIL (no `endTime` in the move; state stays `ready_to_scale`; `reconcileUnknownWrites` missing).
- [ ] **Step 3:** Implement. In `tests/31`, the `test()` helper gains `adsetStatus: "ACTIVE"` and `endTime: null`, `input()` gains `authorizationExpiresAt` (default `new Date("2027-01-12T15:59:59Z")`), and the paused-winner cases set `adsetStatus: "PAUSED"`.
- [ ] **Step 4:** Run those two files plus `tests/33-cycle-plans.test.ts tests/41-cycle-day.test.ts tests/03-slice3-activation-and-limits.test.ts`. Expected: PASS. In `tests/33` "edits can only make a change smaller than the rules offered", add one assertion that an edited promotion keeps `proposed.endTime`.
- [ ] **Step 5:** Commit: "Promotion sets the ad set's end date to the authorization's last day, and unknown writes settle by read-back".

### Task 9: One exact profit assessment (brief step 5; decision 6)

**Files:**
- Modify: `src/autopilot/economics.ts`
- Test: `tests/46-assess-increase.test.ts`

**Interfaces:**
- Consumes: `Thresholds`, `thresholds`, `formatMoney`.
- Produces in `economics.ts` (`marginal` stays for the retired loop):
  - `Thresholds` gains `minRoasRatio: { num: bigint; den: bigint } | null`: the larger, by cross-multiplication, of `revenueMinor / maxCppMinor` and the owner's target as `{ num: BigInt(Math.round(targetRoas * 10_000)), den: 10_000n }`.
  - `export const ASSESSMENT_VERSION = 1`
  - `type BusinessVerdict = "increase_allowed" | "hold" | "reverse" | "no_further_increase" | "profit_unverified"`
  - `type FailedCheck = "currency" | "costs_unknown" | "window" | "immature" | "coverage" | "no_spend_delta" | "min_evidence" | "no_lift" | "marginal_cpp" | "contribution" | "pooled_cpp" | "roas_floor" | "min_purchases"`
  - `interface AssessWindow { days: number; spendMinor: bigint; purchases: number; valueMinor: bigint; matured: boolean; covered: boolean }` (`purchases` is a whole number)
  - `interface IncreaseAssessment { version: number; verdict: BusinessVerdict; failed: FailedCheck[]; extraSpendMinor: bigint | null; extraPurchases: number | null; marginalCpp: { spendMinor: bigint; purchases: number } | null; marginalCppDisplayMinor: bigint | null; pooledCppDisplayMinor: bigint | null; extraContributionMinor: bigint | null; explanation: string }`
  - `assessIncrease(i: { baseline: AssessWindow; after: AssessWindow; thresholds: Thresholds; currency: string; minPurchases: number; allowReverse: boolean }): IncreaseAssessment`
  - `pooledChecks(w: AssessWindow, t: Thresholds, minPurchases: number): FailedCheck[]` (the `pooled_cpp`, `roas_floor` and `min_purchases` checks, used by `assessIncrease` and by the planner)
  - `verdictWords(v: BusinessVerdict): string`: "Increase allowed", "Hold", "Reverse", "No further increase", "Profit unverified".
- Algorithm (no float, no rounding before a comparison):
  1. Stop at the first of these and return it as the only failed check: `currency` (`thresholds.currency !== currency`) and `costs_unknown` (`thresholds.basis !== "verified"`) give `profit_unverified`, with an explanation starting "Profit unverified"; `window` (`baseline.days !== after.days` or either is 0), `immature`, `coverage`, `no_spend_delta` (`extraSpend <= 0n`) and `min_evidence` (`extraSpend < maxCppMinor`) give `hold`.
  2. Otherwise collect, in this order: `no_lift` (`extraPurchases <= 0`); `marginal_cpp` (only with lift: `extraSpend > maxCppMinor * BigInt(extraPurchases)`); `contribution` (`extraContribution <= 0n`, where `extraContribution = BigInt(extraPurchases) * contributionBeforeAdsMinor - extraSpend`); then `pooledChecks(after, …)`: `pooled_cpp` (`after.spendMinor > maxCppMinor * BigInt(after.purchases)`), `roas_floor` (`after.valueMinor * den < num * after.spendMinor`), `min_purchases`.
  3. Verdict: with `no_lift`, `reverse` if `allowReverse` else `no_further_increase`; else with `extraContribution < 0n`, `reverse` if `allowReverse` else `hold`; else `hold` when any check failed; else `increase_allowed`.
  4. `marginalCpp` is null without lift and is never zero. The two display amounts round half up and decide nothing. Marginal CPP within the maximum is the retained-profit check (maximum CPP is contribution before ads minus the retained target).

- [ ] **Step 1: Write the failing tests**

```ts
// econ(currency, revenue, desired) is the helper at the top of tests/31; copy it
const th = thresholds(econ("PHP", 600, 200), "PHP"); // contribution before ads 60000n, max CPP 40000n
const w = (spend: bigint, purchases: number): AssessWindow => ({ days: 3, spendMinor: spend, purchases, valueMinor: BigInt(purchases) * 60_000n, matured: true, covered: true });
const run = (after: AssessWindow, o: Partial<Parameters<typeof assessIncrease>[0]> = {}) => assessIncrease({ baseline: w(300_000n, 10), after, thresholds: th, currency: "PHP", minPurchases: 3, allowReverse: false, ...o });
it("15 purchases: marginal CPP PHP 200, extra contribution PHP 2,000, increase allowed", () => {
  expect(run(w(400_000n, 15))).toMatchObject({ version: 1, verdict: "increase_allowed", failed: [], extraSpendMinor: 100_000n, extraPurchases: 5, marginalCpp: { spendMinor: 100_000n, purchases: 5 }, marginalCppDisplayMinor: 20_000n, extraContributionMinor: 200_000n });
});
it("12 purchases: blended PHP 333.33 looks fine, marginal PHP 500 holds", () => {
  expect(run(w(400_000n, 12))).toMatchObject({ verdict: "hold", failed: ["marginal_cpp"], marginalCppDisplayMinor: 50_000n, pooledCppDisplayMinor: 33_333n, extraContributionMinor: 20_000n });
});
it("11 purchases: extra contribution -PHP 400, reverse when authorized, else hold", () => {
  expect(run(w(400_000n, 11))).toMatchObject({ verdict: "hold", failed: ["marginal_cpp", "contribution"], marginalCppDisplayMinor: 100_000n, extraContributionMinor: -40_000n });
  expect(run(w(400_000n, 11), { allowReverse: true }).verdict).toBe("reverse");
});
it("10 or fewer: no positive lift, no marginal CPP at all, no further increase", () => {
  for (const p of [10, 9]) {
    const a = run(w(400_000n, p));
    expect(a).toMatchObject({ verdict: "no_further_increase", marginalCpp: null, marginalCppDisplayMinor: null }); expect(a.failed).toContain("no_lift");
    expect(a.explanation).not.toMatch(/PHP 0\.00 (a|per) purchase/);
    expect(run(w(400_000n, p), { allowReverse: true }).verdict).toBe("reverse");
  }
});
it("exact equality at the limit passes; one centavo over holds though it still displays PHP 400.00", () => {
  expect(run(w(500_000n, 15)).verdict).toBe("increase_allowed"); // +200_000 for 5 = exactly 40_000
  expect(run(w(500_001n, 15))).toMatchObject({ verdict: "hold", failed: ["marginal_cpp"], marginalCppDisplayMinor: 40_000n });
});
it("zero extra contribution holds", () => {
  const even = thresholds(econ("PHP", 600, 0), "PHP"); // max CPP 60000n
  expect(run(w(360_000n, 11), { thresholds: even })).toMatchObject({ verdict: "hold", failed: ["contribution"], extraContributionMinor: 0n });
});
it("missing costs: Profit unverified, never an increase", () => {
  const a = run(w(400_000n, 15), { thresholds: thresholds({ ...econ("PHP", 600, 200), costsKnown: false, targetCppMinor: 35_000n }, "PHP") });
  expect(a).toMatchObject({ verdict: "profit_unverified", failed: ["costs_unknown"] }); expect(a.explanation).toMatch(/^Profit unverified/);
});
it("immature, uncovered, unequal or too-small evidence holds with that one reason", () => {
  expect(run({ ...w(400_000n, 15), matured: false }).failed).toEqual(["immature"]);
  expect(run({ ...w(400_000n, 15), covered: false }).failed).toEqual(["coverage"]);
  expect(run({ ...w(400_000n, 15), days: 2 }).failed).toEqual(["window"]);
  expect(run(w(300_000n, 12)).failed).toEqual(["no_spend_delta"]);
  expect(run(w(339_999n, 12)).failed).toEqual(["min_evidence"]);
});
```

- [ ] **Step 2:** Run `npx vitest run tests/46-assess-increase.test.ts`. Expected: FAIL (`assessIncrease` is not exported).
- [ ] **Step 3:** Implement as specified.
- [ ] **Step 4:** Run `npx vitest run tests/46-assess-increase.test.ts tests/21-autopilot-economics.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "One versioned, exact assessment of an increase".

### Task 10: The increase record (brief step 4; decision 5)

**Files:**
- Create: `src/cycle/increases.ts`
- Modify: `migrations/0014_finish_core.sql`, `migrations/rollback/0014_down.sql`, `src/cycle/evidence.ts`, `src/cycle/moves.ts`, `src/cycle/cutoff.ts`, `src/cycle/refresh.ts`, `src/cycle/learning.ts`, `src/cycle/unknown-writes.ts`, `tests/cycle-helpers.ts`, `tests/31-cycle-moves.test.ts`, `tests/32b-cycle-evidence.test.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/41-cycle-day.test.ts`, `tests/44-account-limits.test.ts`
- Test: `tests/47-increase-records.test.ts`

**Interfaces:**
- Migration statement added: `create table if not exists increase_records` with `id`, `brand_id`, `ad_account_meta_id`, `budget_owner_meta_id`, `proposal_id uuid not null unique references proposals(id)`, `plan_action_id`, `test_id`, `kind` (`promotion`/`increase`), `previous_budget_minor bigint`, `new_budget_minor bigint` (check `new > previous > 0`), `currency`, `effective_at timestamptz`, `account_timezone`, `offer_id`, `economics_version int`, `attribution_basis text`, `creative_ref`, `audience_ref`, `baseline_from date`, `baseline_to date`, `baseline_days int`, `baseline_spend_minor bigint`, `baseline_purchases int`, `baseline_value_minor bigint`, `review_from date`, `review_to date`, `review_due_at timestamptz`, `horizon_ends_at timestamptz`, `status` (`unresolved`/`passed`/`held`/`reversed`/`expired`, default `unresolved`), `status_reason`, `assessment jsonb`, `resolved_at`, `created_at`; `create unique index if not exists increase_records_one_unresolved on increase_records (brand_id, budget_owner_meta_id) where status = 'unresolved'`; RLS and grants as in 0013. Down: drop the table.
- Consumes: `assessIncrease`, `pooledChecks`, `AssessWindow`, `IncreaseAssessment` (Task 9); `adsetWindow`; `reconcileUnknownWrites` (Task 8); the executor's audit row `execution.change_budget` (`detail.before.daily_budget_minor`).
- Produces in `increases.ts`:
  - `export const BASELINE_DAYS = 3`; `type IncreaseStatus = "unresolved" | "passed" | "held" | "reversed" | "expired"`; `interface IncreaseRecord` (the columns, camelCase, money as bigint).
  - `readBudgetMinor(v: unknown): bigint | null`: a digit string, a non-negative integer, or an object whose `dailyBudgetMinor` is one of those; anything else null.
  - `dayCoverage(tx: Db, adAccountId: string, adsetMetaId: string, from: string, to: string): Promise<{ covered: boolean; missing: string[] }>`: a day is covered when it has an `insights_daily` row, or when the account's last successful insights sync finished after that account-local day ended and at most 7 days after it (the sync's refetch window): no delivery, confirmed.
  - `baselineWindow(tx: Db, a: { adAccountId: string; adsetMetaId: string; tz: string; goalEvent: string; lagHours: number; now: Date; after: string | null }): Promise<(AssessWindow & { from: string; to: string }) | null>`: the last `BASELINE_DAYS` complete account-local days that are matured (`<= today - ceil(lagHours / 24)`), later than `after` (the day of the last change, or the test's start day) and all covered; else null.
  - `recordIncrease(tx: Db, i: { brandId: string; action: PlanActionRow; proposal: ProposalRow; testId: string | null; lagHours: number; horizonDays: number; goalEvent: string }): Promise<IncreaseRecord | { refused: string }>`. Previous is `readBudgetMinor(action.previous)` and must equal the audit row's `before.daily_budget_minor`; new is `readBudgetMinor(action.proposed)` and must equal the proposal's read-back `result.daily_budget_minor`; the baseline is `action.evidence.baseline` (frozen at noon, reviewed). `effective_at = proposal.executed_at`. `review_from` is the effective account-local day + 1, `review_to` + `BASELINE_DAYS`; `review_due_at` is 00:00 account time on `review_to + ceil(lagHours / 24)` days; `horizon_ends_at = review_due_at + horizonDays` days. A mismatch, a missing baseline or an existing unresolved record returns `refused` and writes nothing.
  - `markReversed(tx: Db, recordId: string, now: Date): Promise<void>`; `latestIncrease(tx: Db, brandId: string, budgetOwnerMetaId: string): Promise<IncreaseRecord | null>` (by `effective_at`, never by "latest proposal").
  - `adoptLegacyIncreases(tx: Db, brandId: string, now: Date): Promise<number>`: for a `scaling` test with no record, takes its last executed raising `change_budget` proposal. Adopted only when the decision's `old_value` parses with `readBudgetMinor` and equals the audit row's before-amount: `unresolved` with the decision's `baseline` when that has `from`, `to`, `spendMinor` and `purchases`, else `held` with "Adopted without a frozen baseline; not measured". Missing or conflicting amounts are not adopted.
  - `reviewIncreases(tx: Db, brandId: string, now: Date): Promise<Array<{ id: string; status: IncreaseStatus; reason: string }>>`: first `adoptLegacyIncreases`; then for each unresolved record: mirror budget differs from `newBudgetMinor` → `held` ("Its budget was changed outside Ads Pilot after this increase, so it is not measured or reversed"); `now < reviewDueAt` → unchanged; else assess the frozen baseline against the review window (`covered` from `dayCoverage`) and store the assessment (bigints as decimal strings in the jsonb; read back as bigints): `increase_allowed` → `passed`; failed is one of `immature`, `coverage`, `window`, `no_spend_delta`, `min_evidence` → unchanged until `now >= horizonEndsAt`, then `expired` with the explanation; anything else → `held`.
- `ScalingLine` becomes `{ adsetMetaId; campaignMetaId; name; dailyBudgetMinor; neverRaised: boolean; record: { id: string; status: IncreaseStatus; previousBudgetMinor: bigint; newBudgetMinor: bigint; effectiveAt: Date; reviewDueAt: Date; assessment: IncreaseAssessment | null } | null; baseline: (AssessWindow & { from: string; to: string }) | null; lastChangeAt: Date | null; recent }` (`previousBudgetMinor`, `before`, `after`, `matured` are removed). `TestLine` gains `baseline` of the same type. Planner rules for a scaling line, after the unchanged loss pause and cooldown:

  | Record | Offer |
  | --- | --- |
  | none, and `neverRaised` (no executed raising `change_budget` proposal exists for this ad set: it was promoted by a resume alone) | as `passed` below: its first increase, recorded with kind `promotion` |
  | none otherwise | hold "No verified record of the last increase on <name>, so it is not raised or reversed automatically." |
  | unresolved | hold "The last increase on <name> is still being measured; review due <YYYY-MM-DD>." |
  | held with `assessment.verdict === "reverse"`, `allowReverse`, and `dailyBudgetMinor === record.newBudgetMinor` | `budget_decrease` to `previousBudgetMinor`, `metrics.increaseRecordId = record.id` |
  | held, reversed or expired otherwise | hold with the stored explanation (or "Its budget is no longer what the increase set, so the old amount is not restored.") |
  | passed | a `budget_increase` when `baseline` is not null and `pooledChecks(baseline, …)` is empty; else hold ("Needs 3 full matured days at the current budget before an increase." when null) |

  A promotion also needs `TestLine.baseline`. Every `budget_increase` carries `metrics.baseline` (`from`, `to`, `days`, `spendMinor`, `purchases`, `valueMinor` as strings and numbers).
- The cutoff, after a `budget_increase` is executed, calls `recordIncrease`; on `refused` it raises the alert `cycle_increase_unrecorded` and the change stays executed. After an executed `budget_decrease` with `evidence.increaseRecordId` it calls `markReversed`. `reconcileUnknownWrites` does the same for a write it settles as executed. `refreshData` (after `reconcileTests`) and `runDailyLearning` (first) call `reviewIncreases`.
- `tests/cycle-helpers.ts` gains `demoAdset(brand: string, acct: string, owner: { id: string; role: "owner" }, o: { adset: string; campaign: string; name: string; budget: bigint }): Promise<void>`: the body of `resetMeta` in `tests/34` for one object (the two `demo_meta_state` rows, `syncStructure`, `optInManagement`, clearing `manual_override_until`); `tests/34` and `tests/41` call it.
- `cycleSeed()` gains `increase(o: { adset: string; previous: bigint; next: bigint; effectiveAt: Date; status?: IncreaseStatus; baseline: { from: string; to: string; spend: bigint; purchases: number }; assessment?: IncreaseAssessment }): Promise<{ recordId: string; proposalId: string }>`, which inserts an executed `change_budget` proposal and the record.

- [ ] **Step 1: Write the failing tests** (`cycleBrand()`; ad set `as_inc` at PHP 1,200; `seed.increase` with previous PHP 1,000, next PHP 1,200, effective `at("2026-12-06", "22:05")`, baseline 12-03…12-05 PHP 3,000 and 10 purchases; review days 12-07…12-09 seeded as PHP 4,000 and 11 purchases)

```ts
it("legacy string and object amounts round-trip; anything else is rejected", () => {
  for (const v of ["100000", 100000, { dailyBudgetMinor: "100000" }, { dailyBudgetMinor: 100000 }]) expect(readBudgetMinor(v)).toBe(100000n);
  for (const v of [null, undefined, {}, "PHP 1,000", "1e5", -5, 1.5, { dailyBudgetMinor: null }]) expect(readBudgetMinor(v)).toBeNull();
});
it("lag boundaries: reviewed from 00:00 on the day the last review day matures, at 24 h and at 72 h", async () => {
  for (const [lag, due] of [[72, "2026-12-12"], [24, "2026-12-10"]] as const) {
    /* set autopilot_settings.conversion_lag_hours = lag; reset the record to unresolved with review_due_at = at(due, "00:00") */
    expect(await sys((tx) => reviewIncreases(tx, brand, new Date(at(due, "00:00").getTime() - 60_000)))).toEqual([]);
    expect((await sys((tx) => reviewIncreases(tx, brand, at(due, "00:00"))))[0]).toMatchObject({ status: "held" });
  }
});
it("late attribution: purchases that arrive before the review is due are counted", async () => { /* review days first show 9 purchases; before the due time the rows are updated to 15; at the due time → "passed", assessment.extraPurchases 5 */ });
it("missing data: a review day with no row and no later sync stays unresolved, then expires with the reason", async () => {
  /* delete the 12-08 row; stampSync(…, at("2026-12-08", "18:00")); at due → []; at horizon_ends_at → [{ status: "expired", reason: matching /2026-12-08/ }] */ });
it("a day with no row is zero only when a later sync confirms it", async () => { /* same deletion, stampSync(…, at("2026-12-09", "06:00")) → dayCoverage(...).covered is true */ });
it("an intervening edit: a budget changed outside Ads Pilot holds the record and offers no reverse", async () => {
  await db()`update meta_objects set daily_budget_minor = 110000 where meta_id = 'as_inc'`;
  expect((await sys((tx) => reviewIncreases(tx, brand, at("2026-12-12", "00:00"))))[0]).toMatchObject({ status: "held", reason: "Its budget was changed outside Ads Pilot after this increase, so it is not measured or reversed" });
  const r = allowedMoves(await sys((tx) => movesInputFor(tx, brand, acct, at("2026-12-12", "12:00"))));
  expect(r.moves.some((m) => m.kind === "budget_decrease")).toBe(false);
});
it("a second raise before maturity is impossible: one unresolved record per budget owner", async () => {
  await expect(seed.increase({ adset: "as_inc", previous: PHP(1200), next: PHP(1440), effectiveAt: at("2026-12-07", "22:05"), baseline: BASE })).rejects.toThrow(/increase_records_one_unresolved/);
  const r = allowedMoves(await sys((tx) => movesInputFor(tx, brand, acct, at("2026-12-08", "12:00"))));
  expect(r.moves.some((m) => m.kind === "budget_increase")).toBe(false);
  expect(r.holds.some((h) => /still being measured; review due 2026-12-12\./.test(h.reason))).toBe(true);
});
it("an old rollback never overwrites a human change", async () => {
  /* record held with a "reverse" assessment, allow_reverse on: the plan offers budget_decrease to "100000" with metrics.increaseRecordId; set the mirror budget to 130000 → no budget_decrease, hold "Its budget is no longer what the increase set, so the old amount is not restored." */ });
it("a reversal that runs restores the last verified amount and marks the record reversed", async () => {
  /* demoAdset(…, { adset: "demo_inc", campaign: "demo_inc_c", name: "Increase case", budget: PHP(1200) }) with a held record (previous PHP 1,000, "reverse" assessment), allow_reverse on;
     submit and publish budget_decrease:demo_inc; stampSync(brand, acct, at(D, "21:30")); runCutoff at 22:00 → action "executed"; demo_meta_state daily_budget "100000"; record status "reversed";
     a second call writes nothing */ });
it("a winner promoted by a resume alone still gets its first increase", () => { /* tests/31: line({ record: null, neverRaised: true, baseline: passing }) → one budget_increase; with neverRaised false → the "No verified record…" hold */ });
it("legacy increases are adopted only with one agreeing, verified old amount", async () => { /* scalar old_value "100000" + audit before 100000 → adopted; object old_value likewise; old_value "90000" vs audit 100000 → not adopted, plan holds "No verified record…" */ });
it("a refresh that sees a failed review holds the record, and the next plan offers no increase", async () => { /* refreshData at at("2026-12-12", "06:00") → status "held"; noon evidence has no budget_increase for as_inc */ });
// tests/34
it("a confirmed increase leaves one typed record tied to its proposal and plan action", async () => {
  /* promotion of READY at the cutoff → one row: kind "promotion", previous 30000n, new 36000n, status "unresolved", proposal_id = receipt.proposal_id, plan_action_id = action.id,
     baseline_days 3, effective_at within 5 min of TEN, account_timezone "Asia/Manila"; a second cutoff call adds no row */ });
```

  Flip to `it`: `tests/32b` "a structured previous budget written by the cycle is read back", asserting `scaling[0].record!.previousBudgetMinor` is `100000n` (seed the record with `seed.increase`; remove the scalar `oldValue` seeding at `tests/32b` line 44).

- [ ] **Step 2:** Run `npx vitest run tests/47-increase-records.test.ts`. Expected: FAIL (module `@/cycle/increases` not found).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Change the existing tests that encode the old shape. `tests/31`: `test()` gains `baseline` (default: three covered, matured days of PHP 600 and 6 purchases); `line()` takes `{ record?: { status, assessment?, previous?, next? } | null; baseline?: W | null }` and builds the new `ScalingLine`; each case keeps its name and outcome, expressed through the record (for example "RD's acceptance case holds scaling…": a `held` record whose assessment is `assessIncrease` of 3,000/10 against 4,000/11; "reverses a losing increase only when reversing is allowed": the same record with `allowReverse` on and off). `tests/34` and `tests/41`: the seeded `READY` test starts at `at(day(-7), "10:00")` with insights for the six days before `D`, so three full matured days exist; the seeded `scaling` rows get `seed.increase` with status `passed`. `tests/32b` and `tests/33`: scaling seeds get `seed.increase`; "RD's acceptance case: +PHP 1,000 for +1 purchase after the last change is held, not scaled" seeds the record as unresolved and runs `reviewIncreases` first. `tests/44` rollback test: after the down script `to_regclass('increase_records')` is null.
- [ ] **Step 5:** Run `npx vitest run tests/47-increase-records.test.ts tests/31-cycle-moves.test.ts tests/32-cycle-refresh.test.ts tests/32b-cycle-evidence.test.ts tests/33-cycle-plans.test.ts tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts tests/44-account-limits.test.ts`. Expected: PASS.
- [ ] **Step 6:** Commit: "Record each confirmed increase with a frozen baseline, and review it once its days mature".

### Task 11: Planner, learning, summary and cards read the one verdict (brief step 5; decision 6)

**Files:**
- Modify: `src/cycle/moves.ts`, `src/cycle/evidence.ts`, `src/cycle/learning.ts`, `src/cycle/summary.ts`, `src/cycle/cutoff.ts`, `src/ui/cycle/action-card.tsx`, `src/ui/cycle/morning-summary.tsx`, `tests/cycle-helpers.ts`, `tests/31-cycle-moves.test.ts`, `tests/32b-cycle-evidence.test.ts`, `tests/35-cycle-learning.test.ts`

**Interfaces:**
- Consumes: `IncreaseRecord`, `reviewIncreases`, `latestIncrease` (Task 10); `IncreaseAssessment`, `verdictWords` (Task 9).
- Produces:
  - `ScalingLine` and `TestLine` gain `thresholds: Thresholds`, resolved from the test's own offer and the account currency; `TestLine.otherOffer` and `OTHER_OFFER` are removed. An offer without verified costs holds with a reason starting "Profit unverified"; new tests are still offered.
  - `Hold` gains `category: "economics" | "evidence" | "capacity" | "authority"` and `metrics?: Record<string, unknown>`. Qualifying increases are ordered by exact marginal CPP of the passed record (`a.spendMinor * BigInt(b.purchases)` against `b.spendMinor * BigInt(a.purchases)`), then larger extra contribution, then `adsetMetaId`. An increase that passed the rule but had no room is a `capacity` hold. When scaling room is left over, one hold `{ subject: "Scaling budget", category: "capacity", reason: "<amount> of the scaling budget is unused: <no ad set passed the profit rule today | the rest is waiting for room or cooldown>." }`.
  - Move and hold metrics for a scaling line: `verdict`, `assessmentVersion`, `failed`, `extraSpendMinor`, `extraPurchases`, `incrementalCppMinor` (the display amount, absent without lift), `incrementalContributionMinor`, `maxCppMinor`, `increaseRecordId`.
  - Learning: for `increase` and `promote` decisions the label comes from the record found by the decision's `proposal_id`: `unresolved` → `pending` (looked at again in 24 h), `passed` → `supported`, `held` or `reversed` → `contradicted`, `expired` → `inconclusive`, no record → `observational`. The outcome stores `verdict`, `assessment_version`, `failed` and the formatted figures. `src/cycle/` no longer imports `marginal`.
  - `MorningSummary.increases: Array<{ adsetMetaId: string; name: string; status: IncreaseStatus; verdict: BusinessVerdict | null; marginalCpp: string | null; extraContribution: string | null; reviewDueAt: string }>` (records effective in the last 14 days), with one text line each. The morning card lists them under "Increases being measured"; the action card shows `verdictWords(evidence.verdict)` as a "Verdict" figure.
  - `cycleSeed()` gains `secondOffer(name: string, revenueMinor: bigint, desiredMinor: bigint): Promise<string>` (an `offers` row for the brand with its own `saveEconomics`).

- [ ] **Step 1: Write the failing tests**

```ts
// tests/35: flip "planner and learning give the same verdict for PHP 4,000 and 12 purchases" to it, and add
it.each([[15, "increase_allowed", "supported", "passed"], [12, "hold", "contradicted", "held"], [11, "hold", "contradicted", "held"], [10, "no_further_increase", "contradicted", "held"]] as const)(
  "after PHP 4,000 and %i purchases, planner, learning and the morning summary all say %s", async (purchases, verdict, label, status) => {
    /* const { recordId, proposalId } = await seed.increase(…baseline PHP 3,000 / 10…); review days totalling PHP 4,000 / purchases; d = the cycle decision with that proposalId (increase() helper);
       runDailyLearning at at("2026-12-12", "23:05") */
    expect((await decisionRow(d.id)).outcome).toMatchObject({ verdict, assessment_version: 1 });
    expect((await decisionRow(d.id)).outcome_label).toBe(label);
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at("2026-12-13", "12:00")));
    const seen = [...e.allowedMoves.map((m) => m.metrics), ...e.holds.map((h) => h.metrics ?? {})].find((x) => x.increaseRecordId === recordId) as { verdict: string };
    expect(seen.verdict).toBe(verdict);
    const m = await sys((tx) => publishMorningSummary(tx, brand, at("2026-12-13", "08:00")));
    expect(m.increases[0]).toMatchObject({ status, verdict });
    if (purchases <= 10) expect(m.increases[0].marginalCpp).toBeNull();
  });
// tests/32b
it("two offers in one account are each judged on their own economics", async () => {
  /* offer B = secondOffer("Offer B", PHP(1000), PHP(200)) (max CPP PHP 800); two scaling ad sets with passed records and baselines of PHP 4,000 for 8 purchases (CPP PHP 500):
     the masterclass ad set (max CPP PHP 400) is a hold with failed ["pooled_cpp"]; offer B's gets a budget_increase */ });
it("an offer with targets but no costs is Profit unverified: tests only, no scaling", async () => { /* saveEconomics costsKnown false, targetCppMinor PHP 350 → no budget_increase; a hold starting "Profit unverified"; launch_test moves still offered */ });
// tests/31
it("ranks by lowest marginal CPP, then extra contribution, then id", () => { /* three passed lines: marginal 100000/5, 100000/5 with more contribution, 150000/5; room for two → the two cheapest, the higher contribution first */ });
it("separates rejected economics from profitable moves waiting for room, and explains unused room", () => { /* categories "economics" and "capacity"; the "Scaling budget" hold names the unused amount */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/35-cycle-learning.test.ts tests/32b-cycle-evidence.test.ts tests/31-cycle-moves.test.ts`. Expected: FAIL (learning labels 12 purchases `supported`; no `increases` in the summary; other-offer lines are held).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Change the existing tests that encode the old behaviour: `tests/31` "task 7 fix round 2: ready tests of another offer" and `tests/32b` "a scaling ad set of another offer is held, and its budget still counts" and "a ready test of another offer is not promoted, but is still paused at its limit" now assert that a second offer with saved economics is judged on its own limit, and one without them gets the "Profit unverified" hold (the pause at its limit is unchanged). `tests/35` `increase()` seeds its record with `seed.increase` instead of a scalar `oldValue`. Assertions in `tests/31`, `32b` and `33` that compare a whole hold with `toEqual` or `toContainEqual({ subject, reason })` wrap it in `expect.objectContaining`.
- [ ] **Step 5:** Run `npx vitest run tests/31-cycle-moves.test.ts tests/32b-cycle-evidence.test.ts tests/33-cycle-plans.test.ts tests/34-cycle-cutoff.test.ts tests/35-cycle-learning.test.ts tests/36-cycle-mcp.test.ts`, then `npm run build`. Expected: PASS.
- [ ] **Step 6:** Commit: "Planner, learning, the morning summary and the action card share one profit verdict".

### Task 12: Revalidate the stored plan at 18:00 and before the first dispatch (brief step 6; decision 7)

**Files:**
- Create: `src/cycle/revalidate.ts`
- Modify: `src/cycle/clock.ts`, `src/cycle/refresh.ts`, `src/cycle/cutoff.ts`, `tests/32-cycle-refresh.test.ts`, `tests/34-cycle-cutoff.test.ts`
- Test: `tests/48-revalidation.test.ts`

**Interfaces:**
- Consumes: `recheckPlans(tx, brandId, now)`, `movesInputFor`, `allowedMoves`, `reconcileTests`, `reviewIncreases`, `cycleLock`.
- Produces:
  - `nextPlanLabel(now: Date): string` in `clock.ts`: `"12:00 PM on <the next Manila date, YYYY-MM-DD>"`.
  - `revalidatePlans(tx: Db, brandId: string, now: Date): Promise<Array<{ actionId: string; reason: string }>>` in `revalidate.ts`. Takes the cycle lock; runs `recheckPlans`, then `reconcileTests` and `reviewIncreases`; then for every action of today's `draft`, `published`, `review_closed` or `executing` plans that is `pending` or `approved`, `not_dispatched` or `deferred`, and of kind `budget_increase`, `resume` or `launch_test`: re-derives `allowedMoves(await movesInputFor(tx, brandId, account, now))`. The action survives only when a move with its `move_id` is offered, the stored `proposed.dailyBudgetMinor` (when present) is not above the re-derived one, and `proposed.endTime` is equal. A `launch_test` is judged on its own candidate, not on its place in the ranking: it survives when its candidate is still `eligible` for this account and offer and the re-derived test room and cash room still fit its stored amount, even if other candidates now rank above it. Otherwise it is invalidated (`review_status = 'invalidated'`) with `"No longer qualifies: <the hold reason for that object, else 'today's rules no longer offer it'>. The next plan is made at <nextPlanLabel(now)>."` It updates only `review_status` and `invalid_reason`, never inserts, and never touches a pause or a decrease.
  - `refreshData` at the 18:00 slot and the cutoff's `prepare` (when the plan moves to `executing`) call `revalidatePlans` in place of `recheckPlans`.

- [ ] **Step 1: Write the failing tests.** Flip to `it`: `tests/34` "an unchanged ad set with worse purchases since noon is not raised at 22:00", adding `expect(inc.skipReason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/)` and `expect(byMove(rows, moveOf("pause", LOSER)).execStatus).toBe("executed")`. Add:

```ts
// tests/48 (seeded like tests/33: a published plan with a pause, a funded increase and a launch)
it("revalidation only removes: survivors are identical and nothing is added", async () => {
  const before = await db()`select id, kind, move_id, proposed, spend_impact_minor, funded_by, idempotency_key from plan_actions where brand_id = ${brand} order by id`;
  /* worsen the increase's ad set as in tests/34 */
  const removed = await sys((tx) => revalidatePlans(tx, brand, at(D, "18:00")));
  const after = await db()`select id, kind, move_id, proposed, spend_impact_minor, funded_by, idempotency_key from plan_actions where brand_id = ${brand} order by id`;
  expect(after).toEqual(before); expect(removed.map((r) => r.actionId)).toEqual([increaseId]);
  const [row] = await db()`select review_status from plan_actions where id = ${increaseId}`; expect(row.review_status).toBe("invalidated");
});
it("prior veto: a disapproved action stays disapproved and never runs", async () => { /* disapprove the launch at 21:00; revalidatePlans at 22:00 → review_status "disapproved"; after the cutoff exec_status "skipped", reason "You disapproved this" */ });
it("a launch is not removed because another candidate now ranks higher", async () => { /* after publish, insert two eligible candidates with a higher rank than the planned one; revalidatePlans → [] for the launch; then set the planned candidate's status to 'blocked' → the launch is removed with "No longer qualifies…" */ });
it("a pause or a decrease is never removed by revalidation", async () => { /* the loser recovers after publish (its insights show purchases): the pause is still pending after revalidatePlans */ });
// tests/32
it("the 18:00 refresh removes an increase that stopped qualifying, with the reason", async () => { /* flagged contains the action; the 06:00 and 12:00 refreshes flag nothing */ });
// tests/34
it("late review: a plan published at 9:10 PM is revalidated when the owner's run starts at 11:15 PM, not at 10 PM", async () => {
  /* published(moves, at(D, "21:10")); worsen at 22:30; cutoff(TEN) changes nothing; runApprovedNow at at(D, "23:15") → the increase is skipped "No longer qualifies…", the pause executed */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/48-revalidation.test.ts tests/34-cycle-cutoff.test.ts tests/32-cycle-refresh.test.ts`. Expected: FAIL (module not found; the increase is executed).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run those three files plus `tests/33-cycle-plans.test.ts tests/41-cycle-day.test.ts`. Expected: PASS. These existing cases already pin the rest of this step and must pass unchanged: `tests/34` "disapproving a funding pause blocks the dependent increase", "limits changed after publish skip everything", "a 22:00 call before a late review closes does nothing; the owner's later run does", "a plan not run by 23:59 expires"; `tests/33` "a disapproved item cannot come back the same day".
- [ ] **Step 5:** Commit: "Re-derive the stored plan at 18:00 and before the first dispatch; revalidation only removes".

### Task 13: A bounded read-only sync inside the cutoff (brief step 6; decision 7)

**Files:**
- Create: `src/cycle/freshness.ts`
- Modify: `src/cycle/cutoff.ts`, `src/domain/guards.ts`, `src/domain/executor.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/41-cycle-day.test.ts`, `tests/47-increase-records.test.ts`

**Interfaces:**
- Consumes: `syncStructure`, `syncInsights`, `effectivePolicy`, `clockOf`, `revalidatePlans`, `nextPlanLabel` (Task 12), `plan_actions.preconditions.dataAgeLimitMinutes`.
- Produces in `freshness.ts`:
  - `export const CUTOFF_SYNC_BUDGET_MS = 60_000`
  - `interface Freshness { fresh: boolean; ageMinutes: number | null; limitMinutes: number; missing: "structure" | "insights" | null }`
  - `dataFreshness(tx: Db, brandId: string, adAccountId: string, now: Date, planId?: string): Promise<Freshness>`: the limit is the lowest of the brand and account `max_data_age_minutes` (default 180) and the plan's actions' `dataAgeLimitMinutes`; the age is that of the older of the two syncs' `last_success_at`.
  - `ensureFresh(brandId: string, adAccountId: string, now: Date, o: { factory: AdapterFactory; planId?: string; budgetMs?: number }): Promise<Freshness & { synced: boolean; error: string | null }>`: fresh already → `synced: false`. Otherwise it runs `syncStructure` then `syncInsights` (reads only), raced against `budgetMs`, and reads the freshness again. A sync that fails or overruns stamps nothing; only what completed counts.
- `runCutoff` calls `ensureFresh` once per plan whose review has closed, before `prepare` and never before review closes. `EligibilityContext` gains `staleReason?: string | null`; `eligibleActions` returns `{ run, skipped, deferred }`. With a stale reason, `budget_increase`, `resume` and `launch_test` are deferred (`exec_status = 'deferred'`, `skip_reason` = the reason), and pauses and decreases run. The reason: `"Not sent: <structure|insights> data is <age> minutes old (limit <limit>) and the refresh <failed: <error> | ran out of time>. Pauses and decreases still ran. It can still run before 11:59 PM if a refresh succeeds; otherwise the next plan is made at <nextPlanLabel(now)>."` No `cycle_runs` row with routine `refresh` is written. `CutoffOptions` gains `syncBudgetMs?: number` (default `CUTOFF_SYNC_BUDGET_MS`).
- `PreflightInput` gains `addsSpend?: boolean`. The stale-data, tracking and unknown-outcome checks run only when the action is in `POSITIVE_SPEND_ACTIONS` and `addsSpend !== false`; the cooldown check is unchanged. `executeProposal` passes `addsSpend: p.action !== "change_budget" || delta > 0n`, so a decrease is never blocked for stale data.

- [ ] **Step 1: Write the failing tests** in `tests/34`, `describe("freshness at the cutoff (finish-core)")`. Flip to `it`: "the cutoff refreshes 240-minute-old data itself, then the increase runs" (a refreshed pass), adding `expect(c.reads.some((r) => r.startsWith("getInsightsDaily:"))).toBe(true)`. Rename the Task 3 case to "a failed refresh at 22:00 blocks added exposure and reports the missing check; the pauses still run" and give it a factory whose `getInsightsDaily` throws `new MetaApiError("transient", "Meta is temporarily unavailable")`. Add:

```ts
// in the renamed case
expect(inc.execStatus).toBe("deferred");
expect(inc.skipReason).toMatch(/^Not sent: insights data is 240 minutes old \(limit 180\) and the refresh failed: Meta is temporarily unavailable\. Pauses and decreases still ran\./);
expect(byMove(rows, moveOf("pause", TEST)).execStatus).toBe("executed");
const [ss] = await db()`select last_success_at from sync_state where brand_id = ${brand} and ad_account_meta_id = ${acct} and kind = 'insights'`;
expect(ss.last_success_at).toEqual(at(D, "18:00")); // never stamped by the failed sync

it("a refresh that runs out of time is not counted as fresh", async () => { /* runCutoff with a hook that delays listObjects by 50 ms and freshness budget 10 ms (CutoffOptions.syncBudgetMs) → the increase is deferred, reason contains "ran out of time" */ });
it("the cutoff's own sync is not a fifth refresh and writes nothing", async () => { /* the count of cycle_runs with routine 'refresh' is unchanged; with only stale-deferred spend actions and no pause in the plan, c.writes is [] */ });
it("duplicate calls: once the data is fresh a second call does not sync again", async () => { /* the listObjects read count is the same after a second cutoff call two minutes later */ });
it("no read and no write before review closes", async () => { /* published at 9:10 PM; cutoff(TEN): c.reads is [] and c.writes is [] */ });
it("eligibleActions defers only what adds spend when the data is stale", () => { /* pure: staleReason "x" → deferred has the increase and the launch; run has the pause and the decrease */ });
// tests/47, next to "a reversal that runs restores the last verified amount…"
it("a budget decrease still runs on stale data when the refresh fails", async () => { /* same plan; stampSync(brand, acct, at(D, "18:00")); a factory whose getInsightsDaily throws → the decrease is "executed" */ });
```

  In `tests/41` "duplicate scheduler retries: every routine called twice, the writes are unchanged" add: the second `run_cutoff` makes no `listObjects` read. Also remove every `syncStructure`/`syncInsights`/`stampSync` call that Task 2 (step 4) placed between an 18:00 refresh and a `run_cutoff` in `tests/41`: from this task on the cutoff's own sync must carry those cases, so the day simulation runs with data last refreshed at 18:00.

- [ ] **Step 2:** Run `npx vitest run tests/34-cycle-cutoff.test.ts`. Expected: FAIL (the increase is skipped as stale by the executor; no sync runs).
- [ ] **Step 3:** Implement. The sync never runs when the cutoff is already past its own time limit (`overdue()`); that counts as "ran out of time".
- [ ] **Step 4:** Run `npx vitest run tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts tests/36-cycle-mcp.test.ts tests/47-increase-records.test.ts tests/03-slice3-activation-and-limits.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "The cutoff refreshes stale data once, read-only and bounded, and blocks added exposure when it cannot".

### Task 14: A multi-day simulation, the docs and the full gate (brief steps 1 and 3, completion)

**Files:**
- Modify: `tests/41-cycle-day.test.ts`, `docs/daily-cycle.md`

**Interfaces:**
- Consumes: everything above, through `handleRpc` (`routine()` in `tests/41`) only; `DemoAdapter.setAdProfile(db, adId, profile)`.

- [ ] **Step 1: Extend the simulation** in `describe("several Manila days")`: one `it("a creative goes from launch to delivery, judgment, promotion, a measured hold and a final stop, with no seeded row and no operator input")`. Before day 1, as the owner's limits for this run: `scale_step_pct = 100`, the brand policy's `maxIncreasePctBp = 10_000`, `conversion_lag_hours = 72`, `min_purchases = 3`, `allow_reverse = false`, then save the authorization again. Every routine of every day is called twice (duplicate Duet calls); nobody reviews, so pending actions run. The simulator recomputes the last 7 days from the ad set's current budget and the ad's current profile at every sync (`demo-adapter.ts` `getInsightsDaily`), and adds ±10% noise a day; the numbers below are chosen for that. After each stage assert the state and that the day's only Meta writes came from the 10 PM cutoff:

  | Stage | What is driven | Assert |
  | --- | --- | --- |
  | Day 1 | refreshes, noon plan with the one `launch_test` move, publish, cutoff | test `scheduled`; ids linked; one set of launch writes |
  | Day 2 | right after the launch, `setAdProfile(adId, { cpmMinor: 10_000, ctrBp: 200, lpvRateBp: 10_000, purchaseRateBp: 650, purchaseValueMinor: 60_000 })` (3 purchases a day at PHP 300); refreshes | test `testing`, `started_at` = the ad set's start |
  | Day 3 to the promotion | all eight routines daily | the test becomes `ready_to_scale` once 72 hours have passed; the first noon with three full matured days offers a `budget_increase` with `metrics.rule "promote"`, `metrics.baseline.days 3` and `proposed.endTime` = the authorization's expiry; after that night's cutoff: test `scaling`, the ad set's end time on the simulated Meta = the expiry, one `increase_records` row (`promotion`, 30000 → 60000, `unresolved`, baseline purchases 9) |
  | The day after | `setAdProfile(adId, { purchaseRateBp: 200 })` (2 purchases a day at PHP 600) | none |
  | Through `review_due_at` | all routines | no `budget_increase` on any plan in between; after the first refresh past the due time: record `held`, `assessment.verdict "no_further_increase"`, `assessment.marginalCpp` null; that night's learning labels the decision `contradicted`; the next morning summary's `increases[0]` has `verdict "no_further_increase"` and `marginalCpp` null |
  | Then | `setAdProfile(adId, { purchaseRateBp: 0 })`; days until the last three matured days show no purchase | the plan offers the loss pause; after the cutoff and the next refresh: test `stopped`; no plan after the hold ever offered an increase |

  Over the whole run assert: `discovery_tests` has exactly one row created by `agent:cycle`; every counted write has an executed cycle plan action behind it; no write touches an object the brand does not manage. The reversal branch is not driven here; it is pinned by Task 10 ("a reversal that runs restores the last verified amount…").

- [ ] **Step 2:** Run `npx vitest run tests/41-cycle-day.test.ts`. Fix the owning module for a rule failure; adjust only the profile numbers when the simulated delivery misses a stage.
- [ ] **Step 3:** Update `docs/daily-cycle.md`: section 4 (the two new form fields and what a null amount means), a new short section "How a test is followed" (the states and what moves a test between them), a new short section "How an increase is measured" (frozen three-day baseline, review date, the five verdict words, when a reversal is offered), section 6's table gains the 10 PM freshness rule, section 7 adds `migrations/rollback/0014_down.sql`, and section 8's table gains one row per new test file with its counts.
- [ ] **Step 4:** Run `npm run typecheck && npm test && npm run build && npm run test:e2e`. Expected: all pass. The only `it.fails` left is `tests/34` "a post-only launch move reaches the launch with its asset" (Part 2). Record the counts in `docs/daily-cycle.md` section 8.
- [ ] **Step 5:** Commit both files: "Multi-day simulation of the finished core, and the docs for it".

---

## Coverage map

| Brief step | Pass case | Task and test |
| --- | --- | --- |
| 1 | Shared simulated time source | T2 "sync stamps follow the application clock"; `tests/41` midnight boundary (reservation date) |
| 1 | Multi-day case without a seeded testing or scaling row | T3 → T7 "an eligible creative is launched and followed with no seeded test row"; T14 |
| 1 | Post-only move | T3 "a post-only launch move is skipped at the cutoff and writes nothing"; `it.fails` "…reaches the launch with its asset" (Part 2) |
| 1 | Structured previous budget | T3 → T10 "a structured previous budget written by the cycle is read back" |
| 1 | Unlinked successful launch | T3 → T7 "a launched test is linked to its Meta ids and leaves launching" |
| 1 | Stale 18:00 snapshot at 22:00 | T2 "data synced at 18:00 is 240 minutes old at 22:00…"; T3 → T13 |
| 1 | Conflicting planner and learning labels | T3 → T11 "planner and learning give the same verdict for PHP 4,000 and 12 purchases" |
| 2 | Two simultaneous increases, one slot | existing `tests/03` "concurrent jobs cannot double-authorise a budget" |
| 2 | Two accounts with different test amounts | T4 "two accounts with different test amounts each fill their own slots", "saving account B does not change…" |
| 2 | Failed funding pause | existing `tests/34` "if that funding pause finally fails, the increase is skipped for want of funding and never sent (R30)" |
| 2 | Revoked grant | T5 "a revoked authorization means nothing is written"; existing `tests/32b` "without an authorization the bundle still returns, with holds only" |
| 2 | Unmanaged parent with a managed child | T5 "an ad set whose campaign is monitor-only is not offered at noon and not written at 10 PM" |
| 2 | Mixed currencies | T5 "one account's running tests never use another account's test room, in any currency"; "a cycle test launches in the account's currency…" |
| 2 | Delayed spend, overdelivery, midnight | T6 "delayed spend…", "overdelivery…", "midnight: 23:50 still counts today, 00:10 does not" |
| 2 | Zero unauthorized writes | T5 and T6 cutoff cases (`c.writes`); T14 whole-run assertion |
| 3 | Multi-day launch through delivery, judgment, promotion, measured increase, hold and final stop; no seeded winner | T14 (hold branch); T10 "a reversal that runs restores the last verified amount…" (reversal branch) |
| 3 | Failed second object | T7 "a failed second object: the test fails, frees its slot once, and is never sent again" |
| 3 | Expired test | T7 "an expired test moves to awaiting attribution at its confirmed end" |
| 3 | Restart | T7 "restart: a launch whose receipt was lost is linked…"; T8 "an unknown budget write is settled by a later read-back…" |
| 3 | Repeated refresh | T7 "a repeated refresh changes nothing the second time" |
| 3 | Duplicate cutoff | T7 (failed case, second call); T8 "a promotion extends the end date… slot is freed once" (second call) |
| 3 | No lifecycle refresh writes to Meta | T7 "no lifecycle refresh writes to Meta" |
| 4 | Legacy string and object round trips | T10 "legacy string and object amounts round-trip…", "legacy increases are adopted only with one agreeing, verified old amount" |
| 4 | 24-hour and 72-hour lag boundaries | T10 "lag boundaries…" |
| 4 | Late attribution | T10 "late attribution…" |
| 4 | Missing data | T10 "missing data…", "a day with no row is zero only when a later sync confirms it" |
| 4 | Intervening edit | T10 "an intervening edit…" |
| 4 | Second raise before maturity | T10 "a second raise before maturity is impossible…" |
| 4 | Old rollback never overwrites a human change | T10 "an old rollback never overwrites a human change"; existing `tests/34` "an object changed on Meta is skipped as stale" |
| 5 | PHP 4,000 / 15 → CPP 200, +2,000, allowed | T9 "15 purchases…"; T11 `it.each` row 15 |
| 5 | PHP 4,000 / 12 → blended 333.33, marginal 500, hold, never success | T9 "12 purchases…"; T11 row 12 |
| 5 | PHP 4,000 / 11 → −400, reverse when authorized | T9 "11 purchases…"; T11 row 11; T10 "an old rollback never overwrites a human change" (the reverse is offered) |
| 5 | 10 or fewer → no lift, never zero CPP | T9 "10 or fewer…"; T11 row 10 |
| 5 | Exact equality, sub-cent | T9 "exact equality at the limit passes; one centavo over holds…" |
| 5 | Zero contribution | T9 "zero extra contribution holds" |
| 5 | Missing costs | T9 "missing costs: Profit unverified…"; T11 "an offer with targets but no costs…" |
| 5 | Two offers in one account | T11 "two offers in one account are each judged on their own economics" |
| 6 | Unchanged hashes, worse purchases | T3 → T12 "an unchanged ad set with worse purchases since noon is not raised at 22:00" |
| 6 | 240-minute snapshot under a 180-minute limit | T2, T3, T13 |
| 6 | Refreshed pass | T13 "the cutoff refreshes 240-minute-old data itself, then the increase runs" |
| 6 | Failed refresh | T13 "a failed refresh at 22:00 blocks added exposure…", "a refresh that runs out of time is not counted as fresh", "a budget decrease still runs on stale data when the refresh fails" |
| 6 | Late review | T12 "late review: a plan published at 9:10 PM is revalidated when the owner's run starts…" |
| 6 | Missed cutoff | existing `tests/34` "a plan not run by 23:59 expires" |
| 6 | Prior veto | T12 "prior veto…"; existing `tests/33` "a disapproved item cannot come back the same day" |
| 6 | Duplicate Duet calls | T13 "duplicate calls…"; `tests/41` "duplicate scheduler retries…" |
| 6 | No write outside authorization or review window | T13 "no read and no write before review closes"; existing `tests/34` "a 22:00 call before a late review closes does nothing…" |
| 6 | Failed review blocks scaling at every refresh | T10 "a refresh that sees a failed review holds the record…"; T12 "the 18:00 refresh removes an increase that stopped qualifying…" |

Section F of the design (already solid) is pinned by: T12 "revalidation only removes…" (new); `tests/03` "concurrent jobs cannot double-authorise a budget"; `tests/34` "an increase whose funding pause Meta asked to wait is left for later…", "repeated 10 PM calls cannot repeat a Meta write", "an action left dispatched by a crash is settled from its proposal, or marked unconfirmed, and never sent again"; `tests/32` "never writes to Meta, even at 18:00".

## Out of scope (Parts 2 and 3)

- Part 2, brief steps 7–8: Facebook and Instagram sourcing, the fix for the post-only launch path (only its failing test is here), and the calendar inside the plan.
- Part 3, brief steps 9–10: the reference capabilities, decision records and screens.
- External edit detection through Meta's activity log (step 9). Part 1 keeps the state hash, the 7-day manual override and the "budget still equals what the increase set" check.
- Any new panel or page. Part 1 changes only the wording and fields existing cards and one existing form need.
- Dropped by RD: the "experiment cells" capability (step 9). Deferred by RD: the order and cost import (step 10).
- The retired loop (`runCycle`, `advanceTests`) and the brand-level settings columns: left as they are, never called or written by the cycle.

## Open points for the controller

1. **The cash ceiling column is not on the authorization.** `lifetime_envelope_minor` is a column of `policy_versions` (`migrations/0001_init.sql:214`, `src/domain/policy.ts:25`), not of `cycle_authorizations` (`migrations/0013_daily_cycle.sql:18-35`); `saveCycleAuthorization` never sets it on the account version (`src/cycle/authorization.ts:85-88`) and only carries the brand's forward (line 107). Task 6 adds an input and stores it on the account policy version the authorization writes.
2. **0014 is not only new columns and tables.** `discovery_tests.state` has a check constraint (`migrations/0011_autopilot_24_7.sql:127`), so adding `scheduled` and `unknown` replaces it. The rollback maps both back to `launching`.
3. **The overdelivery figure is contested in our own doc.** `docs/meta-capabilities.md:128` records 75% with a 7× weekly cap against 25%. Task 6 uses the stricter 175% as the one constant and ignores the weekly cap.
4. **Two form inputs and two card lines are added.** The per-account reserve and the cash ceiling need inputs on "Authorize this account" (`src/ui/cycle/setup.tsx:96`, `src/app/b/[brandId]/autopilot/actions.ts:217`); the action card gains an end-date line and a verdict figure, the morning card a list. No new panel.
5. **Targets-only offers stop scaling.** Today an offer with a CPP target and no costs can scale (`src/autopilot/economics.ts:134-137`, `src/cycle/moves.ts:355-382`). The brief's step 5 blocks it ("Profit unverified"); Task 11 follows the brief.
6. **Fixture row 4 when reversal is authorized.** The design's table says "no further increase"; the brief says proven loss reverses when allowed. Task 9 returns `reverse` when allowed and `no_further_increase` otherwise.
7. **The baseline length is my choice.** Three complete matured days (`BASELINE_DAYS = 3`, the same as learning's `BEFORE_DAYS`), frozen at noon in the reviewed action. A first promotion therefore waits about a day longer than today's rule (`src/autopilot/discovery.ts:520` needs only the lag in hours).
8. **A held, reversed or expired increase ends automatic scaling of that ad set.** That is the brief's "no second step until the first passes" taken literally; only the owner raising the budget by hand moves it on. Say so if a retry rule is wanted.
9. **There is no owner action to resolve an unknown write.** The alert tells the owner to "resolve the task in Decisions" (`src/domain/executor.ts:263`), but no such function exists. Task 8 settles unknown writes by automatic read-back at each refresh instead.
10. **The time-source change reaches outside the cycle.** `preflight`, `reserveBudget`, `hasValidApproval` and `effectivePolicy` default to the wall clock for callers such as `src/domain/schedule.ts:590` and `src/launch/publish.ts:106`. Production is unaffected; demo tests that move the clock (`tests/09`, `22`, `36`, `40`) may need a sync after the move (Task 2, step 4).
11. **A mixed-currency launch cannot be simulated end to end.** The only non-PHP demo account is on Los Angeles time (`src/meta/demo-adapter.ts:44`) and the cycle refuses non-Manila accounts (`src/cycle/authorization.ts:73`). Task 5 proves isolation at the ledger and a launch with the brand currency flipped.
