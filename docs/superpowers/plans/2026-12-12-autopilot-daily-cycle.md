# Autopilot Daily Cycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Autopilot's always-on timers with one Duet-driven Manila day: four read-only refreshes, a morning summary, a single noon plan, an evening review that RD controls, and a once-only 10 PM execution. Add a Notion Brain, YouTube research and versioned media-buyer skills, none of which can widen spending authority.

**Architecture:** A new `src/cycle/` module owns slots, plans, reviews and the cutoff. Duet calls it through new MCP tools on `/api/mcp`, which run inline on Vercel (300 s). Every Meta write still goes through `executeProposal` (pause/resume/budget) or the existing discovery launch (new tests), so readback, ambiguity reconciliation, budget reservation and the stop switch are reused, not rewritten. The old schedulers are removed in the same change. The Mac worker keeps only media prep, the YouTube viewer and the local Claude CLI for chat and research.

**Tech Stack:** Next.js (App Router), TypeScript, Postgres (`postgres` tagged templates), zod, vitest, Playwright, MCP over HTTP, Claude CLI (`claude -p`), YouTube Data API v3, Notion API 2022-06-28.

**Spec:** `docs/superpowers/specs/2026-12-12-autopilot-daily-cycle-design.md`. Sections 16 and 17 override the earlier sections where they differ.

## Global Constraints

- Owner times are `Asia/Manila`. Store instants in UTC. Spend days stay account-local (`accountLocalDate`).
- The daily cycle can be enabled only on Manila-time accounts. Otherwise show: "Daily cycle needs a Manila-time account".
- Routine times: refresh at 00:00, 06:00, 12:00 and 18:00; morning summary at 08:00; plan at 12:00; publish at 20:00; cutoff at 22:00; learning at 23:00.
- Review lasts `max(22:00, published_at + 2h)` and never less than 2 hours. A plan not executed by 23:59 Manila on its cycle date becomes `expired`.
- Testing: allocation is 20% of the managed daily budget. Each test is PHP 300/day, structured 1 campaign : 1 ad set : 1 ad. At PHP 5,000/day that means PHP 1,000 allocated, 3 tests, and PHP 100 unassigned. Non-PHP accounts need an explicit test amount.
- Per-action idempotency key: `plan:<actionId>:v<version>`. Nothing may write to Meta twice for the same key.
- The cutoff makes no AI call. A refresh, summary, plan, publish or learning call never writes to Meta.
- Installation enables nothing. `cycle_settings.enabled` defaults to false. No live spend in any test. All tests use `APP_ENV=demo` and `DemoAdapter`.
- Never log tokens, signed URLs or customer-level data. Notion and model prompts get aggregates only.
- Copy rules: sentence case, plain verbs, no ALL-CAPS labels. Status names are "Pending review", "Approved", "Disapproved", "Waiting for cutoff", "Ran", "Skipped", "Expired" and "Locked".
- Commit with `git -c user.name=ecommercefastlaunch-debug -c user.email=ecommercefastlaunch@gmail.com commit`. Every message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Before staging, run `git checkout -- docs/screenshots` (except in Task 16) and never add `AGENTS.md`.
- Gate for every task: `npm run typecheck` and the task's vitest file pass. Task 16 also runs the full `npm test` and `npm run test:e2e`.

## Review Focus

1. **RD changes limits or the authorization between publish and 22:00.** The affected actions are skipped with "Your limits changed after this plan was published". They never run under the old policy. Tested in Task 9.
2. **Approve clicked in a stale tab after review closed, or while the cutoff is running.** The click is refused with "Review closed at 10:00 PM". Nothing changes. Tested in Task 8.
3. **Duet submits a move id for an object in another brand or account, or an invented id.** The action is rejected with "Not an allowed move today". The rest of the plan is stored. Tested in Task 8.
4. **A Meta object is deleted or archived between noon and 22:00.** The action is skipped with "This ad set no longer exists on Meta". No write is attempted. Tested in Task 9.
5. **A refresh is cut short by the time budget or `LaneDeferred`.** The report says which accounts are partial. The next call for the same slot resumes. Actions whose data is older than `max_data_age_minutes` are skipped at cutoff. Tested in Task 6.

---

## File map

| Path | Responsibility |
| --- | --- |
| `migrations/0013_daily_cycle.sql`, `migrations/rollback/0013_down.sql` | All new tables, plus the cutover data changes |
| `src/cycle/clock.ts` | Slots, windows, Manila date |
| `src/cycle/runs.ts` | `cycle_runs` ledger, resume, missed slots |
| `src/cycle/authorization.ts` | Per-account standing authorization, enable/pause, live mode |
| `src/cycle/refresh.ts` | Inline read-only refresh, plus the 18:00 recheck |
| `src/cycle/moves.ts` | Pure deterministic `allowedMoves` |
| `src/cycle/evidence.ts` | Evidence bundle for the noon decision |
| `src/cycle/plans.ts` | Submit, publish, review, edit, invalidate |
| `src/cycle/cutoff.ts` | 10 PM execution and "Run approved actions now" |
| `src/cycle/summary.ts` | Morning summary, evening notice |
| `src/cycle/learning.ts` | Outcome revisits, daily Notion summary, research batch |
| `src/mcp/cycle-tools.ts` | Duet tools (scope `cycle:operate`) |
| `src/agents/runtime/claude-cli.ts` | Local Claude CLI runner (chat and research) |
| `src/research/youtube.ts`, `src/research/daily.ts`, `scripts/research.ts` | YouTube discovery and quotas |
| `src/skills/versions.ts` | Skill versions, promotion gate, rollback |
| `src/ui/cycle/*.tsx`, `src/app/b/[brandId]/autopilot/page.tsx`, `.../autopilot/actions.ts` | Autopilot page |
| `docs/daily-cycle.md` | Duet routines, connector setup, verification record |
| `tests/27`–`35-*.test.ts`, `tests/cycle-helpers.ts`, `e2e/autopilot-cycle.spec.ts` | Tests |

---

### Task 1: Migration 0013 and cutover data

**Files:**
- Create: `migrations/0013_daily_cycle.sql`, `migrations/rollback/0013_down.sql`
- Test: `tests/27-cycle-migration.test.ts`

**Interfaces:**
- Produces these tables. All have `brand_id` (except `skill_versions`), RLS policy `brand_isolation`, and `created_at timestamptz default now()`.
  - **`cycle_settings`:** `brand_id` pk; `enabled bool default false`; `enabled_at`, `enabled_by`, `paused_reason`; `review_hours int default 2`; `version int`.
  - **`cycle_authorizations`:** `id`, `brand_id`, `ad_account_meta_id`; `actions text[]`; `campaign_ids text[]` (null means Autopilot-managed only); `daily_budget_minor bigint`, `currency`; stop conditions `stop_cpp_minor`, `stop_cpp_days`, `stop_roas_bp`; `expires_at`, `revoked_at`; `policy_version_id`, `approved_by`. Partial unique on (`brand_id`, `ad_account_meta_id`) where `revoked_at is null`.
  - **`cycle_runs`:** `id`, `brand_id`, `routine`, `slot timestamptz`, `caller`, `status` (running/partial/done/refused/failed), `started_at`, `finished_at`, `result jsonb`, `error`. Unique (`brand_id`, `routine`, `slot`).
  - **`daily_plans`:**
    - keys: `id`, `brand_id`, `ad_account_meta_id`, `cycle_date date`, `version int`;
    - `status` (draft/published/review_closed/executing/done/expired/superseded/no_authority);
    - `summary`, `projected_spend_minor`, `currency`;
    - `published_at`, `review_closes_at`;
    - `policy_version_id`, `authorization_id`;
    - `submitted_by`, `parent_id`.
    - Unique (`brand_id`, `ad_account_meta_id`, `cycle_date`, `version`).
  - **`plan_actions`:**
    - identity: `id`, `plan_id`, `brand_id`, `ad_account_meta_id`, `move_id`, `kind`, `level`;
    - target: `meta_id`, `campaign_meta_id`, `adset_meta_id`, `asset_id`, `post_id`;
    - change: `previous jsonb`, `proposed jsonb`, `start_at`;
    - money and basis: `spend_impact_minor bigint`, `funded_by uuid[]`, `priority int`, `reason`, `evidence jsonb`, `preconditions jsonb`, `provenance jsonb`;
    - timing: `requested_at`, `expires_at`;
    - review: `review_status` (pending/approved/disapproved/invalidated), `invalid_reason`, `material_edit bool`, `carried_from uuid`;
    - execution: `exec_status` (not_dispatched/deferred/skipped/dispatched/executed/failed/ambiguous/cancelled/expired), `skip_reason`, `proposal_id`, `idempotency_key unique`, `receipt jsonb`.
  - **`plan_review_events`:** append-only. `id`, `brand_id`, `plan_id`, `action_id` (null means all), `plan_version`, `user_id`, `choice`, `via` (app/chat), `at`.
  - **`cycle_summaries`:** `id`, `brand_id`, `kind` (morning/daily/evening), `cycle_date`, `body jsonb`. Unique (`brand_id`, `kind`, `cycle_date`).
  - **`research_runs`:** `brand_id`, `manila_date`, `mode` (bootstrap/daily), `target int`, `queued int`, `completed int`, `skipped int`, `report jsonb`. Unique (`brand_id`, `manila_date`, `mode`).
  - **`research_skips`:** `id`, `brand_id`, `youtube_id`, `reason`, `at`.
  - **`skill_versions`:** `id`, `name`, `version_label`, `files jsonb` (path → text), `sha256`, `status` (proposed/promoted/rolled_back/rejected), `parent_id`, `gate jsonb`, `proposed_by`, `decided_by`, `decided_at`. Partial unique (`name`) where `status='promoted'`.
- Cutover statements in the same file:
  - `update assistant_routines set status='stopped', stopped_reason='Replaced by the daily cycle' where status <> 'stopped'`
  - insert a `policy_versions` row in `approval` mode for every brand whose current brand-scope policy is `autopilot`, with notes "Lowered by migration 0013: the daily cycle now runs changes"
  - `update autopilot_settings set status='paused' where status='running'`
- `study_videos` gains `source text default 'owner'` and `topic text`.

- [ ] **Step 1: Write the failing test** `tests/27-cycle-migration.test.ts`

```ts
it("installs the cycle switched off and lowers old autopilot authority", async () => {
  // freshDemo() then: startAutopilot + a running assistant_routine, then re-run migration 0013's cutover block via scripts/migrate helper
  expect(await one("select count(*)::int n from cycle_settings where enabled")).toBe(0);
  expect(await one("select count(*)::int n from assistant_routines where status <> 'stopped'")).toBe(0);
  const pol = await effectivePolicy(db(), brand, null);
  expect(pol.mode).not.toBe("autopilot");
  expect(await one("select count(*)::int n from autopilot_settings where status='running'")).toBe(0);
});
it("rollback drops every 0013 table", async () => { /* apply 0013_down.sql in a transaction, assert to_regclass('daily_plans') is null, then rollback the transaction */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/27-cycle-migration.test.ts`. Expected: FAIL (relation "cycle_settings" does not exist).
- [ ] **Step 3:** Write both SQL files. Use the idempotent style (`create table if not exists`, `add column if not exists`) and copy the RLS pattern from `migrations/0012_floating_assistant.sql`. Factor the cutover statements into a block marked `-- cutover` that the test can re-run.
- [ ] **Step 4:** Run `npm run db:migrate && npx vitest run tests/27-cycle-migration.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: migration 0013 and cutover".

### Task 2: Cycle clock and run ledger

**Files:**
- Create: `src/cycle/clock.ts`, `src/cycle/runs.ts`
- Test: `tests/28-cycle-clock.test.ts`

**Interfaces:**
- Produces from `clock.ts`:
  - `MANILA = "Asia/Manila"`
  - `type Routine = "refresh" | "morning_summary" | "plan" | "publish" | "cutoff" | "learning"`
  - `slotFor(routine: Routine, now: Date): { slot: Date; cycleDate: string } | { refused: string }`
  - `manilaDate(now: Date): string`
  - `manilaAt(date: string, hhmm: string): Date`
  - `reviewClose(publishedAt: Date, cycleDate: string): Date`
- Accept windows, in Manila time:

  | Routine | Window |
  | --- | --- |
  | refresh | latest of 00/06/12/18 that is ≤ now (never refused) |
  | morning_summary | [08:00, 12:00) |
  | plan | [12:00, 20:00) |
  | publish | [20:00, 24:00) |
  | cutoff | [22:00, 24:00) |
  | learning | [23:00, next day 08:00), with `cycleDate` = the day the window started |

- Produces from `runs.ts`:
  - `type Caller = "duet" | "owner_manual" | "test"`
  - `beginRun(tx: Db, brandId: string, routine: Routine, slot: Date, caller: "duet" | "owner_manual" | "test"): Promise<{ run: CycleRun; resumed: boolean; finished: boolean }>`
  - `finishRun(tx: Db, runId: string, status: "done" | "partial" | "failed" | "refused", result: Record<string, unknown>, error?: string): Promise<void>`
  - `missedSlots(tx: Db, brandId: string, now: Date): Promise<Array<{ routine: Routine; slot: Date }>>`. It covers the last 24 h, from `cycle_settings.enabled_at`, and only slots whose window has closed.

- [ ] **Step 1: Write failing tests**

```ts
it("maps times to slots", () => {
  expect(slotFor("refresh", at("2026-12-12", "07:59"))).toMatchObject({ slot: at("2026-12-12", "06:00") });
  expect(slotFor("plan", at("2026-12-12", "11:59"))).toEqual({ refused: "The noon plan opens at 12:00 PM Manila time." });
  expect(slotFor("cutoff", at("2026-12-12", "23:30"))).toMatchObject({ cycleDate: "2026-12-12" });
  expect(slotFor("learning", at("2026-12-13", "02:00"))).toMatchObject({ cycleDate: "2026-12-12" });
});
it("gives a late publication its full two hours", () => {
  expect(reviewClose(at("2026-12-12", "20:00"), "2026-12-12")).toEqual(at("2026-12-12", "22:00"));
  expect(reviewClose(at("2026-12-12", "21:10"), "2026-12-12")).toEqual(at("2026-12-12", "23:10"));
});
it("a repeated call resumes, and a finished run is returned as is", async () => { /* beginRun twice → resumed true; finishRun done; beginRun → finished true */ });
it("lists missed slots only after the cycle was enabled", async () => { /* enabled_at 05:00, now 13:00, runs only for refresh 06:00 → missing morning_summary 08:00, not refresh 00:00 */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/28-cycle-clock.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement both files. Reuse `localDate`, `localTime` and `resolveLocal` from `src/domain/slots.ts`. `beginRun` does `insert … on conflict (brand_id, routine, slot) do update set status = case when cycle_runs.status in ('done','refused') then cycle_runs.status else 'running' end returning *, (xmax <> 0) as resumed`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: Manila slots and run ledger".

### Task 3: Retire the old triggers

**Files:**
- Modify:
  - `src/jobs/scheduler.ts`
  - `vercel.json` (remove `crons`)
  - `src/app/api/cron/tick/route.ts` (return 410 with `{ error: "Scheduling moved to the daily cycle (Duet)." }`)
  - `src/worker/main.ts` (remove the `WORKER_RUN_TICK` block)
  - `scripts/mac-worker/install.sh` (stop writing `WORKER_RUN_TICK`)
  - `src/jobs/handlers/index.ts`
  - `src/autopilot/chat.ts` (`schedule_find_test`)
- Delete: `Dockerfile.worker`, `railway.json`, plus their mentions in `README.md` and `docs/`
- Test: `tests/29-cycle-cutover.test.ts`

**Interfaces:**
- `tick()` keeps only: `retention`, `drive_*` imports, `library_refresh`, `launch_watch` (read-only) and `connection_check`.
- `tick()` no longer enqueues: `autopilot_cycle`, `media_buyer`, `rules_evaluate`, `media_buyer_review`, `evaluate_experiments`, `routine_run`, `schedule_monitor`, `sync_structure`, `sync_insights`, `notion_sync`.
- Handlers `autopilot_cycle`, `media_buyer`, `rules_evaluate`, `media_buyer_review` and `routine_run` complete with `{ skipped: "Replaced by the daily cycle" }` without running.
- `schedule_find_test` in chat returns the status `refused` with: "Recurring tasks now run in the daily cycle. Tonight's plan is on the Autopilot page."

- [ ] **Step 1: Write failing tests**

```ts
it("tick schedules no decision or Meta sync jobs", async () => {
  await tick(); await advanceSimClock(db(), 3 * 3600_000); await tick();
  const kinds = (await db()`select distinct kind from jobs where status='queued'`).map((r) => r.kind);
  for (const k of ["autopilot_cycle","media_buyer","rules_evaluate","media_buyer_review","evaluate_experiments","routine_run","schedule_monitor","sync_structure","sync_insights"]) expect(kinds).not.toContain(k);
});
it("an old queued decision job does nothing", async () => { /* enqueue autopilot_cycle manually, drain, expect result.skipped and zero proposals */ });
it("chat refuses recurring schedules", async () => { /* say("every day at 9 find a new ad to test") with scripted provider returning schedule_find_test → status refused */ });
it("cron route is gone", async () => { const r = await GET(new Request("http://x/api/cron/tick")); expect(r.status).toBe(410); });
```

- [ ] **Step 2:** Run `npx vitest run tests/29-cycle-cutover.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Make the changes listed above. Update `tests/26-floating-assistant.test.ts` cases that expect routines to be created: they now expect `refused`.
- [ ] **Step 4:** Run `npx vitest run tests/29-cycle-cutover.test.ts tests/26-floating-assistant.test.ts tests/23-ask-ads-pilot.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: retire the old schedulers".

### Task 4: Standing authorization and live mode

**Files:**
- Create: `src/cycle/authorization.ts`
- Test: `tests/30-cycle-authority.test.ts`

**Interfaces:**
- Consumes: `savePolicyVersion(db, brandId, "account", adAccountId, PolicyInput, userId)` and `effectivePolicy` from `src/domain/policy.ts`.
- Produces:
  - `CYCLE_ACTIONS = ["pause","resume","budget_decrease","budget_increase","launch_test","schedule_test"] as const`
  - `interface CycleAuthorizationInput { adAccountId: string; actions: CycleAction[]; campaignIds: string[] | null; dailyBudgetMinor: bigint; currency: string; testDailyMinor: bigint; stopCppMinor: bigint | null; stopCppDays: number | null; stopRoasBp: number | null; expiresAt: Date }`
  - `saveCycleAuthorization(tx: Db, brandId: string, i: CycleAuthorizationInput, user: { id: string; role: string }): Promise<{ id: string; policyVersionId: string }>`
    - Owner only.
    - Refuses non-Manila accounts.
    - Refuses currency ≠ account currency: "Use the account's currency (USD)".
    - Writes an account-scope policy version: `mode "autopilot"`, `autopilotActions` = mapped kinds, `dailyEnvelopeMinor`, `currency`, `expiresAt`.
    - Kind mapping: `budget_*` → `change_budget`; `launch_test` and `schedule_test` → `launch_test` + `schedule_delivery`.
    - Revokes the previous authorization.
  - `activeAuthorization(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<CycleAuthorization | null>`
  - `enableCycle(tx, brandId, user)` and `pauseCycle(tx, brandId, userId, reason)`. Enable also sets `autopilot_settings.status='running'`; pause sets it to `'paused'`.
  - `cycleState(tx, brandId, now): Promise<{ enabled: boolean; live: boolean; accounts: Array<{ id: string; manila: boolean; authorization: CycleAuthorization | null }> }>`. `live` = enabled, not stopped, and at least one active authorization.

- [ ] **Step 1: Write failing tests**

```ts
it("refuses a non-Manila account", async () => {
  await expect(saveCycleAuthorization(tx, shop, { ...base, adAccountId: "act_demo_us", currency: "USD" }, owner)).rejects.toThrow("Daily cycle needs a Manila-time account");
});
it("is not live until enabled and authorized", async () => {
  expect((await cycleState(tx, brand, now)).live).toBe(false);
  await enableCycle(tx, brand, owner); expect((await cycleState(tx, brand, now)).live).toBe(false);
  await saveCycleAuthorization(tx, brand, base, owner); expect((await cycleState(tx, brand, now)).live).toBe(true);
});
it("an operator cannot grant authority", async () => { await expect(saveCycleAuthorization(tx, brand, base, operator)).rejects.toThrow(/owner/i); });
it("an expired authorization is not active", async () => { /* expiresAt = now - 1 min → activeAuthorization null */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/30-cycle-authority.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. The account time zone comes from `ad_accounts.timezone_name`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: per-account standing authorization".

### Task 5: Allowed moves (pure) and the profit rule

**Files:**
- Create: `src/cycle/moves.ts`
- Test: `tests/31-cycle-moves.test.ts`

**Interfaces:**
- Consumes: `thresholds`, `marginal`, `performance` from `src/autopilot/economics.ts`; `judge` and `TestEvidence` from `src/autopilot/discovery.ts`.
- Produces:
  - `type PlanActionKind = "pause" | "resume" | "budget_decrease" | "budget_increase" | "launch_test"`
  - `interface AllowedMove { moveId: string; kind: PlanActionKind; level: "campaign" | "adset" | "ad" | null; metaId: string | null; assetId: string | null; postId: string | null; previous: Record<string, unknown>; proposed: Record<string, unknown>; spendImpactMinor: bigint; fundedBy: string[]; priority: number; reason: string; metrics: Record<string, unknown> }`
  - `interface MovesInput { currency: string; authorized: CycleAction[]; dailyBudgetMinor: bigint; reserveMinor: bigint; testDailyMinor: bigint | null; thresholds: Thresholds; scaling: ScalingLine[]; tests: TestLine[]; candidates: CandidateLine[]; committedTestMinor: bigint; scaleStepPct: number; allowReverse: boolean; now: Date }`. `ScalingLine`, `TestLine` and `CandidateLine` are exported from `moves.ts`; `evidence.ts` (Task 7) builds them.
  - `allowedMoves(i: MovesInput): { moves: AllowedMove[]; holds: Array<{ subject: string; reason: string }> }`
- Rules:
  - `moveId` = `${kind}:${metaId ?? assetId ?? postId}`.
  - Test allocation = `dailyBudgetMinor * 20n / 100n`. Slots = `floor((allocation - committed) / testDaily)`.
  - Launch moves come from top-ranked candidates only, up to the open slots.
  - A budget increase needs `marginal(...).ok` and a matured window. The step is ≤ `scaleStepPct`, and the result fits the scaling envelope after reserve and test allocation.
  - When an increase is funded by pausing a loser, its `fundedBy` lists that pause's moveId.
  - A move whose kind isn't in `authorized` is dropped into `holds` with "Not in your standing authorization".
  - Non-PHP with `testDailyMinor` null gives no launch moves; hold "Set a test amount in USD first".

- [ ] **Step 1: Write failing tests** (names and assertions):

```ts
it("RD's acceptance case holds scaling: PHP 600 before ads, PHP 200 wanted, +PHP 1,000 for 1 purchase", () => {
  const r = allowedMoves(input({ revenue: 600, desired: 200, before: { spend: 3000, purchases: 10 }, after: { spend: 4000, purchases: 11 } }));
  expect(r.moves.find((m) => m.kind === "budget_increase")).toBeUndefined();
  expect(r.holds[0].reason).toMatch(/incremental cost per purchase PHP 1,000.*above PHP 400/i);
});
it("offers a profitable expansion within the step and envelope", () => { /* after purchases 15 → one budget_increase, proposed ≤ previous*1.2 */ });
it("insufficient evidence holds", () => { /* matured false → no increase, hold reason "Waiting for conversions to mature" */ });
it("funds exactly three PHP 300 tests at PHP 5,000/day and leaves PHP 100", () => { /* 5 candidates, committed 0 → 3 launch_test moves, metrics.unassignedMinor == 10000n */ });
it("wrong currency gives no tests", () => { /* currency USD, testDailyMinor null → no launch_test, hold "Set a test amount in USD first" */ });
it("a pause that funds an increase is linked", () => { /* loser + winner, envelope full → increase.fundedBy == [pause.moveId] */ });
it("unauthorized kinds become holds", () => { /* authorized without budget_increase → hold "Not in your standing authorization" */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/31-cycle-moves.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement as a pure function with no DB access. Copy the money math from `scalingEnvelope` and `slotView` rather than calling them.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: deterministic allowed moves and profit rule".

### Task 6: Inline refresh and the 6 PM recheck

**Files:**
- Create: `src/cycle/refresh.ts`, `tests/cycle-helpers.ts`
- Test: `tests/32-cycle-refresh.test.ts`

**Interfaces:**
- Consumes: `syncStructure`, `syncInsights` (`src/domain/sync.ts`), `refreshCandidates` (`src/autopilot/discovery.ts`), `syncNotion`, `beginRun`/`finishRun`, `slotFor`.
- Produces:
  - `refreshData(brandId: string, now: Date, opts: { caller: Caller; budgetMs?: number /* default 240_000 */; factory?: AdapterFactory }): Promise<RefreshReport>`
  - `interface RefreshReport { slot: string; accounts: Array<{ id: string; status: "done" | "partial" | "deferred" | "failed"; error?: string }>; partial: boolean; flagged: Array<{ actionId: string; reason: string }> }`
  - `recheckPlans(tx: Db, brandId: string, now: Date): Promise<Array<{ actionId: string; reason: string }>>`. It runs at the 18:00 slot and also inside the cutoff.
- `tests/cycle-helpers.ts` produces:
  - `countingFactory(): { factory: AdapterFactory; writes: string[] }`. It wraps `DemoAdapter`, recording every `setStatus`, `setDailyBudget` and `create*` call as `"op:metaId"`.
  - `cycleBrand(): Promise<{ brand; owner; acct: "act_demo_ph"; ids }>`. Setup is test 26's: economics PHP 600/200, `portfolio_limits` PHP 50,000, settings daily PHP 5,000, test PHP 300, `enableCycle`, and `saveCycleAuthorization` with all kinds, expiring in 30 days.
  - `at(date: string, hhmm: string): Date` and `setNow(d: Date)`, which moves the sim clock.

- [ ] **Step 1: Write failing tests**

```ts
it("refresh never writes to Meta, even at 18:00", async () => {
  const c = countingFactory(); await refreshData(brand, at(d, "18:00"), { caller: "test", factory: c.factory });
  expect(c.writes).toEqual([]);
});
it("a cut-short refresh reports partial and the next call resumes", async () => {
  const r1 = await refreshData(brand, at(d, "06:00"), { caller: "test", budgetMs: 0 }); expect(r1.partial).toBe(true);
  const r2 = await refreshData(brand, at(d, "06:20"), { caller: "test" }); expect(r2.partial).toBe(false);
  expect(await count("select count(*)::int n from cycle_runs where routine='refresh'")).toBe(1);
});
it("18:00 flags actions whose object changed on Meta", async () => { /* published plan with a budget_increase; DemoAdapter set budget externally; refresh at 18:00 → flagged[0].reason matches /changed on Meta/, action review_status invalidated */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/32-cycle-refresh.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Handle each account in turn and check `Date.now() - start > budgetMs` between accounts and between structure and insights. Catch `LaneDeferred` and mark that account `deferred`. Store per-account progress in `cycle_runs.result.accounts`, so a resume skips the `done` ones. Queue `notion_sync` inline via `syncNotion` with the time that is left.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: read-only refresh and 6 PM recheck".

### Task 7: Evidence bundle

**Files:**
- Create: `src/cycle/evidence.ts`
- Test: `tests/32-cycle-refresh.test.ts` (add a `describe("evidence")` block)

**Interfaces:**
- Consumes: `allowedMoves`, `activeAuthorization`, `rankedCandidates`, `slotView`, `currentEconomics`, `recentDecisions`, `promotedSkill` (Task 14; until then use `loadMediaBuyerSkill`).
- Produces:
  - `decisionEvidence(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<DecisionEvidence>`
  - `interface DecisionEvidence { account: { id; name; currency; timezone }; cycleDate: string; authorization: {...} | null; economics: Thresholds; windows: Array<{ level; metaId; name; yesterday; last3; last7; sinceChange; matured: boolean }>; tests: Array<{ id; state; spend; purchases; verdict }>; ledger: { allocationMinor; committedMinor; openSlots; unassignedMinor }; candidates: Array<{ assetId; postId; name; rank; why }>; priorLessons: Array<{ kind; when; outcome; lesson }>; skill: { version: string; guidance: string }; allowedMoves: AllowedMove[]; holds: Array<{ subject; reason }> }`
- Money goes out as strings in major units ("PHP 1,000.00"), and `*_minor` as strings, so the JSON is safe for MCP. The bundle carries no customer-level fields.

- [ ] **Step 1:** Write a failing test: "evidence lists allowed moves and prior lessons and holds no customer data". It asserts `allowedMoves.length > 0`, that `priorLessons` includes a decision recorded earlier, and that `JSON.stringify(e)` does not match `/@|phone|email/i`.
- [ ] **Step 2:** Run `npx vitest run tests/32-cycle-refresh.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement it by reusing `adsetWindow` (`src/autopilot/loop.ts`) for the windows.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: decision evidence".

### Task 8: Plans, publishing and review

**Files:**
- Create: `src/cycle/plans.ts`
- Modify: `src/autopilot/chat.ts` (`manualAction` calls `invalidateFor`), `src/domain/emergency.ts` (`stopAutomation` calls `invalidateAllPending`)
- Test: `tests/33-cycle-plans.test.ts`

**Interfaces:**
- Produces:
  - `PlanSubmission = z.object({ account: z.string(), summary: z.string().min(1).max(400), actions: z.array(z.object({ move_id: z.string().max(120), note: z.string().max(300).optional() })).max(12) })`
  - `submitPlan(tx: Db, brandId: string, sub: PlanSubmission, now: Date, caller: Caller): Promise<{ plan: PlanRow; rejected: Array<{ move_id: string; reason: string }> }>`
    - Refused outside the plan window, or if a plan for the account and date exists: "Today's plan for this account was already submitted."
    - Recomputes `decisionEvidence` and keeps only the submitted move_ids found in `allowedMoves`. Others are rejected with "Not an allowed move today".
    - Copies ids, preconditions (object `state_hash`, status, budget, `data_age_limit_minutes`), spend impact and provenance from the move, never from the submission.
    - Sets `idempotency_key = plan:<id>:v1`.
    - A plan with no authorization is stored with status `no_authority`.
  - `publishPlans(tx: Db, brandId: string, now: Date, caller: Caller): Promise<PlanRow[]>`. It publishes today's drafts, sets `review_closes_at = reviewClose(now, cycleDate)`, writes the `evening` summary and raises an in-app alert: "Tonight's plan is ready: N actions, runs at 10:00 PM unless you disapprove."
  - `reviewAction(tx, brandId, user, actionId, choice: "approve" | "disapprove", via: "app" | "chat", now): Promise<PlanActionRow>`
  - `reviewAll(tx, brandId, user, planId, choice, via, now): Promise<number>`
  - Both refuse after `review_closes_at` with "Review closed at 10:00 PM" (the actual close time, formatted), and refuse viewers.
  - `editAction(tx, brandId, user, actionId, change: { dailyBudgetMinor?: bigint; startAt?: Date | null }, now): Promise<PlanRow>`
    - Creates version n+1: the old one is `superseded`, unchanged actions are copied with their review status, and the edited action gets `material_edit = true` and `review_status = 'pending'`.
    - The new key is `plan:<newActionId>:v<n+1>`.
    - Refuses a budget beyond the authorization: "Above your standing authorization (PHP 5,000/day)".
  - `cancelAction(tx, brandId, user, actionId, now): Promise<PlanActionRow>`. Owner or operator; only `not_dispatched`/`deferred` actions, at any time before they are dispatched; sets `exec_status='cancelled'`.
  - `interface PlanRow` and `interface PlanActionRow` mirror the 0013 columns (camelCase) and are exported here.
  - `invalidateFor(tx, brandId, metaId, reason): Promise<number>` and `invalidateAllPending(tx, brandId, reason): Promise<number>`
  - `currentPlans(tx, brandId, cycleDate): Promise<Array<PlanRow & { actions: PlanActionRow[] }>>`
  - `disapprovedToday(tx, brandId, account, meta_or_asset_id, kind, cycleDate): Promise<boolean>`. `submitPlan` and chat `test_creative`/`set_budget` use it to refuse with "You disapproved this today."

- [ ] **Step 1: Write failing tests**

```ts
it("stores only allowed moves and rejects invented or foreign ids", async () => { /* submit [valid, "budget_increase:999", move from act_demo_client] → 1 action, 2 rejected "Not an allowed move today" */ });
it("one plan per account per day", async () => { /* second submit → throws "already submitted" */ });
it("a late publication gets two full hours", async () => { /* publish at 21:10 → review_closes_at 23:10 */ });
it("approve then reverse, until review closes", async () => { /* approve → approved; disapprove → disapproved; at 22:00:01 approve → throws /Review closed/ */ });
it("disapprove all marks every action and logs one event", async () => {});
it("a material edit needs explicit approval and keeps other choices", async () => { /* approve A and B, edit B → v2: A approved, B pending + material_edit */ });
it("a manual pause from chat invalidates the pending action on that ad set", async () => {});
it("a disapproved item cannot come back the same day", async () => { /* disapprove launch_test for asset X; chat test_creative X → refused "You disapproved this today." */ });
it("emergency stop invalidates every pending action", async () => {});
```

- [ ] **Step 2:** Run `npx vitest run tests/33-cycle-plans.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Take `pg_advisory_xact_lock(hashtext('cycle:' || brand_id))` in `submitPlan`, `publishPlans`, `reviewAction`, `reviewAll` and `editAction`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: plans, publishing and review".

### Task 9: The 10 PM cutoff

**Files:**
- Create: `src/cycle/cutoff.ts`
- Test: `tests/34-cycle-cutoff.test.ts`

**Interfaces:**
- Consumes: `executeProposal(proposalId, actor, factory)`, `createProposal`, `testCreative` + `tryApprove` (`src/autopilot/discovery.ts`), `recheckPlans`, `activeAuthorization`, `effectivePolicy`, `recordDecision`, `queueNotion`.
- Produces:
  - `eligibleActions(actions: PlanActionRow[], ctx: { authorization: CycleAuthorization | null; policyVersionId: string; planPolicyVersionId: string; stopped: boolean; discoveryStopped: boolean; now: Date }): { run: PlanActionRow[]; skipped: Array<{ id: string; reason: string }> }`. Pure.
    - Drops disapproved and invalidated actions.
    - Drops pending actions with `material_edit`: "Edited after publication and not approved".
    - Drops actions not authorized, and all actions when the policy version changed: "Your limits changed after this plan was published".
    - Drops actions blocked by a stop.
    - Then drops actions whose `funded_by` was dropped: "Its funding action did not run".
    - Orders the rest pause, then budget_decrease, then budget_increase, then launch_test, and by priority within each.
  - `runCutoff(brandId: string, now: Date, opts: { caller: Caller; factory?: AdapterFactory; user?: { id: string } }): Promise<CutoffReport>`
    1. `slotFor("cutoff")`.
    2. For each current published plan: if `now < review_closes_at`, the result is "Review still open until 11:10 PM" and nothing runs.
    3. Lock the plan, set `review_closed`, then `executing`.
    4. Run `recheckPlans` and `eligibleActions`.
    5. Re-price the combined spend against `reserveBudget`'s ledger, and skip the lowest-priority spend actions that no longer fit, with "Not enough room in today's budget".
    6. Execute in order:
       - Pause, resume and budget actions: `createProposal` with `ruleRef: "cycle:" + actionId` and `proposedBy: "agent:cycle"`, then `executeProposal(id, { kind: "agent", id: "cycle" }, factory)`. Map `ExecOutcome` to `exec_status`.
       - Launch tests: `testCreative` with `key = idempotency_key` and `startAt = action.start_at` (extend `testCreative`'s request with `startAt?: Date | null`, passed through to the ad set's `start_time`, so future tests are scheduled in Meta), then `tryApprove`, then inline `executeFolderBatch` for the created batch.
    7. Write the receipts (`proposal_id`, Meta ids, readback), set the plan to `done`, record a decision per executed action (`next_evaluation_at = now + conversion_lag_hours`) and queue Notion `decisions`.
    - Actions already in dispatched, executed, failed or ambiguous are never touched again.
  - `runApprovedNow(brandId, user, now, factory?)` calls `runCutoff` with `caller: "owner_manual"`. It is owner only.
  - `expireStalePlans(tx, brandId, now)` sets plans past 23:59 of their cycle date to `expired`, and their undispatched actions to `expired`. It is called at the start of `refreshData` and `submitPlan`.
- `interface CutoffReport { slot: string; plans: Array<{ planId: string; account: string; version: number; result: string; actions: Array<{ id: string; kind: string; exec_status: string; reason: string | null }> }> }`

- [ ] **Step 1: Write failing tests**

```ts
it("runs approved and no-objection actions once, after review closes", async () => { /* 3 actions: approved, pending, disapproved → executed, executed, skipped */ });
it("repeated 10 PM calls cannot repeat a Meta write", async () => {
  const c = countingFactory();
  await runCutoff(brand, at(d, "22:00"), { caller: "test", factory: c.factory });
  await runCutoff(brand, at(d, "22:01"), { caller: "test", factory: c.factory });
  await Promise.all([runCutoff(brand, at(d, "22:02"), { caller: "test", factory: c.factory }), runCutoff(brand, at(d, "22:02"), { caller: "test", factory: c.factory })]);
  expect(c.writes.length).toBe(2);
});
it("disapproving a funding pause blocks the dependent increase", async () => {});
it("a 22:00 call before a late review closes does nothing; the owner's later run does", async () => {});
it("an object changed on Meta is skipped as stale", async () => {});
it("an object deleted on Meta is skipped", async () => { /* DemoAdapter archive → skip_reason "This ad set no longer exists on Meta", writes [] */ });
it("limits changed after publish skip everything", async () => { /* saveCycleAuthorization again → all skipped "Your limits changed after this plan was published" */ });
it("a budget cut after publish skips unfunded tests", async () => { /* portfolio_limits lowered → launch_test skipped "Not enough room in today's budget" */ });
it("emergency stop during review means nothing runs", async () => {});
it("a plan not run by 23:59 expires", async () => {});
it("an ambiguous write is reconciled, not retried", async () => { /* DemoAdapter.injectFault write_timeout_after_apply → exec_status executed after reconcile, writes 1 */ });
it("the Mac being offline does not stop the cutoff", async () => { /* worker_heartbeats empty → still executed */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/34-cycle-cutoff.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Claim each action with `update plan_actions set exec_status='dispatched' where id=$1 and exec_status in ('not_dispatched','deferred') returning *`, and do the Meta call only when a row comes back. `LaneDeferred` puts the action back to `deferred`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: 10 PM execution".

### Task 10: Summaries, learning and the Notion Brain

**Files:**
- Create: `src/cycle/summary.ts`, `src/cycle/learning.ts`
- Modify: `src/autopilot/notion-sync.ts` (collection schemas), `src/autopilot/decisions.ts` (outcome fields)
- Test: `tests/35-cycle-learning.test.ts`

**Interfaces:**
- Produces:
  - `publishMorningSummary(tx, brandId, now): Promise<MorningSummary>`. It stores `cycle_summaries` kind `morning` and queues Notion `daily_summary` key `morning:<date>`.
    - Fields: coverage (accounts synced and data age), yesterday's spend, purchases, CPP, ROAS and contribution per account, last night's receipts, missed slots, exceptions and research count.
    - A missing noon plan yesterday gives the exception "No plan was made yesterday".
  - `runDailyLearning(brandId, now, opts: { caller; factory? }): Promise<{ revisited: number; summary: string; researchQueued: number }>`
    - For decisions with `next_evaluation_at <= now`, it compares the before/after windows with `marginal` and calls `recordOutcome(..., label, nextEvaluationAt)` with spend, purchases, CPP, revenue, ROAS, contribution, `kind: "observational"` and an uncertainty note.
    - A "pending" outcome is re-queued for +24 h if late purchases are still within the lag.
    - It queues Notion `daily_summary` `day:<date>` and calls `queueResearch(tx, brandId, "daily", now)` (Task 13).
- Notion property schemas:
  - `decisions`: Account, Campaign, Ad set, Post id, Audience, Hypothesis, Baseline window, Old settings, New settings, Budget change, Expected outcome, Outcome, Label, Next evaluation, Skill version.
  - `research`: Tactic, Status, Source video, Timestamp, Conditions, Evidence strength, Linked experiments, Skill version.
  - `offer_economics`: adds Effective date and Data source.
  - `daily_summary`: Changed, Cost, Earned, Needs evidence, Next.

- [ ] **Step 1: Write failing tests**

```ts
it("the acceptance case is logged to Notion as a hold and revisited after late purchases", async () => { /* scale hold decision → outbox decisions row with Label pending; advance past lag with one late purchase → outcome recorded, Notion row updated by the same stable key */ });
it("a Notion outage retries without duplicates", async () => { /* fake NotionApi fails twice then succeeds → one page per stable key */ });
it("a later plan sees the earlier lesson", async () => { /* decisionEvidence(...).priorLessons contains the hold's outcome */ });
it("the morning summary reports a missing plan", async () => {});
```

- [ ] **Step 2:** Run `npx vitest run tests/35-cycle-learning.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: summaries, outcome revisits and Notion Brain".

### Task 11: Duet tools on the connector

**Files:**
- Create: `src/mcp/cycle-tools.ts`
- Modify: `src/mcp/server.ts` (merge tools; update the header comment, which says the connector cannot reach Meta), `src/mcp/oauth.ts` (`SCOPES` += `"cycle:operate"`), `src/app/mcp/authorize/page.tsx` (checkbox), `src/app/api/mcp/route.ts` (`maxDuration = 300`)
- Test: `tests/36-cycle-mcp.test.ts`

**Interfaces:**
- Tools. Each takes `{ brand?: string }`, resolves to exactly one brand the token can see (or errors "Name the brand: OGIMI, …"), and returns JSON text.
  - `cycle_status` (scope `schedule:read`): enabled, live, next slots, missed slots, today's plans and their states.
  - `refresh_data` → `refreshData`.
  - `publish_morning_summary` → `publishMorningSummary`.
  - `get_decision_evidence` takes `{ brand?, account }` → `decisionEvidence`.
  - `submit_plan` takes `PlanSubmission & { brand? }` → `submitPlan`.
  - `publish_evening_review` → `publishPlans`.
  - `run_cutoff` → `runCutoff`.
  - `run_daily_learning` → `runDailyLearning`.
- Every tool except `cycle_status` needs scope `cycle:operate` and calls `beginRun` with caller `duet`. A refused window returns `isError: true` with the reason.
- Every call is audited as `mcp.cycle.<tool>` with brand, slot and result status. No arguments beyond ids are logged.
- Consent checkbox label: "Run the daily cycle: refresh data, make the noon plan, publish it for your review, and run what you didn't disapprove at 10 PM (owner role needed)".

- [ ] **Step 1: Write failing tests**

```ts
it("a token without cycle:operate cannot run the cutoff", async () => { /* handleRpc tools/call run_cutoff with scopes {schedule:read} → isError, text contains "cycle:operate" */ });
it("tools/list includes the eight cycle tools", async () => {});
it("submit_plan through MCP rejects a fabricated budget", async () => { /* actions [{move_id:"budget_increase:x", note:"set 9999"}] → rejected */ });
it("the connector has no approve or disapprove tool", async () => { expect(toolList().map((t) => t.name).some((n) => /approv/.test(n))).toBe(false); });
```

- [ ] **Step 2:** Run `npx vitest run tests/36-cycle-mcp.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Daily cycle: Duet connector tools".

### Task 12: Chat through the local Claude CLI, plus review commands

**Files:**
- Create: `src/agents/runtime/claude-cli.ts`, `src/app/api/b/[brandId]/chat/[threadId]/route.ts` (GET thread state)
- Modify:
  - `src/lib/env.ts` (`CHAT_PROVIDER: z.enum(["mac_cli","api","fixture"]).default("mac_cli")`; `CLAUDE_CLI_PATH` default `"claude"`)
  - `src/autopilot/chat.ts`
  - `src/jobs/handlers/index.ts` (`chat_turn`)
  - `src/ui/assistant/floating-assistant.tsx` (pending state, polling every 2 s up to 120 s, offline notice)
  - `scripts/mac-worker/install.sh` (checks `claude --version`)
- Test: `tests/37-chat-cli.test.ts`

**Interfaces:**
- Produces:
  - `runClaudeCli(prompt: string, opts: { system: string; timeoutMs: number /* 90_000 */; model?: string; exec?: (args: string[], input: string) => Promise<{ code: number; stdout: string }> }): Promise<string>`. It spawns `claude -p --output-format json --max-turns 1 --disallowedTools "*"` and pipes the prompt in on stdin. It returns `result` from the JSON. The text is untrusted and is validated by the caller's zod schema.
  - `ask()` with `CHAT_PROVIDER=mac_cli`:
    - It stores the user message.
    - If `workerStatus` is not online, it posts the assistant reply "Your Mac is offline, so I can't answer right now. You can still approve or disapprove tonight's plan on the Autopilot page." and enqueues nothing.
    - Otherwise it enqueues `chat_turn` (lane `chat`, key `chat:<messageId>`) and returns `{ pending: true, threadId, messageId }`.
  - `chat_turn` handler: builds the same prompt as today, calls `runClaudeCli`, parses with the existing reply schema, then runs the existing post-processing (decide, confirm, cards). A parse failure gives "I couldn't read that answer. Ask again in a moment."
- New `ChatAction` variants:
  - `approve_action { actionId: uuid }`
  - `disapprove_action { actionId: uuid }`
  - `approve_all { planId: uuid }`
  - `disapprove_all { planId: uuid }`
  - `edit_action { actionId: uuid; dailyBudget?: money; startAt?: string }`
  - `run_approved_now {}`
- These map to `reviewAction`, `reviewAll`, `editAction` and `runApprovedNow` with `via: "chat"`. They are added to the confirmation-required set, except approve and disapprove of a single action. The chat facts include today's plan actions (id, kind, target name, review status).
- `test_creative`, `set_budget`, `pause` and `resume` from chat call `invalidateFor` on the affected object, and check `disapprovedToday` before acting.

- [ ] **Step 1: Write failing tests**

```ts
it("offline Mac answers with the offline notice and queues nothing", async () => {});
it("an online Mac gets a chat_turn job; the worker's CLI answer is validated", async () => { /* exec stub returns {"result":"{...valid reply...}"} → assistant message stored */ });
it("malformed CLI output is rejected", async () => {});
it("'disapprove the PHP 300 test' disapproves that action via chat", async () => { /* scripted reply with disapprove_action → review event via 'chat' */ });
it("a question does not change anything; a command is bound to the selected account", async () => {});
```

- [ ] **Step 2:** Run `npx vitest run tests/37-chat-cli.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Tests keep using `setAgentProvider` for the API path, and the `exec` stub for the CLI.
- [ ] **Step 4:** Run `npx vitest run tests/37-chat-cli.test.ts tests/23-ask-ads-pilot.test.ts tests/26-floating-assistant.test.ts`. Expected: PASS. Tests 23 and 26 set `CHAT_PROVIDER=api` in their `beforeAll`.
- [ ] **Step 5:** Commit "Chat: local Claude CLI on the Mac, plan review by chat".

### Task 13: YouTube research

**Files:**
- Create: `src/research/youtube.ts`, `src/research/daily.ts`, `scripts/research.ts`
- Modify: `package.json` (`"research": "tsx scripts/research.ts"`), `src/study/study.ts` (lesson via `runClaudeCli` when `CHAT_PROVIDER=mac_cli`), `src/lib/env.ts` (`YOUTUBE_API_KEY` optional)
- Test: `tests/38-research.test.ts`

**Interfaces:**
- Produces:
  - `RESEARCH_TOPICS`: the brief's topic list — Meta ads creative testing, CBO vs ABO, scaling winners, Advantage+ shopping, cost per purchase diagnosis, hook writing for paid social, UGC ads, offer testing, broad targeting, attribution and conversion lag, budget pacing, creative fatigue.
  - `searchVideos(q: string, opts: { apiKey: string; publishedAfter: Date; fetch?: typeof fetch }): Promise<Array<{ youtubeId: string; title: string; channelId: string; publishedAt: string }>>`. Calls `GET https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=25&order=relevance&relevanceLanguage=en&q=…&publishedAfter=…&key=…`. The key is never logged.
  - `queueResearch(tx: Db, brandId: string, mode: "bootstrap" | "daily", now: Date, opts?: { fetch?: typeof fetch }): Promise<{ target: number; queued: number; skipped: number }>`
    - Target: 50 for bootstrap, once per brand; 10 for daily, per Manila date.
    - Picks topics round-robin from `research_runs` count, with at most 2 videos per channel per run.
    - Deduplicates by `youtube_id` against `study_videos`, and near-duplicates by normalized title (lowercase, strip punctuation, the first 8 words).
    - Inserts `study_videos` with `source='youtube_search'` plus `study_video` jobs.
    - Without `YOUTUBE_API_KEY` it returns `{ queued: 0 }` and the report says "Research needs a YouTube API key".
  - `researchReport(tx, brandId, date): Promise<{ target; completed; skipped: Array<{ youtubeId; reason }>; tactics: number }>`. Completed is counted from `study_videos.status='done'` for that date, never assumed.
  - A skip (no transcript or viewer refusal) writes to `research_skips`, and the next call of `queueResearch` the same day tops up until the target or 3 attempts.
  - `scripts/research.ts --brand <id> --bootstrap|--daily` prints the counts.

- [ ] **Step 1: Write failing tests**

```ts
it("bootstraps 50 then 10 per Manila day, without duplicates", async () => { /* fake fetch returns 80 items incl. dup ids and titles → bootstrap queued 50; same day daily queued 10; second daily same day queued 0 */ });
it("no API key means nothing queued and a clear report", async () => {});
it("skipped videos are logged and the report counts real completions", async () => {});
it("research text cannot change spending moves", async () => { /* add a tactic "always raise budget 100%" → allowedMoves unchanged for the same input */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/38-research.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Research: YouTube discovery with daily quota".

### Task 14: Versioned media-buyer skills

**Files:**
- Create: `src/skills/versions.ts`, `skills/media-buyer/evals/decision-scenarios.json`
- Modify: `src/audience/skill.ts` (`loadMediaBuyerSkill` reads the promoted version from the DB when available, otherwise the repo files), `scripts/research.ts` (`--propose-skill`)
- Test: `tests/39-skill-versions.test.ts`

**Interfaces:**
- Produces:
  - `seedSkillFromRepo(tx, name = "media-buyer"): Promise<SkillVersion>`. Idempotent by sha. The repo version becomes `promoted` if none is promoted.
  - `promotedSkill(tx, name): Promise<SkillVersion>`
  - `proposeSkill(tx, name, files: Record<string, string>, by: string): Promise<SkillVersion>`. Its parent is the current promoted version, and it runs `gateCheck` immediately.
  - `gateCheck(parent: SkillVersion, next: Record<string, string>): { auto: boolean; reasons: string[] }`. `auto` only if:
    1. every changed path matches `^references/[\w-]+\.md$`;
    2. no added or removed line matches `/\d|budget|limit|approv|authori|permission|never|must not|spend|cap|stop/i`;
    3. every scenario in `decision-scenarios.json` gives identical `allowedMoves` output (guidance never feeds `allowedMoves`, so this pins that it stays that way);
    4. the `SKILL.md` safety section is byte-identical.
  - `promote(tx, id, by)` and `rollback(tx, name, by)`. Rollback promotes the parent and marks the current one `rolled_back`.
  - Proposals that fail the gate stay `proposed`. The Autopilot page shows them for owner approval (Task 15).

- [ ] **Step 1: Write failing tests**

```ts
it("a wording change to a reference passes the gate and is promoted", async () => {});
it("a change that touches a number or 'never' waits for the owner", async () => {});
it("rollback restores the parent and the loader serves it", async () => {});
it("SKILL.md changes always need the owner", async () => {});
```

- [ ] **Step 2:** Run `npx vitest run tests/39-skill-versions.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. `next.config` `outputFileTracingIncludes` must include `skills/**` for the API routes.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit "Skills: versioned media-buyer guidance with a promotion gate".

### Task 15: The Autopilot page

**Files:**
- Modify: `src/app/b/[brandId]/autopilot/page.tsx` (rewrite), `src/ui/autopilot-data.ts` (add `loadCycle`)
- Create:
  - `src/app/b/[brandId]/autopilot/actions.ts`: server actions `approveAction`, `disapproveAction`, `approveAll`, `disapproveAll`, `editPlanAction`, `cancelAction`, `runApprovedNowAction`, `enableCycleAction`, `pauseCycleAction`, `saveAuthorizationAction`, `refreshNowAction`, `publishNowAction`, `promoteSkillAction`.
  - `src/ui/cycle/plan-header.tsx`, `morning-summary.tsx`, `action-card.tsx`, `activity.tsx`, `setup.tsx`
- Test: `e2e/autopilot-cycle.spec.ts`

**Interfaces:**
- Consumes: `currentPlans`, `cycleState`, `missedSlots`, the `cycle_summaries` rows, `reviewAction`/`reviewAll`/`editAction`/`runApprovedNow`, `researchReport`, `promotedSkill`.
- Layout, top to bottom (one column; wide screens put the header and morning summary side by side):
  1. **Header:** status pill (On, Paused, Off, or Not live with the reason); accounts and offer; approved daily budget; "Next review 8:00 PM" and "Next run 10:00 PM" (or the countdown "Review closes in 1 h 12 m"); "Duet last called 6:00 PM"; missed slots as a warning line with Refresh now and Publish now buttons.
  2. **Morning summary:** the card.
  3. **Tonight's plan:**
     - summary sentence, "Version 2", projected spend;
     - the notice: "Pending actions run automatically at 10:00 PM unless you disapprove them." It changes to "Locked. Running now" or "Ran at 10:00 PM" after cutoff;
     - Approve all and Disapprove all;
     - action cards. Each has: thumbnail (`library_assets` cover, or a placeholder); campaign › ad set › ad; action verb; reason with metrics; "PHP 400/day → PHP 480/day"; schedule; budget effect; status chip; Approve and Disapprove buttons; a details `<details>` with evidence JSON, preconditions and provenance.
     - After the cutoff, cards show receipts and the Cancel button for `not_dispatched`/`deferred` actions.
  4. **Activity:** the last 14 days. Each line shows date, plan version, choices (who, how), automatic authorization, run status, Meta ids, receipts, next evaluation, and the Notion link.
  5. **Setup** (`<details>`, closed when live): account authorizations form, limits and economics (the existing forms), Notion Brain link, research status (today N of 10, skipped list), skill version with proposals awaiting approval.
- Test states are shown with exactly these labels: Testing, Awaiting attribution, Ready to scale, Inconclusive, Stopped, Scaling (map from `discovery_tests.state`).
- The intro text no longer says "runs on your Mac worker". It reads: "Duet runs the schedule. You review tonight's plan from 8 to 10 PM."

- [ ] **Step 1: Write the failing e2e test** `e2e/autopilot-cycle.spec.ts`. Seed via `scripts/seed-cycle-demo.ts`: a published plan with 3 actions and review open.
  - "approve, disapprove and approve all update the chips"
  - "the 10 PM notice and countdown are visible"
  - "after cutoff the plan is locked and shows receipts" (seed variant `--after-cutoff`)
  - "phone layout keeps every action reachable" (375×812)
- [ ] **Step 2:** Run `npx playwright test e2e/autopilot-cycle.spec.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the page with the existing UI components and tokens (`src/ui/*`), following the frontend-design guidance for the card hierarchy. All mutations are server actions bound to the brand. Viewers see no buttons.
- [ ] **Step 4:** Run the same command, and also `npx playwright test` (the full e2e suite). Expected: PASS.
- [ ] **Step 5:** Commit "Autopilot page: tonight's plan and review".

### Task 16: Full Manila day simulation, docs and screenshots

**Files:**
- Create: `tests/40-cycle-day.test.ts`, `docs/daily-cycle.md`
- Modify: `docs/autopilot-24-7.md` (point to the new doc; mark the 24/7 loop as replaced), `README.md`
- Screenshots: `docs/screenshots/cycle-*.png` (desktop and phone: review open, after cutoff, setup)

**Interfaces:**
- Consumes everything above.

- [ ] **Step 1: Write the simulation** `tests/40-cycle-day.test.ts`. One `describe("a Manila day")` drives the sim clock 00:00 → 23:30 through the MCP `handleRpc` entry, as Duet would. It asserts after each slot, and ends with one Meta write per executed action. Separate `it`s cover:
  - no response (pending actions run);
  - Duet unavailable (no calls, so missed slots are shown and nothing runs);
  - the midnight boundary (cutoff at 23:50 and refresh at 00:10 land on the right account days; the reservation date is the account-local date);
  - duplicate scheduler retries (every tool called twice; writes unchanged);
  - a concurrent chat command during the cutoff (chat `set_budget` on the same ad set waits for the lock, then invalidates nothing already dispatched, and its own proposal sees the new budget);
  - the 6 PM refresh can't launch.
- [ ] **Step 2:** Run `npx vitest run tests/40-cycle-day.test.ts`. Fix the owning module for any failure; never weaken a test.
- [ ] **Step 3:** Run `npm run typecheck && npm test && npm run build && npx playwright test`. Expected: all pass. Record the counts.
- [ ] **Step 4:** Write `docs/daily-cycle.md`:
  - **Reconnect the connector:** URL `…/api/mcp`, tick "Run the daily cycle".
  - **The eight Duet routines.** For each: time in Manila, recurrence (daily), and the exact instruction text, e.g. "At 10:00 PM Asia/Manila every day, call the Ads Autopilot tool run_cutoff for brand OGIMI. Do not call any other tool. Report the result." The noon routine's text tells Duet to call `get_decision_evidence` for each account, choose only from `allowed_moves`, and call `submit_plan` once per account.
  - **The pre-live Duet check from spec §16:** a recurring `cycle_status` every hour for 3 hours, plus `run_cutoff` while the cycle is disabled. Leave blanks to record the results.
  - **How to enable:** authorization form, then Enable.
  - **Emergency stop.**
  - **Rollback:** `migrations/rollback/0013_down.sql`, plus redeploying the previous build.
  - A table of what's verified here (tests, counts) vs. what depends on RD's account: Duet routines, `ads_management`, `YOUTUBE_API_KEY`, `NOTION_TOKEN`, Claude CLI login on the Mac.
- [ ] **Step 5:** Take the screenshots: stop the preview first, then run `DEMO_PW=… node /private/tmp/claude-501/s/633995799770/scratchpad/shots/take.mjs` with the new routes added. Look at each one before committing.
- [ ] **Step 6:** Commit "Daily cycle: full-day simulation, Duet setup guide and screenshots". In this task, stage `docs/screenshots/cycle-*.png` explicitly.
