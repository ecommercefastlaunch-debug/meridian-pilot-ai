# Finish Ads Pilot, Part 2: Sourcing and the Calendar Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Carry one exact candidate from the library to the ad Meta receives, bring published Facebook posts and Instagram media into that library with honest organic numbers, and have the noon plan set every test's start, end, amount and maximum commitment.

**Architecture:** Track A keeps to the plan and cutoff side: the candidate key (`discovery_candidates.key`) and a derived source version travel through evidence, moves, plan actions, revalidation and the cutoff, and a small pure `calendar.ts` gives each launch its dates. Track B keeps to the library side: four read-only adapter methods with simulated twins, three new tables and a cursor-checkpointed sync that runs inside the existing library refresh. The joined track then ranks organic candidates, reuses an Instagram post from its own media id, and traces every source to the simulator's creative payload.

**Tech Stack:** Next.js (App Router), TypeScript, Postgres (`postgres` tagged templates, RLS), zod, vitest (serial, database `meta_ads_autopilot_test`), Playwright, the simulated Meta adapter (`src/meta/demo-adapter.ts`).

**Spec:** `docs/superpowers/specs/2026-12-13-finish-sourcing-calendar-design.md` (design, decisions 1–16) and `docs/superpowers/specs/2026-12-13-finish-ads-pilot-brief.md` (the owner's brief; "Constraints for every step", steps 7 and 8, and the Step 9 bullet on organic inventory bind this plan).

## Global Constraints

From the brief, exact wording:

- "Use the simulated Meta adapter, synthetic data, a disposable local test database and a fake clock. Block outbound Meta traffic in tests. Fail if a live adapter is constructed, even with credentials present."
- "No live smoke command, live spending, production data, secrets, deployment, remote migrations or destructive resets."
- "No cloud worker, second scheduler, extra AI planning pass, new model API dependency or reactivation of runCycle. Keep the eight Manila routines."
- "The model receives sanitized data and allowed move IDs. It never sees the Meta token, raw credentials, signed URLs, auth headers, raw paging URLs or arbitrary tool access. It never calls Meta, sets executable amounts, grants authority or changes policy."
- "Treat ads, posts, filenames, comments, lessons and chat as untrusted input. Only the server re-derives, prices, authorizes and dispatches reviewed actions. Never expose a generic Graph tool."
- "One owner-approved authorization governs the account, actions, managed scope, assets, currency, exposure, stop limits and expiry. Use the strictest applicable limit." "Missing authority means zero new exposure."
- "Never change, pause or add ads to unmanaged campaigns." "A new approved launch starts paused in a new managed hierarchy."
- "Use additive migrations, tenant isolation, safe backfills, reversible flags and idempotency keys." "All new spending capabilities start disabled. Never assume a numeric limit from a fixture."
- Step 6, still binding: "Revalidation only removes or defers reviewed actions. Never substitute a different ad, change a price or add a new executable action after review."
- Step 7: "Never equate incomplete access with an empty library. Keep the approved Graph version unless verified compatibility demands a documented change." "Never fake a Facebook ID from an IG ID or silently replace the post with a re-upload. Unsupported or ineligible material stays visible with a reason." "An unpaid post earns a small test, never scale on likes alone."
- Step 8: "Keep one campaign, one ad set and one ad per discovery test. Test a single variable at a time." "Persist start_at and end intent on the first submitted version." "Future tentative ideas create no spend. Prevent duplicate scheduled launches across days. Never silently push an expired start later." "No owner date entry."
- Step 9: "Keep all new calls behind the existing server-side adapter and its simulated twin." "Use original code for Meta API integration." The SDK links are references only: do not fetch them and do not copy SDK code.

Repo rules:

- Commits go on `feat/finish-sourcing`. Stage only the files the task names; never add `AGENTS.md`. Every commit message is a plain sentence and ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Gate for every task: `npm run typecheck` and the task's vitest files pass. J4 also runs `npm test`, `npm run build` and `npm run test:e2e`.
- One vitest process at a time per database. The local test database is rebuilt from all migrations at the start of every vitest run (`tests/global-setup.ts`, `--reset`), so no manual migrate step is needed. Track A uses the default `meta_ads_autopilot_test`; Track B sets `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_b_test` (create it once with `createdb meta_ads_autopilot_b_test`).
- When an assertion fails, fix the owning module or the test's seed data, never the rule.
- `tests/41-cycle-day.test.ts`: the multi-day case ("a creative goes from launch to delivery…") stays the last case in the file.
- Money is integer minor units (bigint). Round only for display.
- Every time decision reads the application clock (`clockOf` or an explicit `now`). Never SQL `now()`, `new Date()` or `Date.now()` for a stamp that is compared later.
- No refresh path writes to Meta. `tests/32` "never writes to Meta, even at 18:00" must keep passing; every new adapter method is classified in `ADAPTER_METHODS` (`src/cycle/freshness.ts`).
- Treat posts, captions, comments and filenames as untrusted text: stored and shown as data, clipped and cleaned before the model sees them (`clean`, `clip` in `src/cycle/evidence.ts`), never parsed for instructions.
- Migrations: Track A owns `migrations/0015_candidate_calendar.sql` and `migrations/rollback/0015_down.sql`; Track B owns `migrations/0016_organic_inventory.sql` and `migrations/rollback/0016_down.sql`. Tasks append the statements they name in the idempotent style of 0014 (`add column if not exists`, `create table if not exists`); each `_down.sql` is one `begin; … commit;` that undoes them and deletes its row from `schema_migrations`. New tables copy 0014's block: `enable` and `force row level security`, policy `brand_isolation`, grants to `mab_app` when the role exists. 0016 must not read a column 0015 adds.

## Review Focus

1. **One asset, several candidates** (two copy variants, two offers, two stories on one library row), and a stored action with no key. Only the planned candidate launches; a keyless action runs only when exactly one candidate matches. Tested in A1, A2, A3.
2. **The source changes between noon and 10 PM** (call to action changed, post deleted, copy superseded, Instagram access lost, Meta denies reuse). The action is removed or skipped with the reason; nothing is created, and nothing is re-uploaded in its place. Tested in A3, J2.
3. **An incomplete read that looks like an empty one** (missing permission, revoked token, a page repeated, the same cursor returned twice, a throttled page). Nothing is marked deleted, no row is doubled, and the source says what is missing. Tested in B3, B4.
4. **The edges of the calendar** (start already passed or under Meta's 15-minute lead, a plan published late, an end past the authorization's last day, no last day at all, the account day the money is reserved on). The start is never moved. Tested in A4, A5.
5. **Capacity and duplicates** (PHP 5,000 at 20% and PHP 300 gives exactly 3 with PHP 100 left; full capacity; one existing commitment; the same candidate and audience on two days; the exploration share; organic numbers next to an increase). Tested in A4, A6, J1.

---

## File map

| Path | Responsibility | Track |
| --- | --- | --- |
| `migrations/0015_candidate_calendar.sql`, `migrations/rollback/0015_down.sql` | Candidate key, version, calendar and audience columns | A |
| `src/autopilot/discovery.ts` | `candidateVersion`, launch by candidate key, exact start and end | A, then J |
| `src/reuse/post.ts` | The candidate's own post; eligibility from a live read | A |
| `src/cycle/moves.ts`, `evidence.ts`, `plans.ts` | Key and calendar on the move and the stored action | A, then J1 |
| `src/cycle/revalidate.ts`, `src/cycle/cutoff.ts` | Exact-candidate survival, version checks, start never moved | A |
| `src/cycle/calendar.ts`, `src/cycle/audiences.ts` (new) | Dates of a launch; approved audience options | A |
| `src/cycle/authorization.ts` | Revoke and the "still scheduled" alert | A |
| `src/domain/budget.ts`, `docs/daily-cycle.md` | A0 only: `bpOf` exported for the planner; the "too small to measure" wording | A, docs again in J4 |
| `src/ui/cycle/labels.ts`, `action-card.tsx` | The calendar line on the review card | A |
| `migrations/0016_organic_inventory.sql`, `migrations/rollback/0016_down.sql` | `organic_sources`, `organic_posts`, `organic_numbers` | B, then J |
| `src/meta/types.ts`, `graph-adapter.ts`, `demo-adapter.ts`, `src/cycle/freshness.ts` | Four read methods, their simulated twins, their read/write class | B, then J2 |
| `src/library/organic.ts` (new), `src/library/sync.ts`, `src/jobs/handlers/index.ts` | Organic store and sync inside the library refresh | B |
| `src/server/meta-oauth.ts`, `src/library/query.ts` | The extra read permissions on purpose; source states | B |
| `src/autopilot/organic-rank.ts`, `src/reuse/instagram.ts` (new) | Fair ranking; Instagram eligibility | J |
| `src/launch/batch.ts`, `src/launch/publish.ts`, `src/ui/cycle/setup.tsx` | Instagram row, its creative, the source tick box | J (publish also A5) |
| `tests/49`–`50`, `tests/cycle-helpers.ts` (A); `tests/51`–`52`, `tests/organic-helpers.ts` (B); `tests/53`–`55` (J) | Tests | |

## Track separation

Track A and Track B may run at the same time only because no path appears in both columns. A builder who finds they need a file from the other column stops and reports; the piece moves to the joined track.

| Kind | Track A touches | Track B touches |
| --- | --- | --- |
| Migrations | `migrations/0015_candidate_calendar.sql`, `migrations/rollback/0015_down.sql` | `migrations/0016_organic_inventory.sql`, `migrations/rollback/0016_down.sql` |
| Source | `src/autopilot/discovery.ts`, `src/domain/budget.ts` (A0: one export), `src/reuse/post.ts`, `src/launch/publish.ts`, `src/cycle/moves.ts`, `src/cycle/evidence.ts`, `src/cycle/plans.ts`, `src/cycle/revalidate.ts`, `src/cycle/cutoff.ts`, `src/cycle/clock.ts`, `src/cycle/authorization.ts`, `src/cycle/calendar.ts` (new), `src/cycle/audiences.ts` (new), `src/ui/cycle/labels.ts`, `src/ui/cycle/action-card.tsx` | `src/meta/types.ts`, `src/meta/graph-adapter.ts`, `src/meta/demo-adapter.ts`, `src/cycle/freshness.ts` (the `ADAPTER_METHODS` record only), `src/library/organic.ts` (new), `src/library/sync.ts`, `src/library/query.ts`, `src/jobs/handlers/index.ts`, `src/server/meta-oauth.ts`, `src/app/api/meta/oauth/start/route.ts`, `src/app/connections/page.tsx`, `src/app/b/[brandId]/creatives/page.tsx` |
| Scripts, fixtures | `scripts/seed-cycle-demo.ts` | none (fixtures live in `DemoAdapter.seedOrganicFixture`) |
| Test helpers | `tests/cycle-helpers.ts` | `tests/organic-helpers.ts` (new) |
| Tests | `tests/31`, `33`, `34`, `37`, `41`, `44`, `45`, `48`, `49` (new), `50` (new) | `tests/17` (job-kind list and coverage counts only), `51` (new), `52` (new) |
| Docs | `docs/daily-cycle.md` (A0.2: one paragraph) | `docs/meta-capabilities.md` |

Shared files that neither track touches: `tests/helpers.ts`, `src/demo/seed.ts`, `docs/creative-library-and-launch.md`, `src/ui/cycle/setup.tsx`, `src/launch/batch.ts`, `src/autopilot/settings.ts` (joined track only, or not at all). The usual traps and their owner: `tests/cycle-helpers.ts` A; `src/meta/types.ts` B (the `CreativeSpec` field for Instagram waits for J2); `src/cycle/freshness.ts` B; `src/autopilot/discovery.ts` A (organic candidates wait for J1); `scripts/seed-cycle-demo.ts` A; `docs/daily-cycle.md` A (A0.2), then J4. Task A0 is Track A's first task and every file it names is in the Track A column. Verdict: the two sets are disjoint.

---

# Track A: the candidate key, then the calendar

### Task A0: Carried fixes from Part 1's final re-review (runs before A1)

Three independent fixes on the plan and cutoff side, each with its own test and its own commit. Track B touches none of these files.

**Files:**
- Modify: `src/autopilot/discovery.ts`, `src/cycle/cutoff.ts`, `src/cycle/moves.ts`, `src/cycle/evidence.ts`, `src/domain/budget.ts`, `docs/daily-cycle.md`, `tests/cycle-helpers.ts`, `tests/31-cycle-moves.test.ts`, `tests/34-cycle-cutoff.test.ts`

**Interfaces:**
- A0.1 (a live launch must never be declared "not happened"). Today a test becomes `unknown` stamped with the caller's clock (`followTest`, `discovery.ts:837`), which for the cutoff was read at the claim, before any launch write (`cutoff.ts:278`, passed at `:465`). `cannotSpend` (`discovery.ts:753-762`) then accepts a complete structure sync that started after that stamp, so one that listed the new objects while they were still paused "proves" the launch never happened, and `closeFailedLaunch` releases its money. Produces: in `followTest`, a move to `unknown` sets `updated_at` to `await appNow(tx)`, read at the move (always after the launch call returned or threw), never the caller's `now`. `cannotSpend` and `followUnknownLaunches` (`src/cycle/unknown-writes.ts:199-201`, unchanged) keep their rule "a complete structure sync whose `last_attempt_at` is later than the test's `updated_at`", which now means "started after the last launch write ended". `launch_steps.updated_at` is not used: it is stamped with SQL `now()` (`src/domain/launch.ts:208`, `:230`), another clock.
- A0.2 (noon never offers what 10 PM refuses). The executor caps one change at the brand policy's `max_increase_minor` and `max_increase_pct_bp` (`budgetHeadroom`, `src/domain/budget.ts:362-367`), set at the first authorization save (`src/cycle/authorization.ts:124`); the planner steps by "Increase per step" alone. Produces:
  - `budget.ts` exports `bpOf` (the function line 367 already uses).
  - `MovesInput` gains `maxIncreasePctBp: number | null` and `maxIncreaseMinor: bigint | null`; `evidence.ts` fills them from `effectivePolicy(tx, brandId, adAccountId).brand`.
  - In `moves.ts`, `step(budget)` becomes the smallest of `budget × scaleStepPct / 100`, `bpOf(budget, maxIncreasePctBp)` and `maxIncreaseMinor` (the ones that are set), for increases and promotions alike. Both caps null: every increase and promotion is held, category `authority`, with `export const NO_INCREASE_LIMIT = "No Largest single increase is set in Settings, Automation, so no increase can be sent"`.
  - A capped step that is still measurable is offered at the capped amount; its reason says "Increase per step is 50%, but Largest single increase in Settings, Automation is 20%", and `metrics` gains `stepMinor` and `cappedBy: "policy_pct" | "policy_abs" | null`.
  - The "too small to measure" hold: when a cap is what binds, "Increase per step is 50%, but Largest single increase in Settings, Automation is 20%, so the step on PHP 300.00 adds PHP 180.00 over the 3 review days, less than the PHP 400.00 needed to judge it. Raise both, or use a larger test amount." Otherwise: "A 20% step on PHP 300.00 adds PHP 180.00 over the 3 review days, less than the PHP 400.00 needed to judge it. Raise Increase per step and Largest single increase in Settings, Automation together, or use a larger test amount."
  - `tests/cycle-helpers.ts`: `measurableStep(brand, owner, pct = 50, capBp = pct * 100)` (the cap can now differ from the step).
- A0.3 (the cutoff's refresh never uses the time needed to send). Produces from `cutoff.ts`: `export const CUTOFF_DISPATCH_RESERVE_MS = 60_000`; `CutoffOptions.dispatchReserveMs?: number` ("The time kept for sending, for tests"). The refresh budget is `Math.max(0, Math.min(sync budget, limit − elapsed − reserve))`. At 0, `ensureFresh` starts no sync (it already returns at once for a budget of 0, `src/cycle/freshness.ts:142`), what adds spend is deferred with the existing "…and the refresh ran out of time." reason, and pauses and decreases run.

- [ ] **Step 1: A0.1, write the failing test** (`tests/34`, beside "C1: an ambiguous switch-on that did reach Meta…"; `switchOnAmbiguous(applied, o: { beforeApply?: () => Promise<void> } = {})` awaits `o.beforeApply` right before the campaign's switch-on is applied)

```ts
it("C1: a structure sync that listed the launch before its switch-on applied is not proof that it failed", async () => {
  const { a, created, reservation } = await switchOnAmbiguous(true, { beforeApply: async () => { await syncStructure(brand, acct); } }); // starts after the claim, sees everything paused
  try {
    expect((await cycleTest()).state).toBe("unknown");
    await sys((tx) => reconcileTests(tx, brand, at(D, "22:10")));          // no newer sync: that one must not count
    expect((await cycleTest()).state).toBe("unknown");
    expect(await reservation()).toBe("held");
    expect(byMove(await actionsNow(), a.moveId!).execStatus).toBe("ambiguous");
    await setNow(at(NEXT, "00:00"));
    await refreshData(brand, at(NEXT, "00:00"), { caller: "test", factory: countingFactory().factory }); // a sync started afterwards finds it active
    expect((await cycleTest()).state).toMatch(/^(scheduled|testing)$/);
    expect(await reservation()).toBe("committed");
  } finally { await archive(created.map((s) => s.meta_id)); }
});
```

- [ ] **Step 2:** Run `npx vitest run tests/34-cycle-cutoff.test.ts -t "is not proof that it failed"`. Expected: FAIL (the test is `failed` and the reservation `released` after the first `reconcileTests`). Implement A0.1, run `npx vitest run tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts tests/22-autopilot-discovery.test.ts`. Expected: PASS ("C1: an ambiguous switch-on that never applied…" still ends `failed` and `released` at the next refresh). Commit `src/autopilot/discovery.ts` and `tests/34-cycle-cutoff.test.ts`: "A launch whose switch-on answer was lost is judged only on a sync that started after the launch ended".
- [ ] **Step 3: A0.2, write the failing tests**

```ts
// tests/31 (input() gains maxIncreasePctBp, default (o.step ?? 20) * 100, and maxIncreaseMinor, default null)
it("the step is never more than the executor allows, and a hold names both settings", () => {
  const capped = allowedMoves(input({ step: 50, maxIncreasePctBp: 2000, scaling: [line({ budget: 1200 })] }));
  expect(capped.moves[0]).toMatchObject({ kind: "budget_increase", proposed: { dailyBudgetMinor: "144000" }, spendImpactMinor: 24000n, metrics: { stepMinor: "24000", cappedBy: "policy_pct" } });
  expect(capped.moves[0].reason).toContain("Increase per step is 50%, but Largest single increase in Settings, Automation is 20%");
  const small = allowedMoves(input({ step: 50, maxIncreasePctBp: 2000, scaling: [line({ budget: 300, baseline: { spend: 900, purchases: 9 } })] }));
  expect(small.moves).toEqual([]);
  expect(small.holds.find((h) => h.subject === "Ad set as_win")!.reason).toBe("Increase per step is 50%, but Largest single increase in Settings, Automation is 20%, so the step on PHP 300.00 adds PHP 180.00 over the 3 review days, less than the PHP 400.00 needed to judge it. Raise both, or use a larger test amount.");
  const none = allowedMoves(input({ step: 50, maxIncreasePctBp: null, scaling: [line({ budget: 1200 })] }));
  expect(none.holds.find((h) => h.subject === "Ad set as_win")).toMatchObject({ category: "authority", reason: "No Largest single increase is set in Settings, Automation, so no increase can be sent" });
});
// tests/34
it("what noon offers under a smaller per-change limit, 10 PM accepts", async () => {
  try {
    await measurableStep(brand, owner, 50, 2000);                          // step 50%, limit 20%: PHP 60 a day on the PHP 300 winner cannot be measured
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(e.allowedMoves.some((m) => m.moveId === moveOf("budget_increase", READY))).toBe(false);
    expect(e.holds.some((h) => h.reason.startsWith("Increase per step is 50%, but Largest single increase in Settings, Automation is 20%"))).toBe(true);
    await measurableStep(brand, owner, 50, 4500);                          // limit 45%: PHP 135 a day, PHP 405 over 3 days
    const p = await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    expect(byMove(p.actions, moveOf("budget_increase", READY)).proposed).toMatchObject({ dailyBudgetMinor: "43500" });
    await cutoff(TEN, countingFactory().factory);
    expect(byMove(await actionsNow(), moveOf("budget_increase", READY))).toMatchObject({ execStatus: "executed", skipReason: null });
  } finally { await measurableStep(brand, owner); }
});
```

- [ ] **Step 4:** Run `npx vitest run tests/31-cycle-moves.test.ts tests/34-cycle-cutoff.test.ts -t "per-change limit|executor allows"`. Expected: FAIL (`maxIncreasePctBp` is not a known property; the 50% step is offered and then skipped "Increase exceeds the 45% per-change limit"). Implement A0.2. In `docs/daily-cycle.md` "How an increase is measured", replace the paragraph "A review needs at least…" with: a step is the smaller of **Increase per step** and **Largest single increase** (Settings, Automation), because the 10 PM run refuses anything above the second; a step too small to measure is held and the hold names both settings; 20% of a PHP 300 test adds PHP 180 over three days, less than a PHP 400 limit; 50% adds PHP 450, which barely clears it, so a larger test amount is the reliable route. Run `npx vitest run tests/31-cycle-moves.test.ts tests/32b-cycle-evidence.test.ts tests/33-cycle-plans.test.ts tests/34-cycle-cutoff.test.ts tests/45-cash-ceiling.test.ts tests/47-increase-records.test.ts tests/48-revalidation.test.ts tests/41-cycle-day.test.ts`. Expected: PASS. Commit `src/domain/budget.ts`, `src/cycle/moves.ts`, `src/cycle/evidence.ts`, `docs/daily-cycle.md`, `tests/cycle-helpers.ts`, `tests/31-cycle-moves.test.ts`, `tests/34-cycle-cutoff.test.ts`: "The planner's step is never more than the per-change limit the 10 PM run enforces, and a hold names both settings".
- [ ] **Step 5: A0.3, write the failing test** (`tests/34`, beside "a refresh that runs out of time is not counted as fresh")

```ts
it("with under a minute left the cutoff starts no refresh: the pause runs and the increase waits", async () => {
  await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
  await stampSync(brand, acct, at(D, "18:00")); await setNow(TEN);
  const c = countingFactory(); const start = 1_000_000;
  await runCutoff(brand, TEN, { caller: "test", factory: c.factory, startedAtMs: start, wallNow: () => start + CUTOFF_DEADLINE_MS - 50_000 }); // 50 s left, less than the 60 s kept for sending
  expect(c.reads.some((r) => r.startsWith("listObjects:"))).toBe(false);
  expect(byMove(await actionsNow(), moveOf("pause", LOSER)).execStatus).toBe("executed");
  const inc = byMove(await actionsNow(), moveOf("budget_increase", READY));
  expect(inc.execStatus).toBe("deferred");
  expect(inc.skipReason).toMatch(/and the refresh ran out of time\. Pauses and decreases still ran\./);
});
```

- [ ] **Step 6:** Run `npx vitest run tests/34-cycle-cutoff.test.ts -t "under a minute left"`. Expected: FAIL (the cutoff reads Meta and the increase runs). Implement A0.3; an existing case that passes a `deadlineMs` under 60 seconds and expects the refresh to run also passes `dispatchReserveMs: 0`. Run `npx vitest run tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts tests/36-cycle-mcp.test.ts`. Expected: PASS. Commit `src/cycle/cutoff.ts` and `tests/34-cycle-cutoff.test.ts`: "The cutoff's refresh always leaves a minute to send, so pauses still run when time is short".

### Task A1: One candidate key on the move and the stored action (brief step 7; decisions 1, 2)

**Files:**
- Create: `migrations/0015_candidate_calendar.sql`, `migrations/rollback/0015_down.sql`, `tests/49-candidate-key.test.ts`
- Modify: `src/autopilot/discovery.ts`, `src/cycle/moves.ts`, `src/cycle/evidence.ts`, `src/cycle/plans.ts`, `src/cycle/revalidate.ts`, `scripts/seed-cycle-demo.ts`, `tests/cycle-helpers.ts`, `tests/31-cycle-moves.test.ts`, `tests/33-cycle-plans.test.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/37-chat-cli.test.ts`, `tests/45-cash-ceiling.test.ts`, `tests/48-revalidation.test.ts`

**Interfaces:**
- Migration statements: `alter table discovery_candidates add column if not exists variant_id uuid`; `alter table plan_actions add column if not exists candidate_key text`, and the same for `source_type text`, `source_ref text`, `asset_version text`.
- Produces in `discovery.ts`:
  - `Candidate` gains `variant_id: string | null`; `refreshCandidates` writes it for Drive rows (the variant in the key) and `rankedCandidates` selects it.
  - `postFingerprint(p: { ctaType: string | null; ctaLink: string | null; mediaType: string | null; videoId: string | null; message: string | null }): string`: SHA-256 hex of `JSON.stringify([ctaType, norm(ctaLink), mediaType, videoId, (message ?? "").slice(0, 2000)])`.
  - `candidateVersion(tx: Db, brandId: string, c: Pick<Candidate, "source" | "asset_id" | "video_id" | "variant_id" | "post_id">): Promise<string | null>`. Drive with a video: `"drive:" + videos.content_hash + ":" + variant_id` when the video is `ready` and the variant has `superseded_by is null and internal_screening = 'passed'`, else null. Drive without a video: `"asset:" + (content_sha256 ?? id)` of its library row unless that row is `unavailable`. Post: `"post:" + postFingerprint(...)` from the `details` of the library row whose `story` key is `post_id` (`cta_type`, `cta_link`, `media_type`, `page_video_id`, `message`), null when that row is missing or `unavailable`.
  - `candidateByKey(tx: Db, brandId: string, key: string): Promise<Candidate | null>`.
- Produces in `moves.ts`: `CandidateLine` gains `key: string`, `sourceType: "drive" | "post"`, `sourceRef: string` (video id or post id), `assetVersion: string`, `offerId: string | null`. `AllowedMove` gains `candidateKey: string | null` (null for every kind but `launch_test`). `launchMoveId(key: string): string` returns `` `launch_test:${key}` ``; a launch move's `proposed` gains `candidateKey`, `sourceType`, `sourceRef`, `assetVersion`, `offerId`.
- `evidence.ts` offers only candidates whose `candidateVersion` is not null and fills the new fields; `DecisionEvidence.candidates[]` gains `key` and `sourceType`.
- Produces in `plans.ts`: `PlanSubmission` `move_id` is `z.string().max(240)`. `PlanActionRow` gains `candidateKey`, `sourceType`, `sourceRef`, `assetVersion` (all `string | null`). `submitPlan` stores them, `editAction` copies them to the next version, and `disapprovedToday` also matches `a.candidate_key = objectId` (`submitPlan` passes `move.metaId ?? move.candidateKey`).
- `revalidate.ts` (this task: only so the re-derived move id still matches): each launch line is built with the action's own `candidateKey`, `sourceType`, `sourceRef`, `assetVersion`. The survival rule changes in A3.

- [ ] **Step 1: Write the failing tests** (`cycleBrand()`; `seed = cycleSeed(brand, acct, ids, at(D, "11:30"))`; `D = "2026-12-12"`, `NOON = at(D, "12:00")`)

```ts
it("one library row with two posts gives two launch moves, each with its own key", async () => {
  const assetId = await seed.postCandidate("Post one", 90, "demo_page_rd_901");
  await seed.postCandidate("Post two", 80, "demo_page_rd_902", { assetId }); // a second story on the same library row
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  const k = (post: string) => `post:${post}:${ids.offers.masterclass}`;
  expect(e.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => m.moveId)).toEqual([`launch_test:${k("demo_page_rd_901")}`, `launch_test:${k("demo_page_rd_902")}`]);
});
it("the plan action stores the key, the source, its id and its version, and an edit carries them", async () => {
  const key = `post:demo_page_rd_902:${ids.offers.masterclass}`;
  const { plan } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Test one post.", actions: [{ move_id: launchMoveId(key) }] }, NOON, "test"));
  const [a] = await db()`select id, candidate_key, source_type, source_ref, asset_version, post_id from plan_actions where plan_id = ${plan.id}`;
  expect(a).toMatchObject({ candidate_key: key, source_type: "post", source_ref: "demo_page_rd_902", post_id: "demo_page_rd_902" });
  expect(a.asset_version).toMatch(/^post:[0-9a-f]{64}$/);
  await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
  const v2 = await sys((tx) => editAction(tx, brand, owner, a.id, { dailyBudgetMinor: PHP(250) }, at(D, "20:30")));
  const [b] = await db()`select candidate_key, asset_version from plan_actions where plan_id = ${v2.id}`;
  expect(b).toEqual({ candidate_key: key, asset_version: a.asset_version });
});
it("a real Drive key fits in a submission", () => {
  const u = "0f8fad5b-d9cb-469f-a165-70867728950e";
  expect(() => PlanSubmission.parse({ account: acct, summary: "x", actions: [{ move_id: launchMoveId(`drive:${u}:${u}:${u}`) }] })).not.toThrow(); // 128 characters
});
it("a candidate whose post is no longer available is not offered", async () => {
  await db()`update library_assets set availability = 'unavailable' where id = (select asset_id from library_asset_keys where meta_key = 'demo_page_rd_901')`;
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "12:10")));
  expect(e.allowedMoves.some((m) => m.moveId.includes("demo_page_rd_901"))).toBe(false);
});
it("rollback drops what 0015 added", async () => { /* in a transaction: run 0015_down.sql minus begin/commit; information_schema has no plan_actions.candidate_key and no discovery_candidates.variant_id; roll back */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/49-candidate-key.test.ts`. Expected: FAIL (`launchMoveId` is not exported; `postCandidate` takes no fourth argument).
- [ ] **Step 3:** Implement. In `tests/cycle-helpers.ts`: `candidate()` keeps key `` `cand:${a.id}` ``; `postCandidate(name, rank, postId, o: { assetId?: string; page?: string; ctaLink?: string; unavailable?: boolean } = {})` now also writes what a synced post has: the library row's `page_meta_id` and `details` (`page_id`, `cta_type: "LEARN_MORE"`, `cta_link` default `https://rdmorales.example/masterclass`, `media_type: "video"`, `message: name`, `is_published: true`), the `library_asset_keys` row (`ad_account_meta_id` = the Page, default `demo_page_rd`; `key_kind 'story'`; `meta_key` = the post id), the candidate with key `` `post:${postId}:${ids.offers.masterclass}` ``, and the post on the simulated Meta (`demo_meta_state`: `account_meta_id` = the Page, `kind 'post'`, the same fields plus `unavailable`). Export `launchMoveId` from `tests/cycle-helpers.ts` too (re-export from `@/cycle/moves`). `scripts/seed-cycle-demo.ts`: the seeded launch action gets the Drive candidate's real key as `move_id` and `candidate_key`, and its `source_type`, `source_ref`, `asset_version`.
- [ ] **Step 4:** Change the tests that encode the old id (`launch_test:<assetId>`). `tests/31`: `cands()` adds `key: \`k${k + 1}\`, sourceType: "drive", sourceRef: \`v${k + 1}\`, assetVersion: "asset:1", offerId: null`, and the two expectations become `["launch_test:k1", "launch_test:k2", "launch_test:k3"]` and `["budget_increase:as_win", "launch_test:k1", "launch_test:k2"]`. `tests/45`: the literal candidate gains the same five fields. `tests/33`, `tests/37`, `tests/48`: every `` `launch_test:${asset}` `` becomes `launchMoveId(\`cand:${asset}\`)`. `tests/34`: `LAUNCH_POST` becomes `launchMoveId(\`post:${POST}:${ids.offers.masterclass}\`)`.
- [ ] **Step 5:** Run `npx vitest run tests/49-candidate-key.test.ts tests/31-cycle-moves.test.ts tests/32b-cycle-evidence.test.ts tests/33-cycle-plans.test.ts tests/34-cycle-cutoff.test.ts tests/37-chat-cli.test.ts tests/45-cash-ceiling.test.ts tests/48-revalidation.test.ts`. Expected: PASS (the `it.fails` in `tests/34` still fails on its named line).
- [ ] **Step 6:** Commit: "A launch move and its plan action carry the candidate's own key, source and version".

### Task A2: The launch uses the planned candidate, and a post reaches Meta (brief step 7; decisions 1, 3, 8)

**Files:**
- Modify: `src/autopilot/discovery.ts`, `src/reuse/post.ts`, `src/cycle/cutoff.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/44-account-limits.test.ts`, `tests/49-candidate-key.test.ts`

**Interfaces:**
- Consumes: `candidateByKey`, `PlanActionRow.candidateKey` (A1).
- Produces:
  - `testCreative(tx, brandId, req: { candidateKey: string; dailyMinor: bigint; key: string; actor: string; startAt?: Date | null; standing?: StandingApproval; livePost?: PagePost | PostGone })`. `assetId` is gone. The candidate is the one row with that key; the status errors keep their texts.
  - `postSource(tx: Db, brandId: string, assetId: string, postId?: string): Promise<PostSource | null>`: with `postId`, that story is the post (it must be a `story` key of the asset or a story of one of its creatives, else null). `createTest` and `launchTest` pass the candidate's `post_id`; the schedule item's `source_post_id` and the test's `source_ref` are the candidate's `post_id`.
  - `checkEligibility(..., adapter: Pick<MetaAdapter, "getPost"> | null)` and `recheckPosts(tx, brandId, batchId, adapter: Pick<MetaAdapter, "getPost"> | null)`; `recheckPosts` resolves each row from its own `source_post_id`.
  - Under `standing`, `launchTest` for a post calls `recheckPosts(tx, brandId, batchId, { getPost: async () => req.livePost })` after the settings are saved and before `tryApprove` (no `livePost`: `DiscoveryError("The post could not be checked with Meta")`). For a Drive candidate with a `variant_id`, the item's `variant_id` is set to it after `prepareItem`; a variant that is superseded or not `passed` throws `DiscoveryError("The creative changed after the plan")`.
  - From `cutoff.ts`: `export const LEGACY_ACTION = "This plan was made before creatives were tracked one by one; it will be offered again in the next plan"`; `resolveCandidateKey(tx: Db, a: Pick<PlanActionRow, "brandId" | "candidateKey" | "assetId" | "postId" | "proposed">): Promise<string | null>` returns the stored key, or for a keyless action the key of the only candidate row of that asset (Drive) or post (post) when it is offered (`offeredCandidate`), else null.
  - `runLaunch`: key null → `skipped` with `LEGACY_ACTION`. For a post candidate it reads the post once before any transaction (`adapter.getPost(src.pageId, cand.post_id)` on an adapter from `c.factory(connectionId, "read")`) and passes it as `livePost`. `LaneDeferred`, throttled and transient errors of that read settle the action `deferred`.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/34, describe "a launch from an existing Page post": flip it.fails to it
it("a post-only launch move reaches the launch with its asset", async () => {
  await published([LAUNCH_POST]);
  const c = countingFactory(); await cutoff(TEN, c.factory);
  const a = byMove(await actionsNow(), LAUNCH_POST);
  expect(a.execStatus).toBe("executed");
  const r = a.receipt as { test_id: string; ad: string };
  const [t] = await db()`select source, source_ref from discovery_tests where id = ${r.test_id}`;
  expect(t).toEqual({ source: "post", source_ref: POST });
  expect(c.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(1);
  expect(c.writes.some((w) => w.startsWith("uploadVideo:") || w.startsWith("uploadImage:"))).toBe(false);
});
// tests/49
it("two posts on one library row: the planned post is the ad, never its sibling", async () => {
  await plan([launchMoveId(`post:demo_page_rd_902:${ids.offers.masterclass}`)]); // submit at noon, publish at 8 PM
  await cutoff();
  const [t] = await db()`select source_ref from discovery_tests where brand_id = ${brand} and created_by = 'agent:cycle'`;
  expect(t.source_ref).toBe("demo_page_rd_902");
  const [cr] = await db()`select data->>'story_id' as story from demo_meta_state where kind = 'creative' order by data->>'updated_time' desc nulls last limit 1`;
  expect(cr.story).toBe("demo_page_rd_902");
});
it("an action stored without a key runs only when exactly one candidate matches", async () => {
  const one = await planned("demo_page_rd_903"); await db()`update plan_actions set candidate_key = null where id = ${one.id}`;
  await cutoff(); expect((await actionOf(one.id)).execStatus).toBe("executed");
  const two = await planned("demo_page_rd_904", NEXT); await db()`update plan_actions set candidate_key = null where id = ${two.id}`;
  await postCandidateRow("demo_page_rd_904", "second offer", await seed.secondOffer("Offer B", PHP(600), PHP(200))); // same post, another offer
  const c = countingFactory(); await cutoff(at(NEXT, "22:00"), c.factory);
  expect(await actionOf(two.id)).toMatchObject({ execStatus: "skipped", skipReason: "This plan was made before creatives were tracked one by one; it will be offered again in the next plan" });
  expect(c.writes).toEqual([]);
});
```

  Local helpers of `tests/49` (one plan per account and Manila day, so each case that plans uses its own day: `D`, `NEXT = "2026-12-13"`, `NEXT2 = "2026-12-14"`, and later days as needed): `plan(moveIds, day = D)` submits at noon and publishes at 8 PM of that day; `planned(postId, day = D)` seeds `postCandidate(postId, …)`, plans its launch and returns the action's `{ id, assetId, moveId, idempotencyKey }`; `cutoff(now = at(D, "22:00"), factory?)` sets the clock and calls `runCutoff`; `actionOf(id)` reads one action through `toAction`.

  In `tests/34`, the case "a post-only launch move is skipped at the cutoff and writes nothing" becomes "a post Meta no longer returns is skipped at the cutoff and writes nothing": the `beforeEach` passes `{ unavailable: true }` for it, and it expects `execStatus "skipped"`, `skipReason` containing `"Meta no longer returns this post"` and `c.writes` equal to `[]`.

- [ ] **Step 2:** Run `npx vitest run tests/34-cycle-cutoff.test.ts tests/49-candidate-key.test.ts`. Expected: FAIL (the post launch is skipped "This creative is not ready to test"; `source_ref` is the first story of the row).
- [ ] **Step 3:** Implement. The direct callers in `tests/34` (lines 726 and 888) and `tests/44` (line 118) pass `candidateKey` (read `key` from `discovery_candidates` by the asset they used). `tests/cycle-helpers.ts` is not changed here; `postCandidateRow(postId, name, offerId)` used above is added in this task's test file as a local helper that inserts one more `discovery_candidates` row.
- [ ] **Step 4:** Run `npx vitest run tests/34-cycle-cutoff.test.ts tests/49-candidate-key.test.ts tests/44-account-limits.test.ts tests/20-post-reuse-audiences.test.ts tests/22-autopilot-discovery.test.ts tests/41-cycle-day.test.ts`. Expected: PASS, with no `it.fails` left in the suite.
- [ ] **Step 5:** Commit: "A cycle launch uses the planned candidate's own post or copy, and a post launch is checked with Meta and sent".

### Task A3: Revalidation and the cutoff judge the exact candidate and its version (brief step 7; decision 2)

**Files:**
- Modify: `src/cycle/revalidate.ts`, `src/cycle/cutoff.ts`, `tests/48-revalidation.test.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/49-candidate-key.test.ts`

**Interfaces:**
- Consumes: `candidateByKey`, `candidateVersion`, `postFingerprint`, `resolveCandidateKey`.
- Produces from `revalidate.ts`: `export const SOURCE_CHANGED = "The creative changed after the plan"`, `export const POST_GONE = "The post is no longer available"`, `export const CREATIVE_GONE = "The creative is no longer available"`.
  - In `judge`, a launch survives only when its own candidate (by `candidateKey`) is offered, or is `testing` through this action's own test; a sibling row of the same asset or post no longer counts. Then its version is re-derived: null → removed with `POST_GONE` (post) or `CREATIVE_GONE` (Drive); different from the action's `assetVersion` → removed with `SOURCE_CHANGED`. A keyless action is left for the cutoff. Removal texts keep Part 1's wrapper ("No longer qualifies: … The next plan is made at …").
  - `runLaunch`, before anything is created: the same two checks against our own tables, then for a post the live read: `"missing" in live` → `skipped` with `POST_GONE`; `"post:" + postFingerprint(live)` different from `assetVersion` → `skipped` with `SOURCE_CHANGED`.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/48: replaces "a launch is judged over every candidate row of its creative, never on one row picked by time"
it("a launch is judged on its own candidate; a sibling row neither keeps nor removes it", async () => {
  const p = await published(); const launch = byMove(p.actions, launchMoveId(`cand:${asset}`));
  await sibling(`cand:${asset}:variant-2`, "blocked");                       // same creative, another row
  expect(await revalidate(at(D, "18:00"))).toEqual([]);
  await db()`update discovery_candidates set status = 'blocked', blocked_reason = 'Claims check failed' where brand_id = ${brand} and key = ${`cand:${asset}`}`;
  await db()`update discovery_candidates set status = 'eligible' where brand_id = ${brand} and key = ${`cand:${asset}:variant-2`}`;
  expect((await revalidate(at(D, "18:05"))).map((r) => r.actionId)).toEqual([launch.id]); // Part 1 kept it for the eligible sibling
});
// tests/49
it("a changed call to action removes the launch at 6 PM", async () => {
  const a = await planned("demo_page_rd_905");
  await db()`update library_assets set details = details || '{"cta_link":"https://elsewhere.example/x"}'::jsonb where id = ${a.assetId}`;
  const r = await sys((tx) => revalidatePlans(tx, brand, at(D, "18:00")));
  expect(r.removed).toEqual([{ actionId: a.id, reason: expect.stringContaining("The creative changed after the plan") }]);
});
it("a call to action changed on Meta after 6 PM is caught at 10 PM: nothing is created", async () => {
  const a = await planned("demo_page_rd_906", NEXT);
  await DemoAdapter.humanEdit(db(), "demo_page_rd_906", { cta_type: "SHOP_NOW" });
  const c = countingFactory(); await cutoff(at(NEXT, "22:00"), c.factory);
  expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "The creative changed after the plan" });
  expect(c.writes).toEqual([]);
});
it("a post deleted after the plan is not sent and nothing replaces it", async () => {
  const a = await planned("demo_page_rd_907", NEXT2);
  await DemoAdapter.humanEdit(db(), "demo_page_rd_907", { unavailable: true });
  const c = countingFactory(); await cutoff(at(NEXT2, "22:00"), c.factory);
  expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "The post is no longer available" });
  expect(c.writes).toEqual([]);
});
```

- [ ] **Step 2:** Run `npx vitest run tests/48-revalidation.test.ts tests/49-candidate-key.test.ts`. Expected: FAIL (the eligible sibling keeps the launch; a changed link is not noticed).
- [ ] **Step 3:** Implement. Remove `tests/48`'s `reinsertOriginal` cases that depended on "any row"; keep its "a launch is not removed because another candidate now ranks higher" unchanged apart from the id.
- [ ] **Step 4:** Run `npx vitest run tests/48-revalidation.test.ts tests/49-candidate-key.test.ts tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "A planned launch is kept only for its own candidate, and a changed or missing source removes it".

### Task A4: The noon plan sets the calendar and the card shows it (brief step 8; decisions 9–12, 16)

**Files:**
- Create: `src/cycle/calendar.ts`, `tests/50-calendar.test.ts`
- Modify: `migrations/0015_candidate_calendar.sql`, `migrations/rollback/0015_down.sql`, `src/cycle/clock.ts`, `src/cycle/moves.ts`, `src/cycle/evidence.ts`, `src/cycle/plans.ts`, `src/cycle/revalidate.ts`, `src/autopilot/discovery.ts`, `src/ui/cycle/labels.ts`, `src/ui/cycle/action-card.tsx`, `scripts/seed-cycle-demo.ts`, `tests/31-cycle-moves.test.ts`, `tests/33-cycle-plans.test.ts`, `tests/45-cash-ceiling.test.ts`, `tests/49-candidate-key.test.ts`

**Interfaces:**
- Migration statements appended: `alter table plan_actions add column if not exists end_at timestamptz`, `max_commitment_minor bigint`, `next_check_at timestamptz`, `hypothesis text`, `audience_ref text`.
- Produces from `calendar.ts` (pure, no database, no clock):
  - `START_AFTER_CUTOFF_MINUTES = 30`, `MIN_START_LEAD_MINUTES = 15`, `MIN_TEST_DAYS = 3`.
  - `TOO_CLOSE = "Too close to the last day of your authorization to finish a test"`, `NO_LAST_DAY = "A new test needs the last day of your authorization, so it ends on time. Set one in Setup"`, `START_PASSED = "Its start time passed before it could be sent"`, `START_REASON = "Earliest slot: 30 minutes after tonight's 10:00 PM run. Results are daily, so there is no timing evidence yet."`.
  - `earliestStart(cycleDate: string): Date` is `manilaAt(cycleDate, "22:00")` plus 30 minutes.
  - `interface LaunchCalendar { startAt: Date; endAt: Date; days: number; maxCommitmentMinor: bigint; nextCheckAt: Date }`.
  - `calendarFrom(startAt: Date, i: { dailyMinor: bigint; testMaxDays: number; maxSpendCapMinor: bigint | null; authorizationExpiresAt: Date | null; conversionLagHours: number }): LaunchCalendar | { blocked: string }`. No last day → `NO_LAST_DAY`. `endAt` is the earlier of `startAt + testMaxDays × 24 h` and the last day; under `MIN_TEST_DAYS × 24 h` → `TOO_CLOSE`. `days = ceil((endAt − startAt) / 24 h)` (the count `approvalSummary` uses, `src/launch/batch.ts:470`). `maxCommitmentMinor = dailyMinor × days`, lowered to `maxSpendCapMinor` when that is smaller. `nextCheckAt = startAt + conversionLagHours`.
- `clock.ts`: `manilaStamp(d: Date): string` gives "Dec 12, 10:30 PM".
- `moves.ts`: `MovesInput.testMaxDays` becomes required and gains `conversionLagHours: number` and `testMaxSpendCapMinor: bigint | null` (the brand's `testMaxSpendMinor` when the settings' currency is the account's, as `createTest` applies it). `CandidateLine` gains `hypothesis: string`. A blocked calendar offers no launch and holds `{ subject: "Testing", category: "authority", reason }`. Each launch move's `proposed` gains `startAt`, `endAt`, `nextCheckAt` (ISO strings), `maxCommitmentMinor` (string), `hypothesis`, `audienceRef: "broad"`; `metrics` gains `days` and `startReason: START_REASON`; its reason ends "Starts Dec 12, 10:30 PM, ends Dec 17, 10:30 PM (Manila). At most PHP 1,200.00." `allowedMoves` also returns `nextUp: Array<{ candidateKey: string; name: string; rank: number; earliestStartAt: string }>`: the ranked candidates beyond today's open slots (at most 5), for tomorrow's earliest slot. They are not moves.
- `discovery.ts`: `hypothesisFor(c: { source: Candidate["source"]; sourceRef: string; hook: string | null; offerName: string; audienceName: string }): string` (the two sentences `createTest` builds today, with "to a broad audience" replaced by the audience name); `createTest` and `evidence.ts` both call it.
- `evidence.ts`: `DecisionEvidence.nextUp` (same shape).
- `plans.ts`: `PlanActionRow` gains `endAt: Date | null`, `maxCommitmentMinor: bigint | null`, `nextCheckAt: Date | null`, `hypothesis: string | null`, `audienceRef: string | null`. `submitPlan` stores them and `start_at` from the move on version 1. `editAction` copies them; a new `startAt` is re-dated with `calendarFrom` (a blocked result is the `UserError`), `startAt: null` resets to `earliestStart(plan.cycleDate)`, and a smaller daily budget recomputes `maxCommitmentMinor`.
- `revalidate.ts` `fits`: also requires the stored `startAt` and `endAt` to equal the re-derived move's.
- `labels.ts`: `calendarLine(a: Pick<PlanActionRow, "kind" | "startAt" | "endAt" | "proposed" | "maxCommitmentMinor">, currency: string | null): string | null`; the card renders it under the before/after line for a launch. Nothing else on the card changes (its optional Start input stays).

- [ ] **Step 1: Write the failing tests**

```ts
// tests/50 (cycleBrand(): PHP 5,000 a day, PHP 300 a test, 5 days, PHP 1,200 a test at most; five seed.candidate(...))
it("PHP 5,000 with 20% for tests and PHP 300 a slot: three tests, PHP 100 left, each with its dates and commitment", async () => {
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  const s = await sys((tx) => getSettings(tx, brand));
  const launches = e.allowedMoves.filter((m) => m.kind === "launch_test");
  expect(launches).toHaveLength(3);
  for (const m of launches) expect(m.proposed).toMatchObject({ dailyBudgetMinor: "30000", startAt: at(D, "22:30").toISOString(), endAt: at("2026-12-17", "22:30").toISOString(),
    maxCommitmentMinor: "120000", nextCheckAt: new Date(at(D, "22:30").getTime() + s.conversionLagHours * 3_600_000).toISOString(), audienceRef: "broad" });
  expect(e.ledger).toMatchObject({ allocationMinor: "100000", openSlots: 3, unassignedMinor: "10000" });
  expect(e.nextUp.map((n) => n.rank)).toEqual([4, 5]);
  expect(e.nextUp[0].earliestStartAt).toBe(at("2026-12-13", "22:30").toISOString());
});
it("the first submitted version stores start, end, commitment, hypothesis and next check; ideas for later store nothing", async () => {
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  const ids3 = e.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => ({ move_id: m.moveId }));
  const { plan } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Three tests.", actions: ids3 }, NOON, "test"));
  const rows = await db()`select start_at, end_at, max_commitment_minor, next_check_at, hypothesis, audience_ref from plan_actions where plan_id = ${plan.id}`;
  expect(rows).toHaveLength(3);
  for (const r of rows) expect(r).toMatchObject({ start_at: at(D, "22:30"), end_at: at("2026-12-17", "22:30"), max_commitment_minor: "120000", audience_ref: "broad" });
  expect(rows.every((r) => r.hypothesis && r.next_check_at)).toBe(true);
  expect((await db()`select count(*)::int as n from budget_reservations where brand_id = ${brand}`)[0].n).toBe(0);
});
it("full capacity: no launch, and the hold says how much is left", async () => { /* three seed.discoveryTest(state "testing", daily PHP(300)): no launch_test move; a "Testing" hold whose reason ends "PHP 100.00 is left, less than one PHP 300.00 test." */ });
it("one existing commitment: two tests, PHP 100 left", async () => { /* one testing row at PHP 300: two launch moves, ledger.unassignedMinor "10000" */ });
it("the card line gives exact Manila times, the amount a day and the most it can spend", () => {
  expect(calendarLine({ kind: "launch_test", startAt: at(D, "22:30"), endAt: at("2026-12-17", "22:30"), proposed: { dailyBudgetMinor: "30000" }, maxCommitmentMinor: 120000n }, "PHP"))
    .toBe("Dec 12, 10:30 PM to Dec 17, 10:30 PM Manila time · PHP 300/day · at most PHP 1,200");
});
// tests/31 (pure)
it("a test ends on the authorization's last day; too close to it, or with no last day, none is offered", () => {
  const ok = allowedMoves(input({ candidates: cands(1), authorizationExpiresAt: new Date(START.getTime() + 4 * 86_400_000) }));
  expect(ok.moves[0].proposed).toMatchObject({ endAt: new Date(START.getTime() + 4 * 86_400_000).toISOString(), maxCommitmentMinor: "120000" });
  const close = allowedMoves(input({ candidates: cands(1), authorizationExpiresAt: new Date(START.getTime() + 2 * 86_400_000) }));
  expect(close.moves).toEqual([]);
  expect(close.holds).toContainEqual({ subject: "Testing", category: "authority", reason: "Too close to the last day of your authorization to finish a test" });
  const none = allowedMoves(input({ candidates: cands(1), authorizationExpiresAt: null }));
  expect(none.holds).toContainEqual({ subject: "Testing", category: "authority", reason: "A new test needs the last day of your authorization, so it ends on time. Set one in Setup" });
});
```

  Local helpers of `tests/50`, on the same pattern as `tests/49` (own Manila day per planning case): `plannedLaunch(day = D, o?: { other?: boolean })` plans the top (or, with `other`, the next) candidate's launch and returns its action; `planAndRun(moveId, day)` plans that move and runs the 10 PM cutoff of that day; `cutoff`, `actionOf` as in `tests/49`; `K`, `K_MOVE` and `K_ID` are the key, move id and row id of the candidate `plannedLaunch()` used.

  (`START` is `earliestStart(manilaDate(NOW))`; the `input()` helper of `tests/31` and the literal input of `tests/45` gain `testMaxDays: 5, conversionLagHours: 72, testMaxSpendCapMinor: m(1200)`, and `cands()` gains `hypothesis: "h"`.)

- [ ] **Step 2:** Run `npx vitest run tests/50-calendar.test.ts tests/31-cycle-moves.test.ts`. Expected: FAIL (`calendar.ts` does not exist; `proposed.startAt` is undefined).
- [ ] **Step 3:** Implement. `tests/33` "a new start can't be later than the standing authorization lasts (M7)": the allowed start becomes `new Date(auth.expires_at.getTime() - 5 * 86_400_000)` (its `end_at` equals `expires_at`), and one more line expects `editAction(..., { startAt: new Date(auth.expires_at.getTime() - 2 * 86_400_000) })` to reject with `"Too close to the last day of your authorization to finish a test"`. `tests/49`'s rollback case also checks `plan_actions.end_at` is gone. `scripts/seed-cycle-demo.ts`: the seeded launch action gets `start_at`, `end_at`, `max_commitment_minor`, `next_check_at`, `hypothesis`, `audience_ref`.
- [ ] **Step 4:** Run `npx vitest run tests/50-calendar.test.ts tests/31-cycle-moves.test.ts tests/33-cycle-plans.test.ts tests/45-cash-ceiling.test.ts tests/48-revalidation.test.ts tests/49-candidate-key.test.ts tests/36-cycle-mcp.test.ts tests/40-autopilot-actions.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "The noon plan sets each test's start, end, commitment and next check, and the review card shows them".

### Task A5: The cutoff sends the stored calendar and never moves a start (brief step 8; decisions 10, 11)

**Files:**
- Modify: `src/autopilot/discovery.ts`, `src/cycle/cutoff.ts`, `src/launch/publish.ts`, `tests/34-cycle-cutoff.test.ts`, `tests/41-cycle-day.test.ts`, `tests/50-calendar.test.ts`

**Interfaces:**
- Consumes: `earliestStart`, `calendarFrom`, `MIN_START_LEAD_MINUTES`, `START_PASSED`, `PlanActionRow.endAt`, `maxCommitmentMinor`, `hypothesis`.
- Produces:
  - `testCreative` `req` gains `endAt?: Date | null`, `maxSpendMinor?: bigint`, `hypothesis?: string`. Under `standing`, `startAt` and `endAt` are required (missing: `DiscoveryError(START_PASSED)`), `saveTestSettings` saves exactly those two instants (the now + 30 minutes rule stays only for the path without `standing`), the test row's `max_days` is `ceil((endAt − startAt) / 24 h)`, its `max_spend_minor` is `maxSpendMinor`, and its `hypothesis` is the stored one. In `tryApprove`, under `standing`, the "start time is too close" blocker throws `DiscoveryError(START_PASSED)` and saves no new settings.
  - `runLaunch`, before the candidate is read or anything is created: `start = a.startAt ?? earliestStart(c.plan.cycleDate)`; `start < c.now + 15 minutes` → `skipped` with `START_PASSED` (no test row, the candidate stays `eligible`, so the next plan offers it). `end = a.endAt`, or for an action stored without one `calendarFrom(start, …)` from the current authorization and settings (blocked → `skipped` with its text). The receipt gains `end` (the item's `slot_end`).
  - `publish.ts`, where the created ad set is read back (beside the start-time check, lines 168 and 542): `the end time of ad set <id> on Meta differs from the approved one` is a problem too, so a test whose end was not confirmed is never switched on.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/50
it("the ad set starts and ends when the plan said, and its money is reserved on that account day", async () => {
  const a = await plannedLaunch(); // submit at noon, publish at 8 PM
  await cutoff(at(D, "22:00"));
  const done = await actionOf(a.id);
  const r = done.receipt as { adset: string; proposal_id: string; test_id: string; start: string; end: string };
  const [adset] = await db()`select data->>'start_time' as s, data->>'end_time' as e from demo_meta_state where kind = 'adset' and meta_id = ${r.adset}`;
  expect([new Date(adset.s), new Date(adset.e)]).toEqual([at(D, "22:30"), at("2026-12-17", "22:30")]);
  expect([r.start, r.end]).toEqual([at(D, "22:30").toISOString(), at("2026-12-17", "22:30").toISOString()]);
  expect((await db()`select account_date::text as d from budget_reservations where proposal_id = ${r.proposal_id}`)[0].d).toBe(D);
  expect(await db()`select max_days, max_spend_minor, hypothesis from discovery_tests where id = ${r.test_id}`).toEqual([{ max_days: 5, max_spend_minor: "120000", hypothesis: done.hypothesis }]);
});
it("a test whose window would outlive the authorization ends on its last day", async () => { /* save the authorization with expiresAt = at("2026-12-16", "23:59"); plan and run: end_at and the ad set's end_time equal that instant; max_days 5; max_commitment_minor "120000" */ });
it("a start under 15 minutes away is never moved: the launch is skipped, nothing is created, and tomorrow's plan offers it again", async () => {
  const a = await plannedLaunch(NEXT);
  const c = countingFactory(); await cutoff(at(NEXT, "22:20"), c.factory);
  expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "Its start time passed before it could be sent", startAt: at(NEXT, "22:30") });
  expect(c.writes).toEqual([]);
  expect((await db()`select count(*)::int as n from discovery_tests where idempotency_key = ${a.idempotencyKey}`)[0].n).toBe(0);
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT2, "12:00")));
  expect(e.allowedMoves.map((m) => m.moveId)).toContain(a.moveId);
});
```

  `tests/41` "the midnight boundary: a 23:50 cutoff runs on today's account day, a 00:10 refresh on tomorrow's" is the brief's late-publication case and changes: the statuses become `["executed", "executed", "executed", "skipped"]`; `expectOneWriteEach` gets only the three executed actions; the four lines about a 00:20 start and a reservation on `NEXT` are replaced by `expect(byMove(plan.actions, launch)).toMatchObject({ execStatus: "skipped", skipReason: "Its start time passed before it could be sent" })` and `expect(m.writes.some((w) => w.startsWith("createCampaign:"))).toBe(false)`. Its title gains "; the late launch is skipped, not moved". It stays where it is in the file.

- [ ] **Step 2:** Run `npx vitest run tests/50-calendar.test.ts tests/41-cycle-day.test.ts`. Expected: FAIL (the 22:20 launch starts at 22:50; the 23:50 launch starts at 00:20).
- [ ] **Step 3:** Implement. In `tests/34`, a case that sends a launch later than 10:15 PM and is about something else gives the action a later start first (`editAction` with `startAt`, then the owner's approval, as "a cycle test runs in the plan action's account at the planned start" already does); that case also asserts the ad set's `end_time` is its start plus 5 days.
- [ ] **Step 4:** Run `npx vitest run tests/50-calendar.test.ts tests/34-cycle-cutoff.test.ts tests/41-cycle-day.test.ts tests/44-account-limits.test.ts tests/45-cash-ceiling.test.ts tests/19-local-launch.test.ts tests/20-post-reuse-audiences.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "The cutoff sends a test at its reviewed start and end, and skips one whose start has passed".

### Task A6: No duplicate launch, and one audience at a time (brief step 8; decisions 13, 14)

**Files:**
- Create: `src/cycle/audiences.ts`
- Modify: `migrations/0015_candidate_calendar.sql`, `migrations/rollback/0015_down.sql`, `src/autopilot/discovery.ts`, `src/cycle/evidence.ts`, `src/cycle/moves.ts`, `src/cycle/plans.ts`, `src/cycle/cutoff.ts`, `tests/cycle-helpers.ts`, `tests/31-cycle-moves.test.ts`, `tests/50-calendar.test.ts`

**Interfaces:**
- Migration statements appended: `alter table discovery_tests add column if not exists audience_ref text not null default 'broad'`; `add column if not exists funnel text not null default 'prospecting' check (funnel in ('prospecting', 'retargeting'))`.
- Produces from `audiences.ts`:
  - `interface AudienceOption { ref: string; strategy: "broad" | "interest" | "lookalike" | "retargeting"; funnel: "prospecting" | "retargeting"; name: string; sourceRowId: string | null }`; `BROAD: AudienceOption = { ref: "broad", strategy: "broad", funnel: "prospecting", name: "a broad audience", sourceRowId: null }`.
  - `approvedAudiences(tx: Db, brandId: string, adAccountId: string, offerId: string | null): Promise<AudienceOption[]>`: `BROAD` first, then the brand's `launch_audiences` rows a person approved and Meta created: `status = 'created'`, `included`, `unresolved = '[]'`, `requires = '[]'`, strategy not `broad`, the batch `purpose = 'audience_test'` and `requested_by like 'user:%'`, and the row's `adset_meta_id` is an ad set of this account in `meta_objects`. `ref` is `` `${strategy}:${key}` ``; the newest row per ref; ordered interest, lookalike, retargeting, then key. No lookalike when the offer's `special_ad_category` is not `NONE`.
  - `taken(tx: Db, brandId: string, candidate: Pick<Candidate, "id" | "key">, ref: string): Promise<boolean>`: a `discovery_tests` row of the candidate with that `audience_ref` in a state other than `failed` or `cancelled`, or a plan action on any cycle date with that `candidate_key` and `audience_ref` whose `review_status` is `pending` or `approved` and `exec_status` is `not_dispatched`, `deferred`, `dispatched` or `ambiguous`.
- `evidence.ts`: an `eligible` candidate is offered with `BROAD` unless `taken`. A candidate that is `testing` with its broad test of this account in `OPEN_STATES` is offered once more with its first approved option that is not `taken` (one variable: the audience). `DecisionEvidence.tests[]` gains `audienceRef` and `funnel`, and the bundle gains `funnels: { prospecting: { tests: number; spendMinor: string; purchases: number }; retargeting: { tests: number; spendMinor: string; purchases: number } }` so the two are never read as one number.
- `moves.ts`: `CandidateLine` gains `audienceRef: string`, `audienceName: string`, `funnel: "prospecting" | "retargeting"`. `launchMoveId(key: string, audienceRef = "broad")` returns `` `launch_test:${key}` `` for `broad` and `` `launch_test:${key}@${audienceRef}` `` otherwise; `proposed.audienceRef` and the hypothesis name the audience.
- `plans.ts`: `disapprovedToday` compares the move id for a launch, so a veto of one audience does not block another.
- `discovery.ts`: `testCreative` `req` gains `audienceRef?: string` (default `"broad"`). The test row stores `audience_ref` and `funnel`. For another option, `launchTest` copies the approved row into the test's batch as one `launch_audiences` row (`status 'proposed'`, `created_by 'agent:cycle'`, `budget_minor` = the test's daily amount, the stored `targeting`, `resolved`, `expansion`) and sets the item's `audience_row_id` before the settings are saved; an option that is no longer in `approvedAudiences` throws `DiscoveryError("That audience is no longer approved for this account")`. A candidate already `testing` is allowed only for an audience that is not `taken`. Still one campaign, one ad set, one ad.
- `cutoff.ts`: `runLaunch` passes `a.audienceRef ?? "broad"`.

- [ ] **Step 1: Write the failing tests**

```ts
it("an identical duplicate is not offered again, today or tomorrow", async () => {
  const a = await plannedLaunch();                                        // candidate K with a broad audience
  expect((await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "12:30")))).allowedMoves.map((m) => m.moveId)).not.toContain(a.moveId);
  await cutoff(at(D, "22:00"));
  expect((await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT, "12:00")))).allowedMoves.map((m) => m.moveId)).not.toContain(a.moveId);
});
it("the same post with a new approved audience is a separate one-variable test", async () => {
  await approvedAudience(brand, acct, { key: "interest", strategy: "interest", funnel: "prospecting", name: "Interest: Personal finance", targeting: { geo_locations: { countries: ["PH"] }, flexible_spec: [{ interests: [{ id: "demo_int_personal_finance" }] }] } });
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT, "12:00")));
  const again = e.allowedMoves.find((m) => m.moveId === `${K_MOVE}@interest:interest`)!;
  expect(again.proposed).toMatchObject({ candidateKey: K, audienceRef: "interest:interest", dailyBudgetMinor: "30000" });
  await planAndRun(again.moveId, NEXT);
  const tests = await db()`select audience_ref, funnel, adset_meta_id from discovery_tests where candidate_id = ${K_ID} order by created_at`;
  expect(tests.map((t) => [t.audience_ref, t.funnel])).toEqual([["broad", "prospecting"], ["interest:interest", "prospecting"]]);
  const [adset] = await db()`select data->'targeting'->'flexible_spec' as spec from demo_meta_state where kind = 'adset' and meta_id = ${tests[1].adset_meta_id}`;
  expect(adset.spec).toEqual([{ interests: [{ id: "demo_int_personal_finance" }] }]);
  expect((await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT2, "12:00")))).allowedMoves.some((m) => m.moveId.startsWith(K_MOVE))).toBe(false); // every approved audience is taken
});
it("prospecting and retargeting are counted apart", async () => { /* a testing row with funnel 'retargeting' and insights of PHP 200 and 1 purchase: funnels.retargeting = { tests: 1, spendMinor: "20000", purchases: 1 }; funnels.prospecting does not include it */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/50-calendar.test.ts`. Expected: FAIL (`approvedAudience` is not exported; `audiences.ts` does not exist).
- [ ] **Step 3:** Implement. `tests/cycle-helpers.ts` gains `approvedAudience(brand, acct, o)`: the smallest rows `approvedAudiences` reads: one `schedule_batches` row (`kind 'reuse'`, `purpose 'audience_test'`, `requested_by 'user:<owner>'`, `status 'scheduled'`), one mirrored ad set of `acct` (`cycleSeed().adset`), and one `launch_audiences` row (`status 'created'`, `included`, empty `unresolved` and `requires`, the given targeting, that ad set's id). `tests/31`'s `cands()` gains `audienceRef: "broad", audienceName: "a broad audience", funnel: "prospecting"`.
- [ ] **Step 4:** Run `npx vitest run tests/50-calendar.test.ts tests/31-cycle-moves.test.ts tests/33-cycle-plans.test.ts tests/34-cycle-cutoff.test.ts tests/48-revalidation.test.ts tests/49-candidate-key.test.ts tests/20-post-reuse-audiences.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "A candidate is never scheduled twice with the same audience, and a second approved audience is its own test".

### Task A7: Revoked authority (brief step 8; decision 15)

**Files:**
- Modify: `src/cycle/authorization.ts`, `tests/50-calendar.test.ts`

**Interfaces:**
- Produces:
  - `interface ScheduledCommitment { testId: string; name: string; adsetMetaId: string | null; startAt: Date; endAt: Date | null; dailyMinor: bigint }`.
  - `scheduledCommitments(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<ScheduledCommitment[]>`: this account's tests in state `scheduled` whose schedule item's `slot_start` is after `now`, oldest start first.
  - `revokeCycleAuthorization(tx: Db, brandId: string, adAccountId: string, user: { id: string; role: string }, now: Date): Promise<{ authorizationId: string | null; stillScheduled: ScheduledCommitment[] }>`: owner only ("Only the owner can revoke spending authority"); sets `revoked_at = now` on the active row; audits `cycle.authorization_revoked`; never calls Meta. With tests still scheduled it raises one alert: kind `cycle_revoked_scheduled`, severity `warning`, title `"Tests still scheduled on Meta"`, `dedupeKey` `` `cycle_revoked:${authorizationId}` ``, body `"You revoked the authorization for this account. <n> test(s) already on Meta will still start on their own: <name> (starts <manilaStamp>, <amount> a day)… Ads Pilot no longer changes this account. To stop them, use Stop managed delivery in Setup."`.
  - `saveCycleAuthorization`, after it replaces an authorization: the same alert (keyed by the new authorization's id) for scheduled tests the new one does not cover (it allows neither `launch_test` nor `schedule_test`, or the test's `endAt` is after the new `expiresAt`).

- [ ] **Step 1: Write the failing test**

```ts
it("revoked authority: nothing new is scheduled, the unsent launch is skipped, and one alert names the test already on Meta", async () => {
  await cutoff(at(D, "22:00"));                                            // yesterday's plan: test T is on Meta, starting 22:30
  const a = await plannedLaunch(NEXT, { other: true });                    // a second candidate planned for tonight
  await db()`update schedule_items set slot_start = ${at(NEXT, "23:30")} where id = (select schedule_item_id from discovery_tests where state = 'scheduled' and brand_id = ${brand})`; // T not started yet
  const r = await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, at(NEXT, "21:00")));
  expect(r.stillScheduled).toHaveLength(1);
  await sys((tx) => revokeCycleAuthorization(tx, brand, acct, owner, at(NEXT, "21:05")));
  const alerts = await db()`select title, body from alerts where brand_id = ${brand} and kind = 'cycle_revoked_scheduled'`;
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({ title: "Tests still scheduled on Meta", body: expect.stringContaining(r.stillScheduled[0].name) });
  const c = countingFactory(); await cutoff(at(NEXT, "22:00"), c.factory);
  expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "This account has no standing authorization" });
  expect(c.writes).toEqual([]);
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT2, "12:00")));
  expect(e.allowedMoves).toEqual([]);
  await expect(sys((tx) => revokeCycleAuthorization(tx, brand, acct, { id: ids.users.approver, role: "approver" }, at(NEXT2, "12:00")))).rejects.toThrow("Only the owner can revoke spending authority");
});
```

- [ ] **Step 2:** Run `npx vitest run tests/50-calendar.test.ts`. Expected: FAIL (`revokeCycleAuthorization` is not exported).
- [ ] **Step 3:** Implement. No button is added in Part 2 (see Open points 9).
- [ ] **Step 4:** Run `npx vitest run tests/50-calendar.test.ts tests/30-cycle-authority.test.ts tests/34-cycle-cutoff.test.ts tests/44-account-limits.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "Revoking an authorization schedules nothing new and names the tests still set to start on Meta".


**Controller amendment to A7 (binding):** the owner must be able to reach the revoke. Add one owner-only control to the existing "Authorize this account" area in `src/ui/cycle/setup.tsx` (Track B does not touch that file): a quiet button "End this authorization" shown only when the account has an active authorization, behind the same confirm step the page already uses for irreversible actions, calling a new server action in `src/app/b/[brandId]/autopilot/actions.ts` that calls `revokeCycleAuthorization`. After it: the page shows no active authorization for that account, tonight's unsent launches and increases are skipped by the cutoff with its existing "This account has no standing authorization" reason, pauses still run, and the alert naming any tests still scheduled on Meta is raised. Add one test of the action (owner only; a non-owner is refused; idempotent) to this task's test file, and add `src/ui/cycle/setup.tsx` and the actions file to this task's Files. No new page or panel.

---

# Track B: the library side

### Task B1: Four read methods and their simulated twins (brief steps 7 and 9; decision 4)

**Files:**
- Create: `tests/51-organic-adapter.test.ts`, `tests/organic-helpers.ts`
- Modify: `src/meta/types.ts`, `src/meta/graph-adapter.ts`, `src/meta/demo-adapter.ts`, `src/cycle/freshness.ts`, `docs/meta-capabilities.md`

**Interfaces:**
- Produces in `types.ts`:
  - `type OrganicPlatform = "facebook" | "instagram"`; `type OrganicFormat = "image" | "video" | "carousel" | "other"`.
  - `interface OrganicPost { platform: OrganicPlatform; sourceId: string; ownerId: string; ownerName: string | null; format: OrganicFormat; productType: string | null; caption: string | null; permalink: string | null; thumbnailUrl: string | null; mediaRef: string | null; children: Array<{ id: string; format: "image" | "video" }>; publishedAt: Date | null; updatedAt: Date | null; isPublished: boolean | null; ctaType: string | null; ctaLink: string | null; eligibleForPromotion: boolean | null; ineligibleReason: string | null }`. `sourceId` is the Page post id or the Instagram media id exactly as Meta gave it; `ownerId` is the Page id or the Instagram account id; `productType` is Instagram's `FEED`, `REELS` or `STORY`; `mediaRef` is the video or image the story shows when Meta names it.
  - `interface OrganicNumbers { sourceId: string; reach: bigint | null; views: bigint | null; engagements: bigint | null; saves: bigint | null; shares: bigint | null; clicks: bigint | null; unavailable: string[] }` (`reach` is the denominator; null means Meta gave none, never zero).
  - `MetaAdapter` gains: `listPublishedPosts(pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>>`; `listInstagramMedia(igUserId: string, pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>>`; `getInstagramMedia(igUserId: string, pageId: string, mediaId: string): Promise<OrganicPost | PostGone>`; `getOrganicNumbers(platform: OrganicPlatform, ownerId: string, pageId: string, sourceId: string, format: OrganicFormat): Promise<OrganicNumbers>`.
- `freshness.ts`: `ADAPTER_METHODS` gains the four, each `"read"`. Nothing else in that file changes.
- `graph-adapter.ts` (original code; version stays `v27.0`): exported constants `PUBLISHED_POST_FIELDS`, `IG_MEDIA_FIELDS = "id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,username,children{id,media_type},boost_eligibility_info"`, `FB_POST_METRICS`, `IG_MEDIA_METRICS`. `GET {page}/published_posts` and `GET {ig-user}/media` are read with the Page's own token as `listPagePosts` does, 50 a page, `after` cursor; `GET {id}/insights?metric=…` maps Meta's metric names to `OrganicNumbers` and lists what Meta left out in `unavailable`. Format: `IMAGE` → `image`, `VIDEO` → `video`, `CAROUSEL_ALBUM` → `carousel`, anything else `other`. No token, signed URL or paging URL appears in a returned value or a thrown message.
- `demo-adapter.ts`:
  - `DemoAdapter.seedOrganicFixture(db: Db): Promise<void>` (running it twice changes nothing). Facebook posts (kind `post`): `demo_page_rd_pub_1` (published video, `video_id: "org_vid_shared"`, `cta_type: "LEARN_MORE"`, `cta_link: "https://rdmorales.example/masterclass"`, numbers reach 4200, views 6100, engagements 310, saves 40, shares 22, clicks 131); `demo_page_rd_pub_2` (published image, no link button, reach 900, engagements 30); `demo_page_rd_pub_3` (published video, same link, numbers absent); `demo_page_shop_pub_1` on `demo_page_shop` (published video, the same `org_vid_shared`). Instagram media (new kind `ig_media`, `account_meta_id: "demo_ig_rd"`, `page: "demo_page_rd"`): `demo_ig_rd_reel_1` (`VIDEO`, `REELS`, eligible, reach 8000, views 15000, engagements 640, saves 210, shares 95); `demo_ig_rd_image_1` (`IMAGE`, `FEED`, eligible, reach 1200, engagements 60, saves 9, shares 2); `demo_ig_rd_carousel_1` (`CAROUSEL_ALBUM`, three children, `eligible: false`, `ineligible_reason: "This carousel has a product tag that can't be used in an ad (DEMO)"`).
  - The twins: `listPublishedPosts` lists only `is_published !== false` posts that are not `unavailable`; `listInstagramMedia` and `getInstagramMedia` read kind `ig_media`; `getOrganicNumbers` returns the stored `organic` object, with every missing figure null and its name in `unavailable`.
  - `DemoFault` gains `{ type: "permission_missing"; permission: string }` (sticky until `clearFaults`: a read needing that permission throws `MetaApiError("permission", "(#200) Requires <permission> permission (DEMO)", { code: 200 })`; `listPublishedPosts` needs `pages_read_engagement`, the Instagram reads `instagram_basic`, numbers `read_insights` or `instagram_manage_insights`) and `{ type: "duplicate_page"; edge: "published_posts" | "ig_media"; mode: "overlap" | "same_cursor"; times: number }` (`overlap`: a page after the first starts with the previous page's last item again; `same_cursor`: the page's `nextCursor` is the cursor it was asked for). The existing `token_revoked`, `throttle` and `DemoAdapter.humanEdit(db, id, { unavailable: true })` give revoked access, a partial read and a deleted post.
- `tests/organic-helpers.ts`: `organicBrand(): Promise<{ brand: string; ids: DemoIds }>` (`freshDemo()`, the masterclass brand, `seedOrganicFixture`); `grantScopes(...scopes: string[]): Promise<void>` (adds to `meta_connections.scopes`); `secondPage(brand: string): Promise<"demo_page_shop">` (moves that Page's grant to the brand); `ORGANIC_KINDS = ["library_sync", "library_history", "library_thumbs", "organic_sync"]`.
- `docs/meta-capabilities.md`: section 3 gains a row "Organic numbers (reconnect on purpose): + `read_insights`, `instagram_manage_insights`"; section 6 gains rows for the three reads; section 9 lists as UNVERIFIED: the fields and permissions of `published_posts`, `boost_eligibility_info`, and the insights metric names.

- [ ] **Step 1: Write the failing tests**

```ts
it("the simulated Page lists its published posts, never its dark or deleted ones", async () => {
  await DemoAdapter.seedAudienceFixture(db()); // adds a dark, a hidden and a deleted post
  const r = await demo().listPublishedPosts("demo_page_rd", null);
  expect(r.items.map((p) => p.sourceId).sort()).toEqual(["demo_page_rd_hidden_1", "demo_page_rd_ineligible_1", "demo_page_rd_pub_1", "demo_page_rd_pub_2", "demo_page_rd_pub_3"]);
  expect(r.items.find((p) => p.sourceId === "demo_page_rd_pub_1")).toMatchObject({ platform: "facebook", ownerId: "demo_page_rd", format: "video", mediaRef: "org_vid_shared", ctaLink: "https://rdmorales.example/masterclass" });
});
it("the simulated Instagram account lists a reel, an image and a carousel that Meta will not promote", async () => {
  const r = await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null);
  expect(r.items.map((m) => [m.sourceId, m.format, m.productType, m.eligibleForPromotion])).toEqual([
    ["demo_ig_rd_carousel_1", "carousel", "FEED", false], ["demo_ig_rd_image_1", "image", "FEED", true], ["demo_ig_rd_reel_1", "video", "REELS", true]]);
  expect(r.items[0].children).toHaveLength(3);
  expect(r.items.every((m) => m.platform === "instagram" && m.ownerId === "demo_ig_rd" && !m.sourceId.includes("demo_page"))).toBe(true);
});
it("numbers come with their denominator; a missing permission is an error, never zeros", async () => {
  expect(await demo().getOrganicNumbers("instagram", "demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1", "video")).toEqual({ sourceId: "demo_ig_rd_reel_1", reach: 8000n, views: 15000n, engagements: 640n, saves: 210n, shares: 95n, clicks: null, unavailable: ["clicks"] });
  await DemoAdapter.injectFault(db(), "perm", { type: "permission_missing", permission: "instagram_manage_insights" });
  await expect(demo().getOrganicNumbers("instagram", "demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1", "video")).rejects.toMatchObject({ errorClass: "permission" });
});
it("the live adapter asks the pinned version with explicit fields and maps a reel", async () => {
  const seen: URL[] = [];
  const g = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u)); seen.push(url);
    return new Response(JSON.stringify(url.pathname.endsWith("/media") ? { data: [{ id: "17900000000000001", media_type: "VIDEO", media_product_type: "REELS", caption: "Hi", timestamp: "2026-12-01T00:00:00+0000", boost_eligibility_info: { eligible_to_boost: true } }] } : { access_token: "PAGE" })); });
  const r = await g.listInstagramMedia("17841400000000000", "1000", null);
  const media = seen.find((u) => u.pathname.endsWith("/media"))!;
  expect(media.pathname).toBe("/v27.0/17841400000000000/media");
  expect(media.searchParams.get("fields")).toBe(IG_MEDIA_FIELDS);
  expect(r.items[0]).toMatchObject({ platform: "instagram", sourceId: "17900000000000001", ownerId: "17841400000000000", format: "video", productType: "REELS", eligibleForPromotion: true });
  expect(JSON.stringify(r)).not.toContain("PAGE");
});
```

- [ ] **Step 2:** Run `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_b_test npx vitest run tests/51-organic-adapter.test.ts`. Expected: FAIL (`listPublishedPosts` is not a function).
- [ ] **Step 3:** Implement. (`demo()` in the test file is `new DemoAdapter()`.)
- [ ] **Step 4:** Run `npm run typecheck`, then the same command with `tests/51-organic-adapter.test.ts tests/06-auth-and-inbound.test.ts tests/15-meta-guard.test.ts tests/17-creative-library.test.ts tests/42-offline-guard.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "The adapter reads published Page posts, Instagram media and their organic numbers, with simulated twins".

### Task B2: The organic tables and how a post is stored once (brief step 7; decision 4)

**Files:**
- Create: `migrations/0016_organic_inventory.sql`, `migrations/rollback/0016_down.sql`, `src/library/organic.ts`, `tests/52-organic-sync.test.ts`

**Interfaces:**
- Consumes: `OrganicPost`, `OrganicNumbers` (B1); `ensureAsset` (`src/library/sync.ts`, already exported).
- Migration: three tables with the RLS block.
  - `organic_sources`: `id`, `brand_id`, `platform` (check `facebook`, `instagram`), `owner_meta_id`, `page_meta_id`, `connection_id` (references `meta_connections`, `on delete set null`), `access text not null default 'ok'` (check `ok`, `missing_permission`, `revoked`, `not_linked`), `missing_permission text`, `numbers_access text not null default 'unknown'` (check `unknown`, `ok`, `missing_permission`), `numbers_missing_permission text`, `completeness text not null default 'never'` (check `never`, `partial`, `complete`), `cursor text`, `checkpoint jsonb not null default '{}'`, `last_attempt_at`, `last_success_at`, `last_error text`, `retry_count int not null default 0`, `next_retry_at`, `unique (brand_id, platform, owner_meta_id)`.
  - `organic_posts`: `id`, `brand_id`, `source_row_id` (references `organic_sources`, cascade), `platform`, `owner_meta_id`, `source_id text not null`, `format`, `product_type`, `caption`, `permalink`, `thumbnail_url`, `media_ref`, `children jsonb not null default '[]'`, `published_at`, `source_updated_at`, `is_published boolean`, `cta_type`, `cta_link`, `eligible boolean`, `ineligible_reason`, `fingerprint text not null`, `asset_id uuid` (references `library_assets`, `on delete set null`), `first_seen_at timestamptz not null`, `last_seen_at timestamptz not null`, `deleted_at timestamptz`, `unique (brand_id, platform, owner_meta_id, source_id)`.
  - `organic_numbers`: `post_id uuid primary key` (references `organic_posts`, cascade), `brand_id`, `reach`, `views`, `engagements`, `saves`, `shares`, `clicks` (all `bigint`, nullable), `unavailable text[] not null default '{}'`, `fetched_at timestamptz not null`.
- Produces from `organic.ts`:
  - `organicFingerprint(p: Pick<OrganicPost, "ctaType" | "ctaLink" | "format" | "mediaRef" | "caption">): string` (SHA-256 hex of the five, the caption cut to 2,000 characters).
  - `ensureOrganicSource(tx: Db, brandId: string, s: { platform: OrganicPlatform; ownerId: string; pageId: string; connectionId: string }): Promise<string>`.
  - `storeOrganicPosts(tx: Db, brandId: string, sourceRowId: string, items: OrganicPost[], seenAt: Date): Promise<{ inserted: number; updated: number }>`: upsert by (brand, platform, owner, source id); `last_seen_at = seenAt`, `deleted_at = null`. A Facebook post also gets the story's library row (`ensureAsset(tx, brandId, ownerId, "story", sourceId, { kind: "post", source: "page_post", … })`, stored in `asset_id`) and its details merged with nulls stripped, so this listing never erases what the promotable listing stored. An Instagram media gets no library row and no Facebook id.
  - `markOrganicDeleted(tx: Db, sourceRowId: string, runStartedAt: Date, now: Date): Promise<number>`: rows of the source last seen before `runStartedAt` get `deleted_at = now`. The sync calls it only after a complete pass.
  - `storeOrganicNumbers(tx: Db, brandId: string, postRowId: string, n: OrganicNumbers, fetchedAt: Date): Promise<void>`.

- [ ] **Step 1: Write the failing tests** (`organicBrand()`; posts read with `new DemoAdapter()`)

```ts
it("two pages sharing a video stay two posts and two library rows", async () => {
  const rd = await source("facebook", "demo_page_rd"); const shop = await source("facebook", "demo_page_shop");
  await store(rd, (await demo().listPublishedPosts("demo_page_rd", null)).items);
  await store(shop, (await demo().listPublishedPosts("demo_page_shop", null)).items);
  const rows = await db()`select owner_meta_id, source_id, asset_id from organic_posts where brand_id = ${brand} and media_ref = 'org_vid_shared' order by source_id`;
  expect(rows.map((r) => [r.owner_meta_id, r.source_id])).toEqual([["demo_page_rd", "demo_page_rd_pub_1"], ["demo_page_shop", "demo_page_shop_pub_1"]]);
  expect(rows[0].asset_id).not.toBe(rows[1].asset_id);
  expect((await db()`select count(*)::int as n from library_assets where id = any(${rows.map((r) => r.asset_id)}) and merged_into is null`)[0].n).toBe(2);
});
it("the same post stored twice is one row; an Instagram id is its own row and gets no library row", async () => {
  const rd = await source("facebook", "demo_page_rd"); const ig = await source("instagram", "demo_ig_rd");
  const posts = (await demo().listPublishedPosts("demo_page_rd", null)).items;
  await store(rd, posts); await store(rd, posts);
  await store(ig, (await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).items);
  expect((await db()`select count(*)::int as n from organic_posts where source_row_id = ${rd}`)[0].n).toBe(posts.length);
  expect(await db()`select count(*)::int as n, count(asset_id)::int as with_asset from organic_posts where platform = 'instagram'`).toEqual([{ n: 3, with_asset: 0 }]);
});
it("a published post and the promotable listing share one library row and keep the promotable details", async () => { /* startLibrarySync + drain (promotable posts), then store the published listing: one library_asset_keys row for the story; details.eligible is still true */ });
it("the three tables are isolated by brand, and rollback drops them", async () => { /* pg_policies has brand_isolation on each; in a transaction run 0016_down.sql minus begin/commit: none of the three exists; roll back */ });
```

- [ ] **Step 2:** Run `TEST_DATABASE_URL=… npx vitest run tests/52-organic-sync.test.ts`. Expected: FAIL (relation `organic_sources` does not exist).
- [ ] **Step 3:** Implement (`source()` and `store()` are local wrappers of `ensureOrganicSource` and `storeOrganicPosts`).
- [ ] **Step 4:** Run the same command with `tests/52-organic-sync.test.ts tests/17-creative-library.test.ts tests/20-post-reuse-audiences.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "Organic posts are stored once per platform, owner and source id, and stories that share media stay separate".

### Task B3: The organic sync inside the library refresh (brief step 7; decision 4)

**Files:**
- Modify: `src/library/organic.ts`, `src/library/sync.ts`, `src/jobs/handlers/index.ts`, `tests/52-organic-sync.test.ts`, `tests/17-creative-library.test.ts`

**Interfaces:**
- Consumes: B1, B2; `enqueue`, `laneForConnection`, `isRefusal`'s rule (auth, permission, not found and policy errors are not retried), `appNow`.
- Produces from `organic.ts`:
  - `interface OrganicPayload { brandId: string; sourceRowId: string; step: "posts" | "numbers"; cursor: string | null; run: string; startedAt: string }`.
  - `startOrganicSync(tx: Db, brandId: string, run: string, startedAt: Date, priority: number): Promise<{ sources: number }>`: one source per granted Page (Facebook) and per granted Instagram account (its Page is `meta_assets.parent_meta_id`; without one the source is `not_linked` and no job is queued), each on an active connection. A source left `partial` resumes from its stored `cursor` and keeps its `checkpoint.startedAt`; otherwise it starts at null. Queues one `organic_sync` job per source (`idempotencyKey` `` `organic:${brandId}:${sourceRowId}:${run}:posts:${cursor ?? "start"}` ``).
  - `organicSyncPage(p: OrganicPayload, factory?: AdapterFactory): Promise<{ stored: number; next: string | null; note?: string }>`: one page per job, read-only adapter (`factory(connectionId, "read")`). After each stored page the row's `cursor` and `checkpoint` (`run`, `startedAt`, `pages`, `items`) are saved and the next page is queued. `next === p.cursor` (the same cursor again): the source is left `partial` with `last_error "Meta returned the same page twice; it continues at the next refresh"` and nothing more is queued. Last page: `completeness 'complete'`, `last_success_at`, `cursor null`, `markOrganicDeleted(…, checkpoint.startedAt, now)`, then the `numbers` step is queued (B4 fills it; here it ends at once). A refusal sets `access` (`revoked` for an auth error, `missing_permission` with the permission's name for a permission error), keeps every stored row, marks nothing deleted and queues nothing. A throttled, deferred or transient error adds one to `retry_count`, sets `next_retry_at` and is rethrown for the queue's backoff.
- `sync.ts`: `startLibrarySync` calls `startOrganicSync` with its `run`, `startedAt` and priority when no account filter is given. Its "busy" check is unchanged.
- `handlers/index.ts`: `organic_sync: (j, f) => organicSyncPage(j.payload as unknown as OrganicPayload, f)`.

- [ ] **Step 1: Write the failing tests** (`sync()` is `startLibrarySync` then `drain(undefined, 200, ORGANIC_KINDS)`)

```ts
it("published posts and Instagram media are imported in pages, each source with its own checkpoint", async () => {
  DemoAdapter.historyPageSize = 2;
  await sync();
  const s = await db()`select platform, owner_meta_id, completeness, access, cursor, (checkpoint->>'pages')::int as pages, last_success_at is not null as ok from organic_sources where brand_id = ${brand} order by platform`;
  expect(s).toEqual([{ platform: "facebook", owner_meta_id: "demo_page_rd", completeness: "complete", access: "ok", cursor: null, pages: 2, ok: true },
    { platform: "instagram", owner_meta_id: "demo_ig_rd", completeness: "complete", access: "ok", cursor: null, pages: 2, ok: true }]);
  expect((await db()`select count(*)::int as n from organic_posts where brand_id = ${brand} and deleted_at is null`)[0].n).toBe(6);
});
it("duplicate pagination: an overlapping page doubles nothing, and a repeated cursor stops as partial without deleting", async () => {
  DemoAdapter.historyPageSize = 2;
  await DemoAdapter.injectFault(db(), "dup", { type: "duplicate_page", edge: "published_posts", mode: "overlap", times: 1 });
  await sync();
  expect((await db()`select count(*)::int as n, count(distinct source_id)::int as d from organic_posts where platform = 'facebook'`)[0]).toEqual({ n: 3, d: 3 });
  await DemoAdapter.injectFault(db(), "loop", { type: "duplicate_page", edge: "ig_media", mode: "same_cursor", times: 1 });
  await sync();
  const [ig] = await db()`select completeness, last_error from organic_sources where platform = 'instagram'`;
  expect(ig).toEqual({ completeness: "partial", last_error: "Meta returned the same page twice; it continues at the next refresh" });
  expect((await db()`select count(*)::int as n from organic_posts where platform = 'instagram' and deleted_at is not null`)[0].n).toBe(0);
  await sync(); // resumes from the stored cursor
  expect((await db()`select completeness from organic_sources where platform = 'instagram'`)[0].completeness).toBe("complete");
});
it("a post gone from Meta is marked deleted only after a complete pass", async () => {
  await sync();
  await DemoAdapter.humanEdit(db(), "demo_page_rd_pub_2", { unavailable: true });
  await DemoAdapter.injectFault(db(), "t", { type: "throttle", times: 50, regainSeconds: 1 });
  await sync().catch(() => undefined);
  expect((await db()`select deleted_at from organic_posts where source_id = 'demo_page_rd_pub_2'`)[0].deleted_at).toBeNull();
  await DemoAdapter.clearFaults(db()); await sync();
  expect((await db()`select deleted_at from organic_posts where source_id = 'demo_page_rd_pub_2'`)[0].deleted_at).not.toBeNull();
});
it("the sync only reads Meta", async () => { /* run sync() through countingFactory as the worker's factory: writes equals [] */ });
```

- [ ] **Step 2:** Run `TEST_DATABASE_URL=… npx vitest run tests/52-organic-sync.test.ts`. Expected: FAIL (no `organic_sources` row is created by a library refresh).
- [ ] **Step 3:** Implement. Restore `DemoAdapter.historyPageSize = 50` in `afterEach`. If `tests/17` counts queued jobs or coverage rows, change only those counts.
- [ ] **Step 4:** Run the same command with `tests/52-organic-sync.test.ts tests/17-creative-library.test.ts tests/18-drive-into-library.test.ts tests/32-cycle-refresh.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "The library refresh imports published posts and Instagram media page by page, with a checkpoint per source".

### Task B4: Organic numbers, permissions and source states (brief step 7; decision 5)

**Files:**
- Modify: `src/library/organic.ts`, `src/library/query.ts`, `src/server/meta-oauth.ts`, `src/app/api/meta/oauth/start/route.ts`, `src/app/connections/page.tsx`, `src/app/b/[brandId]/creatives/page.tsx`, `tests/52-organic-sync.test.ts`

**Interfaces:**
- Produces:
  - `meta-oauth.ts`: `SCOPE_SETS.organic = ["read_insights", "instagram_manage_insights"]`. `scopesFor([])` is unchanged; the start route accepts `features=organic` under the same owner rule as `manage`; the Connections page shows "Allow organic numbers" (a link to `/api/meta/oauth/start?features=organic`) to an owner whose active connection lacks either scope. Nothing asks for them otherwise.
  - `organic.ts`: `NUMBERS_PERMISSION: Record<OrganicPlatform, string> = { facebook: "read_insights", instagram: "instagram_manage_insights" }`. The `numbers` step: when the connection's `scopes` lack the permission, no call is made and the source gets `numbers_access 'missing_permission'` and `numbers_missing_permission`. Otherwise it reads `getOrganicNumbers` for the source's newest 200 posts that are not deleted, 25 per job (`cursor` is the offset), and stores each with `fetched_at` from the application clock. A permission error from Meta sets the same state and keeps the numbers already stored; an auth error sets `access 'revoked'`.
  - `interface OrganicSourceState { platform: OrganicPlatform; ownerId: string; access: string; completeness: string; lastSuccessAt: Date | null; posts: number; withNumbers: number; note: string | null }`; `organicSourceStates(tx: Db, brandId: string): Promise<OrganicSourceState[]>`. `note`, first that applies: `revoked` → "Access was lost; reconnect Meta. What was imported is kept."; `missing_permission` → `` `Posts need the ${permission} permission. Reconnect Meta and allow it.` ``; `not_linked` → "This Instagram account has no linked Page in this connection."; `partial` → `` `Partly imported (${posts} so far); it continues at the next refresh.` ``; numbers missing → `` `Organic numbers need the ${permission} permission` ``; else null.
  - `query.ts`: `libraryCoverage` appends one row per organic source (kind `organic_facebook` or `organic_instagram`, `items` = posts, `note`); `creatives/page.tsx` gains the two labels "Published Page posts" and "Instagram posts" in its kind map. No other screen change.

- [ ] **Step 1: Write the failing tests**

```ts
it("without the insights permissions, posts are imported and the source says which permission is missing", async () => {
  await sync(); // the demo connection has no read_insights or instagram_manage_insights
  const states = await sys((tx) => organicSourceStates(tx, brand));
  expect(states.map((s) => [s.platform, s.posts, s.withNumbers, s.note])).toEqual([
    ["facebook", 3, 0, "Organic numbers need the read_insights permission"], ["instagram", 3, 0, "Organic numbers need the instagram_manage_insights permission"]]);
});
it("with them, numbers are stored with their denominators, and a missing figure stays null", async () => {
  await grantScopes("read_insights", "instagram_manage_insights"); await sync();
  const [reel] = await db()`select n.reach, n.saves, n.clicks, n.unavailable from organic_numbers n join organic_posts p on p.id = n.post_id where p.source_id = 'demo_ig_rd_reel_1'`;
  expect(reel).toEqual({ reach: "8000", saves: "210", clicks: null, unavailable: ["clicks"] });
  expect((await db()`select count(*)::int as n from organic_numbers n join organic_posts p on p.id = n.post_id where p.source_id = 'demo_page_rd_pub_3'`)[0].n).toBe(1); // stored, every figure null
});
it("a permission refused late keeps what was imported and never reads as an empty library", async () => {
  await grantScopes("read_insights", "instagram_manage_insights"); await sync();
  await DemoAdapter.injectFault(db(), "p", { type: "permission_missing", permission: "instagram_basic" });
  await sync();
  const [ig] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "instagram");
  expect(ig).toMatchObject({ access: "missing_permission", posts: 3, withNumbers: 3, note: "Posts need the instagram_basic permission. Reconnect Meta and allow it." });
  expect((await db()`select count(*)::int as n from organic_posts where platform = 'instagram' and deleted_at is not null`)[0].n).toBe(0);
});
it("revoked access: the sources say so, the last success stays, and nothing is deleted", async () => {
  await sync(); const before = await db()`select last_success_at from organic_sources order by platform`;
  await DemoAdapter.injectFault(db(), "token_revoked", { type: "token_revoked" }); await sync();
  expect((await sys((tx) => organicSourceStates(tx, brand))).map((s) => [s.access, s.posts, s.note])).toEqual([
    ["revoked", 3, "Access was lost; reconnect Meta. What was imported is kept."], ["revoked", 3, "Access was lost; reconnect Meta. What was imported is kept."]]);
  expect(await db()`select last_success_at from organic_sources order by platform`).toEqual(before);
});
it("the extra permissions are asked for only on purpose", () => {
  expect(scopesFor([])).not.toContain("read_insights");
  expect(scopesFor(["manage"])).not.toContain("instagram_manage_insights");
  expect(scopesFor(["organic"])).toEqual(expect.arrayContaining(["read_insights", "instagram_manage_insights"]));
});
```

- [ ] **Step 2:** Run `TEST_DATABASE_URL=… npx vitest run tests/52-organic-sync.test.ts`. Expected: FAIL (`organicSourceStates` is not exported).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck`, then the same command with `tests/52-organic-sync.test.ts tests/51-organic-adapter.test.ts tests/06-auth-and-inbound.test.ts tests/16-google-signin-heartbeat.test.ts tests/17-creative-library.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "Organic numbers are fetched only with the permission for them, and each source says what it is missing".

---

# Joined track (after A7 and B4 are both on `feat/finish-sourcing`)

### Task J1: Organic candidates, ranked fairly, with an exploration route (brief step 7; decision 6)

**Files:**
- Create: `src/autopilot/organic-rank.ts`, `tests/53-organic-ranking.test.ts`
- Modify: `migrations/0016_organic_inventory.sql`, `migrations/rollback/0016_down.sql`, `src/autopilot/discovery.ts`, `src/cycle/evidence.ts`, `src/cycle/moves.ts`, `tests/31-cycle-moves.test.ts`

**Interfaces:**
- Consumes: `organic_posts`, `organic_numbers`, `organic_sources` (B2–B4); `CandidateLine`, `candidateVersion` (A1).
- Migration statement appended to 0016: `alter table discovery_candidates add column if not exists organic jsonb`.
- Produces from `organic-rank.ts` (pure):
  - `MIN_ORGANIC_REACH = 500n`, `MIN_PEERS = 3`, `AGE_BANDS = [7, 30, 90]` (days: up to 7, 8–30, 31–90, older), `EXPLORE_ONE_IN = 3`.
  - `interface OrganicSignal { format: OrganicFormat; ageDays: number; reach: bigint | null; engagements: bigint | null; saves: bigint | null; shares: bigint | null; clicks: bigint | null }`.
  - `type OrganicStanding = { route: "ranked"; score: number; peers: number; band: string; reach: bigint; clickRateBp: number | null; keepRateBp: number | null; engageRateBp: number | null } | { route: "explore"; reason: string }`.
  - `organicStanding(s: OrganicSignal, peers: OrganicSignal[]): OrganicStanding`. Peers are the brand's other posts of the same format and age band with reach of at least `MIN_ORGANIC_REACH`. Three rates, each null without its numerator: clicks, saves plus shares, and engagements, per reach. A post's percentile for a rate is `floor(100 × peers it is at least equal to / peers with that rate)`, compared by cross-multiplication in bigint; `score` is the mean of its available percentiles. Explore reasons: "No organic numbers yet", `` `Reach under ${MIN_ORGANIC_REACH}` ``, `` `Fewer than ${MIN_PEERS} comparable posts` ``.
  - `exploreSlots(open: number): number` is `Math.floor(open / EXPLORE_ONE_IN)`.
- `discovery.ts` `refreshCandidates`, for the `posts` source: every post row (promotable or published) is looked up in `organic_posts`; with a standing the row's `organic` column stores `{ signal, standing }` (bigints as strings), a ranked post adds `Math.floor(score × 0.3)` to its rank, and its reasons gain one sentence that starts "Organic:" ("Organic: ahead of 80% of 12 videos from the last 30 days (reach 4,200, 3.1% clicked)" or "Organic: no numbers yet, so it is tried on the exploration route"). The paid sentences ("Earlier ads with this post…", "Never promoted") stay as they are and stay separate. A post whose source is `revoked` or `missing_permission` is `blocked` with "Access to this Page was lost; reconnect Meta"; a deleted one with "The post is no longer on the Page". Blocked rows stay in `rankedCandidates`.
- `moves.ts`: `CandidateLine` gains `route: "ranked" | "explore"` (Drive lines are `ranked`) and `organic: { score: number | null; reach: string | null; summary: string } | null`. Slots: with `open` slots, `exploreSlots(open)` go to `explore` lines by rank and the rest to `ranked` lines by rank; a slot either side cannot fill goes to the other. A launch move's `metrics` gains `route` and `organic`; its amount is always the account's test amount. Nothing in the scaling or promotion sections reads `organic`.
- `evidence.ts`: fills `route` and `organic` from the candidate row; `DecisionEvidence.candidates[]` gains both.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/53 (pure)
const sig = (reach: number, clicks: number | null, o: Partial<OrganicSignal> = {}): OrganicSignal => ({ format: "video", ageDays: 10, reach: BigInt(reach), engagements: null, saves: null, shares: null, clicks: clicks === null ? null : BigInt(clicks), ...o });
it("posts are compared within the same format and age, on rates with a minimum reach", () => {
  const peers = [sig(1000, 10), sig(2000, 30), sig(5000, 100), sig(800, 40, { format: "image" }), sig(900, 50, { ageDays: 200 })];
  expect(organicStanding(sig(4200, 131), peers)).toMatchObject({ route: "ranked", peers: 3, band: "8–30 days", score: 100, clickRateBp: 311 });
  expect(organicStanding(sig(1_000_000, 2000), peers)).toMatchObject({ route: "ranked", score: 33 }); // huge reach, 0.2% clicked: behind two of three
  expect(organicStanding(sig(400, 399), peers)).toEqual({ route: "explore", reason: "Reach under 500" });
  expect(organicStanding({ ...sig(0, null), reach: null }, peers)).toEqual({ route: "explore", reason: "No organic numbers yet" });
  expect(organicStanding(sig(4200, 131, { format: "carousel" }), peers)).toEqual({ route: "explore", reason: "Fewer than 3 comparable posts" });
});
it("exploration takes one slot in three and never more", () => { expect([0, 1, 2, 3, 6].map(exploreSlots)).toEqual([0, 0, 0, 1, 2]); });
// tests/31
it("with three slots, two go to ranked candidates and one to an unseen post", () => {
  const lines = [...cands(3), { ...cands(4)[3], key: "post:new:o1", route: "explore" as const, rank: 9 }];
  expect(allowedMoves(input({ candidates: lines })).moves.map((m) => m.moveId)).toEqual(["launch_test:k1", "launch_test:k2", "launch_test:post:new:o1"]);
});
// tests/53 (database; organicBrand(), cycle settings with creativeSources ["posts"], grantScopes, sync, refreshCandidates)
it("a published post with strong organic numbers earns a test at the test amount and nothing else", async () => {
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  const m = e.allowedMoves.find((x) => x.proposed.sourceRef === "demo_page_rd_pub_1")!;
  expect(m).toMatchObject({ kind: "launch_test", proposed: { dailyBudgetMinor: "30000" }, metrics: { route: "ranked" } });
  expect(e.allowedMoves.filter((x) => x.kind !== "launch_test")).toEqual([]); // likes never raise a budget
  const c = e.candidates.find((x) => x.key.startsWith("post:demo_page_rd_pub_1:"))!;
  expect(c.why).toMatch(/Organic: .*reach 4,200/); expect(c.why).toMatch(/Never promoted/);
});
it("a post with no numbers is offered on the exploration route; one with no link stays visible with its reason", async () => {
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  expect(e.candidates.find((x) => x.key.startsWith("post:demo_page_rd_pub_3:"))).toMatchObject({ route: "explore" });
  const [noLink] = await db()`select status, blocked_reason from discovery_candidates where post_id = 'demo_page_rd_pub_2'`;
  expect(noLink).toEqual({ status: "blocked", blocked_reason: "The post has no link button to send people to the offer" });
});
it("two pages sharing a video are two candidates", async () => { /* secondPage(brand), sync, refreshCandidates: two rows, post_id demo_page_rd_pub_1 and demo_page_shop_pub_1, different asset_id */ });
it("revoked access blocks the source's candidates with the reason and keeps them listed", async () => { /* token_revoked, sync, refreshCandidates: status 'blocked', blocked_reason "Access to this Page was lost; reconnect Meta"; rankedCandidates still returns them */ });
```

- [ ] **Step 2:** Run `npx vitest run tests/53-organic-ranking.test.ts tests/31-cycle-moves.test.ts`. Expected: FAIL (`organic-rank.ts` does not exist).
- [ ] **Step 3:** Implement. `tests/31`'s `cands()` gains `route: "ranked", organic: null`.
- [ ] **Step 4:** Run `npx vitest run tests/53-organic-ranking.test.ts tests/31-cycle-moves.test.ts tests/22-autopilot-discovery.test.ts tests/32b-cycle-evidence.test.ts tests/48-revalidation.test.ts tests/49-candidate-key.test.ts tests/50-calendar.test.ts tests/52-organic-sync.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "Organic posts are ranked within their format and age, unseen ones get one slot in three, and organic numbers never raise a budget".

### Task J2: An Instagram post becomes an ad from its own media id (brief steps 7 and 9; decision 7)

**Files:**
- Create: `src/reuse/instagram.ts`, `tests/54-instagram-reuse.test.ts`
- Modify: `migrations/0016_organic_inventory.sql`, `migrations/rollback/0016_down.sql`, `src/meta/types.ts`, `src/meta/graph-adapter.ts`, `src/meta/demo-adapter.ts`, `src/autopilot/discovery.ts`, `src/cycle/moves.ts`, `src/cycle/cutoff.ts`, `src/cycle/revalidate.ts`, `src/launch/batch.ts`, `src/launch/publish.ts`, `src/autopilot/settings.ts`, `src/ui/cycle/setup.tsx`, `src/app/b/[brandId]/autopilot/actions.ts`, `docs/meta-capabilities.md`

**Interfaces:**
- Migration statements appended to 0016 (each constraint dropped `if exists` and added again, wider): `autopilot_settings.creative_sources <@ array['drive', 'posts', 'instagram']` (the default stays `{drive,posts}`, so the new source starts off); `discovery_candidates.source` and `discovery_tests.source` in `('drive', 'post', 'instagram')`; `alter table schedule_items add column if not exists source_ig_media_id text`, and `schedule_items_media_source` also accepts it. The rollback first deletes candidates and removes `instagram` from settings, then restores the narrow checks.
- `types.ts`: `CreativeSpec` gains `sourceInstagramMediaId?: string | null` ("Reuse an Instagram post as the ad from its own media id; needs `instagramUserId`. Never together with `objectStoryId`, `videoId` or `imageHash`."); `CreativeInfo` gains `sourceInstagramMediaId?: string | null`.
- `graph-adapter.ts` `createCreative`: with `sourceInstagramMediaId` the body is `{ object_id: spec.pageId, instagram_user_id: spec.instagramUserId, source_instagram_media_id: spec.sourceInstagramMediaId, call_to_action: { type: spec.ctaType, value: { link: spec.linkUrl } } }`; without `instagramUserId` it throws `MetaApiError("invalid", "An Instagram post needs the Instagram account it belongs to")`. `docs/meta-capabilities.md` lists this body as UNVERIFIED.
- `demo-adapter.ts` `createCreative`: with `sourceInstagramMediaId`, the media must exist as kind `ig_media`, not be `unavailable`, not have `eligible: false`, and belong to `spec.instagramUserId`; a spec that also names a post, video or image is invalid. Every creative it stores gains `sent: { objectStoryId, sourceInstagramMediaId, instagramUserId, pageId, videoId, imageHash, ctaType, linkUrl }` (null for what was not sent): the exact payload, for J3. `getCreative` returns `sourceInstagramMediaId`.
- Produces from `instagram.ts`:
  - `interface InstagramSource { postRowId: string; mediaId: string; igUserId: string; igName: string | null; pageId: string; format: OrganicFormat; productType: string | null; caption: string | null; eligible: boolean | null; ineligibleReason: string | null; fingerprint: string; access: string; deleted: boolean }`; `instagramSource(tx: Db, brandId: string, mediaId: string): Promise<InstagramSource | null>`.
  - `checkInstagramEligibility(tx: Db, brandId: string, src: InstagramSource, s: { adAccountId: string; pageId: string; igId: string | null; offerId: string; destinationUrl: string | null }, live: OrganicPost | PostGone | null): Promise<Eligibility>` (the `Eligibility` of `src/reuse/post.ts`; `live` null means "not yet checked with Meta", noted, as for posts). Reasons, in this order: the account is not granted to the brand or is not the offer's Instagram account → `` `This Instagram post belongs to ${igName ?? igUserId}, which is not the Instagram account mapped to this brand` ``; `access` not `ok` → "Access to this Instagram account was lost; reconnect Meta"; deleted or `live` missing → "Meta no longer returns this Instagram post"; format `other` or product type `STORY` → "Instagram stories can't be reused as ads here"; Meta's eligibility false → `` `Meta says this Instagram post can't be promoted: ${reason}` ``, and not true → "Meta has not confirmed this Instagram post can be promoted"; no approved `https` landing page → "The offer has no approved landing page for the ad's button"; the offer's dataset is not granted to the brand → "The offer's pixel is not mapped to this brand".
- `discovery.ts`: with `instagram` in `creativeSources`, `refreshCandidates` adds one candidate per Instagram media of a granted account: key `` `instagram:${mediaId}:${offerId}` `` for the in-scope offer whose `default_ig_meta_id` is that account (none: `blocked`, "No offer in scope uses this Instagram account"), `post_id` = the media id, `asset_id` null, ranked with `organicStanding`, `blocked` with the first eligibility reason. `candidateVersion` for `instagram` is `"instagram:" + organic_posts.fingerprint`, null when deleted or the source's access is not `ok`. `createTest` and `launchTest`: a `reuse` batch whose item has `source_ig_media_id`; Page and Instagram account from the offer; destination its first approved link. `testCreative` `req` gains `liveMedia?: OrganicPost | PostGone`.
- `moves.ts`: `CandidateLine.sourceType` and the stored `source_type` also allow `"instagram"`.
- `cutoff.ts` and `revalidate.ts`: an Instagram candidate is read live once before the launch (`getInstagramMedia`), compared by `organicFingerprint` (`SOURCE_CHANGED`) and by presence (`POST_GONE`), as a post is.
- `batch.ts` `refreshReadiness`: a row with `source_ig_media_id` follows the post branch, with "This Instagram post can't be used with these settings: …". `publish.ts`: `FolderPlan` ads gain `kind: "instagram"` with `ig_media_id`; `instagramCreative(l, adapter, a)` reads the media again (missing or not eligible: `MetaApiError("invalid", …)`), calls `createCreative` with `{ pageId, instagramUserId: l.ig_meta_id, sourceInstagramMediaId, ctaType: "LEARN_MORE", linkUrl: l.destination_url, primaryText: "", headline: "", description: "" }`, and reads it back: a creative whose `sourceInstagramMediaId` is not the chosen media fails the row. No upload call exists on this path.
- `setup.tsx`: one more tick box in the existing creative-sources list, "Instagram posts (reused as they are)", unticked by default; `saveSettings` and its action accept `instagram`.

- [ ] **Step 1: Write the failing tests** (`organicBrand()`, the cycle on as `cycleBrand()` sets it, `grantScopes`, `sync`)

```ts
it("Instagram is off until the owner ticks it", async () => {
  await sys((tx) => refreshCandidates(tx, brand));
  expect((await db()`select count(*)::int as n from discovery_candidates where source = 'instagram'`)[0].n).toBe(0);
});
it("a reel is offered, and a carousel Meta will not promote stays visible with its reason", async () => {
  await sys((tx) => saveSettings(tx, brand, { creativeSources: ["drive", "posts", "instagram"] }, "test")); await sys((tx) => refreshCandidates(tx, brand));
  const rows = await db()`select post_id, status, blocked_reason, asset_id from discovery_candidates where source = 'instagram' order by post_id`;
  expect(rows).toEqual([
    { post_id: "demo_ig_rd_carousel_1", status: "blocked", blocked_reason: "Meta says this Instagram post can't be promoted: This carousel has a product tag that can't be used in an ad (DEMO)", asset_id: null },
    { post_id: "demo_ig_rd_image_1", status: "eligible", blocked_reason: null, asset_id: null }, { post_id: "demo_ig_rd_reel_1", status: "eligible", blocked_reason: null, asset_id: null }]);
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
  expect(e.allowedMoves.some((m) => m.proposed.sourceRef === "demo_ig_rd_carousel_1")).toBe(false);
});
it("the reel becomes an ad from its own media id: no Facebook id is made up and nothing is uploaded", async () => {
  const a = await planAndRun(`instagram:demo_ig_rd_reel_1:${ids.offers.masterclass}`); // submit, publish, cutoff with countingFactory
  expect(a.action.execStatus).toBe("executed");
  const [cr] = await db()`select data->'sent' as sent from demo_meta_state where kind = 'creative' order by data->>'updated_time' desc nulls last limit 1`;
  expect(cr.sent).toEqual({ objectStoryId: null, sourceInstagramMediaId: "demo_ig_rd_reel_1", instagramUserId: "demo_ig_rd", pageId: "demo_page_rd", videoId: null, imageHash: null, ctaType: "LEARN_MORE", linkUrl: "https://rdmorales.example/masterclass" });
  expect(a.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
});
it("denied reuse: Meta refuses the creative, the launch fails once and nothing replaces the post", async () => {
  await DemoAdapter.injectFault(db(), "deny", { type: "write_invalid", op: "createCreative", times: 1, message: "This media can't be used in an ad" });
  const a = await planAndRun(`instagram:demo_ig_rd_image_1:${ids.offers.masterclass}`, NEXT);
  expect(a.action.execStatus).toBe("failed");
  expect(a.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(1);
  expect(a.writes.some((w) => /^(upload(Video|Image)|createAd):/.test(w))).toBe(false);
  expect((await db()`select state from discovery_tests where id = ${(a.action.receipt as { test_id: string }).test_id}`)[0].state).toBe("failed");
});
it("another brand's Instagram account, and access lost after the plan, are both refused", async () => {
  const src = (await sys((tx) => instagramSource(tx, brand, "demo_ig_rd_reel_1")))!;
  const e = await sys((tx) => checkInstagramEligibility(tx, brand, { ...src, igUserId: "ig_other", igName: "@other" }, { adAccountId: acct, pageId: "demo_page_rd", igId: "demo_ig_rd", offerId: ids.offers.masterclass, destinationUrl: "https://rdmorales.example/masterclass" }, null));
  expect(e.reasons[0]).toBe("This Instagram post belongs to @other, which is not the Instagram account mapped to this brand");
  const p = await planned(`instagram:demo_ig_rd_image_1:${ids.offers.masterclass}`, NEXT2);
  await DemoAdapter.injectFault(db(), "token_revoked", { type: "token_revoked" }); await sync();
  expect((await sys((tx) => revalidatePlans(tx, brand, at(NEXT2, "18:00")))).removed).toEqual([{ actionId: p.id, reason: expect.stringContaining("The post is no longer available") }]);
});
```

- [ ] **Step 2:** Run `npx vitest run tests/54-instagram-reuse.test.ts`. Expected: FAIL (`creativeSources` rejects `instagram`).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck`, then `npx vitest run tests/54-instagram-reuse.test.ts tests/51-organic-adapter.test.ts tests/52-organic-sync.test.ts tests/53-organic-ranking.test.ts tests/19-local-launch.test.ts tests/20-post-reuse-audiences.test.ts tests/34-cycle-cutoff.test.ts tests/40-autopilot-actions.test.ts tests/49-candidate-key.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: "An Instagram post is reused as an ad from its own media id after its eligibility is checked, and the source starts switched off".

### Task J3: Each valid source traced to the simulator's payload and one receipt (brief step 7; decision 8)

**Files:**
- Create: `tests/55-source-traces.test.ts`

**Interfaces:**
- Consumes: everything above, through the connector only: `handleRpc` with the routines `refresh_data`, `get_decision_evidence`, `submit_plan`, `publish_evening_review`, `run_cutoff` (copy the 15-line `routine()` helper of `tests/41`; do not import from a test file), and the library refresh through its own jobs (`startLibrarySync`, `drain` with `ORGANIC_KINDS`).

- [ ] **Step 1: Write the test** (one brand; `seedOrganicFixture`, `seedAudienceFixture`; sources `["posts", "instagram"]`; both insights scopes granted; one Manila day per source so each has an open slot)

```ts
const LINK = "https://rdmorales.example/masterclass";
it.each([
  ["a published Facebook post", "post:demo_page_rd_pub_1", { objectStoryId: "demo_page_rd_pub_1", sourceInstagramMediaId: null }],
  ["an eligible unpublished post", "post:demo_page_rd_dark_1", { objectStoryId: "demo_page_rd_dark_1", sourceInstagramMediaId: null }],
  ["an Instagram reel", "instagram:demo_ig_rd_reel_1", { objectStoryId: null, sourceInstagramMediaId: "demo_ig_rd_reel_1" }],
])("%s goes from the library to one ad and one receipt", async (_name, keyPrefix, sent) => {
  const day = nextDay();
  await routine(day, "12:00", "refresh_data");
  const ev = await routine(day, "12:05", "get_decision_evidence", { account: acct });
  const move = (ev.allowedMoves as Array<{ moveId: string; kind: string }>).find((m) => m.moveId === `launch_test:${keyPrefix}:${ids.offers.masterclass}`)!;
  expect(move, "the source is offered").toBeTruthy();
  expect(JSON.stringify(ev)).not.toMatch(/access_token|EAAB|paging/);
  expect((await routine(day, "12:05", "submit_plan", { account: acct, summary: "Test one source.", actions: [{ move_id: move.moveId }] })).rejected).toEqual([]);
  await routine(day, "20:00", "publish_evening_review");
  const m = countMeta(); await routine(day, "22:00", "run_cutoff");
  const [a] = (await plans(day))[0].actions;
  expect(a).toMatchObject({ execStatus: "executed", candidateKey: `${keyPrefix}:${ids.offers.masterclass}`, startAt: at(day, "22:30") });
  const r = a.receipt as { campaign: string; adset: string; ad: string; test_id: string; start: string; end: string };
  for (const id of [r.campaign, r.adset, r.ad]) expect(id).toBeTruthy();
  for (const op of ["createCampaign", "createAdSet", "createCreative", "createAd"]) expect(m.writes.filter((w) => w.startsWith(`${op}:`))).toHaveLength(1);
  expect(m.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
  const [ad] = await db()`select data->>'creative_id' as creative from demo_meta_state where kind = 'ad' and meta_id = ${r.ad}`;
  const [cr] = await db()`select data->'sent' as sent from demo_meta_state where kind = 'creative' and meta_id = ${ad.creative}`;
  expect(cr.sent).toEqual({ ...sent, instagramUserId: "demo_ig_rd", pageId: "demo_page_rd", videoId: null, imageHash: null, ctaType: "LEARN_MORE", linkUrl: LINK });
  expect(await db()`select count(*)::int as n from plan_actions where plan_id = ${a.planId} and receipt is not null`).toEqual([{ n: 1 }]);
  expect(await db()`select count(*)::int as n from discovery_tests where id = ${r.test_id} and state = 'scheduled'`).toEqual([{ n: 1 }]);
});
```

  The dark post already has a creative in the account (`lib_cr_dark_1`), which the launch reuses after reading it back: for that row the `createCreative` count is 0 and the creative the ad points at is `lib_cr_dark_1`, whose `story_id` is `demo_page_rd_dark_1` (assert that instead of `sent`).

- [ ] **Step 2:** Run `npx vitest run tests/55-source-traces.test.ts`. Expected: PASS if J1 and J2 are complete. Fix the owning module for a rule failure; change only fixture data when a source is not offered for a seed reason.
- [ ] **Step 3:** Commit the file: "Each valid source is traced through the connector to the creative Meta receives and one receipt".

### Task J4: The docs and the full gate (brief completion)

**Files:**
- Modify: `docs/daily-cycle.md`, `docs/creative-library-and-launch.md`, `docs/meta-capabilities.md`

- [ ] **Step 1:** Update `docs/daily-cycle.md`: section 4 (a new test needs the authorization's last day, ends on it at the latest, and "Too close to the last day…" when under three days are left); section 5 (the card's new line; a launch whose start has passed is skipped and offered again; nothing is moved later); "How a test is followed" (the Scheduled row: "starts at 10:30 PM on the plan's day"; one more sentence on a second approved audience); section 6 (a row "Revoke an account's authorization": nothing new is scheduled, tests already on Meta are named in one alert, Stop managed delivery pauses them); section 7 adds `migrations/rollback/0016_down.sql` then `0015_down.sql` before `0014_down.sql`, with what each removes; section 8 gains one row per new test file (`tests/49`–`55`) with its counts and drops "a test from a Facebook or Instagram post comes with part 2".
- [ ] **Step 2:** Update `docs/creative-library-and-launch.md`: a section "Published posts and Instagram" (what is imported and when, what a source's note means, the permissions asked for only on purpose, how organic numbers rank a post and that they only ever earn a test, the exploration slot, the Instagram tick box and what "reused as it is" means, what is refused and why); the "Needs a live, read-only check" list gains the three reads and the Instagram creative body. Update `docs/meta-capabilities.md` section 9 with anything J2 added.
- [ ] **Step 3:** Run `npm run typecheck && npm test && npm run build && npm run test:e2e`. Expected: all pass, no `it.fails` anywhere, `tests/41`'s multi-day case still last in its file. Record the counts in `docs/daily-cycle.md` section 8.
- [ ] **Step 4:** Commit the three files: "The docs describe sourcing from posts and Instagram and the calendar in the plan, with the checked counts".

---

## Coverage map

| Brief step | Pass case | Task and test |
| --- | --- | --- |
| 7 | A published FB post | B1 "the simulated Page lists its published posts…"; J1 "a published post with strong organic numbers earns a test…"; J3 row "a published Facebook post" |
| 7 | An eligible unpublished post | A2 "a post-only launch move reaches the launch with its asset" (the former `it.fails`); J3 row "an eligible unpublished post" |
| 7 | An IG reel | B1 "the simulated Instagram account lists a reel…"; J2 "the reel becomes an ad from its own media id…"; J3 row "an Instagram reel" |
| 7 | A non-promotable carousel | J2 "a reel is offered, and a carousel Meta will not promote stays visible with its reason" |
| 7 | Revoked access | B4 "revoked access: the sources say so…"; J1 "revoked access blocks the source's candidates…"; J2 "another brand's Instagram account, and access lost after the plan, are both refused" |
| 7 | Two pages sharing a video | B2 "two pages sharing a video stay two posts and two library rows"; J1 "two pages sharing a video are two candidates" |
| 7 | Duplicate pagination | B3 "duplicate pagination: an overlapping page doubles nothing, and a repeated cursor stops as partial without deleting" |
| 7 | A changed CTA | A3 "a changed call to action removes the launch at 6 PM", "a call to action changed on Meta after 6 PM is caught at 10 PM…" |
| 7 | Denied reuse | J2 "denied reuse: Meta refuses the creative…"; existing `tests/20` "unsupported and ineligible posts are refused with the reason; nothing can be approved" |
| 7 | Each valid source traced to the exact creative payload and one receipt | J3 (three rows) |
| 7 | One candidate key; no selection by asset alone; legacy only by unique match | A1 "one library row with two posts gives two launch moves…", "the plan action stores the key…"; A2 "two posts on one library row…", "an action stored without a key runs only when exactly one candidate matches"; A3 "a launch is judged on its own candidate…" |
| 7 | Unavailable source invalidates | A1 "a candidate whose post is no longer available is not offered"; A3 "a post deleted after the plan is not sent…" |
| 7 | Incomplete access is not an empty library; missing permission | B3 "a post gone from Meta is marked deleted only after a complete pass"; B4 "without the insights permissions…", "a permission refused late keeps what was imported…" |
| 7 | Fair ranking, minimum evidence, exploration, never scale on likes | J1 "posts are compared within the same format and age…", "exploration takes one slot in three…", "with three slots, two go to ranked candidates and one to an unseen post", "a published post with strong organic numbers earns a test at the test amount and nothing else" |
| 7 | Never a Facebook id from an IG id, never a re-upload | B2 "…an Instagram id is its own row and gets no library row"; J2 "the reel becomes an ad from its own media id…" |
| 8 | PHP 5,000, 20%, PHP 300: three tests, PHP 100 left | A4 "PHP 5,000 with 20% for tests and PHP 300 a slot…"; existing `tests/31` "funds exactly three PHP 300 tests at PHP 5,000/day and leaves PHP 100" |
| 8 | Respect all other caps | existing `tests/45` (cash ceiling), `tests/44` (per-account room), `tests/03` (ledger) |
| 8 | Full capacity | A4 "full capacity: no launch, and the hold says how much is left" |
| 8 | One existing commitment | A4 "one existing commitment: two tests, PHP 100 left" |
| 8 | Late publication | A5 `tests/41` "the midnight boundary…; the late launch is skipped, not moved"; A5 "a start under 15 minutes away is never moved…" |
| 8 | Revoked authority | A7 "revoked authority: nothing new is scheduled…"; existing `tests/34` "a revoked authorization means nothing is written" |
| 8 | Repeated post with a new eligible audience | A6 "the same post with a new approved audience is a separate one-variable test" |
| 8 | An identical duplicate | A6 "an identical duplicate is not offered again, today or tomorrow" |
| 8 | No owner date entry | A4 "the first submitted version stores start, end, commitment…"; A5 "the ad set starts and ends when the plan said…" (no test enters a date) |
| 8 | Persist start and end on the first version; show exact times and budget | A4 "the first submitted version stores…", "the card line gives exact Manila times…" |
| 8 | Authorization expiry; verified stop bound | A4 "a test ends on the authorization's last day; too close to it, or with no last day, none is offered"; A5 "a test whose window would outlive the authorization ends on its last day" |
| 8 | Reserve by account-local delivery date | A5 "the ad set starts and ends when the plan said, and its money is reserved on that account day" |
| 8 | Future tentative ideas create no spend | A4 "…ideas for later store nothing" (`nextUp`) |
| 8 | Prospecting and retargeting evidence separate | A6 "prospecting and retargeting are counted apart" |

Carried from Part 1 (Task A0):

| Fix | Test |
| --- | --- |
| A0.1 A live launch whose switch-on answer was lost is never declared "not happened" on a sync that started before the launch ended | `tests/34` "C1: a structure sync that listed the launch before its switch-on applied is not proof that it failed" |
| A0.2 Noon never offers a step 10 PM refuses; the hold names both settings | `tests/31` "the step is never more than the executor allows, and a hold names both settings"; `tests/34` "what noon offers under a smaller per-change limit, 10 PM accepts" |
| A0.3 The cutoff's refresh never crowds out pauses | `tests/34` "with under a minute left the cutoff starts no refresh: the pause runs and the increase waits" |

## Out of scope (Part 3)

- Brief steps 9 and 10: edit detection through Meta's activity log, decision records for holds, and the screens. The Creatives screen's organic column, thumbnails of Instagram posts on the action card, and any new control (a Revoke button) wait for it.
- A live check of the new reads and of the Instagram creative body. Part 2 proves them against the simulated twin only.
- Timing evidence for a better start slot: results are daily, so the earliest slot is always used.
- Creating new audiences from the cycle. A6 only reuses audiences a person already approved and Meta already created.
- The retired loop (`runCycle`, `advanceTests`, `startTests`): left as it is, never called by the cycle.
- Noted from Part 1's final re-review, not fixed here:
  - Two refresh flights can start from one dead flight (`src/cycle/freshness.ts:147-151`).
  - `settleGone` trusts the `not_found` class, which Meta also uses for "cannot be loaded due to missing permissions" (`src/meta/errors.ts:74`).
  - `closeFailedLaunch` flips a `scheduled` batch to `failed` on the idempotency path, and the `launch_failed` alert stays open after a lost-answer launch is confirmed live.
  - `migrations/rollback/0014_down.sql` cannot run twice.
  - The title of `tests/34-cycle-cutoff.test.ts:285-290` no longer matches what the case covers.
  - The planner's cooldown reads the settings' hours while the executor's reads the brand policy's (`src/domain/guards.ts:122`).

## Open points for the controller

1. **A real candidate key does not fit in a move id.** `PlanSubmission` caps `move_id` at 120 characters (`src/cycle/plans.ts:35`); `launch_test:drive:<uuid>:<uuid>:<uuid>` is 128. A1 raises the cap to 240. Test seeds hid this because their keys are short (`tests/cycle-helpers.ts:162`).
2. **There is no version field to store.** `library_assets` has only `content_sha256` for verified bytes (`migrations/0008_creative_library.sql:22`) and `PagePost` has no `updated_time` (`src/meta/types.ts:230-246`; adding it would put Track A in Track B's file). A1 derives the version instead: the video's `content_hash` plus the variant id for Drive, and a fingerprint of button, link, media and text for a post.
3. **A post launch could not pass even with its asset id.** A post row is ready only after a live check (`src/launch/batch.ts:161-165`) that only the `reuse_check` job makes (`batch.ts:424-426`), while a cycle test must be approved in the same transaction or not at all (`src/autopilot/discovery.ts:456-460`). A2 has the cutoff read the post once, before the transaction, and pass the answer in. This is one extra read per post launch at 10 PM.
4. **Old candidate rows are never cleaned.** `refreshCandidates` only upserts what it finds (`discovery.ts:187-194`), so a superseded copy stays `eligible`. The plan does not clean rows; it re-derives the version at noon, at 6 PM and at 10 PM and refuses a null one.
5. **A Drive launch could pick another copy, or ask the model for one.** `draftCopy` takes the newest variant of the video and drafts one when none exists (`src/launch/batch.ts:137-142`). A2 pins the candidate's own variant and fails with "The creative changed after the plan" instead.
6. **"30 minutes after the 10 PM run" leaves about 10 minutes of slack.** Meta's review lead is 15 minutes in our own rules (`batch.ts:360`, `batch.ts:468`). A launch reached after 10:15 PM is skipped as "Its start time passed before it could be sent", so `tests/41`'s 11:50 PM case no longer launches at 12:20 AM. Recommendation: keep the design's 10:30 PM; say so if 11:00 PM is preferred (one constant, `START_AFTER_CUTOFF_MINUTES`).
7. **The minimum test length is my choice.** `MIN_TEST_DAYS = 3`, the same three days a promotion's baseline needs. The design names no number.
8. **"The most the test can spend" uses the brand's per-test maximum.** With PHP 300 a day for 5 days and a PHP 1,200 brand maximum, the stored commitment is PHP 1,200, as `createTest` already caps it (`discovery.ts:420-421`). Meta may still spend up to 175% of a daily budget on one day; the cash ceiling keeps counting that separately.
9. **Decision 15 has no owner path to hang on.** `revoked_at` is set only when an authorization is replaced (`src/cycle/authorization.ts:92`); there is no revoke action or button, and nothing owner-driven writes to Meta on revoke. A7 takes the design's fallback: a `revokeCycleAuthorization` function that writes nothing to Meta and raises one alert naming the tests still scheduled, and the same alert when a replacement no longer covers them. It adds no button, because Part 2 may change only existing wording and fields. Until a button exists the function is reached only by tests. Recommendation: approve one "Revoke" button in Setup now, or take it in Part 3.
10. **Decisions 13 and 14 need a source of "approved audiences" the cycle does not have.** Every discovery test is broad today (`discovery.ts:473`). A6 treats as approved the audiences a person already approved in an audience test and Meta created, and offers a second audience only while the candidate's broad test is still open or winning. If the cycle should never test an audience on its own, drop that half of A6 and keep only the duplicate rule.
11. **The Graph contracts are from memory of the documentation, not verified.** The brief's SDK links were not fetched. Unverified against v27.0: the fields and permissions of `published_posts`, `boost_eligibility_info`, the insights metric names, and the creative body `{ object_id, instagram_user_id, source_instagram_media_id, call_to_action }`. The simulated twin fixes the neutral shape; B1 and J2 mark each as UNVERIFIED in `docs/meta-capabilities.md`.
12. **Instagram media get no library row in Part 2.** `library_assets.source` and `library_asset_keys.key_kind` are closed lists (`0008_creative_library.sql:17`, `:48`) and the Creatives page maps them by hand (`src/app/b/[brandId]/creatives/page.tsx:61-65`). An Instagram candidate therefore has no thumbnail on the review card until Part 3.
13. **Two builders cannot share one checkout or one database.** Typecheck would see the other track's half-written files, and vitest allows one process per database. Recommendation: Track B works in its own worktree on a side branch cut from the same commit, with `TEST_DATABASE_URL` pointing at `meta_ads_autopilot_b_test`, and is fast-forwarded onto `feat/finish-sourcing` before J1 (the file sets are disjoint, so the rebase cannot conflict). This bends "commits go on `feat/finish-sourcing`" for Track B until that merge; if that is not acceptable, run B after A.
14. **Track B touches more than `src/meta/*` and `src/library/*`.** It needs one line in `src/cycle/freshness.ts` (`ADAPTER_METHODS`, or nothing compiles), the job handler map, the OAuth scope set and its route, one link on Connections and two labels on Creatives. None is a Track A file.
15. **0016 is edited again in the joined track, and four checks are replaced, not added.** J1 and J2 append to 0016 instead of opening an 0017, because the design names only two migrations. `discovery_candidates.source`, `discovery_tests.source`, `autopilot_settings.creative_sources` and `schedule_items_media_source` are dropped and re-added wider; the rollback narrows them after removing Instagram rows.
16. **The ranking numbers are my choices.** Minimum reach 500, at least 3 comparable posts, age bands of 7, 30 and 90 days, an organic score worth up to 30 rank points, and one test slot in three for unseen posts. Each is one constant in `src/autopilot/organic-rank.ts`.
17. **Two card details stay as they are.** Every launch now has a start, so the card title always reads "Schedule a test of …" (`src/ui/cycle/labels.ts:46`). The card's optional Start input stays (`src/ui/cycle/action-card.tsx:133-137`); "no owner date entry" holds because no test and no default path uses it.
18. **A0.1 stamps the move, not the launch.** The fix reads the clock when the test becomes `unknown`, which every path does after the launch call has returned or thrown. Comparing with `launch_steps.updated_at` was not possible: it is stamped with SQL `now()` (`src/domain/launch.ts:208`, `:230`), not the application clock the sync stamps use. One effect: when a refresh is what first marks a test `unknown`, that same refresh's sync no longer counts, and the next one decides.
19. **A0.2 also holds when no per-change limit is set.** The executor refuses every increase then ("No increase limit set", `src/domain/budget.ts:364`), so the planner now holds with a reason instead of offering one. An authorization saved through the form always sets the percent limit (`src/cycle/authorization.ts:124`), so this only shows on hand-edited policies.
