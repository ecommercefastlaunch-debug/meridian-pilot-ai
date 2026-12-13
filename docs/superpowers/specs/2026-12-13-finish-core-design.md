# Finish Ads Pilot, Part 1: core fixes (design)

**Brief:** `docs/superpowers/specs/2026-12-13-finish-ads-pilot-brief.md` (RD's brief, verbatim). It is the binding spec.
**This document:** what an audit of `main` at dd41351 found, what Part 1 covers, and the decisions the brief leaves open.

## Scope

RD approved building the brief in three parts, core fixes first.

- **Part 1 (this plan): brief steps 1–6.** Reproduce the failures, protect limits and account isolation, connect delivery to test state, make each increase measurable, share one profit verdict, close the gap between noon and execution.
- Part 2 (later): steps 7–8 (Facebook and Instagram sourcing, the calendar inside the plan).
- Part 3 (later): steps 9–10 (reference capabilities, decision records and screens).

Out of Part 1, even where the brief mentions them inside steps 1–6:
- The post-only launch path (assetId lost). Part 1 only adds the failing/skipped regression test in step 1; the fix is step 7 (Part 2).
- External edit detection through Meta's activity log (step 9). Part 1 keeps the existing state-hash and 7-day manual-override protection, and adds the "current budget still equals what the increase set" check before a reverse.
- Any UI beyond the wording an existing card needs to stay true (step 10 is Part 3). Where step 5 says "and the UI", Part 1 makes existing screens read the shared verdict; it adds no new panels.
- RD's decisions on the brief: the "experiment cells" capability (step 9) is dropped; the order and cost import (step 10) is deferred.

## Audit findings (verified against dd41351)

Each is a defect to reproduce with a failing test first (step 1), then fix.

### A. Launched tests are never followed up (step 3)
- `runLaunch` (`src/cycle/cutoff.ts`) calls `testCreative` (`src/autopilot/discovery.ts`), which inserts a `discovery_tests` row in state `launching`, and `executeFolderBatch` creates the campaign, ad set and ad.
- Nothing in the cycle path writes `discovery_tests.campaign_meta_id`, `adset_meta_id`, `ad_meta_id` or `started_at`, or moves `launching` to `testing`. The only code that does is `advanceTests` (`discovery.ts`), called only by `runCycle` (`src/autopilot/loop.ts`), which is retired (`autopilot_cycle` maps to `retired` in `src/jobs/handlers/index.ts`).
- Consequences: `evidence.ts` only judges tests that have an ad set id; `judge` returns null when `started_at` is null; `moves.ts` skips `launching` tests. A cycle-launched test is never judged, paused at its limit or promoted, and stays in `FUNDED_STATES`, holding its slot forever.
- After a promotion executes, nothing sets `state = 'scaling'` (only `loop.ts` did). The test stays `ready_to_scale`, re-enters promotions from a stale `daily_budget_minor`, and never gets the marginal review.
- Promotion never touches the ad set's end time (`start + max_days`, set in `discovery.ts`), so a promoted winner stops delivering at the test's end date while the app thinks it is scaling.
- Tests hide this: `cycleSeed().discoveryTest` (`tests/cycle-helpers.ts`) inserts `testing` / `scaling` / `ready_to_scale` rows directly, and `tests/34` asserts a launched test stays `launching`.
- `advanceTests` has side effects that must never run in the cycle: it approves batches, creates pause proposals, and funds and launches queued tests.

### B. The 22:00 run acts on old evidence (step 6)
- The 18:00 recheck (`recheckPlans`, `src/cycle/refresh.ts`) and the cutoff's `liveCheck` compare only the object's `state_hash` and existence. Neither recomputes the profit maths. Worse purchases with an unchanged ad set still execute.
- `preflight` (`src/domain/guards.ts`) blocks every positive-spend action when the last successful `structure` or `insights` sync is older than `max_data_age_minutes` (default 180). The last regular refresh is 18:00, so at 22:00 the data is about 240 minutes old. Nothing in `src/jobs/scheduler.ts` syncs in between. Expected effect in production: every increase, launch and resume at 22:00 is blocked as stale; only pauses run. Not proven by a run: tests stamp `last_success_at` with the database's wall clock (`src/domain/sync.ts`, `now()`), and `tests/34` seeds it as fresh.
- `plans.ts` stores `dataAgeLimitMinutes` in each action's preconditions; nothing reads it.

### C. Planner and learning can disagree (step 5)
- Both call `marginal()` (`src/autopilot/economics.ts`) with the same options, but the planner (`src/cycle/moves.ts`) adds gates learning (`src/cycle/learning.ts`) lacks: incremental CPP within max CPP, minimum purchases, pooled CPP/ROAS floors, cooldown.
- `marginal` returns `expand` whenever incremental contribution is at least zero. Between max CPP and contribution-before-ads the planner holds while learning labels the decision `supported`. With `allowReverse` off, a losing change is `hold` in the planner and `contradicted` in learning.
- Windows differ: the planner uses an equal-length window ending the day before the last change; learning uses `decision.baseline` or 3 days.
- `marginal` uses floats for window scaling, `Math.round` for incremental CPP and `round2` for extra purchases.

### D. Increases are not recorded in a form that can be reviewed or reversed (step 4)
- Shapes of the old/new budget differ by writer: plan actions and cycle decisions store `{dailyBudgetMinor}`; proposal params and legacy decisions store a scalar string. `evidence.ts` accepts only a digit string, so every increase the cycle itself made reads as `previous = null` and can never be reversed (it holds with "not recorded").
- The cycle's "last change" is the latest executed proposal of any action on the ad set, not the last confirmed increase.
- The baseline is recomputed live each time, never frozen at decision time.
- A reverse does not check that the current budget still equals the value the increase set. Mitigations exist (7-day manual override after a Meta-side edit, state-hash precondition), but an older human edit can be overwritten.
- There is no stored "one unresolved increase per budget owner"; it is enforced only by live recomputation.

### E. Limits leak between accounts and are softer than they read (step 2)
- The per-test daily amount and the reserve are brand-level (`autopilot_settings`). `saveCycleAuthorization` (`src/cycle/authorization.ts`) overwrites `test_daily_minor` on every save, so saving account B changes account A's test amount. `cycle_authorizations` has no test-amount column.
- The full brand reserve is subtracted inside every account's scaling envelope (`moves.ts`), so two accounts count it twice.
- Execution uses the legacy path: `testCreative` calls `slotView(brand)`, which reads `testAllocationMinor` and a brand-wide committed sum with no account or currency filter. `createTest` rejects any account whose currency differs from the brand setting.
- Exposure (`src/domain/budget.ts`) is the sum of live daily budgets plus held reservations. It includes no actual spend and no allowance for Meta delivering above a daily budget on a given day.
- `lifetime_envelope_minor` is stored on the authorization and never enforced.
- A held reservation after an ambiguous write is never settled once the owner resolves the write.

### F. Already solid: keep, and pin with a regression test where one is missing
- Revalidation only removes or skips; it never substitutes or adds an action.
- `reserveBudget` takes an advisory lock per tenant and currency and locks the budget owner row; two increases cannot take one slot.
- A funding pause credits its saving only after the executor's readback confirms it.
- Claim-before-send plus "ambiguous is never retried" prevents double sends; `recoverDispatched` never resends.
- No refresh path writes to Meta.
- A failed review already keeps the ad set out of the next plan's increases (by recomputation).

## Decisions the brief leaves open

1. **Per-account amounts.** New columns on `cycle_authorizations` carry the test daily amount and the reserve. Backfill from `autopilot_settings` only when a brand has exactly one active authorization in the same currency; otherwise leave them null. A null test amount means no new test for that account, with the hold reason "Confirm the test amount for this account". The brand settings columns stay (read by the retired loop's tests) but the cycle stops reading or writing them.
2. **Hard cash ceiling.** `lifetime_envelope_minor` (a column of `policy_versions`; the authorization writes it on the account's policy version) becomes the enforced hard ceiling for the authorization period. Worst-case remaining liability = spend already delivered in the period, plus, for each managed budget owner that is live or scheduled, its daily budget times an overdelivery factor times its remaining delivery days (bounded by its end time, else by the authorization expiry). The factor is one named constant, documented in `docs/meta-capabilities.md` as Meta's published daily overdelivery allowance and marked "from documentation, not verified live". If a budget owner has no end time and the authorization has no expiry, the bound is not enforceable: block the new spend and say why. A null ceiling means no ceiling was authorized, which is not a block.
3. **Test lifecycle.** A new read-only `reconcileTests` replaces the useful half of `advanceTests`. It links ids from the verified schedule item, sets `started_at` from confirmed delivery start, and maps item status to test state. New test states `scheduled` (created on Meta, start in the future) and `unknown` (ambiguous write or readback failure) join the existing ones; `testing` means delivering. It runs in `refreshData` before ranking and after a verified receipt in the cutoff. It never approves, proposes, funds or launches.
4. **Promotion and the end date.** The promote action's reviewed payload states the end date change explicitly: the ad set's end time moves to the authorization's expiry (never beyond it). The owner sees it on the review card. If the adapter cannot change the end time, promotion is not offered and the hold says why.
5. **The increase record.** A new table keyed by the executed proposal: plan action, previous and new budget (integer minor units), effective timestamp from the receipt, account time zone, budget owner, offer economics version, attribution basis, creative, audience, frozen baseline window and totals, and a status (`unresolved`, `passed`, `held`, `reversed`, `expired`). One `unresolved` row per budget owner, enforced by a partial unique index.
6. **One verdict.** A single `assessIncrease` function returns the business verdict, the figures and the failed checks, with a version number. Planner, learning, the morning summary and the action card all consume it. Money comparisons are bigint or cross-multiplied; no float decides a verdict.
7. **Revalidation before execution.** At 18:00 and inside the cutoff before the first dispatch, each stored increase, promotion and launch is re-derived from current evidence with the same function the planner used. An action that is no longer offered is removed or deferred with the reason; nothing else about it changes. If the account's data is older than the limit, the cutoff runs one bounded, read-only sync for that account first. If that sync fails or times out, added exposure is blocked and the missing check is reported; authorized protective actions (pauses, decreases) still run.
8. **One time source.** Sync timestamps, freshness, reservations, plan expiry, attribution and execution all read the application clock (`appNow`) or an explicit `now`. `last_success_at` stops using the database's `now()`.

## Constraints that bind every task

Copied from the brief; they apply to every task.

- Use the simulated Meta adapter, synthetic data, a disposable local test database and a fake clock. Block outbound Meta traffic in tests. Fail if a live adapter is constructed, even with credentials present. No live smoke command, live spending, production data, secrets, deployment, remote migrations or destructive resets.
- Duet supplies the existing schedule and one noon selection per account. No cloud worker, second scheduler, extra AI planning pass, new model API dependency or reactivation of `runCycle`. Keep the eight Manila routines and their times. Never compress review, replay an expired day or bypass Duet consent.
- The model receives sanitized data and allowed move IDs. It never sees the Meta token, never calls Meta, sets executable amounts, grants authority or changes policy. Only the server re-derives, prices, authorizes and dispatches reviewed actions. Never expose a generic Graph tool.
- One owner-approved authorization governs the account, actions, managed scope, assets, currency, exposure, stop limits and expiry. Use the strictest applicable limit. Only the owner explicitly expands authority. Missing authority means zero new exposure.
- Never change, pause or add ads to unmanaged campaigns. Enforce management checks at selection and immediately before every write.
- Use additive migrations, tenant isolation, safe backfills, reversible flags and idempotency keys. Existing uncertain records stay on hold. Preserve history and pending disapprovals. All new spending capabilities start disabled. Never assume a numeric limit from a fixture.
- Revalidation only removes or defers reviewed actions. Never substitute a different ad, change a price or add a new executable action after review.
- Money is integer minor units (bigint). Round only for display.

## Step 5 fixtures (must pass exactly)

Equal mature windows; PHP 600 contribution before ads; PHP 200 retained target; PHP 400 maximum CPP; baseline PHP 3,000 and 10 purchases.

| After | Marginal CPP | Extra contribution | Verdict |
|---|---|---|---|
| PHP 4,000, 15 purchases | PHP 200 | PHP 2,000 | increase allowed if other checks pass |
| PHP 4,000, 12 purchases | PHP 500 (blended PHP 333.33) | PHP 200 | hold; never taught as success |
| PHP 4,000, 11 purchases | PHP 1,000 | −PHP 400 | reverse when authorized, else hold |
| PHP 4,000, 10 or fewer | none (never reported as zero) | no positive lift | reverse when authorized, else no further increase |

Also: exact equality at the limit, zero contribution, sub-cent boundaries, missing costs ("Profit unverified": bounded exploration only, no scaling), two offers in one account.

## Rollback

Migration `0014` adds columns and tables, and widens the `discovery_tests.state` check to allow `scheduled` and `unknown`. `migrations/rollback/0014_down.sql` drops what was added, maps those two states back to `launching` and restores the old check. No existing column changes meaning.

## Decisions made while planning

- The overdelivery factor is 175% of the daily budget for every remaining day, the stricter of the two figures in `docs/meta-capabilities.md`; Meta's weekly cap is not relied on.
- The frozen baseline is the last 3 complete, matured, covered account-local days.
- A held, reversed or expired increase ends automatic scaling of that ad set (the brief's "no second step until the first passes"). There is no retry rule.
- A winner promoted by a resume alone (never raised) can still get its first increase.
- Unknown writes settle by automatic read-back at each refresh; there is no owner "resolve" action.
- An offer with a CPP target but no verified costs is "Profit unverified": it can be tested, not scaled.
