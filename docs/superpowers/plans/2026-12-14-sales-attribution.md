# Sales Attribution (Meta spend matched to collected Pancake POS sales) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Read orders from Pancake POS, follow each until it is collected, canceled or returned, credit at most one ad per order from evidence on the order itself, and show spend, placed orders, kept purchases, net collected sales, collected CPP and collected ROAS per ad, audience, campaign and creative, without changing anything the live Autopilot reads or does.

**Architecture:** Two new folders. `src/pos/` talks to the provider (a GET-only Pancake client and a simulated shop) and owns the order ledger; `src/attribution/` owns Meta-side history, matching and the report readers. Webhooks are hints: the Vercel route only records "order X changed" and enqueues; every provider read happens in a job the Mac worker runs. One additive migration (0019) creates every table, so later tasks add no schema.

**Tech Stack:** Next.js App Router, TypeScript, Postgres (`postgres` tagged templates, row-level security by `brand_id`, role `mab_app`), zod, vitest (serial; for this run the database `meta_ads_autopilot_attr_test`, reset by `tests/global-setup.ts`), Playwright (for this run `meta_ads_autopilot_attr_e2e`), the simulated Meta adapter (`src/meta/demo-adapter.ts`) and a new simulated POS adapter (`src/pos/sim.ts`).

**Spec:** `docs/superpowers/specs/2026-12-14-sales-attribution-design.md` (the design; its "Controller rulings" R1–R8 override its own text) and `docs/superpowers/specs/2026-12-14-sales-attribution-brief.md` (the owner's brief and eight additions; the design's authority). Executors read both. Section numbers below (§) are the design's.

## Global Constraints

- **Read-only towards Meta and the shop.** No call that changes Meta or the shop. The Pancake client can only send `GET`; its host is the constant `https://pos.pages.fm/api/v1`. No purchase events are sent back to Meta. No new Meta call: two existing reads gain a field (§8.4).
- **Per-brand flag, default off.** No row in `attribution_settings` means off. Off: no screen shows anything new, no POS job calls the provider, the webhook answers 404 for that brand's hook, `tick` skips the brand.
- **Simulated adapters and synthetic, public-safe fixtures.** The repository is PUBLIC: no real name, id, phone number, domain, order or customer data in code, fixtures, docs or commit messages. Fixture ids are obviously fake (the constants in `tests/pos-helpers.ts`). Planted customer values in tests are marker strings only (`MARKER_NAME`, `MARKER_PHONE`, `MARKER_ADDRESS`, `MARKER_NOTE`, links under `https://shop.example/`), never realistic ones.
- **Zero outbound calls in tests (R3).** The fetch guard in `tests/setup-env.ts` refuses Meta, Pancake and Webcake hosts; `POS_LIVE_ADAPTER=forbidden` and `META_LIVE_ADAPTER=forbidden` stop a live client being built. Never run a live smoke command.
- **Secrets (R3).** The API key and the webhook secret never appear in a log line, an error text, a job's `last_error` or `result`, an alert, the audit log, an AI prompt, the browser, the chat or Notion. `api_key` (and any key passed in a query string) is stripped by log redaction. The key lives only in `pos_connections.key_ciphertext` (`encryptSecret`, the Meta-token helper in `src/lib/crypto.ts`); never in an environment variable. A page never renders the key back, not even its last characters. No secret ever travels in a URL, a redirect, a query string, a log line or a client-side store (no cookie, no local storage): the webhook secret is shown once, in the server-rendered page body, to an owner, and never again (Task 14 states the mechanism).
- **No customer data stored, ever:** name, phone, email, address, customer id, conversation id, staff names, notes, item text, the landing URL, `fbclid` itself, the raw payload.
- **Migration:** one additive migration `migrations/0019_sales_attribution.sql`, safe to run twice, with `migrations/rollback/0019_down.sql`, a guarded rollback that refuses to drop tables holding imported orders. 0018 is left to another branch (R6). Only Task 1 writes schema.
- **Tenant isolation on every new table:** `brand_id uuid not null references brands(id) on delete cascade`, row-level security enabled and forced, policy `brand_isolation`, grants to `mab_app` when the role exists, written as `0017_account_activity.sql` does. Jobs use `withSystem` and name the brand in each query; pages read through `brandRead`/`withBrandScope`. No query joins across brands.
- **R1/R7, what may enqueue what (exact rule).** Banned: a job that arms a FUTURE slot of itself (a `run_after` later than now chosen by the job). No `enqueue` call in `src/pos/` or `src/attribution/` passes `runAfter`. Allowed: an immediate continuation of the same unit of work (the next page or interval, `run_after` now, key `<own key>:+`). The queue's own requeue of the same job row on a 429 (`LaneDeferred` until `Retry-After`) is the existing throttle, not a new job. The full list:

  | Enqueuer | May enqueue |
  |---|---|
  | `tick` (inside the cycle refresh at 00:00, 06:00, 12:00, 18:00 Manila) | the current slot's `pos_reconcile`, `attr_snapshot`, `attr_tag_audit`, per enabled connection or brand |
  | Webhook | `pos_drain` (minute bucket) and the current slot's `pos_reconcile`; a hint without an order id: `pos_reconcile` with a 5-minute `hint` key |
  | Owner actions | connect and "Replace key": `pos_check`; "Sync now": `pos_reconcile` (`manual`, minute bucket); "Run again": `pos_diagnose`; confirm route and corrections: `attr_rematch` |
  | `pos_check` | `pos_diagnose` (first pass) or `pos_reconcile` (`check` key, after a key was replaced); it applies no snapshot |
  | `pos_diagnose` | `pos_backfill`, the current slot's `pos_reconcile`; `attr_rematch` (through the ledger, for the sampled orders) |
  | `pos_backfill`, `pos_drain` | their own immediate continuation; `attr_rematch` (through the ledger) |
  | `pos_reconcile` | its own immediate continuation ONLY when it stopped for its own time or page budget; `pos_backfill` and `pos_drain` when incomplete; `attr_rematch`; `attr_snapshot` |
  | Worker recovery (once at worker start, once each time the worker regains the database) | only the current slot's `pos_reconcile`, for enabled connections whose watermark is more than six hours old |
  | `attr_rematch`, `attr_snapshot`, `attr_tag_audit` | nothing |

  The worker's reaper still enqueues nothing (`tests/64` keeps asserting it). A window left pending for any other reason (page drift, a deferral, a failure, a contract stop, an unresolved order) waits for the next trigger (tick, webhook, Sync now, worker recovery) and is never re-enqueued by the job. Worker recovery never crashes the worker: without 0019, on a database error or on any other failure it logs the error's class and the loop starts anyway.
- **R4.** No change to `src/cycle/numbers.ts`, `src/cycle/increases.ts`, `src/cycle/evidence.ts`, `src/cycle/moves.ts`, `src/cycle/cutoff.ts`, the planner, the 10 PM run, limits or guards. New figures live in new modules that only screens, the chat's scoped aggregates and a future (separately approved) decision step may read. A test (Task 16) asserts the planner's and the 10 PM run's inputs are byte-identical with the feature on and off. Nothing new writes `tracking_health`, `crm_events`, `discovery_tests`, `plan_actions`, an authorization, a limit, or an alert of a kind a guard reads.
- **R5.** Ads made by hand in Ads Manager are read-only in every path (no tag edits, no creative edits, no republishing); their tracking is reported, never fixed. Existing-post ads keep their post id in every path; verifying their tagging is a read of what Meta already returns, never a write.
- **R8.** The authority switch is the owner's, never automatic. Confirming the sample amounts does NOT change `purchase_authority`; it stays `crm` until an owner presses the separate, confirmed control "Use Pancake for sales and profit", which can be switched back.
- **No new top-level page. No new scheduler, no cloud worker, no cron, no timer.** Setup is a panel on Connections; results appear on Home, Campaigns and Creatives; review is a drawer. A dashboard visit never calls the provider.
- **Edits to files another branch also changes (R6)** (`src/domain/sync.ts`, `src/library/sync.ts`, `src/meta/graph-adapter.ts`, `src/meta/demo-adapter.ts`, `src/meta/types.ts`, `src/jobs/handlers/index.ts`, `src/domain/retention.ts`; `src/jobs/queue.ts` and `src/cycle/refresh.ts` are not edited at all) stay small and additive: a registry line, a hook call, an added field.
- **Money** is bigint minor units with an ISO currency beside it. Only `src/pos/pancake/normalize.ts` may multiply or divide a provider amount. Currencies are never mixed. Ratios are ratios of totals; a zero denominator or incomplete input shows "unavailable" with the reason, never 0 and never infinity.
- **Wording.** Screens say "matched to", never "caused by". Status 16 is shown as "Collected (per POS status)".
- **Commits** go on `feat/sales-attribution`. Stage only the files the task names; never add `AGENTS.md`. Each message is the plain sentence the task gives, followed by the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Do not push.
- **Databases for this run.** Every vitest step uses `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test`; every browser-test step uses `E2E_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_e2e` and first checks that port 3201 is free (`lsof -i :3201` prints nothing; if it prints a process, stop and report, do not kill it). Never run against `meta_ads_autopilot_test` or `meta_ads_autopilot_e2e`: another session uses them. Browser tests run once, at the end of the task that names them.
- **Gate for every task:** `npm run typecheck` and the task's vitest file pass (`TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run <file>`; expected: every test passes, 0 failed). New test files are numbered from `tests/70-` (R6) and need no CI registration. When an assertion fails, fix the owning module or the test's seed data, never the rule.

## Review Focus

1. **The code is deployed before migration 0019 is applied (or after it is rolled back).** Library sync, structure sync, `tick`, launches, Home, the chat and retention must behave exactly as today, with no "relation does not exist". Every reader outside `src/pos/` and `src/attribution/` goes through `attributionInstalled`. Tested in Tasks 1, 4, 7 (tick and worker recovery), 13, 14, 15 and 16 with `without0019`.
2. **Two jobs apply the same order at the same time** (the worker runs 4 jobs at once: a drain beside a reconcile or a backfill), or two reconciles run for one shop. The newer snapshot wins, no event or adjustment is doubled, the second reconcile skips. Tested in Tasks 3 and 6.
3. **Orders placed between midnight and 8 AM Manila** (the previous day in UTC), and provider times written without a zone. They land on the right Manila day, the right ad-account day and the right six-hour slot. Tested in Tasks 2, 5 and 11.
4. **The feed stopped** (key refused, Mac off for days, a contract violation). Days after the watermark read "Orders not synced since <time>", never zero sales; CPP and ROAS for a window the feed does not cover are unavailable. Tested in Tasks 11 and 15.
5. **The owner repeats or corrects a setup step:** replaces the key, saves the form twice, presses Sync now repeatedly, or connects a shop another brand already connected. The webhook URL and secret survive a key replacement, there is still one connection and one job, and the refusal is in plain words. Tested in Tasks 5 and 14.

---

## Decisions where the design and the code differ

The design was checked against `9f32e2e`. Where it was wrong or silent, this plan decides:

1. **`RawOrder` is a parsed object, not text.** `parseLossless` (Node's reviver `context.source`) turns every integer token that is not a safe integer into its source digits, so ids survive; a number that cannot be kept exactly throws.
2. **The simulated shop needs storage and a call counter** the design's schema lacks: tables `pos_sim_state` and `pos_calls` are added to 0019. `pos_calls` (endpoint template and status only) is what proves "a second dashboard visit makes zero provider calls".
3. **"Enqueue the current slot's key" cannot restart anything once that slot's job has finished or failed.** "Sync now", a replaced key and an id-less hint use their own keys (`manual`, `check`, `hint`). `tick`, the webhook and worker recovery use the slot key, as R1 says. A reconcile claims `pos_connections.reconcile_started_at`, so two at once cannot run.
4. **Post-reuse and Instagram-reuse launches send no `url_tags` today** (`postCreative` and `instagramCreative` in `src/launch/publish.ts` pass none; §8.7 says they do). They are left exactly as they are, with the tag helper on or off; the tag audit shows them as "Not tracked". TELL RD.
5. **The whole-unit currency list is not in the design** ("PHP, VND and nine other currencies"). Version 1 normalises `PHP`, `PHP100`, `VND` and `VND100` only; any other code is `unknown_currency` (counted, never valued).
6. **No provider field for refunds, order kind or item prices is documented.** The field names are the constant `PANCAKE_FIELDS_V1` (marked UNVERIFIED); refunds are read from an array named by `contract.refundField` (default `refunds`); a return order is one with a non-empty `order_returned_ids`; exchange and replacement come only from `contract.kindRules`. Without refund evidence the order is "amount pending", never zero.
7. **Shop-level amount confirmation** is `pos_connections.money_confirmed_at`; no per-order `unconfirmed` state is written.
8. **The status map is the code constant `STATUS_MAP_V1`**; per-connection overrides are not built (none of the four uncertain codes affects kept purchases or money).
9. **Route classification** (`classifyRoute`) lives in `src/pos/route.ts` because the ledger stores `route_key`; per-connection route settings stay in `src/attribution/routes.ts`.
10. **"Check specific orders"** looks the typed numbers up in the ledger by `display_ref` and re-reads each by its id; a number not imported yet is reported as such (the adapter has no search).
11. **The import-graph test checks direct import specifiers.** `src/cycle/refresh.ts` reaches the new code only through `tick` and the sync hook, both of which load every `@/pos` and `@/attribution` module (including `attributionOn`) with a dynamic `import()`.
12. **The tag helper's switch has no screen in this build** (R2: "build it, leave it off"; §8.5 "can be left out of the first release"). `attribution_settings.tag_helper` is changed only by SQL, by the controller, with RD's go-ahead; no function, action or control sets it.
13. **Task cut:** 16 tasks instead of 13. Ingestion is split into connection (5), sync jobs (6) and triggers (7); readiness (12) is separate from reports (11) because the campaign screen needs it.

## File map

| Path | Responsibility | Task |
|---|---|---|
| `migrations/0019_sales_attribution.sql`, `migrations/rollback/0019_down.sql` | All schema; guarded rollback | 1 |
| `src/attribution/settings.ts` | The per-brand switch; `attributionInstalled` | 1 |
| `src/pos/jobs.ts`, `src/pos/jobs/<kind>.ts` (8 files) | Job registry; one handler per file | 1 (stubs), then 4, 5, 6, 9, 10 |
| `src/pos/types.ts`, `src/pos/pancake/{client,adapter,normalize}.ts`, `src/pos/sim.ts` | Provider contract, GET-only client, normaliser, simulated shop | 2 |
| `src/pos/route.ts`, `src/pos/status.ts`, `src/pos/money.ts`, `src/pos/ledger.ts` | Route classifier, stages, kept and retained value, `applyOrderSnapshot`, dirty set | 3 |
| `src/attribution/history.ts`, `src/attribution/tag-audit.ts` | Creative and audience history, known-ad lookup, tag audit | 4 |
| `src/pos/connect.ts`, `src/pos/keys.ts` | Connection store, encrypted key, adapter builder, job keys | 5 |
| `src/pos/sync.ts` | Backfill, reconcile, drain | 6 |
| `src/pos/schedule.ts` | `enqueuePosWork`, `recoverPosWork` | 7 |
| `src/server/pos-inbound.ts`, `src/app/api/pos/pancake/[hookId]/route.ts` | Webhook receiver | 8 |
| `src/attribution/{evidence,routes,match,crosswalk}.ts` | Id validation, route settings, rule v1, corrections, crosswalk | 9 |
| `src/pos/diagnostic.ts`, `scripts/pos-inspect.ts` | 30-order report, offline inspector | 10 |
| `src/attribution/{report,maturity,reconcile}.ts`, `src/demo/pos-example.ts`, `scripts/seed-pos-demo.ts` | Readers; the worked example as a seed | 11 |
| `src/attribution/readiness.ts` | Read functions for a later decision step | 12 |
| `src/domain/url-tags.ts` | The one tag builder | 13 |
| `src/pos/owner.ts`, `src/app/actions-pos.ts`, `src/ui/pos-panel-data.ts`, `src/ui/pos-panels.tsx` | Owner controls and the Connections panel | 14 |
| `src/ui/pos-data.ts`, `src/ui/pos-blocks.tsx`, `src/ui/unmatched-drawer.tsx`, `src/app/actions-attribution.ts` | Home, Campaigns, Creatives blocks and the drawer | 15 |
| `docs/sales-attribution.md`, `docs/sales-attribution-release.md` | Owner and release documentation | 16 |

Shared test files are written once and not edited again: `tests/pos-helpers.ts` (Task 1), `tests/pos-fixtures.ts` (Task 2). A later task keeps its own helpers in its own test file.

## Order, dependencies and parallel groups

| Task | Depends on | Can be built beside (no file in common) |
|---|---|---|
| 1 Schema, switch, registry, offline guard | — | — |
| 2 Provider contract | 1 | 4 |
| 3 Ledger | 2 | 5 (and 4 or 13 if open) |
| 4 Meta-side history and tag audit | 1 | 2, 3, 5 |
| 5 Connection store and key safety | 2 | 3, 4 (13 once 4 is merged) |
| 6 Backfill, reconcile, drain | 3, 5 | 7, 8, 9 |
| 7 Triggers: tick and worker recovery | 5 | 6, 8, 9 |
| 8 Webhook receiver | 3, 5 | 6, 7, 9 |
| 9 Matching | 3, 4 | 6, 7, 8 |
| 10 Diagnostic | 5, 9 | 11 |
| 11 Reports | 9 | 10 |
| 12 Readiness readers | 11 | 10 |
| 13 Tag helper | 1, 4 | any of 2, 3, 5 to 12 (never 4) |
| 14 Connections panel and owner controls | 4, 5, 8, 9, 10, 11 | 15 |
| 15 Home, Campaigns, Creatives, drawer | 11, 12 | 14 |
| 16 Chat, guards, retention, docs, release gate | all | — (last) |

Groups: after 1: **{2, 4}**; after 2: **{3, 5}** (and 13 once 4 is merged); after 3, 4 and 5: **{6, 7, 8, 9}**; after 9: **{10, 11}**, then 12; after 10 and 12: **{14, 15}**; then 16.

## Acceptance items: one owner each

| Id | Item | Task | Named test |
|---|---|---|---|
| A1.1 | Diagnostic tells apart missing ids, unresolved macros, unknown ads, conflicts, wrong shops, unknown currency | 10 | `A1.1 the diagnostic tells the classes apart` |
| A1.2 | Zero outbound calls in tests | 1 | `A1.2 Pancake and Webcake hosts are refused` |
| A2.1 | Ads A and B, same video, same page: two submissions match the intended ads | 9 | `A2.1 two submissions match their own ads` |
| A2.2 | A clean organic visit gets no paid credit | 9 | `A2.2 an organic order is unattributed` |
| A2.3 | Multi-page redirects | 9 | `A2.3 the order arrives with and without its tags` |
| A2.4 | Stale ids on repeat visits | 9 | `A2.4 an id of an ad that stopped delivering is a conflict` |
| A2.5 | Messenger handoff | 9 | `A2.5 a conversation alone earns nothing` |
| A2.6 | A reused post | 9 | `A2.6 a reused post credits the ad, else the post` |
| A2.7 | Offline tests apart from owner-approved checkout validation; no live spend | 16 | `A2.7 owner-run checks are documented apart and nothing here can go live` |
| A2.8 | One tag helper; macros intact; collisions detected | 13 | `A2.8 one builder, macros intact, collisions reported` |
| A3.1 | Duplicate webhooks | 8 | `A3.1 a duplicate delivery queues one read` |
| A3.2 | An older event after a refund | 8 | `A3.2 an older hint after a refund changes nothing` |
| A3.3 | A missed notification | 6 | `A3.3 a change with no hint is found by the reconcile` |
| A3.4 | A crash mid-page | 6 | `A3.4 a failure on page 2 resumes at page 2` |
| A3.5 | An old order updated today | 6 | `A3.5 an old order updated today is caught` |
| A3.6 | A temporary rate limit | 6 | `A3.6 a 429 defers the lane and uses no attempt` |
| A3.7 | Recovery equals one clean sync | 6 | `A3.7 recovery equals one clean sync` |
| A3.8 | A second dashboard visit makes zero provider calls | 15 | `A3.8 two visits, zero provider calls` (e2e) |
| A4.1 | Two shops with order 42 stay separate | 3 | `A4.1 two shops with order number 42 stay separate` |
| A4.2 | A 17-digit id round-trips exactly | 2 | `A4.2 a 17-digit id round-trips exactly` |
| A4.3 | Two ads, one video: two ad rows, one creative total | 11 | `A4.3 two ad rows, one creative total` |
| A4.4 | Tomorrow's creative change does not move yesterday's sales | 9 | `A4.4 a creative change tomorrow does not move yesterday's sales` |
| A4.5 | POS order + Webcake submission + Meta purchase = one order | 11 | `A4.5 four reports of one sale are one order` |
| A5.1 | The worked example | 11 | `A5.1 the worked example` |
| A5.2 | COD delivered day 2, collected day 5 | 3 | `A5.2 delivered on day 2, collected on day 5` |
| A5.3 | A prepaid refund | 3 | `A5.3 a prepaid refund` |
| A5.4 | Two partial refunds | 3 | `A5.4 two partial refunds` |
| A5.5 | A canceled order | 3 | `A5.5 a canceled order` |
| A5.6 | Shipping deductions | 3 | `A5.6 shipping is never subtracted twice` |
| A5.7 | Both PHP encodings | 2 | `A5.7 both PHP encodings give 129900 centavos` |
| A5.8 | A late refund revises its cohort, once in cash | 11 | `A5.8 a late refund revises its cohort once` |
| A6.1 | Home, Campaigns, Creatives, drawer, feed times, maturity | 15 | `A6.1 the four surfaces` (e2e) |
| A6.2 | The decision engine is unchanged | 16 | `A6.2 the planner's and the 10 PM run's inputs are identical` |
| A6.3 | Marginal CPP with its blocks | 12 | `A6.3 marginal CPP and what blocks it` |
| A6.4 | Repeated ingestion changes no totals | 6 | `A6.4 a second import changes nothing` |
| A6.5 | Shop totals reconcile or every difference is explained | 11 | `A6.5 buckets equal the shop's totals` |
| A6.6 | Per-brand rollback leaves CRM, Meta sync and stored orders alone | 16 | `A6.6 switching a brand off` |
| A6.7 | Offline suite, type check, build; release report | 16 | Release gate (Task 16, Steps 8 and 9) |

RD's additions: 1 hand-made and historical campaigns, read-only (Tasks 4, 9); 2 Pancake first (no Webcake connector in any task); 3 automatic 30-order report (10); 4 import once, webhooks, six-hourly, Mac recovery (6, 7, 8); 5 seven stages apart, no duplicate revenue (11); 6 reporting layer for later decisions (12, 16); 7 existing-post ads (4, 9); 8 separate branch (done).

---

### Task 1: Schema, switch, job registry, offline guard

**Depends on:** nothing.

**Files:**
- Create: `migrations/0019_sales_attribution.sql`, `migrations/rollback/0019_down.sql`, `src/attribution/settings.ts`, `src/pos/jobs.ts`, `src/pos/jobs/pos_check.ts`, `pos_diagnose.ts`, `pos_backfill.ts`, `pos_reconcile.ts`, `pos_drain.ts`, `attr_rematch.ts`, `attr_snapshot.ts`, `attr_tag_audit.ts`
- Modify: `src/jobs/handlers/index.ts` (import `POS_HANDLERS`; one line `...POS_HANDLERS,` at the end of `HANDLERS`), `src/lib/env.ts` (`POS_LIVE_ADAPTER: z.enum(["allowed", "forbidden"]).default("allowed")`), `tests/setup-env.ts`
- Test: `tests/70-attribution-schema.test.ts`, `tests/pos-helpers.ts`

**Interfaces:**
- Produces (`src/attribution/settings.ts`):
  ```ts
  export interface AttributionSettings { enabled: boolean; purchaseAuthority: "crm" | "pos"; tagHelper: boolean; maturityDays: number | null }
  export const ATTRIBUTION_OFF: AttributionSettings; // { enabled: false, purchaseAuthority: "crm", tagHelper: false, maturityDays: null }
  export async function attributionInstalled(db: Db): Promise<boolean>; // select to_regclass('public.attribution_settings') is not null; never throws
  export async function attributionSettings(db: Db, brandId: string): Promise<AttributionSettings>; // ATTRIBUTION_OFF when not installed or no row
  export async function attributionOn(db: Db, brandId: string): Promise<boolean>;
  export async function setAttributionEnabled(db: Db, brandId: string, on: boolean, actor: { id: string; role: Role }): Promise<void>; // owner only (AuthError otherwise); audit action "attribution.enabled" / "attribution.disabled"
  ```
- Produces (`src/pos/jobs.ts`): `export const POS_KINDS = ["pos_check","pos_diagnose","pos_backfill","pos_reconcile","pos_drain","attr_rematch","attr_snapshot","attr_tag_audit"] as const;` and `export const POS_HANDLERS: Record<(typeof POS_KINDS)[number], Handler>` (type-only import of `Handler` from `@/jobs/handlers`). Each `src/pos/jobs/<kind>.ts` exports `export const handler: Handler`; the stub returns `{ skipped: "not built yet" }`. Later tasks replace a stub's body and never touch `jobs.ts`.
- Produces (`tests/pos-helpers.ts`):
  ```ts
  export const SHOP_A = "900001", SHOP_B = "900002";
  export const CAMPAIGN_1 = "120210000000000001", ADSET_A = "120210000000000101", ADSET_B = "120210000000000102";
  export const AD_A = "120210000000000011", AD_B = "120210000000000022", POST_1 = "100000000000001_200000000000001";
  export const PLANTED_KEY = "PK_TEST_PLANTED_0000000000";
  export async function enableAttribution(brandId: string, ownerId: string): Promise<void>;
  export async function seedPosConnection(brandId: string, o?: { shopId?: string; status?: string; accounts?: string[]; moneyConfirmed?: boolean; watermarkAt?: Date; contract?: Record<string, unknown> }): Promise<{ id: string; hookId: string; hookSecret: string }>; // adapter 'sim', status 'active' by default, key = encryptSecret(PLANTED_KEY)
  export async function seedAd(brandId: string, account: string, o: { ad: string; adset: string; campaign: string; name: string; creative?: string; assetId?: string; isMultiAsset?: boolean; management?: "monitor_only" | "managed" }): Promise<{ assetId: string }>;
  // meta_objects (campaign, adset, ad; `on conflict do nothing` for the parents) + library_ads. `library_ads.asset_id` is `uuid not null references library_assets`: when `assetId` is absent it first inserts a `library_assets` row (kind 'video'); when `creative` is given it also inserts a `library_creatives` row (that asset, `is_multi_asset` from `isMultiAsset`) and sets the ad's `creative_meta_id`.
  export async function seedSpend(brandId: string, account: string, adId: string, date: string, spendMinor: bigint, o?: { impressions?: number; purchases?: number; currency?: string; historySince?: string }): Promise<void>;
  // insights_daily level 'ad'; `impressions` defaults to 1000, `currency` to 'PHP'. With `historySince` it also upserts `sync_state` (kind 'insights', `last_success_at = now()`, `cursor = {"historySince": "<date>"}`), which is what `historyFrom` reads.
  export async function without0019(fn: (tx: Tx) => Promise<void>): Promise<void>; // one transaction: runs 0019_down.sql (begin/commit stripped) after `delete from pos_orders`, then fn, then always rolls back.
  // Its transaction holds exclusive locks on the 21 tables: inside it call ONLY functions that take the passed `tx`. Anything that opens its own connection (`withSystem`, `withBrandScope`, `brandRead`, `tick`, `drain`) would wait forever. Say so in a comment on the helper.
  ```

**Schema (0019).** Create every table of §6.1 with the columns and unique indexes written there, `create table if not exists` and `add column if not exists` throughout, every one with `brand_id`. That is 21 tables: the 19 of §6.1 (`attribution_settings`, `pos_connections`, `pos_shop_accounts`, `pos_brand_rules`, `pos_routes`, `pos_orders`, `pos_order_status_events`, `pos_order_adjustments`, `pos_order_links`, `pos_order_evidence`, `pos_order_matches`, `pos_order_xref`, `pos_sync_intervals`, `pos_order_refresh`, `pos_diagnostic_runs`, `pos_cost_inputs`, `attr_ad_creative_history`, `attr_adset_audience_history`, `attr_tag_audit`) plus `pos_sim_state` and `pos_calls`. Every foreign key to `pos_orders` or `pos_connections` is `on delete cascade`. Additions and exact values this plan fixes:
- `pos_connections`: add `key_saved_at timestamptz`, `reconcile_started_at timestamptz`, `hints_without_id int not null default 0`, `hints_wrong_shop int not null default 0`, and `pending_secret_ciphertext text`, `pending_secret_key_version int` (the webhook secret, encrypted, held only until an owner has seen it once: Tasks 5 and 14).
- `attr_tag_audit`: unique `(brand_id, ad_account_meta_id, ad_meta_id)` (the audit upserts). `attr_ad_creative_history`: unique partial index `(ad_account_meta_id, ad_meta_id) where valid_to is null`; `attr_adset_audience_history`: unique partial index `(ad_account_meta_id, adset_meta_id) where valid_to is null` (one open row each, whatever runs at once). `status_code` is checked against: `key_refused`, `ip_not_allowed`, `permission_missing`, `locked`, `ids_not_as_documented`, `contract_violation`, `unreachable`.
- `pos_orders`: add `time_state text not null default 'ok' check (time_state in ('ok','unparsed'))`.
- `pos_order_matches.state` check: `matched`, `partial_level`, `post_only`, `non_meta`, `unattributed`, `unknown_ad`, `conflict`, `not_a_purchase`, `route_disabled`, `needs_brand`.
- `pos_sync_intervals.kind` check: `sample`, `backfill`, `incremental`, `count_check`.
- `pos_order_refresh.reason` check: `hint`, `partial`, `ambiguous`, `unresolved`, `late_refund`.
- New `pos_sim_state (brand_id, connection_id uuid references pos_connections(id) on delete cascade, kind text, key text, data jsonb not null, primary key (connection_id, kind, key))`.
- New `pos_calls (id bigserial primary key, brand_id, connection_id, at timestamptz not null default now(), endpoint text not null check (position('?' in endpoint) = 0), http_status int)`.
- `alter table library_creatives add column if not exists url_tags text`.
- The RLS block of 0017 over the 21 tables, listed by name in its array.

**Rollback (0019_down.sql).** In one transaction: if `pos_orders` exists and holds a row, `raise exception 'Imported orders exist; this rollback would delete them. Keep migration 0019.'`; else drop the column and every table, and `delete from schema_migrations where name = '0019_sales_attribution.sql'`. Header comment: roll back newest first, this file before `0017_down.sql`.

**Fetch guard (`tests/setup-env.ts`).** Add `process.env.POS_LIVE_ADAPTER = "forbidden"` and a second pattern, `const POS_HOST = /(^|\.)(pages\.fm|pancake\.[a-z]{2,}(\.[a-z]{2})?|webcake\.[a-z]{2,}(\.[a-z]{2})?)$/`, rejected with `Outbound POS traffic is blocked in tests: <host>`.

- [ ] **Step 1: Write the failing tests** in `tests/70-attribution-schema.test.ts`:

```ts
it("A1.2 Pancake and Webcake hosts are refused", async () => {
  for (const u of ["https://pos.pages.fm/api/v1/shops/1/orders", "https://pos.pancake.ph/x", "https://docs.pancake.biz/x", "https://api.webcake.io/x"])
    await expect(fetch(u)).rejects.toThrow("Outbound POS traffic is blocked in tests");
  await expect(fetch("https://graph.facebook.com/v24.0/me")).rejects.toThrow("Outbound Meta traffic is blocked in tests");
  expect(process.env.POS_LIVE_ADAPTER).toBe("forbidden");
});
it("the switch is off until an owner turns it on", async () => {
  expect(await sys((tx) => attributionSettings(tx, brand))).toEqual({ enabled: false, purchaseAuthority: "crm", tagHelper: false, maturityDays: null });
  await expect(sys((tx) => setAttributionEnabled(tx, brand, true, { id: ids.users.operator, role: "operator" }))).rejects.toBeInstanceOf(AuthError);
  await sys((tx) => setAttributionEnabled(tx, brand, true, { id: ids.users.owner, role: "owner" }));
  expect(await sys((tx) => attributionOn(tx, brand))).toBe(true);
  expect(await sys((tx) => attributionOn(tx, ids.brands.shop))).toBe(false);
  expect((await db()`select action from audit_log where brand_id = ${brand} and action like 'attribution.%'`).map((r) => r.action)).toEqual(["attribution.enabled"]);
});
```
  Also, each as one test: `every new table is isolated by brand` (the test holds the 21 names in an array and asserts exactly those 21 have policy `brand_isolation`, `relrowsecurity` and `relforcerowsecurity`; after `seedPosConnection(brand)`, `withBrandScope([ids.brands.shop])` counts 0 rows in `pos_connections` and `withBrandScope([brand])` counts 1); `0019 can run twice` (the file's body runs again inside a rolled-back transaction without error); `rollback refuses over imported orders` (one `pos_orders` row inserted: rejects with the exact message above, tables still present); `rollback drops everything when no order exists` (inside a rolled-back transaction: no table left, `library_creatives.url_tags` gone, the `schema_migrations` row gone); `every POS job kind is registered` (`POS_KINDS.every((k) => typeof HANDLERS[k] === "function")`); `the seed helpers satisfy the mirror's own constraints` (`seedAd` without `assetId` leaves one `library_assets` and one `library_ads` row; `seedSpend` with no options stores `impressions` 1000; with `historySince: "2026-10-01"`, `historyFrom(tx, brand, [acct])` returns `"2026-10-01"`); **Review Focus 1** `without 0019 the switch reads off` (`without0019(async (tx) => { expect(await attributionInstalled(tx)).toBe(false); expect(await attributionSettings(tx, brand)).toEqual(ATTRIBUTION_OFF); })`).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/70-attribution-schema.test.ts`. Expected: FAIL (modules and tables missing).
- [ ] **Step 3: Write the migration and its rollback** as specified above.
- [ ] **Step 4: Write `src/attribution/settings.ts`, the registry and the eight stubs; add the registry line, the env key and the guard.**
- [ ] **Step 5: Write `tests/pos-helpers.ts`** with the signatures above.
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/70-attribution-schema.test.ts tests/42-offline-guard.test.ts tests/27-cycle-migration.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit**

```bash
git add migrations/0019_sales_attribution.sql migrations/rollback/0019_down.sql src/attribution/settings.ts src/pos/jobs.ts src/pos/jobs src/jobs/handlers/index.ts src/lib/env.ts tests/setup-env.ts tests/pos-helpers.ts tests/70-attribution-schema.test.ts
git commit -m "Migration 0019 adds the sales attribution tables, switched off for every brand" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Provider contract (client, normaliser, simulated shop, redaction)

**Depends on:** 1. **Parallel with:** 4.

**Files:**
- Create: `src/pos/types.ts`, `src/pos/pancake/client.ts`, `src/pos/pancake/adapter.ts`, `src/pos/pancake/normalize.ts`, `src/pos/sim.ts`, `tests/fixtures/pos/orders.json` (synthetic), `tests/pos-fixtures.ts`
- Modify: `src/lib/log.ts` (two patterns)
- Test: `tests/71-pos-provider.test.ts`

**Interfaces:**
- Consumes: `env().POS_LIVE_ADAPTER` (Task 1).
- Produces (`src/pos/types.ts`):
  ```ts
  export type Minor = bigint & { readonly __minor: unique symbol };
  export type RawOrder = Record<string, unknown> & { readonly __raw?: never }; // only ever built by parseLossless
  export interface PosShopInfo { shopId: string; label: string; currencyRaw: string | null }
  export interface PosListQuery { basis: "inserted_at" | "updated_at"; from: Date; to: Date; page: number; pageSize: number; newestFirst?: boolean }
  export interface PosListPage { orders: RawOrder[]; page: number; totalPages: number; totalEntries: number }
  export interface PosAdapter { shopInfo(): Promise<PosShopInfo>; listOrders(q: PosListQuery): Promise<PosListPage>; getOrder(orderId: string): Promise<RawOrder | null> }
  export interface PosHooks { afterCall?(endpoint: string, httpStatus: number): Promise<void> }
  export type PosErrorKind = "auth" | "ip" | "permission" | "locked" | "rate" | "server" | "timeout" | "bad_json" | "redirect" | "other";
  export class PosApiError extends Error { readonly status: number; readonly errorCode: number | null; readonly endpoint: string; readonly kind: PosErrorKind; readonly retryAfterMs: number | null }
  export interface KindRule { field: string; equals: string; kind: "return" | "exchange" | "replacement" }
  export interface NormalizeCtx { shopId: string; kindRules: KindRule[]; refundField: string; prepaidVerified: boolean }
  export interface NormalizedOrder {
    externalId: string; displayRef: string | null; systemRef: string | null; kind: "sale" | "return" | "exchange" | "replacement" | "unknown";
    statusCode: number | null; removed: boolean; placedAt: Date | null; sourceUpdatedAt: Date | null; timeState: "ok" | "unparsed";
    statusHistory: Array<{ code: number; at: Date | null }>;
    currency: string | null; currencyRaw: string | null; moneyState: "ok" | "unknown_currency" | "bad_amount";
    amounts: { merchandise: Minor | null; discount: Minor | null; shippingCharged: Minor | null; total: Minor | null; codDue: Minor | null; prepaid: Minor | null; courierFee: Minor | null };
    refunds: Array<{ id: string; amount: Minor; at: Date | null }>; rawAmounts: Record<string, string | null>; paymentKind: "cod" | "prepaid" | "mixed" | "unknown";
    evidence: { adId: string | null; utmSource: string | null; utmMedium: string | null; utmCampaign: string | null; utmTerm: string | null; utmContent: string | null; postId: string | null; pageId: string | null; hasConversation: boolean; hasFbclid: boolean; linkHost: string | null; sourceLabel: string | null; tags: string[] };
    relatedExternalIds: string[]; fieldsSeen: string[]; payloadSha256: string;
  }
  ```
  `PosApiError.message` is our own wording, `Pancake ${endpoint} failed: ${kind}`; the error carries no URL, no `cause` and never the provider's `message`.
- Produces (`src/pos/pancake/normalize.ts`): `NORMALIZER_VERSION = 1`; `PANCAKE_FIELDS_V1` (below); `parseLossless(text: string): unknown`; `normalizeMoney(amount: unknown, currencyRaw: unknown): { minor: Minor; currency: string } | { state: "unknown_currency" | "bad_amount" }`; `parsePosTime(v: unknown): Date | null`; `normalizeOrder(raw: RawOrder, ctx: NormalizeCtx): NormalizedOrder | { refused: "wrong_shop" | "no_id" }`.
- Produces (`src/pos/pancake/client.ts`): `PANCAKE_BASE = "https://pos.pages.fm/api/v1"`; `POS_LIVE_ADAPTER_FORBIDDEN = "A live Pancake client cannot be constructed here"`; `class PancakeClient { constructor(o: { shopId: string; apiKey: string; hooks?: PosHooks; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }); get(endpoint: "/shops/{shop}" | "/shops/{shop}/orders" | "/shops/{shop}/orders/{order}", params?: Record<string, string>, orderId?: string): Promise<unknown> }`. The constructor throws `POS_LIVE_ADAPTER_FORBIDDEN` when `POS_LIVE_ADAPTER` is `forbidden` and no `fetchImpl` is given. `class PancakeAdapter implements PosAdapter` (`adapter.ts`) wraps it.
- Produces (`src/pos/sim.ts`): `class SimPosAdapter implements PosAdapter { constructor(db: Db, connectionId: string, hooks?: PosHooks) }` and the test control surface
  ```ts
  export type SimFault = { type: "rate_limit"; times: number; retryAfterS?: number } | { type: "server_error"; times: number; atPage?: number } | { type: "locked"; times: number }
    | { type: "forbidden"; code: 105 | 114 } | { type: "page_shift"; atPage: number; insert: Record<string, unknown> } | { type: "detail_404"; orderId: string } | { type: "window_ignored" };
  export const SimShop: {
    info(db: Db, connectionId: string, i: PosShopInfo): Promise<void>;
    put(db: Db, connectionId: string, order: Record<string, unknown>, o?: { listOmits?: string[] }): Promise<void>; // upsert by id; list and detail serve the latest
    fault(db: Db, connectionId: string, f: SimFault): Promise<void>; clearFaults(db: Db, connectionId: string): Promise<void>;
  };
  ```
  The simulated shop stores its state in `pos_sim_state`, filters lists by the query's basis and window, pages by `pageSize`, and raises the same `PosApiError` kinds the live client does.
- Produces (`tests/pos-fixtures.ts`): `order(o: Partial<Record<string, unknown>> & { id: string }): RawOrder` (a synthetic Pancake order with sensible defaults: `shop_id` `SHOP_A`, `order_currency` `"PHP"`, `status` 0, `inserted_at`/`updated_at` zone-less UTC), `NCTX_A: NormalizeCtx`, `BIG_ID = "12345678901234567"`.

**Rules the implementer cannot infer.**
- Client: `GET` only (no other method exists on the class); `redirect: "error"`; `AbortSignal.timeout(20_000)`; the key is appended to the URL in one place, at the `fetch` call, and the URL string never leaves that function; at least 200 ms between two calls of one client (under five reads a second); `startDateTime`/`endDateTime` are Unix seconds, `updateStatus` is the basis, `include_removed=1` on every list. Status to kind: 403 with `error_code` 105 → `auth`, 114 → `ip`, other 403 → `permission`; 109 → `locked`; 429 or `error_code` 106 → `rate` with `retryAfterMs` from `Retry-After` (minimum 1,000); 5xx → `server`; abort → `timeout`; a redirect → `redirect`; unparseable body → `bad_json`.
- `parseLossless`: a reviver whose third argument's `source` is read (cast the reviver's type; TypeScript's lib may not declare it). An integer token that is not a safe integer becomes its source digits as a string; a non-integer number that does not equal its source, or a missing `source` on an unsafe number, throws `PosApiError` kind `bad_json`.
- `PANCAKE_FIELDS_V1` (names UNVERIFIED; the fixture file is the offline contract): id `id`; display `display_id`; system `system_id`; shop `shop_id`; status `status`; history `status_history[].{status,updated_at}`; placed `inserted_at`; updated `updated_at`; currency `order_currency`; merchandise `total_price_after_sub_discount`, else `total_price` minus `total_discount` (an absent discount is 0; when both `total_price_after_sub_discount` and `total_price` are absent, merchandise is null and the order is "amount pending": a missing amount is never zero); discount `total_discount`; shipping charged `shipping_fee`; COD due `cod`, else `money_to_collect` (`money_to_collect` is only ever COD due); prepaid `prepaid`, else `transfer_money`; courier fee `partner_fee`; `amounts.total` is computed, merchandise plus shipping charged (null when merchandise is null); evidence `ad_id`, `p_utm_source`, `p_utm_medium`, `p_utm_campaign`, `p_utm_term`, `p_utm_content`, `post_id`, `page_id`; conversation `conversation_id` (kept only as a boolean); link `link` (host, the five allow-listed `utm_*` parameters used only where the matching `p_utm_*` is empty, and whether `fbclid` is present; the URL is then discarded); source `order_sources_name`; tags `tags[].name` (each cut to 40 characters, at most 20); related `order_returned_ids`.
- Money (§6.3, narrowed by decision 5): `PHP` ×100; `PHP100` as is; `VND` as is; `VND100` ÷100 only when it divides exactly; any other or missing code → `unknown_currency`. An amount is accepted as an integer JSON number or a string of digits; anything else → `bad_amount`.
- Times: parsed as UTC with or without `Z`; anything else → `null` and `timeState: "unparsed"`; never "now".
- Kind: `return` when `order_returned_ids` is non-empty; else the first matching `ctx.kindRules` entry; else `sale`.
- Payment kind: `cod` when COD due > 0 and prepaid is 0 or absent; when a prepaid amount is present and `ctx.prepaidVerified` is false → `unknown`; verified: `prepaid` when it is at least merchandise plus shipping charged (`amounts.total`), else `mixed`.
- `tests/fixtures/pos/orders.json` is an array of exactly 30 synthetic list rows, and Tasks 10 and 16 count on this composition: 15 form orders (`link` under `https://shop.example/`, no `conversation_id`) whose `ad_id` and `p_utm_content` are both `AD_A` (8 rows) or both `AD_B` (7 rows), one of the 15 with `order_currency` `"XXX"`; 3 form orders with a link and no id; 2 form orders with `p_utm_content` `"{{ad.id}}"` and no `ad_id`; 1 form order with `ad_id` `"abc"`; 2 form orders with `ad_id` `"120210000000000901"` and `"120210000000000902"` (never seeded in a mirror); 2 form orders with `ad_id` `AD_A` and `p_utm_content` `AD_B`; 1 order with `order_sources_name` `"Shopee"`; 3 orders with no link, no utm and no conversation; 1 row whose `shop_id` is `SHOP_B`. Ids are `"9000000000000001"` to `"9000000000000030"`, `display_id` `"10401"` to `"10430"`, `shop_id` `SHOP_A` on the other 29, every row with a timed `status_history`. Every row also carries the planted fields `bill_full_name: "MARKER_NAME"`, `bill_phone_number: "MARKER_PHONE"`, `shipping_address: { full_address: "MARKER_ADDRESS" }`, `note: "MARKER_NOTE"`.
- `src/lib/log.ts`: add `api_key|apikey|key_ciphertext|hook_secret` to `SECRET_KEYS`; replace the signed-URL pattern with `/([?&][\w.-]*(?:access_token|X-Amz-Signature|X-Amz-Credential|signature|sig|token|key|secret)[\w.-]*=)[^&\s"]+/gi` (group 1 stays the prefix that ends in `=`).

- [ ] **Step 1: Write the failing tests** in `tests/71-pos-provider.test.ts`:

```ts
it("A5.7 both PHP encodings give 129900 centavos", () => {
  expect(normalizeMoney(1299, "PHP")).toEqual({ minor: 129900n, currency: "PHP" });
  expect(normalizeMoney(129900, "PHP100")).toEqual({ minor: 129900n, currency: "PHP" });
  expect(normalizeMoney("1299", "PHP")).toEqual({ minor: 129900n, currency: "PHP" });
  expect(normalizeMoney(5000, "VND")).toEqual({ minor: 5000n, currency: "VND" });
  expect(normalizeMoney(500000, "VND100")).toEqual({ minor: 5000n, currency: "VND" });
  expect(normalizeMoney(500001, "VND100")).toEqual({ state: "bad_amount" });
  expect(normalizeMoney(1299.5, "PHP")).toEqual({ state: "bad_amount" });
  expect(normalizeMoney(1299, null)).toEqual({ state: "unknown_currency" });
  expect(normalizeMoney(1299, "USD")).toEqual({ state: "unknown_currency" });
});
it("A4.2 a 17-digit id round-trips exactly", () => {
  const raw = parseLossless('{"id":12345678901234567,"shop_id":900001,"ad_id":120210000000000011,"status":0}') as RawOrder;
  const n = normalizeOrder(raw, NCTX_A) as NormalizedOrder;
  expect(n.externalId).toBe("12345678901234567");
  expect(n.evidence.adId).toBe("120210000000000011");
  expect(() => parseLossless('{"id":1.2345678901234567e16}')).toThrow(PosApiError);
});
it("times are UTC with or without a zone, never 'now'", () => {
  expect(parsePosTime("2026-12-01T16:30:00")).toEqual(new Date("2026-12-01T16:30:00Z"));
  expect(parsePosTime("2026-12-01T16:30:00Z")).toEqual(new Date("2026-12-01T16:30:00Z"));
  expect(parsePosTime("01/12/2026")).toBeNull();
  expect((normalizeOrder(order({ id: "7", inserted_at: "soon" }), NCTX_A) as NormalizedOrder).timeState).toBe("unparsed");
});
```
  Also: `no customer field survives normalisation` (an order carrying `bill_full_name: "MARKER_NAME"`, `bill_phone_number: "MARKER_PHONE"`, `shipping_address: { full_address: "MARKER_ADDRESS" }`, `note: "MARKER_NOTE"`, `items: [{ name: "MARKER_ITEM" }]` and `link: "https://shop.example/p/MARKER_PATH?fbclid=MARKER_CLICK"`: `JSON.stringify` of the normalised order contains no `MARKER_`, `evidence.hasFbclid` is true, `evidence.linkHost` is the host only); `merchandise is never guessed` (`total_price: 1200` and no `total_discount` → merchandise 120000n; `total_price: 1200, total_discount: 100` → 110000n; `total_price_after_sub_discount: 1000` wins → 100000n; neither price field → merchandise null and `amounts.total` null; `cod` absent and `money_to_collect: 1300` → `codDue` 130000n); `the fixture file is the 30 rows the plan lists` (30 rows, 29 with `shop_id` `SHOP_A`, exactly one `order_currency` `"XXX"`); `another shop's order is refused` (`shop_id` `SHOP_B` under `NCTX_A` → `{ refused: "wrong_shop" }`); `the client only sends GET to the fixed host` (injected `fetchImpl` records method `GET`, a URL starting with `PANCAKE_BASE`, `redirect: "error"`); `every failure is a PosApiError that never holds the key` (for 403/105, 403/114, 429 with `Retry-After: 1`, 500, a thrown `AbortError`, a body `"<html>"`, a redirect: the kind is as listed, and `PLANTED_KEY` is absent from `message`, `stack` and `JSON.stringify(err)`; for 114 a planted `203.0.113.9` in the provider's message is absent too); `a live client cannot be built in tests` (`new PancakeClient({ shopId: SHOP_A, apiKey: "x" })` throws `POS_LIVE_ADAPTER_FORBIDDEN`); `redaction strips api_key` (`redact("GET /shops/1/orders?api_key=" + PLANTED_KEY + "&page=2")` is `"GET /shops/1/orders?api_key=[redacted]&page=2"`; `redact({ api_key: PLANTED_KEY })` is `{ api_key: "[redacted]" }`; `redact("?shop_key=abc")` is `"?shop_key=[redacted]"`); `the simulated shop pages, filters and faults` (5 orders, `pageSize` 2: `totalPages` 3 and `totalEntries` 5; a window on `updated_at` returns only orders inside it; `rate_limit` once throws kind `rate` with `retryAfterMs` 1000, then succeeds; `listOmits: ["ad_id"]` hides the field in the list and not in the detail; `afterCall` was called once per read with `"GET /shops/{shop}/orders"` or `"GET /shops/{shop}/orders/{order}"`).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/71-pos-provider.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Write `src/pos/types.ts` and `normalize.ts`.**
- [ ] **Step 4: Write `client.ts` and `adapter.ts`.**
- [ ] **Step 5: Write `src/pos/sim.ts`, the fixture file and `tests/pos-fixtures.ts`.**
- [ ] **Step 6: Change the two patterns in `src/lib/log.ts`.**
- [ ] **Step 7: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/71-pos-provider.test.ts tests/16-google-signin-heartbeat.test.ts tests/38-research.test.ts && npm run typecheck`. Expected: PASS (the two older files assert the existing redaction).
- [ ] **Step 8: Commit** the files above with the message "The Pancake client only reads, and one function turns provider amounts into minor units".

---

### Task 3: The order ledger

**Depends on:** 2. **Parallel with:** 5 (and 4; 13 once 4 is merged).

**Files:**
- Create: `src/pos/route.ts`, `src/pos/status.ts`, `src/pos/money.ts`, `src/pos/ledger.ts`
- Test: `tests/72-pos-ledger.test.ts`

**Interfaces:**
- Consumes: `normalizeOrder`, `NormalizedOrder`, `RawOrder`, `Minor`, `NormalizeCtx` (Task 2); `enqueue` (`src/jobs/queue.ts`).
- Produces:
  ```ts
  // route.ts
  export type RouteKey = "form" | "chat" | "manual" | "marketplace" | "unknown";
  export const ROUTE_RULE_VERSION = 1;
  export const MARKETPLACE_SOURCES: RegExp; // /shopee|lazada|tiktok/i
  export function classifyRoute(e: NormalizedOrder["evidence"]): RouteKey; // marketplace source → marketplace; conversation → chat; link host or any utm → form; none of these → manual
  // status.ts
  export type Stage = "placed" | "confirmed" | "shipped" | "delivered" | "collected" | "returning" | "partial_return" | "returned" | "canceled" | "removed" | "unknown";
  export const STATUS_MAP_V1: Record<number, Stage>; // exactly the table of §10.1
  export function stageOf(code: number | null): Stage;
  export type Group = "Placed" | "Confirmed" | "Shipped" | "Delivered" | "Collected" | "Canceled" | "Returned" | "Status not recognised";
  export const GROUP_OF: Record<Stage, Group>;
  // money.ts
  export function retainedMinor(collectedMinor: bigint | null, adjustments: Array<{ kind: string; amountMinor: bigint }>): bigint | null; // collected + refund, partial_refund and return_value rows (negative); null when collected is null
  export function isKept(o: { orderKind: string; stage: Stage; paymentKind: string; retainedMinor: bigint | null; collectedMinor: bigint | null }): boolean;
  // ledger.ts
  export interface ConnectionCtx extends NormalizeCtx { id: string; brandId: string; tenantId: string }
  export async function loadConnectionCtx(tx: Db, connectionId: string): Promise<ConnectionCtx | null>;
  export const LEDGER_FIELDS: string[]; // id, status, inserted_at, updated_at, order_currency, the money fields and ad_id: a list row lacking any of them is marked dirty 'partial'
  export type ApplyOutcome = "created" | "updated" | "unchanged" | "stale" | "ambiguous" | "refused";
  export async function applyOrderSnapshot(tx: Db, conn: ConnectionCtx, raw: RawOrder, from: "list" | "detail", now: Date): Promise<{ orderId: string | null; outcome: ApplyOutcome; dirty: boolean; rematch: boolean }>;
  export type DirtyReason = "hint" | "partial" | "ambiguous" | "unresolved" | "late_refund";
  export async function markDirty(tx: Db, conn: { id: string; brandId: string }, orderExternalId: string, reason: DirtyReason, now: Date): Promise<void>; // requested_seq + 1
  export async function dirtyBatch(tx: Db, connectionId: string, limit: number): Promise<Array<{ orderExternalId: string; requestedSeq: bigint }>>;
  export async function markApplied(tx: Db, connectionId: string, orderExternalId: string, seq: bigint): Promise<void>; // applied_seq = greatest(applied_seq, seq)
  export async function enqueueRematch(tx: Db, o: { orderId: string; brandId: string; tenantId: string }, reason: string): Promise<void>; // kind attr_rematch, lane "internal", key `attr_rematch:${orderId}:${reason}`
  ```

**Rules (the seven steps of §7.4, plus):**
- The first statement is `select pg_advisory_xact_lock(hashtextextended(<connection id> || ':' || <order id>, 0))`.
- Collected: a COD order is collected when its status history or current status reaches 16; `collected_minor` = merchandise, `collection_basis = 'status'`; the `collection` adjustment has key `col:16:<provider time or 'obs'>`. A prepaid order (verified) is collected when prepaid covers the total and the stage is `delivered` or `collected`. Merchandise unreadable → `collected_minor` null (the order is "collected, amount pending").
- Adjustments by key: each `refunds[]` entry → `refund` when it brings retained value to zero or below, else `partial_refund`, negative, key `rf:<id>`; courier fee → `courier_fee`, negative, key `fee:partner` (never part of retained value); a `return` order with a related id → a `return_value` adjustment of minus its merchandise on the original, key `ret:<return order id>`, and a `pos_order_links` row `return_of`; if the original is not imported yet the link waits with `related_order_id` null and is applied when it arrives. A return order earns no credit and is never a purchase.
- Evidence rows: every non-empty evidence value seen is written to `pos_order_evidence`, the first one included, under exactly these `field` names: `ad_id`, `p_utm_content`, `p_utm_campaign`, `p_utm_term`, `post_id` (unique `(order_id, field, value)`, `on conflict do nothing`). The `ev_*` columns on the order keep the first value. Task 9 (corrections, `ids_disagree`) and Task 11 (the drawer's candidates) read these rows.
- Every time written with basis `observed` comes from the `now` argument, never from the database clock.
- Shipping charged is stored in `shipping_charged_minor` and is in neither merchandise nor retained value.
- Status events: key `st:<code>:<provider time>` from the history, else `obs:<code>:<source_updated_at>`. The first time each stage is reached fills its `*_at` with basis `provider` or `observed`.
- `brand_state`: `ok` when the connection has no `pos_brand_rules`; with rules, the first rule matching `page_id` or a tag sets `brand_id` to its target; none matching → `needs_brand` on the connection's brand.
- `rematch` is true, and `enqueueRematch(…, sha.slice(0, 16))` is called, when stage, money or evidence changed.

- [ ] **Step 1: Write the failing tests** in `tests/72-pos-ledger.test.ts` (connections from `seedPosConnection`, orders from `order()`, `apply = (c, o, t) => sys((tx) => applyOrderSnapshot(tx, c, o, "detail", t))`):

```ts
it("A4.1 two shops with order number 42 stay separate", async () => {
  await apply(ctxA, order({ id: "42", shop_id: SHOP_A, status: 16 }), NOW);
  await apply(ctxB, order({ id: "42", shop_id: SHOP_B, status: 6 }), NOW);
  expect(await db()`select connection_id, stage from pos_orders where order_external_id = '42' order by stage`)
    .toEqual([{ connection_id: ctxB.id, stage: "canceled" }, { connection_id: ctxA.id, stage: "collected" }]);
});
it("A5.2 delivered on day 2, collected on day 5", async () => {
  const base = { id: "501", cod: 1200, total_price: 1200, inserted_at: "2026-12-01T02:00:00" };
  await apply(ctxA, order({ ...base, status: 3, updated_at: "2026-12-02T03:00:00", status_history: [{ status: 3, updated_at: "2026-12-02T03:00:00" }] }), D(2));
  let [o] = await orderRow("501");
  expect([o.stage, o.collected_minor, isKept(keptInput(o))]).toEqual(["delivered", null, false]);
  await apply(ctxA, order({ ...base, status: 16, updated_at: "2026-12-05T04:00:00", status_history: [{ status: 3, updated_at: "2026-12-02T03:00:00" }, { status: 16, updated_at: "2026-12-05T04:00:00" }] }), D(5));
  [o] = await orderRow("501");
  expect([o.stage, o.collected_minor, o.retained_minor, o.delivered_at, o.collected_at]).toEqual(["collected", 120000n, 120000n, new Date("2026-12-02T03:00:00Z"), new Date("2026-12-05T04:00:00Z")]);
  expect(await adjustments("501")).toEqual([{ kind: "collection", amount_minor: 120000n, occurred_at: new Date("2026-12-05T04:00:00Z") }]);
});
```
  Also, each one test with these exact figures: `A5.3 a prepaid refund` (contract `prepaidVerified`; `total_price: 1299`, `prepaid: 1299`, no `cod`, status 3 → payment kind `prepaid`, kept, retained 129900n; then `refunds: [{ id: "r1", amount: 1299 }]` → retained 0n, not kept, still one `pos_orders` row, two adjustment rows `collection` +129900n and `refund` −129900n); `A5.4 two partial refunds` (collected 1200; refunds `r1` 200 then `r2` 300 → retained 70000n, kept; applying the second snapshot twice leaves exactly two `partial_refund` rows); `A5.5 a canceled order` (status 6: stage `canceled`, `canceled_at` set, not kept, retained null, no adjustment); `A5.6 shipping is never subtracted twice` (`total_price` 1200, `shipping_fee` 100, `cod` 1300, `partner_fee` 85, status 16 → `merchandise_minor` 120000n, `shipping_charged_minor` 10000n, `collected_minor` 120000n, `retained_minor` 120000n, one `courier_fee` adjustment −8500n); `the same snapshot twice changes nothing` (second outcome `unchanged`; identical row, event and adjustment counts); `snapshots in any order end in the same row` (three revisions, each with a timed `status_history`, applied in all six orders with one fixed `now`: `stableStringify` of the row without `applied_at`, `first_seen_at` and `applied_from` is equal); `an older snapshot after a refund changes no state` (outcome `stale`); `equal times with different content are ambiguous` (outcome `ambiguous`, a `pos_order_refresh` row with reason `ambiguous`, the row unchanged); `evidence is never erased or replaced` (the first snapshot with `ad_id` `AD_A` writes one `pos_order_evidence` row `{ field: "ad_id", value: AD_A }`; a later snapshot without `ad_id` keeps `ev_ad_id` and that row; a later different `ad_id` keeps the first on the order and adds a second row; `p_utm_content`, `p_utm_campaign`, `p_utm_term` and `post_id` each get a row under those field names); `a thin list row is marked dirty` (from `"list"` without `ad_id`: `dirty` true, reason `partial`); `a return order lowers its original once and is not a purchase` (original 1200 collected, return order `order_returned_ids: ["601"]` worth 400 → original retained 80000n; the return row has `order_kind` `return`; applying it again adds nothing; arriving before its original gives the same end state); `a newer hint during a read keeps the order dirty` (`markDirty` twice, `markApplied` with the first seq → still in `dirtyBatch`); `an order no brand rule matches waits for a brand`; `routes` (`classifyRoute` table: conversation → `chat`, link host and utm → `form`, source "Shopee" → `marketplace`, nothing → `manual`); **Review Focus 2** `two jobs applying one order at once end with the newer snapshot` (`await Promise.all([apply(ctxA, older, NOW), apply(ctxA, newer, NOW)])`, repeated 10 times: the row holds the newer `source_updated_at`, each event and adjustment key exists once).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/72-pos-ledger.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `route.ts`, `status.ts` and `money.ts`.**
- [ ] **Step 4: Write `ledger.ts`.**
- [ ] **Step 5: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/72-pos-ledger.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 6: Commit** `src/pos/route.ts src/pos/status.ts src/pos/money.ts src/pos/ledger.ts tests/72-pos-ledger.test.ts` with the message "One current row per POS order, with its status history and signed money movements".

---

### Task 4: Meta-side history and tag audit

**Depends on:** 1. **Parallel with:** 2, 3, 5. Task 13 waits for this task (it reads the `url_tags` this task makes the simulated creative store).

**Files:**
- Create: `src/attribution/history.ts`, `src/attribution/tag-audit.ts`
- Modify: `src/meta/types.ts` (`CreativeInfo.urlTags?: string | null`), `src/meta/graph-adapter.ts` (`"url_tags"` appended to `CREATIVE_FIELDS`; `toCreativeInfo` sets `urlTags`, `undefined` when Meta returned no such field), `src/meta/demo-adapter.ts` (`createCreative` stores `url_tags: spec.urlTags ?? null`; `demoCreativeInfo` returns `urlTags`), `src/library/sync.ts` (`storeCreatives`: after its insert, one guarded `update library_creatives set url_tags = …` when `attributionInstalled`), `src/domain/sync.ts` (one hook), `src/pos/jobs/attr_snapshot.ts`, `src/pos/jobs/attr_tag_audit.ts`
- Test: `tests/73-attribution-history.test.ts`

**Interfaces:**
- Consumes: `attributionInstalled`, `attributionOn` (Task 1); `savepoint` (`src/cycle/records.ts`); `handEdit` (`tests/cycle-helpers.ts`) to change a simulated ad.
- Produces:
  ```ts
  // history.ts
  export type AudienceKind = "broad" | "interest" | "lookalike" | "custom" | "retargeting" | "mixed" | "unknown";
  export function audienceOf(targeting: Record<string, unknown> | null): { key: string; kind: AudienceKind; summary: Record<string, unknown> }; // key = hashObject of the normalised targeting; summary holds ids only, no names
  export async function recordAudience(tx: Db, brandId: string, account: string, adsetMetaId: string, targeting: Record<string, unknown> | null, updatedTime: Date | null, now: Date): Promise<void>;
  export async function snapshotHistory(tx: Db, brandId: string, now: Date): Promise<{ opened: number; closed: number }>;
  export type ResolvedBasis = "history" | "unchanged_since" | "not_recorded";
  export async function creativeAt(tx: Db, brandId: string, account: string, adMetaId: string, at: Date): Promise<{ creativeMetaId: string | null; assetId: string | null; objectStoryId: string | null; basis: ResolvedBasis }>;
  export async function audienceAt(tx: Db, brandId: string, account: string, adsetMetaId: string, at: Date): Promise<{ audienceKey: string | null; audienceKind: AudienceKind | null }>;
  export async function knownAd(tx: Db, adMetaId: string): Promise<{ brandId: string; adAccountMetaId: string; adsetMetaId: string | null; campaignMetaId: string | null; name: string | null; management: string | null } | null>; // meta_objects first, then library_ads; any brand (callers run under withSystem and compare brands)
  // tag-audit.ts
  export type TagState = "ok" | "partial" | "hardcoded" | "stale" | "collision" | "missing" | "unverifiable";
  export const TAG_LABEL: Record<TagState, string>; // the "What RD sees" column of §8.6, word for word
  export function auditTags(i: { urlTags: string | null | undefined; linkUrl: string | null; adId: string; otherAdIds: Set<string> }): { state: TagState; hasAdMacro: boolean; hasAdsetMacro: boolean; hasCampaignMacro: boolean };
  export async function runTagAudit(tx: Db, brandId: string, now: Date): Promise<Record<TagState, number>>;
  ```
- Job handlers: `attr_snapshot` → `withSystem((tx) => snapshotHistory(tx, brandId, appNow))`; `attr_tag_audit` → `runTagAudit`. Both return `{ skipped: "off" }` when `attributionOn` is false. Neither enqueues anything.

**Rules.**
- The hook in `syncStructure`: inside the existing page transaction, after the `applySnapshot` loop, only for `level === "adset"`: load both modules dynamically (`const { attributionOn } = await import("@/attribution/settings"); const { recordAudience } = await import("@/attribution/history");`; `src/domain/sync.ts` gains no static import of `@/attribution` or `@/pos`), and `if (await attributionOn(tx, brandId))`, in a `savepoint` using the savepoint's handle, call `recordAudience` for each item; a failure is logged with `log.warn` and never fails the sync. `applySnapshot`, `state_hash` and `local_version` are untouched.
- `snapshotHistory`: for each ad in `meta_objects`, compare `creative_meta_id` with the open `attr_ad_creative_history` row; if there is none, open one with `valid_from` = the ad's `meta_updated_time` and basis `unchanged_since` when that is known, else `now` and `first_seen`; if it differs, close the open row (`valid_to = now`) and open a new one from `now`. `asset_id` comes from `library_creatives`; it stays null for a creative with `is_multi_asset`.
- `runTagAudit` upserts one row per ad on `(brand_id, ad_account_meta_id, ad_meta_id)`: running it every slot never adds a second row for an ad. `uses_existing_post` is true only when the creative's own `object_story_id` is set (`library_creatives.object_story_id is not null`). `effective_object_story_id` is NOT used: Meta and the simulated adapter fill it for every link creative, so it would mark every ad. An Instagram-reuse creative is not marked in this build (`library_creatives` holds no `source_instagram_media_id` column, and none is added).
- `snapshotHistory` opens a row with `insert … on conflict do nothing` against the open-row unique index, so two runs at once leave one open row.
- `auditTags` order: `urlTags === undefined` or no web destination → `unverifiable`; empty → `missing`; the link's own query sets `utm_content` → `collision`; `utm_content={{ad.id}}` → `ok`; a fixed number equal to another ad's id → `stale`; any other fixed value → `hardcoded`; only `{{campaign.id}}` or `{{adset.id}}` → `partial`.

- [ ] **Step 1: Write the failing tests** in `tests/73-attribution-history.test.ts`:
  - `history starts from Meta's own updated time`: an ad whose `meta_updated_time` is `2026-11-20T00:00:00Z`; `snapshotHistory` at Dec 1 opens one row with `valid_from` Nov 20 and basis `unchanged_since`; `creativeAt` for Nov 25 returns that creative with basis `unchanged_since`; for Nov 10 returns all nulls with `not_recorded`.
  - `a creative change closes the old row and opens a new one`: after `handEdit` sets a new `creative_id` and a sync at Dec 2, `snapshotHistory` gives `{ opened: 1, closed: 1 }`; `creativeAt` for Dec 1 12:00 still returns the first creative; for Dec 3 the second. Running `snapshotHistory` again gives `{ opened: 0, closed: 0 }`.
  - `a hand-made ad set's audience is recorded when the switch is on, and only then`: `syncStructure` with the switch off writes no `attr_adset_audience_history` row; on, one row whose `audience_kind` is `interest` for targeting with `flexible_spec` interests and `broad` for countries and ages only; `meta_objects.state_hash` and `local_version` are the same as after a sync with the switch off.
  - `a failing audience hook never fails the sync` (mock `recordAudience` to throw: `syncStructure` resolves).
  - `tag states` (one `auditTags` call per row of §8.6, e.g. `utm_content={{ad.id}}` → `ok`; `utm_campaign={{campaign.id}}` → `partial`; `utm_content=video1` → `hardcoded`; `utm_content=` + `AD_B` on ad `AD_A` → `stale`; a link `https://shop.example/p?utm_content=x` → `collision`; `""` → `missing`; `undefined` → `unverifiable`).
  - **R5** `auditing an existing-post ad reads and never writes`: a library sync, `runTagAudit` and `snapshotHistory` through `countingFactory()` leave `writes` equal to `[]`; `stableStringify` of the ad's `meta_objects` row and of its `library_creatives` row is equal before and after `runTagAudit` and `snapshotHistory` (so `object_story_id` is unchanged); no job with `is_write` was enqueued; its audit row has `uses_existing_post` true, and an ordinary video ad's (which has an `effective_object_story_id` and no `object_story_id`) has it false.
  - `the audit keeps one row per ad`: `runTagAudit` three times → `select count(*) from attr_tag_audit` equals the number of ads, and the returned counts are the same each time.
  - `the library sync stores url_tags`: a simulated creative made with `urlTags: "utm_content={{ad.id}}"` has that value in `library_creatives.url_tags` after `librarySyncPage`.
  - **Review Focus 1** `without 0019 the syncs behave as today`: inside `without0019`, `storeCreatives(tx, …)` stores the creative and does not throw.
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/73-attribution-history.test.ts`. Expected: FAIL.
- [ ] **Step 3: Add the field to the three Meta files and the guarded update to `storeCreatives`.**
- [ ] **Step 4: Write `history.ts` and the hook in `src/domain/sync.ts`.**
- [ ] **Step 5: Write `tag-audit.ts` and the two job handlers.**
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/73-attribution-history.test.ts tests/17-creative-library.test.ts tests/01-slice1-connect-reporting.test.ts tests/20-post-reuse-audiences.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** the files above with the message "Ads Pilot keeps dated history of each ad's creative and each ad set's audience, and reads each ad's tags".

---

### Task 5: Connection store, key safety and the connect check

**Depends on:** 2. **Parallel with:** 3, 4 (and 13 once 4 is merged).

**Files:**
- Create: `src/pos/connect.ts`, `src/pos/keys.ts`
- Modify: `src/pos/jobs/pos_check.ts`
- Test: `tests/74-pos-connect.test.ts`

**Interfaces:**
- Consumes: `PancakeAdapter`, `SimPosAdapter`, `PosApiError`, `normalizeOrder`, `parsePosTime` (Task 2); `encryptSecret`, `decryptSecret`, `randomToken`, `sha256Hex` (`src/lib/crypto.ts`); `LaneDeferred`, `suspendLane` (`src/meta/lanes.ts`); `NonRetryableError`, `enqueue` (`src/jobs/queue.ts`); `UserError`; `audit`.
- Produces:
  ```ts
  // keys.ts
  export function reconcileSlot(now: Date): Date; // the start of the Manila six-hour slot (00:00, 06:00, 12:00, 18:00) containing now
  export const posLane = (connectionId: string) => `pos:${connectionId}`;
  type ConnRef = { id: string; brandId: string; tenantId: string };
  export async function enqueueReconcile(tx: Db, c: ConnRef, now: Date, why: "slot" | "manual" | "check" | "hint", ref?: string): Promise<boolean>;
  // keys: slot `pos_reconcile:${id}:${slot ISO}`; manual `…:manual:${minute}`; hint `…:hint:${5-minute bucket}`; check `…:check:${ref}`. Lane posLane, priority 60.
  export async function enqueueDrain(tx: Db, c: ConnRef, now: Date): Promise<boolean>; // `pos_drain:${id}:${minute}`, priority 40
  export async function enqueuePosJob(tx: Db, c: ConnRef, kind: "pos_check" | "pos_diagnose" | "pos_backfill", key: string): Promise<boolean>;
  // connect.ts
  export type PosStatusCode = "key_refused" | "ip_not_allowed" | "permission_missing" | "locked" | "ids_not_as_documented" | "contract_violation" | "unreachable";
  export const POS_STATUS_TEXT: Record<PosStatusCode, string>; // our own plain words, e.g. key_refused: "Pancake refused the API key. Replace the key."
  export interface PosContract { idField?: "id"; listDetailAgree?: boolean; timeForm?: "utc_no_zone" | "utc_z" | "mixed"; windowUnit?: "seconds"; listFields?: string[]; detailFields?: string[]; prepaidVerified?: boolean; kindRules?: KindRule[]; refundField?: string }
  export interface PosConnection { id: string; brandId: string; tenantId: string; adapter: "pancake" | "sim"; environment: string; shopExternalId: string; shopLabel: string | null; status: string; statusCode: PosStatusCode | null; watermarkAt: Date | null; backfillCutoffAt: Date | null; lastReconciledAt: Date | null; lastHintAt: Date | null; lastAppliedAt: Date | null; moneyConfirmedAt: Date | null; keySavedAt: Date | null; hookId: string; contract: PosContract }
  export async function connectPos(tx: Db, i: { brandId: string; shopId: string; apiKey: string; adAccountIds: string[]; actor: { id: string; role: Role }; now: Date }): Promise<{ connectionId: string; hookId: string; created: boolean }>; // never returns the secret
  export async function takePendingSecret(tx: Db, connectionId: string, actor: { id: string; role: Role }): Promise<string | null>; // owner only. One statement: `update pos_connections set pending_secret_ciphertext = null, pending_secret_key_version = null where id = … and pending_secret_ciphertext is not null returning <the old values>` (read through a CTE), decrypted; null the second time
  export async function newHookSecret(tx: Db, connectionId: string, actor: { id: string; role: Role }, now: Date): Promise<void>; // owner only; a new secret: new `hook_secret_sha256`, new pending ciphertext, `hook_id` unchanged; audit "pos.hook_secret_replaced" (no value in the detail)
  export async function replaceKey(tx: Db, connectionId: string, apiKey: string, actor: { id: string; role: Role }, now: Date): Promise<void>;
  export async function disconnectPos(tx: Db, connectionId: string, actor: { id: string; role: Role }): Promise<void>; // status 'disconnected', key_ciphertext null, orders kept
  export async function loadConnection(tx: Db, connectionId: string): Promise<PosConnection | null>;
  export async function setConnectionStatus(tx: Db, connectionId: string, status: string, code: PosStatusCode | null): Promise<void>;
  export async function posAdapterFor(connectionId: string): Promise<{ adapter: PosAdapter; conn: PosConnection }>; // records every call in pos_calls through PosHooks.afterCall
  export async function posSettled<T>(connectionId: string, fn: () => Promise<T>): Promise<T>; // opens its own `withSystem` for the lane and status writes and takes `now` from `appNow` there
  export function setPosFetchForTests(f: typeof fetch | null): void;
  export async function runPosCheck(connectionId: string, now: Date): Promise<{ status: "active" | "needs_attention"; code: PosStatusCode | null } | { skipped: "off" | "not active" }>;
  ```

**Rules.**
- `connectPos`: owner only. Every `adAccountIds` entry must be an `asset_grants` ad account of the brand, else `UserError("That ad account is not connected to this brand.")`. A shop that another connection (any brand) holds with status other than `disconnected` → `UserError("This shop is already connected to another brand. Disconnect it there first.")`. The same brand saving the same shop again reuses its row (a disconnected row is revived, so history stays attached) and returns `created: false` (no new secret is made). A new row gets `hook_id = randomToken(24)` and a secret `randomToken(32)` that is stored as `hook_secret_sha256` and, encrypted with `encryptSecret`, in `pending_secret_ciphertext` / `pending_secret_key_version` until `takePendingSecret` hands it to the Connections page once (Task 14). The secret is never returned by `connectPos`, never logged, never put in an audit detail, a job payload, a URL or a redirect; `backfill_cutoff_at = watermark_at = now`, `status = 'checking'`, `adapter = 'sim'` when `APP_ENV` is `demo` and `'pancake'` otherwise, `environment = APP_ENV`. It writes `pos_shop_accounts`, an audit row `pos.connected` (detail: shop id and account ids only) and enqueues `pos_check` with key `pos_check:${id}:${key_saved_at ISO}`.
- `replaceKey`: owner only; changes `key_ciphertext`, `key_version`, `key_saved_at`, status `checking`; never touches `hook_id`, `hook_secret_sha256` or the pending secret; enqueues `pos_check` with the new key.
- `posAdapterFor` is called only from `src/pos/jobs/*` and `src/pos/sync.ts`/`diagnostic.ts` running inside a job. It refuses a `sim` connection when `APP_ENV` is `production` and a `pancake` connection whose `environment` is not `APP_ENV`. The key is decrypted here and passed to the client; it is never returned.
- `posSettled` maps a `PosApiError`: `rate` → `suspendLane(tx, posLane(connectionId), now + retryAfterMs + up to 500 ms jitter, "Pancake rate limit")` (the reason is our own text, never the provider's) and throw `LaneDeferred` with the same time and reason; `locked` → the same with six minutes and the reason `"Pancake locked the key for a few minutes"`; `auth`, `ip`, `permission` → `setConnectionStatus(…, 'needs_attention', code)` and throw `NonRetryableError(POS_STATUS_TEXT[code])`; anything else → rethrown (the queue backs off, up to five attempts).
- `runPosCheck`: returns `{ skipped: "off" }` when `attributionOn` is false and `{ skipped: "not active" }` when the connection is `disconnected` or `paused` (no provider call in either case). Otherwise `shopInfo`, one list page (`basis: "inserted_at"`, the 30 days before the cutoff, `pageSize: 30`, `newestFirst`) and one detail read of the first order. It stores `shop_label` (through `untrustedText`, 80), `shop_currency_raw` and the contract: `listDetailAgree` (the detail's id equals the listed id and ids are unique in the page), `timeForm`, `listFields`, `detailFields`. Ids not unique or detail mismatch → `needs_attention` / `ids_not_as_documented`, nothing imported. An empty shop passes. On success: status `active`; then `enqueuePosJob(…, "pos_diagnose", "pos_diagnose:" + id + ":auto")` when no diagnostic run exists, else `enqueueReconcile(…, "check", key_saved_at ISO)`.

- [ ] **Step 1: Write the failing tests** in `tests/74-pos-connect.test.ts`:
  - `the key is stored encrypted and never returned`: after `connectPos` with `PLANTED_KEY`, no column of `pos_connections` and no `audit_log.detail` contains it as text; `decryptSecret(key_ciphertext, key_version)` equals it; `loadConnection`'s JSON does not contain it.
  - `the webhook secret can be taken once, by an owner, and is never returned or stored in the clear`: `connectPos`'s result has no secret (`Object.keys` is `["connectionId", "hookId", "created"]`); an operator's `takePendingSecret` → `AuthError`, and the pending columns are still set; the owner's first `takePendingSecret` returns a string whose `sha256Hex` equals `hook_secret_sha256`; the second returns null and both pending columns are null; no text column of `pos_connections`, `audit_log` or `jobs` ever equals or contains that string. `newHookSecret` changes the hash, keeps `hook_id`, and the next `takePendingSecret` returns the new one.
  - `only an owner connects` (operator → `AuthError`); `an ad account of another brand is refused`.
  - **Review Focus 5** `saving the form twice keeps one connection`: a second `connectPos` for the same brand and shop returns the same `connectionId` and `created: false`, and `hook_secret_sha256` is unchanged; `select count(*) from pos_connections` is 1; one `pos_check` job per saved key. `replacing the key keeps the webhook`: `hook_id`, `hook_secret_sha256` and the pending columns are unchanged after `replaceKey`. `a shop another brand holds is refused in plain words`: `connectPos` for `ids.brands.shop` with `SHOP_A` rejects with exactly `This shop is already connected to another brand. Disconnect it there first.` `reconnecting after a disconnect reuses the row`: same id, orders seeded before are still there.
  - **Review Focus 3** `slots are Manila six-hour slots`: `reconcileSlot(new Date("2026-12-01T16:30:00Z"))` equals `new Date("2026-12-01T16:00:00Z")` (00:30 Manila on Dec 2 → the 00:00 slot); `reconcileSlot(new Date("2026-12-01T21:59:59Z"))` equals the same; `reconcileSlot(new Date("2026-12-01T22:00:00Z"))` equals `new Date("2026-12-01T22:00:00Z")` (06:00 Manila).
  - `the connect check records the contract and starts the sample`: a simulated shop with three orders → status `active`, `contract.listDetailAgree` true, exactly 3 `pos_calls` rows (one shop, one list, one detail), one queued `pos_diagnose`.
  - `ids that do not behave as documented stop the connection` (fault `detail_404` on the first order → `needs_attention`, code `ids_not_as_documented`, no `pos_diagnose` job, no `pos_orders` row).
  - `a refused key needs attention and is not retried`: fault `forbidden` 105 → running the job through `drain` ends `failed` with `error_class` `non_retryable`, `last_error` equal to `POS_STATUS_TEXT.key_refused`, connection `needs_attention` / `key_refused`.
  - `nothing leaks the key`: with `setPosFetchForTests` returning in turn 403/105, 403/114 (message containing `203.0.113.9`), 429, 500, an abort, bad JSON and a redirect, on a `pancake`-adapter connection row whose key is `PLANTED_KEY`, with `console.log`/`console.error` captured and `delete process.env.LOG_SILENT` in the test (`tests/setup-env.ts` sets it to `"1"` and the logger reads it on every call; an `afterEach` puts `"1"` back, as `tests/38-research.test.ts` does): run `pos_check` through `drain` each time; then `PLANTED_KEY` and `203.0.113.9` appear in none of the captured lines, `jobs.last_error`, `jobs.result::text`, `alerts`, `audit_log.detail::text`, `pos_calls.endpoint`, `lane_state.suspend_reason`.
  - `with the switch off the check calls nothing` (`runPosCheck` returns `{ skipped: "off" }`; 0 `pos_calls` rows; the job run through `drain` succeeds with that result).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/74-pos-connect.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `src/pos/keys.ts`.**
- [ ] **Step 4: Write `src/pos/connect.ts`.**
- [ ] **Step 5: Replace the `pos_check` stub:** `handler = (j) => posSettled(String(j.payload.connectionId), async () => runPosCheck(String(j.payload.connectionId), await withSystem((tx) => appNow(tx))))`. Every POS job's payload is `{ connectionId }`; every `attr_*` job's is `{ brandId }` or `{ orderId }`.
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/74-pos-connect.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** with the message "A shop is connected once, its key is kept encrypted, and the connect check proves the order ids before anything is imported".

---

### Task 6: Backfill, reconcile and drain

**Depends on:** 3, 5. **Parallel with:** 7, 8, 9.

**Files:**
- Create: `src/pos/sync.ts`
- Modify: `src/pos/jobs/pos_backfill.ts`, `src/pos/jobs/pos_reconcile.ts`, `src/pos/jobs/pos_drain.ts`
- Test: `tests/75-pos-sync.test.ts`

**Interfaces:**
- Consumes: `applyOrderSnapshot`, `loadConnectionCtx`, `markDirty`, `dirtyBatch`, `markApplied`, `enqueueRematch` (Task 3); `posAdapterFor`, `posSettled`, `setConnectionStatus`, `enqueueReconcile`, `enqueueDrain`, `enqueuePosJob`, `posLane` (Task 5); `historyFrom` (`src/domain/sync.ts`); `attributionOn`.
- Produces:
  ```ts
  export const PAGE_SIZE = 100, OVERLAP_MS = 15 * 60_000, WINDOW_MS = 24 * 3_600_000, JOB_BUDGET_MS = 10 * 60_000, MAX_DRIFT_RESTARTS = 3;
  export async function backfillBound(tx: Db, brandId: string, connectionId: string, cutoff: Date): Promise<Date>; // the later of (cutoff − 180 days) and historyFrom of the shop's mapped ad accounts; no spend history → cutoff − 30 days
  export async function runBackfill(connectionId: string, now: Date, o?: { budgetMs?: number; pageSize?: number }): Promise<{ intervals: number; orders: number; more: boolean; skipped?: string }>;
  export async function runReconcile(connectionId: string, now: Date, o?: { budgetMs?: number; pageSize?: number }): Promise<{ windows: number; orders: number; pending: number; more: boolean; watermark: string | null; skipped?: string }>;
  export async function runDrain(connectionId: string, now: Date, o?: { limit?: number }): Promise<{ read: number; more: boolean; skipped?: string }>;
  ```
- Job handlers: each wraps its `run*` in `posSettled`; when, and only when, the result has `more: true` it enqueues its own continuation with key `${job.idempotency_key}:+`, lane `posLane`, no `runAfter` (the `library_thumbs` pattern in `src/jobs/handlers/index.ts`). `more` means one thing: the run stopped for its own time or page budget with pages, windows or dirty orders it had not attempted yet. `runReconcile`'s `pending` (windows left `pending` by page drift, a failure, a deferral or a contract stop) NEVER causes a continuation: those windows wait for the next trigger (R7).

**Rules.**
- Every `run*` returns `{ skipped: "off" }` without a provider call when `attributionOn` is false, and `{ skipped: "not active" }` when the connection's status is not `active`.
- Backfill (§7.5): intervals of 30 days, newest first, from the cutoff back to `backfillBound`; basis `inserted_at`; one `pos_sync_intervals` row each (`kind = 'backfill'`); each page's orders and `next_page` commit in one transaction; a finished interval is never fetched again; the run stops after `budgetMs` and reports `more`.
- Reconcile (§7.6, steps 1 to 6; step 7 is dropped by R7): claim `update pos_connections set reconcile_started_at = now() where id = … and (reconcile_started_at is null or reconcile_started_at < now() - interval '15 minutes') returning id`; no row → `{ skipped: "already running" }`; clear it in a `finally`. Window from `watermark_at − OVERLAP_MS` to `now`, cut into `WINDOW_MS` pieces oldest first, each an interval row (`kind = 'incremental'`, basis `updated_at`). Page drift: `totalEntries` changing between pages restarts the window from page 1, at most `MAX_DRIFT_RESTARTS` times, then the window stays `pending`. Contract check: every returned order's `updated_at` must lie inside the window give or take `OVERLAP_MS`; otherwise the interval becomes `contract_violation`, the watermark does not move and the connection becomes `needs_attention` / `contract_violation`. The watermark moves to a window's end only after all its pages committed with a stable count; `last_reconciled_at = now` then.
- After the windows (database only): `markDirty(…, "unresolved")` for at most 200 orders in stage `returning`, or in `placed`, `confirmed`, `shipped` or `delivered` and placed more than 14 days ago, whose `applied_at` is older than 24 hours; `enqueueRematch(…, "retry:" + slot ISO)` for each order whose current match state is `unknown_ad`; enqueue `attr_snapshot` (key `attr_snapshot:${brandId}:${slot ISO}`, lane `internal`); `enqueueDrain` when the dirty set is not empty; `enqueuePosJob(…, "pos_backfill", "pos_backfill:" + id + ":resume:" + slot ISO)` when a backfill interval is not `done`.
- At most one count check per reconcile run, one read with `pageSize: 1`: only the most recent closed Manila day, and only if it has no `count_check` interval row yet (never a loop over past days): compare `totalEntries` on basis `inserted_at` with the ledger's count for the day; a mismatch leaves the row `failed` (Task 14's panel shows "needs a re-read" for that day).
- Drain: for each `dirtyBatch` row read the order by id, `applyOrderSnapshot(…, "detail")`, then `markApplied` with the seq read before the fetch; a 404 marks the order `removed` and applied. `last_applied_at = now`.

- [ ] **Step 1: Write the failing tests** in `tests/75-pos-sync.test.ts` (a simulated shop per test; every fixture order has a timed `status_history`, so its stage times have basis `provider`. `state()` = `stableStringify` of all `pos_orders`, `pos_order_status_events` and `pos_order_adjustments` rows, ordered by `order_external_id` then `event_key`, with these dropped: every uuid column (`id`, `brand_id`, `connection_id`, `order_id`, `related_order_id`), `applied_at`, `first_seen_at`, `applied_from`, `fields_seen`, `payload_sha256`, and every time whose twin `*_basis` (or the row's `basis`) is `observed`):
  - `the backfill imports history once, newest interval first`: 12 orders over 80 days; spend history for 60 days, given as `seedSpend(brand, acct, AD_A, <a day>, 10000n, { historySince: <the date 60 days before the cutoff> })` (without that `sync_state` row `historyFrom` returns null and the bound is the 30-day fallback, which a second case asserts) → only orders inside the 60-day bound are imported; the interval rows are `done`; a second `runBackfill` makes 0 provider calls.
  - `A3.4 a failure on page 2 resumes at page 2`: 5 orders, `runBackfill(id, NOW, { pageSize: 2 })`, fault `server_error` once `atPage: 2` → the first run throws, the interval row has `next_page` 2 and 2 orders are stored; the second run reads pages 2 and 3 only (`pos_calls` shows no second read of page 1) and stores 5.
  - `A3.3 a change with no hint is found by the reconcile`: an order changed in the shop at 10:00 with no webhook; `runReconcile` at 12:00 → its new stage is stored and the watermark is 12:00.
  - `A3.5 an old order updated today is caught`: an order placed 40 days ago, collected today → after `runReconcile` its stage is `collected` and its cohort date (`placed_at`) is unchanged.
  - `A3.6 a 429 defers the lane and uses no attempt`: fault `rate_limit` once with `retryAfterS: 1` → the job run through `drain` is `queued` again with `error_class` `deferred`, `attempts` 0, `run_after` at least 1 second ahead; `lane_state.suspended_until` is set for `posLane`; after the wait the next run succeeds. Code 109 (`locked`) defers at least six minutes.
  - `A3.7 recovery equals one clean sync`: shop S with 20 orders and 15 later changes. Path 1: one backfill and one reconcile with no faults. Path 2 (fresh database, same shop): duplicate hints, a failure mid-page, a rate limit, a reconcile skipped for three days, the changes delivered out of order through drains. `state()` of both paths is equal.
  - `A6.4 a second import changes nothing`: after path 1, running the backfill intervals again (their rows reset to `pending`), a reconcile and a drain of every order leaves `state()` unchanged and enqueues no ledger-triggered rematch: the count of `jobs` with `kind = 'attr_rematch'` whose key does not match `attr_rematch:%:retry:%` is the same before and after (the reconcile's own `retry:<slot>` rematch of `unknown_ad` orders is allowed). The match-row half of this item is asserted in Task 16, once matching exists.
  - `page drift restarts the window` (fault `page_shift` at page 2: the inserted order is stored, each order once); `after three drifts the window waits` (state `pending`, watermark unmoved, result `pending: 1` and `more: false`; run through `drain`, the job succeeds and NO `pos_reconcile` job with a `:+` key exists).
  - `only a run that ran out of budget continues itself`: `runReconcile(id, NOW, { budgetMs: 0 })` over three windows → `more: true`, and through `drain` exactly one continuation with key `<key>:+` and `run_after <= now()`; the continuation finishes the windows and enqueues none.
  - `a window that returns orders outside it stops the feed` (fault `window_ignored`: interval `contract_violation`, watermark unmoved, connection `needs_attention` / `contract_violation`, no order from outside the window stored).
  - `three days away are read in 24-hour windows` (watermark 72 hours old: 3 or 4 `incremental` rows oldest first, the watermark ends at `now`).
  - `a refused key stops the feed on purpose` (403 → job `failed`, connection `needs_attention`, no continuation enqueued).
  - `the drain reads each dirty order once and keeps a newer hint` (two hints for one order → one detail read; a hint arriving during the read leaves the order dirty).
  - `no job is created with a future run time` (after every scenario above: `select count(*) from jobs where (kind like 'pos_%' or kind like 'attr_%') and error_class is null and attempts = 0 and run_after > created_at + interval '1 second'` is 0. The queue's own backoff and deferral of a job that already ran set `error_class` and are not what R7 bans).
  - `with the switch off nothing is read` (all three `run*`: `skipped: "off"`, 0 `pos_calls`).
  - **Review Focus 2** `two reconciles at once: the second skips` (`Promise.all` of two `runReconcile`: one result has `skipped: "already running"`; `state()` equals a single run's).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/75-pos-sync.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `backfillBound` and `runBackfill`.**
- [ ] **Step 4: Write `runReconcile`.**
- [ ] **Step 5: Write `runDrain` and the three job handlers.**
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/75-pos-sync.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** with the message "History is imported once, changes are reconciled from a watermark, and a failed page resumes where it stopped".

---

### Task 7: Triggers (tick and worker recovery)

**Depends on:** 5. **Parallel with:** 6, 8, 9.

**Files:**
- Create: `src/pos/schedule.ts`
- Modify: `src/jobs/scheduler.ts` (one block before the `retention` line, and its header comment), `src/worker/run.ts` (add `createRecovery`, `isDbConnectionError`), `src/worker/main.ts` (call them; correct the header comment, which says the worker enqueues nothing), `tests/64-worker-reaper.test.ts`
- Test: `tests/76-pos-triggers.test.ts`, `tests/64-worker-reaper.test.ts`

**Interfaces:**
- Consumes: `enqueueReconcile`, `reconcileSlot` (Task 5); `attributionInstalled` (Task 1).
- Produces:
  ```ts
  // schedule.ts
  export async function enqueuePosWork(tx: Db, now: Date): Promise<number>; // jobs created; 0 when 0019 is not installed
  export async function recoverPosWork(tx: Db, now: Date): Promise<number>; // 0 when 0019 is not installed
  // worker/run.ts
  export function isDbConnectionError(err: unknown): boolean; // codes ECONNREFUSED, ECONNRESET, ETIMEDOUT, CONNECTION_ENDED, CONNECTION_CLOSED, CONNECTION_DESTROYED, 57P01, and SQLSTATE class 08
  export function createRecovery(recover?: (tx: Db, now: Date) => Promise<number>): { onStart(now: Date): Promise<number>; onLoopError(err: unknown): void; onLoopOk(now: Date): Promise<number> };
  ```

**Rules.**
- `enqueuePosWork`: for every connection with status `active` whose brand's switch is on and whose brand is `active`: `enqueueReconcile(…, "slot")`; for every brand with the switch on: `attr_snapshot` (`attr_snapshot:${brandId}:${slot ISO}`) and `attr_tag_audit` (`attr_tag_audit:${brandId}:${slot ISO}`), lane `internal`, priority 90.
- `tick` calls it on a savepoint's own handle, so a failed statement there can never abort the tick's transaction: `enqueued += await savepoint(tx, async (sp) => (await import("@/pos/schedule")).enqueuePosWork(sp, now)).catch(() => 0);` (`savepoint` from `src/cycle/records.ts`). Nothing in the block runs a statement on `tx` itself.
- `recoverPosWork`: returns 0 at once when `!(await attributionInstalled(tx))`; otherwise `enqueueReconcile(…, "slot")` only for connections with status `active`, switch on, and `watermark_at < now − 6 hours`. Nothing else.
- `createRecovery`: `onStart` recovers once; `onLoopError` remembers a loss only when `isDbConnectionError(err)`; `onLoopOk` recovers once if a loss was remembered, then forgets it. `main.ts` calls `onStart` before the loop, `onLoopError` in the loop's `catch`, `onLoopOk` after each successful `workerStep`. `workerStep` and `createReaper` are unchanged.
- **Recovery never crashes the worker (F8).** `onStart` and `onLoopOk` never throw and never reject: each runs `withSystem((tx) => recover(tx, now))` inside its own `try`/`catch`, and on any failure (0019 missing, the database down at start, anything else) logs `log.warn("worker: recovery skipped", { error: <the error's constructor name or code, never its message> })` and resolves 0. A failed `onStart` counts as a loss, so the first good pass after it recovers once. In `main.ts`, `void recovery.onStart(new Date())` is not awaited before `loop()` starts.

- [ ] **Step 1: Write the failing tests.** In `tests/76-pos-triggers.test.ts`:
  - `tick enqueues one reconcile per connection per slot`: two ticks in the same slot → one `pos_reconcile`, one `attr_snapshot`, one `attr_tag_audit`; a tick in the next slot → a second of each; none has `run_after` in the future.
  - `tick skips a brand whose switch is off, a paused connection and one that needs attention` (0 POS jobs for each).
  - `a failing POS block never fails the tick` (mock `enqueuePosWork` to throw: `tick` resolves and still enqueues `retention`).
  - **Review Focus 1** `without 0019 tick enqueues what it does today`: `without0019(async (tx) => expect(await enqueuePosWork(tx, NOW)).toBe(0))`.
  - **Review Focus 1** `without 0019 recovery enqueues nothing`: `without0019(async (tx) => expect(await recoverPosWork(tx, NOW)).toBe(0))`.
  In `tests/64-worker-reaper.test.ts` (existing tests unchanged, still asserting `jobCount()` after `workerStep`):
  - `recovery enqueues only pos_reconcile, for enabled connections whose watermark is more than six hours old`: connections with watermarks 7 hours old (enabled), 2 hours old (enabled), 7 hours old (brand off), 7 hours old (`needs_attention`) → `recoverPosWork` returns 1; the only job is `pos_reconcile` for the first, with the slot key.
  - `once at start, once per database reconnect`: `const r = createRecovery(); await r.onStart(now)` → 1 job; `await r.onLoopOk(now)` → 0; `r.onLoopError(new Error("boom"))`, `onLoopOk` → 0; `r.onLoopError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))`, `onLoopOk` → recovers (the slot key already exists, so `jobCount()` is unchanged, and the recover function was called: assert with an injected counting `recover`); a second `onLoopOk` → not called again.
  - `a failing recovery never stops the worker`: `createRecovery(async () => { throw new Error("relation \"pos_connections\" does not exist"); })`: `await r.onStart(now)` resolves 0 (it does not reject); a `workerStep` after it still runs a queued job to `succeeded`; the captured log line holds `recovery skipped` and not the error's message; the next `onLoopOk` tries once more (the injected function's call count is 2) and resolves 0.
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/76-pos-triggers.test.ts tests/64-worker-reaper.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `src/pos/schedule.ts`.**
- [ ] **Step 4: Add the block to `tick` and the recovery to the worker.**
- [ ] **Step 5: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/76-pos-triggers.test.ts tests/64-worker-reaper.test.ts tests/32-cycle-refresh.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 6: Commit** with the message "The six-hourly refresh and a reconnecting Mac worker each queue the current slot's reconcile, and nothing re-arms itself".

---

### Task 8: Webhook receiver

**Depends on:** 3, 5. **Parallel with:** 6, 7, 9.

**Files:**
- Create: `src/server/pos-inbound.ts`, `src/app/api/pos/pancake/[hookId]/route.ts`
- Test: `tests/77-pos-webhook.test.ts`

**Interfaces:**
- Consumes: `markDirty` (Task 3); `enqueueDrain`, `enqueueReconcile` (Task 5); `attributionOn`; `InboundError` (`src/server/inbound.ts`); `errorResponse` (`src/server/http.ts`); `sha256Hex`, `safeEqualHex`.
- Produces: `export const POS_HOOK_MAX_BYTES = 256 * 1024;` and `export async function handlePosWebhook(hookId: string, raw: string, secretHeader: string | null, now?: Date): Promise<{ status: 200 | 202; outcome: "queued" | "duplicate" | "no_order_id" | "wrong_shop" }>`. It throws `InboundError("Not found", 404)` and `InboundError("Unauthorized", 401)`.

**Rules (§7.3, in this order).** The route refuses a `content-length` over `POS_HOOK_MAX_BYTES` with 413 before reading, reads the body, refuses again by length, and passes the header `x-ads-pilot-secret`. The handler: look up `hookId` (unknown, `disconnected`, or the brand's switch off → 404); compare `sha256Hex(header)` with `hook_secret_sha256` in constant time (wrong or missing → 401; nothing about the body is logged); parse JSON (unparseable → treated as a hint without an order id); take the order id from `id`, `data.id` or `order.id` only (a string, or digits kept by `parseLossless`), an optional shop id from `shop_id`, `data.shop_id`, `order.shop_id`, an optional update time. A shop id that is not the connection's → `hints_wrong_shop + 1`, 202, nothing queued. Otherwise in one transaction: insert `webhook_deliveries` (`delivery_key = sha256Hex(hookId:orderId:updateTime:sha256(raw))`, `object_type = 'pos_order'`); if new, `markDirty(…, "hint")`, `enqueueDrain`, `enqueueReconcile(…, "slot")`, `last_hint_at = now`. No order id → `hints_without_id + 1`, `enqueueReconcile(…, "hint")`, 200. The handler stores nothing from the payload but that key, and never applies its content. It does not accept `x-mab-signature` and shares no code path with the CRM import.

- [ ] **Step 1: Write the failing tests** in `tests/77-pos-webhook.test.ts`:

```ts
it("A3.1 a duplicate delivery queues one read", async () => {
  const body = JSON.stringify({ id: "9001", shop_id: SHOP_A, updated_at: "2026-12-03T01:00:00" });
  expect((await handlePosWebhook(c.hookId, body, c.hookSecret, NOW)).outcome).toBe("queued");
  expect((await handlePosWebhook(c.hookId, body, c.hookSecret, NOW)).outcome).toBe("duplicate");
  expect(await db()`select requested_seq, applied_seq from pos_order_refresh where order_external_id = '9001'`).toEqual([{ requested_seq: 1n, applied_seq: 0n }]);
  expect(Number((await db()`select count(*)::int n from jobs where kind = 'pos_drain'`)[0].n)).toBe(1);
});
```
  - `A3.2 an older hint after a refund changes nothing`: the shop holds order 9002 refunded (retained 0n) and the ledger has it; a hint whose body says `status: 16` and an older `updated_at` arrives; after `drain(undefined, 50, ["pos_drain"])` the order is still refunded, retained 0n, with the same adjustment rows (the drain read the shop, not the hint).
  - `a repeat with a different body bumps the sequence and still reads once` (`requested_seq` 2n; one detail read in `pos_calls`).
  - `a wrong or missing secret is 401 and logs nothing of the body` (captured logs do not contain a marker string planted in the body; no `webhook_deliveries` row).
  - `an unknown hook, a disconnected shop and a brand switched off are 404`.
  - `another shop's hint is counted and queues nothing` (202, `hints_wrong_shop` 1, 0 jobs).
  - `a payload with no order id falls back to a reconcile` (200, `no_order_id`, `hints_without_id` 1, one `pos_reconcile` with a `:hint:` key).
  - `a body over 256 KB is refused before it is read` (the route's `POST` with `content-length: 300000` → 413).
  - `nothing from the payload is stored` (a body with `bill_full_name: "MARKER_NAME"` and `bill_phone_number: "MARKER_PHONE"`: neither marker appears in any text column of `webhook_deliveries`, `pos_order_refresh`, `jobs.payload::text`).
  - `the CRM endpoint is untouched`: a body signed with `signCrmPayload` sent to `handlePosWebhook` → 401; `handleCrmImport` with a valid signature still imports as before.
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/77-pos-webhook.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `handlePosWebhook`.**
- [ ] **Step 4: Write the route** (`POST` only; errors through `errorResponse(e, "pos.webhook")`).
- [ ] **Step 5: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/77-pos-webhook.test.ts tests/06-auth-and-inbound.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 6: Commit** with the message "A Pancake webhook only records that an order changed; the worker reads the order itself".

---

### Task 9: Matching

**Depends on:** 3, 4. **Parallel with:** 6, 7, 8.

**Files:**
- Create: `src/attribution/evidence.ts`, `src/attribution/routes.ts`, `src/attribution/match.ts`, `src/attribution/crosswalk.ts`
- Modify: `src/pos/jobs/attr_rematch.ts`
- Test: `tests/78-attribution-match.test.ts`

**Interfaces:**
- Consumes: `RouteKey`, `classifyRoute` (Task 3); `knownAd`, `creativeAt`, `audienceAt` (Task 4); `enqueueRematch` (Task 3); `audit`.
- Produces:
  ```ts
  // evidence.ts
  export type IdReject = "empty" | "unresolved_macro" | "embedded" | "invalid_format" | "too_long" | "zero";
  export function checkMetaId(v: string | null | undefined): { ok: true; id: string } | { ok: false; reason: IdReject }; // ok only when the whole string matches ^[0-9]{10,20}$
  export function evidenceIds(e: { adId: string | null; utmContent: string | null }, adFields: string[]): { ids: string[]; rejected: Array<{ field: string; reason: IdReject }> }; // adFields ⊆ ["ad_id", "p_utm_content"]; ids are distinct
  // routes.ts
  export const DEFAULT_AD_FIELDS: Record<RouteKey, string[]>; // form ["ad_id","p_utm_content"], chat ["ad_id"], others []
  export async function routeConfig(tx: Db, connectionId: string, route: RouteKey): Promise<{ state: "disabled" | "provisional" | "verified"; adFields: string[]; configVersion: number }>; // no row → disabled, defaults, version 0
  export async function setRouteState(tx: Db, connectionId: string, brandId: string, route: RouteKey, state: "disabled" | "provisional" | "verified", adFields: string[], actor: string, now: Date): Promise<number>; // supersedes the open row; returns the new config_version
  // match.ts
  export const MATCH_RULE_VERSION = 1;
  export const META_SOURCES: string[]; // facebook, fb, instagram, ig, meta, messenger, an
  export type MatchState = "matched" | "partial_level" | "post_only" | "non_meta" | "unattributed" | "unknown_ad" | "conflict" | "not_a_purchase" | "route_disabled" | "needs_brand";
  export type MatchReason = "no_evidence" | "unresolved_macro" | "invalid_format" | "wrong_account" | "hierarchy_mismatch" | "ad_not_delivering" | "ids_disagree" | "not_in_mirror" | "owner" | null;
  export interface MatchDecision { level: "ad" | "adset" | "campaign" | "post" | "non_meta" | "none"; state: MatchState; reason: MatchReason; adAccountMetaId: string | null; campaignMetaId: string | null; adsetMetaId: string | null; adMetaId: string | null; postId: string | null; method: "native_ad_id" | "utm_content" | "both_agree" | "owner_correction" | null; provisional: boolean; candidates: string[] }
  export async function decideMatch(tx: Db, orderId: string, o?: { treatRouteAs?: "provisional" }): Promise<MatchDecision>; // reads only. `treatRouteAs` (used only by the diagnostic, Task 10) classifies the evidence as if the order's route were provisional with `DEFAULT_AD_FIELDS`, whatever its stored state; `rematchOrder` never passes it
  export function storedReason(r: IdReject): "no_evidence" | "unresolved_macro" | "invalid_format"; // empty → no_evidence; unresolved_macro → unresolved_macro; embedded, too_long, zero, invalid_format → invalid_format
  export async function rematchOrder(tx: Db, orderId: string, now: Date, o?: { ruleVersion?: number }): Promise<{ changed: boolean; inserted: boolean; state: MatchState }>; // ruleVersion defaults to MATCH_RULE_VERSION (an argument so a test can pass 2; the constant cannot be mocked from inside its own module)
  export async function correctMatch(tx: Db, orderId: string, choice: { adMetaId: string } | "unattributed", actor: { id: string; role: Role }, now: Date): Promise<void>;
  // crosswalk.ts
  export async function linkCrm(tx: Db, brandId: string): Promise<number>; // pos_order_xref source 'crm' for crm_events whose external_id equals an order's id or display_ref
  export async function crmOverlap(tx: Db, brandId: string): Promise<number>;
  ```
- Job handler `attr_rematch`: `withSystem((tx) => rematchOrder(tx, orderId, now))`. Enqueues nothing.

**Rule version 1 (§8.2), with these fixed points.** `needs_brand` orders → state `needs_brand`. Not a `sale` → `not_a_purchase`. Route `disabled` → `route_disabled`. No valid id: valid and known campaign or ad set ids in `ev_utm_campaign` / `ev_utm_term` → `partial_level`; a valid `ev_post_id` on a verified route → `post_only`; marketplace route, or `ev_utm_source` present and not in `META_SOURCES` → `non_meta`; else `unattributed` with reason `storedReason(<the first rejection>)`, or `no_evidence` when nothing was rejected. `MatchReason` therefore holds only `no_evidence`, `unresolved_macro` or `invalid_format` for these (§8.2 step 2); the finer `IdReject` is kept only in `evidenceIds`' result, for the diagnostic and the drawer's wording. One id (or several equal): `knownAd`; not found → `unknown_ad` / `not_in_mirror`; found in another brand or in an account not in `pos_shop_accounts` → `conflict` / `wrong_account`; the order's campaign or ad set id valid and different from the ad's parents → `conflict` / `hierarchy_mismatch`; no impression in `insights_daily` (level `ad`) in the 28 account-local days up to the order's day → `conflict` / `ad_not_delivering`; else `matched`, method `native_ad_id`, `utm_content` or `both_agree`. Different ids → `conflict` / `ids_disagree`. `candidates` is always the distinct valid ad ids among the order's `pos_order_evidence` rows with `field` `ad_id` or `p_utm_content` (so two values of one field over time disagree too); it is computed, not stored on the match row. `provisional` is true on a `provisional` route.
`rematchOrder` inserts a new `pos_order_matches` row and flips `is_current` in one transaction when the decision differs from the current row (level, state, reason, ids, `provisional`) OR the current row's `rule_version` or `route_config_version` is not the one in force: a new rule version or route version always adds an attempt (`inserted: true`), and `changed` is true only when level, state, reason, ids or `provisional` differ (totals move only then). With nothing different it inserts nothing. A current row with method `owner_correction` is never replaced. For level `ad` it stores `creative_meta_id`, `asset_id`, `post_id` (the creative's story), `audience_key` and `resolved_basis` from `creativeAt` / `audienceAt` at the order's `placed_at`; `asset_id` stays null for a multi-asset creative. `correctMatch` is owner only, accepts only an id that is among `candidates` (a valid ad id in the order's `pos_order_evidence` under `ad_id` or `p_utm_content`; else `UserError("That ad is not on this order.")`), and writes an audit row `attribution.corrected`.

- [ ] **Step 1: Write the failing tests** in `tests/78-attribution-match.test.ts` (ads from `seedAd`, impressions from `seedSpend`, routes set with `setRouteState(…, "verified", …)` unless the test says otherwise; `matchOf(id)` = the current match row):

```ts
it("A2.1 two submissions match their own ads", async () => {
  await ingest(order({ id: "1001", ad_id: AD_A, p_utm_content: AD_A, link: "https://shop.example/p" }));
  await ingest(order({ id: "1002", ad_id: AD_B, p_utm_content: AD_B, link: "https://shop.example/p" }));
  expect(await matchOf("1001")).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_A, adset_meta_id: ADSET_A, campaign_meta_id: CAMPAIGN_1, method: "both_agree" });
  expect(await matchOf("1002")).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_B, adset_meta_id: ADSET_B });
});
it("ids are whole strings of 10 to 20 digits", () => {
  expect(checkMetaId(AD_A)).toEqual({ ok: true, id: AD_A });
  expect(checkMetaId("{{ad.id}}")).toEqual({ ok: false, reason: "unresolved_macro" });
  expect(checkMetaId("%7B%7Bad.id%7D%7D")).toEqual({ ok: false, reason: "unresolved_macro" });
  expect(checkMetaId(`video_${AD_A}`)).toEqual({ ok: false, reason: "embedded" });
  expect(checkMetaId("0")).toEqual({ ok: false, reason: "zero" });
  expect(checkMetaId("")).toEqual({ ok: false, reason: "empty" });
  expect(checkMetaId("null")).toEqual({ ok: false, reason: "invalid_format" });
  expect(checkMetaId("1".repeat(21))).toEqual({ ok: false, reason: "too_long" });
});
```
  - `A2.2 an organic order is unattributed` (a form order with a link and no tags, and a manual order: state `unattributed`, reason `no_evidence`; an order whose only signal is `fbclid` in the link: the same).
  - `A2.3 the order arrives with and without its tags` (the list row lacks `p_utm_content` and `ad_id`, the detail carries `AD_A` → after both, matched to `AD_A`; then a later thinner snapshot without them → still matched to `AD_A`).
  - `A2.4 an id of an ad that stopped delivering is a conflict` (an ad with impressions only 40 days before the order → `conflict` / `ad_not_delivering`; the same order dated inside its delivery → `matched`).
  - `A2.5 a conversation alone earns nothing` (chat order with `conversation_id` and no `ad_id` → `unattributed`; with `ad_id` on a verified chat route → `matched`, method `native_ad_id`; on a provisional chat route → `matched` with `provisional` true; on a disabled one → `route_disabled`).
  - `A2.6 a reused post credits the ad, else the post` (two ads sharing `POST_1`: an order with `AD_A` → matched to `AD_A` only; an order with only `post_id` `POST_1` on a verified route → `post_only`, `post_id` set, no ad; exactly one current match per order).
  - `A4.4 a creative change tomorrow does not move yesterday's sales` (an order matched yesterday with creative `cr_1` / asset X; the ad's creative changes today, `snapshotHistory` and `rematchOrder` run → the current match still has `creative_meta_id` `cr_1` and asset X; an order placed after the change resolves to `cr_2`).
  - `an order before history began keeps its ad and leaves the creative empty` (`resolved_basis` `not_recorded`, `creative_meta_id` null, state `matched`).
  - `a multi-asset creative earns ad credit only` (`asset_id` null).
  - `different ids are a conflict the owner settles` (`ad_id` `AD_A`, `p_utm_content` `AD_B` → `conflict` / `ids_disagree`, candidates both; `correctMatch(…, { adMetaId: AD_B })` → current match `matched`, method `owner_correction`, an audit row; `correctMatch` with an id not on the order rejects with `That ad is not on this order.`; an operator is refused; a later `rematchOrder` leaves the correction in place).
  - `an unknown ad is retried after the next sync` (`unknown_ad`; after `seedAd` and `rematchOrder` → `matched`; two match rows, one current).
  - `an ad of another brand or an unmapped account is a conflict` (`wrong_account`; no row of the other brand is read into this brand's match).
  - `a campaign id that disagrees with the ad's parents is a conflict` (`hierarchy_mismatch`).
  - `campaign or ad set only keeps that level` (`partial_level`, level `adset`).
  - `a marketplace order and a non-Meta source are non_meta, apart from unattributed`.
  - `a return order is not a purchase`; `a rule version bump adds an attempt and keeps the old row` (`rematchOrder(tx, id, NOW, { ruleVersion: 2 })` on a matched order → `{ changed: false, inserted: true }`; two rows, the current one with `rule_version` 2 and the same ad, the old one kept with `is_current` false; a second call with 2 inserts nothing).
  - `a 17-digit ad id reaches the match row exactly` (an ad seeded with id `BIG_ID`, which is 17 digits; the payload sends `ad_id` as a JSON number through `parseLossless`; the match row's `ad_meta_id` is `"12345678901234567"`).
  - `a rejected id is stored under one of three reasons` (`ad_id` `"0"`, `"video_" + AD_A` and 21 digits each give `unattributed` / `invalid_format`; `""` gives `no_evidence`; `"{{ad.id}}"` gives `unresolved_macro`; `evidenceIds(...).rejected` still says `zero`, `embedded`, `too_long`).
  - **RD addition 1** `a hand-made ad in Ads Manager earns credit and nothing is written`: `seedAd(brand, acct, { ad: AD_A, …, management: "monitor_only" })`; an order carrying `AD_A` → `matched` to it; `stableStringify` of the ad's, ad set's and campaign's `meta_objects` rows is equal before and after; no job with `is_write` exists; the whole flow run with `countingFactory()` in place leaves `writes` equal to `[]`.
  - `one sale reported twice is linked, not counted twice` (`linkCrm` links a `crm_events` purchase whose `external_id` equals the order's display reference; `crmOverlap` is 1; `crm_events` is unchanged).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/78-attribution-match.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `evidence.ts` and `routes.ts`.**
- [ ] **Step 4: Write `match.ts`.**
- [ ] **Step 5: Write `crosswalk.ts` and the `attr_rematch` handler.**
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/78-attribution-match.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** with the message "An order earns at most one ad credit, only from an id the order itself carries".

---

### Task 10: The 30-order diagnostic

**Depends on:** 5, 9. **Parallel with:** 11, 12.

**Files:**
- Create: `src/pos/diagnostic.ts`, `scripts/pos-inspect.ts`
- Modify: `src/pos/jobs/pos_diagnose.ts`
- Test: `tests/79-pos-diagnostic.test.ts`

**Interfaces:**
- Consumes: `posAdapterFor`, `posSettled`, `enqueuePosJob`, `enqueueReconcile`, `setConnectionStatus` (Task 5); `applyOrderSnapshot`, `loadConnectionCtx`, `classifyRoute`, `stageOf` (Task 3); `rematchOrder`, `decideMatch`, `evidenceIds`, `setRouteState`, `DEFAULT_AD_FIELDS` (Task 9); `normalizeOrder`, `parseLossless` (Task 2).
- Produces:
  ```ts
  export type DiagClass = "matched" | "missing_id" | "unresolved_macro" | "invalid_format" | "unknown_ad" | "conflict" | "wrong_shop" | "non_meta";
  export interface DiagnosticReport {
    sampleSize: number;
    contract: { idIsKey: boolean; listDetailAgree: boolean; timeForm: string; listFields: number; detailFields: number; neededFields: number };
    routes: Array<{ route: RouteKey; orders: number; fields: Record<string, number>; matched: number; verdict: "can_confirm" | "needs_check" | "cannot_carry" }>;
    classes: Record<DiagClass, { count: number; orders: string[] }>; // orders are display references
    conflicts: Record<"ids_disagree" | "wrong_account" | "hierarchy_mismatch" | "ad_not_delivering", number>;
    matchedAds: Array<{ adMetaId: string; adName: string; orders: number }>;
    money: { currencies: Record<string, number>; unknownCurrency: number; badAmount: number; samples: Array<{ displayRef: string; amount: string; placedManila: string }> };
    stages: Partial<Record<Stage, number>>; unknownStatusCodes: number[]; historyHasTimes: boolean;
    payment: { cod: Record<string, number>; prepaid: Record<string, number> };
  }
  export function buildDiagnostic(rows: Array<{ list: NormalizedOrder | null; detail: NormalizedOrder | null; decision: MatchDecision | null; refused?: "wrong_shop" }>, adNames: Map<string, string>): DiagnosticReport; // pure
  export function inspectFile(text: string, o: { shopId: string }): DiagnosticReport; // pure: no database, no network; every valid id is classed unknown_ad
  export async function runDiagnose(connectionId: string, now: Date, o?: { kind?: "auto" | "manual"; refs?: string[] }): Promise<{ runId: string; contractOk: boolean; skipped?: string }>;
  ```
- `scripts/pos-inspect.ts <file.json>`: reads the file, prints `JSON.stringify(inspectFile(...), null, 2)`; imports nothing from `@/lib/db`.

**Rules.** `runDiagnose` (auto), in this order: (1) one list page of the 30 newest orders before the cutoff plus one detail read for each row of this shop (at most 31 reads); a row of another shop is counted `wrong_shop`, not read again and not stored. (2) Each detail goes through `applyOrderSnapshot`. (3) BEFORE any match is made, a `pos_routes` row is created (through `setRouteState`, actor `system:diagnostic`) for each route seen that has none: `provisional` when at least one sampled order of that route has a valid id in the route's `DEFAULT_AD_FIELDS` (from `evidenceIds`), else `disabled`. (4) `rematchOrder` for each stored order: the stored match uses the route's real state. (5) The report's classes do not depend on route state: each order is classified from `decideMatch(tx, orderId, { treatRouteAs: "provisional" })` mapped as: `matched` → `matched`; `unknown_ad` → `unknown_ad`; `conflict` → `conflict` (its reason counted in `conflicts`); `non_meta` → `non_meta`; `unattributed` with reason `unresolved_macro` → `unresolved_macro`, `invalid_format` → `invalid_format`, `no_evidence` → `missing_id`; `partial_level` and `post_only` → `missing_id` (no ad id); a refused row → `wrong_shop`. So a manual order (route `disabled`) is `missing_id` and a marketplace order is `non_meta` in the report, while their stored matches say `route_disabled`. `inspectFile` uses the same mapping with every valid id classed `unknown_ad`, and an order with two different valid ids classed `conflict`. It writes one `pos_diagnostic_runs` row (`kind`, `sample_size`, the report). If the contract holds it enqueues `pos_backfill` (`pos_backfill:${id}:start`) and `enqueueReconcile(…, "slot")`; if not, the connection becomes `needs_attention` / `ids_not_as_documented` and nothing more is queued. Manual with `refs` (at most 30): each display reference is looked up in the ledger and re-read by its id; one not imported is listed under `missing_id` with the suffix " (not imported yet)". The report holds counts, display references, stages, classes, ad ids and ad names already in the mirror (through `untrustedText`, 80) and nothing else. `samples` are the three newest orders with money state `ok`, amount from `formatMoney`, time in Manila. Verdicts: `can_confirm` when every sampled order of the route with a valid id matched; `needs_check` when some are `unknown_ad` or `conflict`; `cannot_carry` when none carries a valid id.

- [ ] **Step 1: Write the failing tests** in `tests/79-pos-diagnostic.test.ts`:
  - `A1.1 the diagnostic tells the classes apart`: a simulated shop loaded from `tests/fixtures/pos/orders.json` (each row through `SimShop.put`), with `AD_A` and `AD_B` seeded by `seedAd` and given impressions by `seedSpend`, and `120210000000000901`/`902` seeded nowhere. Its 30 list rows are: 15 form orders that match `AD_A` or `AD_B` (one of them with `order_currency` `XXX`); 3 form orders with no id; 2 with `p_utm_content` `{{ad.id}}`; 1 with `ad_id` `abc`; 2 with a valid id not in the mirror; 2 with disagreeing ids; 1 marketplace order; 3 manual orders; and 1 row whose `shop_id` is `SHOP_B` (29 stored, 1 refused). Assert `classes.matched.count` 15, `missing_id` 6 (the 3 form orders and the 3 manual ones), `unresolved_macro` 2, `invalid_format` 1, `unknown_ad` 2, `conflict` 2, `non_meta` 1, `wrong_shop` 1, `money.unknownCurrency` 1, `conflicts.ids_disagree` 2, and that each class lists its display references.
  - `the sample is 31 reads and goes through the normal path` (a shop of 30 own orders: `pos_calls` grows by 31; 30 `pos_orders` rows; one run row with `kind` `auto` and `sample_size` 30).
  - `a clean sample starts the import by itself, a broken contract does not` (queued `pos_backfill` and `pos_reconcile` in the first case; none, and `needs_attention`, in the second).
  - `routes the sample supports start provisional, the others disabled` (form `provisional`, chat without ids `disabled`).
  - `the report holds no customer data` (the fixture rows carry `MARKER_NAME`, `MARKER_PHONE`, `MARKER_ADDRESS`, `MARKER_NOTE` and links under `https://shop.example/`: `JSON.stringify(report)` contains no `MARKER_` and no `https://`).
  - `routes exist before any match is made, and stored matches keep the real route state` (after the run: the manual orders' stored match state is `route_disabled` while the report counts them under `missing_id`; the form orders' stored matches are `provisional`).
  - `three sample amounts in Manila time` (an order placed `2026-12-01T16:30:00` shows `Dec 2, 12:30 AM`-style Manila text and `PHP 1,299.00`).
  - `the offline inspector reads a file and nothing else` (`inspectFile(readFileSync("tests/fixtures/pos/orders.json", "utf8"), { shopId: SHOP_A })` returns `classes.matched.count` 0, `unknown_ad` 17 (the 15 that match in the database run plus the 2 unknown ones), `conflict` 2, `missing_id` 6, `unresolved_macro` 2, `invalid_format` 1, `non_meta` 1, `wrong_shop` 1, `money.unknownCurrency` 1; with `sql` mocked to throw, it still returns).
  - `checking specific orders re-reads them` (two imported refs → 2 reads; an unknown ref is listed as not imported yet).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/79-pos-diagnostic.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `buildDiagnostic` and `inspectFile`.**
- [ ] **Step 4: Write `runDiagnose`, the job handler and the script.**
- [ ] **Step 5: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/79-pos-diagnostic.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 6: Commit** with the message "Connecting a shop produces a report from 30 recent orders before any history is imported".

---

### Task 11: Reports

**Depends on:** 9. **Parallel with:** 10.

**Files:**
- Create: `src/attribution/report.ts`, `src/attribution/maturity.ts`, `src/attribution/reconcile.ts`, `src/demo/pos-example.ts`, `scripts/seed-pos-demo.ts`
- Test: `tests/80-attribution-report.test.ts`

**Interfaces:**
- Consumes: the tables; `GROUP_OF`, `Stage`, `isKept` (Task 3); `attributionSettings` (Task 1); `formatMoney`. Readers take a database handle and nothing else: this folder imports nothing from `src/pos/pancake/`, `src/pos/connect.ts` or `src/pos/sync.ts`.
- Produces:
  ```ts
  // report.ts
  export interface Scope { accountIds: string[]; from: string; to: string; campaignId?: string; assetId?: string }
  export type Figure<T> = { value: T } | { unavailable: string };
  export const roasText = (x100: number) => `${(x100 / 100).toFixed(2)}×`;
  export interface PosFigures { currency: string; spendMinor: bigint | null; metaPurchases: bigint | null; placed: number; kept: number; netCollectedMinor: Figure<bigint>; costPerPlaced: Figure<bigint>; collectedCpp: Figure<bigint>; collectedRoasX100: Figure<number>; settledPct: number; mature: boolean; pendingMoney: number }
  export interface AdRow extends PosFigures { adMetaId: string; adName: string; adsetMetaId: string | null; audienceKind: string | null; campaignMetaId: string | null; adAccountMetaId: string; managed: boolean }
  export async function adReport(tx: Db, brandId: string, scope: Scope, now: Date): Promise<{ rows: AdRow[]; levelOnly: number; spendNotByAdMinor: bigint | null; boundaryNote: string | null }>;
  export interface CreativeRow extends PosFigures { assetId: string; ads: AdRow[]; postOnly: number; notRecorded: number }
  export async function creativePosReport(tx: Db, brandId: string, scope: Scope, now: Date): Promise<CreativeRow[]>;
  export async function campaignPosColumns(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Map<string, PosFigures>>; // by campaign id
  export interface FeedState { connected: boolean; status: string | null; statusText: string | null; lastReconciledAt: Date | null; watermarkAt: Date | null; lastAppliedAt: Date | null; pendingHints: number; metaSyncedAt: Date | null; stale: boolean; notSyncedSince: Date | null; moneyConfirmed: boolean }
  export async function feedState(tx: Db, brandId: string, now: Date): Promise<FeedState>;
  export interface ShopSummary extends PosFigures { contribution: Figure<bigint>; pendingCod: { orders: number; minor: bigint }; groups: Record<Group, number>; underReturned: { returning: number; partial_return: number; refunded: number }; coverage: { matched: number; eligible: number; netMatchedMinor: bigint; netEligibleMinor: bigint }; unmatched: { orders: number; minor: bigint }; provisional: number; shippingChargedMinor: bigint; feed: FeedState }
  export async function shopSummary(tx: Db, brandId: string, scope: Scope, now: Date): Promise<ShopSummary[]>; // one per currency
  export async function cashView(tx: Db, brandId: string, from: string, to: string): Promise<Array<{ date: string; currency: string; collectedMinor: bigint; refundedMinor: bigint }>>; // Manila date of each adjustment's occurred_at
  export type UnmatchedFilter = "all" | "no_ad_id" | "conflict" | "unknown_ad" | "route_not_confirmed" | "needs_brand";
  export async function unmatchedOrders(tx: Db, brandId: string, scope: Scope, filter: UnmatchedFilter): Promise<Array<{ orderId: string; displayRef: string; placedAt: Date; stage: Stage; route: RouteKey; reasonText: string; candidates: string[] }>>; // candidates: the distinct valid ad ids in the order's `pos_order_evidence` rows with field `ad_id` or `p_utm_content` (Task 3 writes them; the match row has no such column)
  export async function orderCount(tx: Db, brandId: string, scope: Scope): Promise<number>; // sale orders only
  // maturity.ts
  export async function settleDays(tx: Db, brandId: string): Promise<{ days: number; basis: "setting" | "derived" | "default"; sample: number }>; // attribution_settings.maturity_days; else the 90th percentile of days placed→settled once 50 orders have settled; else 14
  // reconcile.ts
  export type Bucket = "matched_ad" | "adset_or_campaign" | "post_only" | "conflict" | "unknown_ad" | "unattributed" | "non_meta" | "route_not_confirmed" | "needs_brand";
  export async function reconciliation(tx: Db, brandId: string, scope: Scope): Promise<Array<{ currency: string | null; buckets: Record<Bucket, { count: number; netMinor: bigint }>; shop: { count: number; netMinor: bigint }; differences: Array<{ label: string; count: number }>; balanced: boolean }>>;
  // src/demo/pos-example.ts
  export async function seedPosExample(brandId: string, ownerId: string, o: { now: Date; account?: string; mirror?: boolean }): Promise<{ scope: Scope; adA: string; adB: string; assetId: string; connectionId: string }>;
  export const EXAMPLE_IDS: { shop: string; campaign: string; adsetA: string; adsetB: string; adA: string; adB: string }; // its own obviously fake ids, defined in this file
  ```
- `src/demo/pos-example.ts` is production code: it imports nothing from `tests/` (its ids are `EXAMPLE_IDS`, e.g. shop `"900101"`, ads `"120210000000001011"` and `"120210000000001022"`). `seedPosExample` places everything relative to `o.now`: the window (`scope.from` to `scope.to`) is the 7 Manila days ending 21 days before `o.now`'s Manila date, so the cohort is wholly before `now` and mature at the 14-day default; `watermark_at = last_reconciled_at = last_applied_at = o.now`; every order has a timed `status_history` inside or after the window and before `now`. With `mirror: false` it seeds no `meta_objects`, `library_*` or `insights_daily` row and expects the two ads to exist already (Task 16 uses this). `scripts/seed-pos-demo.ts` passes `now: await appNow(sql())`.
- `seedPosExample` builds the brief's example with synthetic data: the switch on, a `sim` connection (`active`, amounts confirmed, form route verified), one video asset used by two ads (`AD_A` in a broad ad set, `AD_B` in an interest ad set) with history rows, ad-level spend of PHP 3,000 each over the window, and 25 orders through `applyOrderSnapshot` and `rematchOrder`: 15 for `AD_A` (6 collected at PHP 1,200, the rest spread over canceled, returned and delivered) and 10 for `AD_B` (9 collected at PHP 1,200, 1 canceled). `scripts/seed-pos-demo.ts` runs it for the demo brand `masterclass` and prints the returned object as JSON.

**Rules.**
- Spend: `insights_daily` at `level = 'ad'`, summed first, one attribution setting per account (`account_default`; if absent, the alphabetically first present); orders summed separately from current matches; the two joined by ad id. Ads with spend and no orders stay with zeros; matched orders whose ad has no spend rows stay with `spendMinor` null. The ad rows' total against the account-level rows gives `spendNotByAdMinor`.
- Headline figures count matches with level `ad` on verified routes with `provisional` false; provisional matches are the `provisional` count. Orders with `brand_state = 'needs_brand'` are in no figure but their bucket.
- Cohort date: a matched order's `placed_at` on the calendar of its ad account (`meta_assets.timezone_name`); unmatched orders use `Asia/Manila`. `boundaryNote` is `Orders are grouped by the ad account's day (UTC+X); the shop's day is Manila.` when an account's zone is not Manila's.
- Ratios (integer, half up): `costPerPlaced = spend / placed`; `collectedCpp = spend / kept`; `collectedRoasX100 = net × 100 / spend`. Unavailable reasons, exact: zero denominator → `no kept purchases` / `no orders` / `no spend`; amounts not confirmed → `Amounts not confirmed yet`; order currency differs from the account's → `different currencies`; `pendingMoney > 0` → the figure carries the value and the row's `pendingMoney` count (the screen adds "incomplete: N orders pending"); feed stale → `Orders not synced since <Manila time>`.
- `feedState.stale` is true when a connection exists and its status is not `active`, or its watermark is more than 12 hours before `now`; `notSyncedSince` is the watermark. A scope whose `to` is after the watermark's Manila date makes every ratio and net figure of `shopSummary`, `adReport`, `creativePosReport` and `campaignPosColumns` unavailable with the stale reason when `stale` is true.
- Kept purchase and net collected sales as §10.3; `groups` holds the seven groups plus "Status not recognised" and sums to the shop's sale-order count; `contribution` is available only when a verified `pos_cost_inputs` row covers the dates, else `{ unavailable: "needs your costs: <the inputs missing>" }`.
- Maturity: a cohort is mature when its newest day is older than `settleDays`; `settledPct` = settled orders ÷ orders.
- `reconciliation`: every sale order is in exactly one bucket; `balanced` is true when bucket counts and amounts equal the shop's; orders that cannot be valued or dated are `differences` rows (`orders with unknown currency`, `orders with an unreadable amount`, `orders with an unreadable time`, `orders with amount pending`).

- [ ] **Step 1: Write the failing tests** in `tests/80-attribution-report.test.ts` (`read = (fn) => withBrandScope([brand], fn)`, so every reader is exercised under the pages' role):

```ts
it("A5.1 the worked example", async () => {
  const ex = await seedPosExample(brand, owner.id, { now: NOW });
  const { rows } = await read((tx) => adReport(tx, brand, ex.scope, NOW));
  const a = rows.find((r) => r.adMetaId === ex.adA)!, b = rows.find((r) => r.adMetaId === ex.adB)!;
  expect([a.spendMinor, a.placed, a.kept, a.netCollectedMinor]).toEqual([300000n, 15, 6, { value: 720000n }]);
  expect([b.spendMinor, b.placed, b.kept, b.netCollectedMinor]).toEqual([300000n, 10, 9, { value: 1080000n }]);
  expect([a.costPerPlaced, a.collectedCpp, a.collectedRoasX100]).toEqual([{ value: 20000n }, { value: 50000n }, { value: 240 }]);
  expect([b.costPerPlaced, b.collectedCpp, b.collectedRoasX100]).toEqual([{ value: 30000n }, { value: 33333n }, { value: 360 }]);
  const [video] = await read((tx) => creativePosReport(tx, brand, ex.scope, NOW));
  expect([video.spendMinor, video.placed, video.kept, video.netCollectedMinor, video.costPerPlaced, video.collectedCpp, video.collectedRoasX100])
    .toEqual([600000n, 25, 15, { value: 1800000n }, { value: 24000n }, { value: 40000n }, { value: 300 }]);
  expect([formatMoney(50000n, "PHP"), formatMoney(33333n, "PHP"), formatMoney(40000n, "PHP"), roasText(300)]).toEqual(["PHP 500.00", "PHP 333.33", "PHP 400.00", "3.00×"]);
});
it("A4.3 two ad rows, one creative total", async () => {
  const ex = await seedPosExample(brand, owner.id, { now: NOW });
  expect((await read((tx) => adReport(tx, brand, ex.scope, NOW))).rows.map((r) => r.adMetaId).sort()).toEqual([ex.adA, ex.adB].sort());
  const videos = await read((tx) => creativePosReport(tx, brand, ex.scope, NOW));
  expect(videos).toHaveLength(1);
  expect(videos[0].ads.map((x) => [x.audienceKind, x.kept]).sort()).toEqual([["broad", 6], ["interest", 9]]);
  expect(videos[0].placed).toBe(25); // the union: no order twice
});
```
  - `A4.5 four reports of one sale are one order`: one sale exists as a POS order, a `crm_events` purchase with the same reference, a `pos_order_xref` row with source `webcake`, and `actions.purchase` 1 in `insights_daily` → `orderCount` is 1, `shopSummary[0].placed` is 1, the ad row has `placed` 1 and `metaPurchases` 1n as its own field; `linkCrm` leaves `crm_events` and `verifiedProfit`'s result unchanged.
  - `A5.8 a late refund revises its cohort once`: an order placed Dec 1 and collected Dec 3 at 1200; a refund of 1200 on Dec 20 → the Dec 1 to Dec 7 cohort has `kept` 0 and net `{ value: 0n }`; `cashView` shows +120000n on Dec 3 and −120000n on Dec 20, and no other row; a Dec 20 cohort has no negative sale.
  - `A6.5 buckets equal the shop's totals`: a shop with one order in each of the nine buckets plus one with unknown currency and one with an unreadable time → `balanced` true, bucket counts sum to `shop.count`, and `differences` holds exactly `{ label: "orders with unknown currency", count: 1 }` and `{ label: "orders with an unreadable time", count: 1 }`.
  - `the seven stages are shown apart and add up` (orders in every status code: `groups` matches §10.1 and its values sum to the order count; a delivered COD order is in `pendingCod`, not kept and not canceled).
  - `spend is never multiplied` (an ad with 15 orders and two `insights_daily` rows for one day under different attribution settings: `spendMinor` is one row's amount).
  - `an ad with spend and no orders stays, an ad with orders and no spend stays` (zeros with `collectedCpp` `{ unavailable: "no kept purchases" }`; `spendMinor` null with `collectedCpp` `{ unavailable: "no spend" }`).
  - `amounts stay hidden until confirmed` (`money_confirmed_at` null: `netCollectedMinor`, `collectedCpp`, `collectedRoasX100` are `{ unavailable: "Amounts not confirmed yet" }`; `placed` and `kept` are still numbers).
  - `different currencies give no ratio`; `amount pending is never zero` (a collected order with unreadable merchandise: `pendingMoney` 1 and it is absent from net).
  - `provisional routes are counted apart` (route `provisional`: headline `kept` 0, `provisional` equals the matched count).
  - `maturity` (`settleDays` is 14 with fewer than 50 settled orders; the 90th percentile with 50; the setting when set; a cohort ending 3 days ago is not mature and `settledPct` is its share).
  - `contribution needs verified costs` (`{ unavailable: … }` naming the missing inputs; with a verified row the exact subtraction of §10.5).
  - `readers call no provider (the real guard is the import-graph test in Task 16)` (`pos_calls` and the count of `jobs` are unchanged by every reader above; the readers cannot reach an adapter at all, which Task 16's import-graph test is what proves).
  - **Review Focus 3** `an order placed at 00:30 Manila belongs to that Manila day`: an order with `inserted_at` `2026-12-01T16:30:00` matched to an ad of `act_demo_ph` is in the Dec 2 cohort (scope `from` and `to` `2026-12-02`: `placed` 1; scope Dec 1: 0). The same order matched to an ad of an account whose `timezone_name` the test sets to `America/Los_Angeles` is in that account's Dec 1 cohort, and `boundaryNote` is `Orders are grouped by the ad account's day (UTC-8); the shop's day is Manila.`
  - **Review Focus 4** `a stopped feed is never a day with no sales`: watermark Dec 3 12:00 Manila, connection `needs_attention`, `now` Dec 6; scope Dec 4 to Dec 5 → `shopSummary[0].feed.stale` true, `collectedCpp` `{ unavailable: "Orders not synced since Dec 3, 12:00 PM" }`, and the same for every `adReport` row; scope Dec 1 to Dec 2 (wholly before the watermark) still returns values.
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/80-attribution-report.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `src/demo/pos-example.ts` and `scripts/seed-pos-demo.ts`.**
- [ ] **Step 4: Write `maturity.ts` and `report.ts`.**
- [ ] **Step 5: Write `reconcile.ts`.**
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/80-attribution-report.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** with the message "Reports join Meta spend and collected POS sales by ad, and reconcile to the shop's own totals".

---

### Task 12: Readiness readers for a later Autopilot step

**Depends on:** 11. **Parallel with:** 10.

**Files:**
- Create: `src/attribution/readiness.ts`
- Test: `tests/81-attribution-readiness.test.ts`

**Interfaces:**
- Consumes: `adReport`, `shopSummary`, `feedState`, `Scope`, `Figure` (Task 11); `settleDays`; `reconciliation`.
- Produces (nothing under `src/cycle/` calls these):
  ```ts
  export interface Leading { spendMinor: bigint | null; linkClicks: bigint | null; landingPageViews: bigint | null; metaPurchases: bigint | null; placed: number; confirmed: number; confirmationRatePct: Figure<number>; costPerPlaced: Figure<bigint>; costPerConfirmed: Figure<bigint>; earlyCancelRatePct: Figure<number>; label: "Leading indicators, not a verdict" }
  export async function leadingIndicators(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Leading>;
  export async function matureOutcomes(tx: Db, brandId: string, scope: Scope, now: Date): Promise<{ kept: number; netCollectedMinor: Figure<bigint>; collectedCpp: Figure<bigint>; collectedRoasX100: Figure<number>; contribution: Figure<bigint>; settledPct: number; coveragePct: number } | { unavailable: string }>;
  export type Block = "no_extra_kept_purchases" | "too_few_kept_purchases" | "still_collecting" | "feed_stale" | "reconciliation_open" | "coverage_low" | "amounts_unconfirmed" | "routes_unconfirmed" | "periods_differ";
  export const BLOCK_TEXT: Record<Block, string>;
  export async function posReadiness(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Block[]>;
  export async function marginalCpp(tx: Db, brandId: string, adsetMetaId: string, baseline: { from: string; to: string }, test: { from: string; to: string }, now: Date): Promise<{ value: bigint; currency: string; extraSpendMinor: bigint; extraKept: number; baselineKept: number; testKept: number; rangeNote: string } | { blocked: Block[] }>;
  export async function shadowVerdict(tx: Db, brandId: string, adsetMetaId: string, scope: Scope, targetCppMinor: bigint | null, now: Date): Promise<{ line: string } | null>; // "If Autopilot used collected sales: <name> would hold (above your PHP 400 target). Not used for decisions."
  ```

**Rules.** `marginalCpp` = (spend in test − spend in baseline) ÷ (kept in test − kept in baseline), half up. Blocks: periods of different length → `periods_differ`; extra kept ≤ 0 → `no_extra_kept_purchases`; fewer than 10 kept in either period → `too_few_kept_purchases`; either period not mature → `still_collecting`; feed older than 12 hours → `feed_stale`; `reconciliation` not balanced → `reconciliation_open`; match coverage under 70% → `coverage_low`; amounts or the route unconfirmed → `amounts_unconfirmed`, `routes_unconfirmed`. An order that is merely not delivered yet is never counted against an ad: the early cancel rate counts only `canceled` and `removed`. `shadowVerdict` is a display line, not a recommendation to scale: it returns null when no target is given, or when `posReadiness` holds any of `feed_stale`, `amounts_unconfirmed`, `routes_unconfirmed` or `still_collecting`. The volume blocks (`too_few_kept_purchases`, `no_extra_kept_purchases`), `coverage_low` and `reconciliation_open` gate only `marginalCpp` and never suppress the line. It reads `autopilot_decisions` only to name what Autopilot decided and writes nothing.

- [ ] **Step 1: Write the failing tests** in `tests/81-attribution-readiness.test.ts`:
  - `A6.3 marginal CPP and what blocks it`: an ad set with a mature 7-day baseline (spend PHP 3,000, kept 10) and a mature 7-day test (spend PHP 4,200, kept 12) → `{ value: 60000n, extraSpendMinor: 120000n, extraKept: 2, baselineKept: 10, testKept: 12 }` (the brief's PHP 600). Test kept 10 → `{ blocked: ["no_extra_kept_purchases"] }`; baseline kept 9 → contains `too_few_kept_purchases`; a test period ending yesterday → contains `still_collecting`; periods of 7 and 6 days → contains `periods_differ`; a watermark 13 hours old → contains `feed_stale`; coverage 60% → contains `coverage_low`; amounts unconfirmed → contains `amounts_unconfirmed`.
  - `undelivered COD is never failure evidence`: 10 placed orders, 8 shipped and 2 canceled → `earlyCancelRatePct` `{ value: 20 }`, and `matureOutcomes` is `{ unavailable: "still collecting" }`.
  - `leading indicators carry their counts and their label` (confirmation rate 5 of 10 → `{ value: 50 }`; zero placed → `{ unavailable: "no orders" }`).
  - `the shadow line says what a collected-sales rule would do and changes nothing` (the worked example from `seedPosExample(brand, owner.id, { now: NOW })`, which is mature and has a fresh feed, with a PHP 400 target: ad set A has 6 kept purchases, fewer than the 10 `marginalCpp` needs, and the line is still shown; for ad set A it is `If Autopilot used collected sales: <ad set name> would hold (above your PHP 400 target). Not used for decisions.`; row counts of `autopilot_decisions`, `plan_actions` and `proposals` are unchanged; with the watermark made 13 hours old, or `money_confirmed_at` null, `shadowVerdict` is null).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/81-attribution-readiness.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `readiness.ts`.**
- [ ] **Step 4: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/81-attribution-readiness.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** with the message "Read functions give a later decision step leading indicators, mature outcomes and marginal CPP, and nothing calls them yet".

---

### Task 13: One tag helper for new launches

**Depends on:** 1, 4 (its tests read `url_tags` on the simulated creative, which Task 4 makes `createCreative` store). **Parallel with:** any of 2, 3, 5 to 12; never with 4.

**Files:**
- Create: `src/domain/url-tags.ts`
- Modify: `src/agents/strategist.ts:101`, `src/domain/schedule.ts:735`, `src/launch/publish.ts:496` (each literal becomes `(await urlTagsFor(<its db handle>, <its brand id>, <its destination url>)).tags`)
- Test: `tests/82-url-tags.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const LEGACY_URL_TAGS = "utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_content={{ad.id}}";
  export const HELPER_URL_TAGS = "utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}&utm_term={{adset.id}}";
  export function buildUrlTags(o: { helperOn: boolean; destinationUrl: string | null }): { tags: string; warnings: string[] };
  export async function urlTagsFor(db: Db, brandId: string, destinationUrl: string | null): Promise<{ tags: string; warnings: string[] }>;
  ```

**Rules.** `urlTagsFor` reads `attribution_settings.tag_helper` with its own SQL, in two statements that cannot fail on a missing table (first `select to_regclass('public.attribution_settings') is not null as present`, then the settings read only when present), all of it inside `savepoint(db, …)` (`src/cycle/records.ts`) on the savepoint's handle and wrapped in `try`/`catch`. `src/launch/publish.ts`'s call site runs inside the 10 PM run's transaction (`src/cycle/cutoff.ts` → `executeFolderBatch` → `ensureLaunchRow`): a failed statement outside a savepoint would abort that transaction, so nothing here may run on the caller's handle directly. Any failure, a missing table or a missing row means off. This file imports nothing from `src/attribution/` or `src/pos/` (a comment says why it repeats the check instead of importing `settings.ts`: the launch path must not import the new code). The switch is changed only by SQL in this build (decision 12); tests set the column directly. Off: `{ tags: LEGACY_URL_TAGS, warnings: [] }`, byte for byte, whatever the link. On: start from `HELPER_URL_TAGS`; for each of the five parameters the destination link's own query already sets, leave that parameter out and add the warning `This link already sets <name>; this ad cannot be told apart from others using the link` (for `utm_content`) or `This link already sets <name>; the tag was left as the link has it` (the others). Macros are sent intact, never URL-encoded. `postCreative` and `instagramCreative` are not touched (decision 4): post-reuse and Instagram-reuse creatives keep sending no tags and keep their post id. Warnings are returned for the caller to log with `log.info("url tags: collision", { brandId, parameters })`; no screen is added.

- [ ] **Step 1: Write the failing tests** in `tests/82-url-tags.test.ts`:

```ts
it("A2.8 one builder, macros intact, collisions reported", async () => {
  expect(buildUrlTags({ helperOn: false, destinationUrl: "https://shop.example/p?utm_content=x" })).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
  expect(buildUrlTags({ helperOn: true, destinationUrl: "https://shop.example/p" }).tags)
    .toBe("utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}&utm_term={{adset.id}}");
  const c = buildUrlTags({ helperOn: true, destinationUrl: "https://shop.example/p?utm_content=promo&ref=1" });
  expect(c.tags).toBe("utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_term={{adset.id}}");
  expect(c.warnings).toEqual(["This link already sets utm_content; this ad cannot be told apart from others using the link"]);
  const src = (f: string) => readFileSync(f, "utf8");
  for (const f of ["src/agents/strategist.ts", "src/domain/schedule.ts", "src/launch/publish.ts"]) expect(src(f)).not.toContain("utm_source=facebook");
});
```
  - `with the helper off every launch path sends today's string`: with the brand's switch on and `tag_helper` false, a launch planned through `proposeLaunch` (`src/agents/strategist.ts`), a scheduled item run through `executeItem` (`src/domain/schedule.ts`) and a folder batch run through `executeFolderBatch` (`src/launch/publish.ts`) each store `plan.url_tags === LEGACY_URL_TAGS`, and the simulated creative holds that `url_tags`.
  - `with the helper on a new video ad carries the ad set id` (`plan.url_tags === HELPER_URL_TAGS`).
  - **R5** `a post-reuse launch sends no tags and keeps its post, helper on or off`: a folder batch with a post row → the simulated creative's `url_tags` is null and its `story_id` equals the chosen post id.
  - `a failing settings read never aborts the caller's transaction`: inside one `sys` transaction, with the settings read made to fail (the test renames the column inside that transaction: `alter table attribution_settings rename column tag_helper to tag_helper_x`), `urlTagsFor(tx, brand, null)` returns `{ tags: LEGACY_URL_TAGS, warnings: [] }` and a following `select 1` on the same `tx` succeeds (the transaction is not aborted); the test then rolls back.
  - **Review Focus 1** `without 0019 the tags are today's`: `without0019(async (tx) => expect(await urlTagsFor(tx, brand, null)).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] }))`.
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/82-url-tags.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `src/domain/url-tags.ts` and replace the three literals.**
- [ ] **Step 4: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/82-url-tags.test.ts tests/02-slice2-paused-launch.test.ts tests/09-scheduling-guards.test.ts tests/19-local-launch.test.ts tests/20-post-reuse-audiences.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** with the message "The three launch paths take their URL tags from one builder, which sends today's string unless its own switch is on".

---

### Task 14: Connections panel and owner controls

**Depends on:** 4, 5, 8, 9, 10, 11. **Parallel with:** 15.

**Files:**
- Create: `src/pos/owner.ts`, `src/app/actions-pos.ts`, `src/ui/pos-panel-data.ts`, `src/ui/pos-panels.tsx`, `e2e/pos-connections.spec.ts`
- Modify: `src/app/connections/page.tsx` (render `<PancakePanel>` once per editable brand, after `<MacWorkerPanel>`)
- Test: `tests/83-pos-owner.test.ts`, `e2e/pos-connections.spec.ts`

**Interfaces:**
- Consumes: `connectPos`, `replaceKey`, `disconnectPos`, `takePendingSecret`, `newHookSecret`, `loadConnection`, `POS_STATUS_TEXT`, `enqueueReconcile`, `enqueuePosJob` (Task 5); `setRouteState`, `enqueueRematch` (Tasks 9, 3); `setAttributionEnabled`, `attributionSettings` (Task 1); `feedState` (Task 11); `TAG_LABEL` (Task 4); `crmOverlap` (Task 9); `runAction`, `field` (`src/server/action-runner.ts`); `waitingJobs`, `workerStatus`.
- Produces (`src/pos/owner.ts`; every function is owner only and writes one audit row; the actor type is the one Tasks 1, 5 and 9 use, NOT `Actor` from `src/domain/policy.ts`):
  ```ts
  type OwnerActor = { id: string; role: Role };
  export async function confirmAmounts(tx: Db, connectionId: string, actor: OwnerActor, now: Date): Promise<void>; // sets money_confirmed_at/by; audit "pos.amounts_confirmed"; changes nothing else
  export async function setPurchaseAuthority(tx: Db, brandId: string, authority: "crm" | "pos", actor: OwnerActor, o: { confirmed: boolean }): Promise<void>; // audit "attribution.authority" with { from, to }
  export async function confirmRoute(tx: Db, connectionId: string, route: RouteKey, actor: OwnerActor, now: Date): Promise<void>; // setRouteState verified + enqueueRematch(…, "route:" + version) for that route's orders
  export async function saveCostInputs(tx: Db, connectionId: string, i: { effectiveDate: string; currency: string; cogsBasis: "per_order" | "percent"; cogsValue: bigint; outboundShippingMinor: bigint; failedDeliveryMinor: bigint; returnCostMinor: bigint; paymentFeeBp: number; otherVariableMinor: bigint }, actor: OwnerActor, now: Date): Promise<void>; // supersedes the open row; verified_by the owner
  export async function syncNow(tx: Db, connectionId: string, actor: OwnerActor, now: Date): Promise<boolean>; // enqueueReconcile(…, "manual")
  export async function runDiagnosticAgain(tx: Db, connectionId: string, actor: OwnerActor, now: Date, refs?: string[]): Promise<boolean>;
  export async function deleteImportedOrders(tx: Db, connectionId: string, actor: OwnerActor, typed: string): Promise<number>; // typed must equal "DELETE"
  ```
- Produces (`src/ui/pos-panel-data.ts`): `export async function posPanelSecret(tx: Db, connectionId: string, actor: { id: string; role: Role }): Promise<string | null>` (calls `takePendingSecret`; the only place a page obtains the secret) and `export async function posPanelData(tx: Db, brandId: string, now: Date): Promise<PosPanelData | null>` (null when 0019 is not installed) with `settings`, `connection` (never the key or the secret hash), `statusLine`, `reconcileLine`, `waiting`, `diagnostic` (the latest run's report), `routes`, `tagAudit` (count per state), `countMismatchDays` (the days whose `count_check` row is `failed`), `crmOverlap`, `accounts`. It never contains the secret, pending or not.
- Produces (`src/app/actions-pos.ts`): server actions `connectPosAction`, `replaceKeyAction`, `newHookSecretAction`, `disconnectPosAction`, `enableAttributionAction`, `confirmAmountsAction`, `setAuthorityAction`, `confirmRouteAction`, `syncNowAction`, `runDiagnosticAction`, `saveCostsAction`, each through `runAction(fd, ["owner"], …)` with `returnTo` `/connections?b=<brandId>`. No action for the tag helper exists (decision 12). `runAction` puts only its plain result sentence in the redirect URL: no action returns, logs or redirects with a key or a secret, and `connectPosAction` reads the key from the form body (POST) and passes it straight to `connectPos`.

**Rules.**
- R8: `confirmAmounts` never changes `purchase_authority`. `setPurchaseAuthority(…, "pos", …)` requires `o.confirmed === true` (else `UserError("Confirm that Pancake should be the source for sales and profit.")`), the switch on, an `active` connection and `money_confirmed_at` set (else `UserError("Confirm the sample amounts first.")`). Back to `crm` needs only the owner. The control's label is `Use Pancake for sales and profit`; the form has a checkbox the owner must tick.
- The panel (§12.1) shows, in this copy: status tag; `Key saved on <date>` (never the key); the webhook URL `<APP_URL>/api/pos/pancake/<hookId>` and the header name `X-Ads-Pilot-Secret` (always shown to an owner; the hook id is not the secret); the secret itself exactly once, by this mechanism and no other: `connectPos` (or `newHookSecret`) leaves it encrypted in `pos_connections.pending_secret_ciphertext`; when the server renders `/connections` for a user who is an owner of that brand, `src/app/connections/page.tsx` calls `takePendingSecret(tx, connectionId, actor)` in a `withSystem` transaction, which returns the secret and clears the column in the same statement, and passes the string as a prop to the server component `<PancakePanel>` (`src/ui/pos-panels.tsx` has no `"use client"`), which prints it in the page body under `Copy this now. It is shown once.`; every later render gets null and prints `Secret shown on <date>. Lost it? Make a new one.` with the `newHookSecretAction` button. The secret is never in a URL, a redirect, a query string, a cookie, a hidden form field, local storage, a log line or a client component's props. `/connections` exports `dynamic = "force-dynamic"`, and the page takes the secret only when the request is not a prefetch (`headers().get("next-router-prefetch")` and `purpose: prefetch` are absent), so a prefetch cannot use it up; `Last reconciled <time>`, and when that is more than six hours ago `Waiting for the next data refresh. Press Sync now to read Pancake now.`; `Mac offline: N tasks waiting` when the worker is not online; `Needs attention: <POS_STATUS_TEXT>`; `Amounts: confirmed by you on <date>` or the three sample orders with `Do these match what POS shows?`; the diagnostic counts per route with `Confirm route: <Route>`; `<Day>: needs a re-read` for each `count_check` interval row in state `failed` (Task 6); `Tags on your ads` with `TAG_LABEL` counts and, for hand-made ads, the plain instruction to change tags in Ads Manager (Ads Pilot never changes them); `<n> order records arrive through both the CRM import and Pancake. Only the chosen source is counted.` when `crmOverlap > 0`; the cost inputs form.
- The key field is `<input type="password" autoComplete="off">`; the page never renders a stored key.

- [ ] **Step 1: Write the failing tests** in `tests/83-pos-owner.test.ts`:
  - **R8** `confirming the amounts does not change the authority`: after `confirmAmounts`, `attributionSettings(…).purchaseAuthority` is `"crm"` and `verifiedProfit`'s result equals its value before.
  - **R8** `only an owner switches the authority, with the confirmation, and can switch back`: operator → `AuthError`; owner without `confirmed` → the exact `UserError` above; owner before amounts are confirmed → `Confirm the sample amounts first.`; then success → `"pos"` and one audit row `attribution.authority` with `{ from: "crm", to: "pos" }`; back to `"crm"` → a second row.
  - `confirming a route re-matches its orders` (provisional matches become not provisional after the queued `attr_rematch` jobs run).
  - `the panel data never holds the key or the secret` (`JSON.stringify(await posPanelData(...))` contains neither `PLANTED_KEY`, the secret, `key_ciphertext` nor `hook_secret_sha256`).
  - `the panel says when the feed is waiting` (watermark 7 hours old → `reconcileLine` ends with `Waiting for the next data refresh. Press Sync now to read Pancake now.`; a `needs_attention` connection → `statusLine` is `Needs attention: ` + `POS_STATUS_TEXT.key_refused`).
  - `costs are versioned` (a second `saveCostInputs` supersedes the first; both rows remain).
  - `deleting imported orders needs the typed word` (anything but `DELETE` rejects; with it the orders go and `crm_events` is untouched).
  - **Review Focus 5** `pressing Sync now five times in a minute queues one reconcile` (five `syncNow` calls with the same minute → one job; the fifth returns false).
  - `the secret is shown once and never leaves the server-rendered body`: after `connectPos`, the first `posPanelSecret(tx, connectionId, owner)` (the page's own call, a thin export of `pos-panel-data.ts` over `takePendingSecret`) returns the secret and the second returns null; a viewer's and an operator's call throw and leave it in place; `readFileSync` of `src/app/actions-pos.ts` contains neither `hookSecret` nor `once=`, and `src/ui/pos-panels.tsx` does not contain `"use client"`.
  - `a new webhook secret replaces the old one` (`newHookSecret`: the old secret's hash no longer equals `hook_secret_sha256`; `handlePosWebhook` with the old secret → 401, with the new → 200; one audit row whose detail holds no secret).
  - **Review Focus 1** `without 0019 the panel is absent` (`without0019(async (tx) => expect(await posPanelData(tx, brand, NOW)).toBeNull())`).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/83-pos-owner.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `src/pos/owner.ts`.**
- [ ] **Step 4: Write `src/ui/pos-panel-data.ts`, `src/app/actions-pos.ts`, `src/ui/pos-panels.tsx`, and render the panel on the Connections page.**
- [ ] **Step 5: Write `e2e/pos-connections.spec.ts`** (laptop 1280×900 and phone 375×812; `test.beforeAll` runs `npx tsx scripts/seed-pos-demo.ts`): the owner opens `/connections`, sees `Pancake POS`, `Key saved on`, `Last reconciled`, the diagnostic counts and `Use Pancake for sales and profit`; the page's HTML contains no `api_key` and no key text; after the seed script made a new webhook secret, the first load shows `Copy this now. It is shown once.`, a reload does not, and the page's URL, `document.cookie` and `localStorage` never hold the shown value; a viewer does not see the form; no sideways scroll on the phone.
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/83-pos-owner.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 6b: Browser test, once, at the end of the task.** First `lsof -i :3201` (expected: no output; if a process is listed, stop and report). Then `E2E_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_e2e npx playwright test e2e/pos-connections.spec.ts`. Expected: PASS.
- [ ] **Step 7: Commit** with the message "Connections has a Pancake POS panel, and only an owner can make Pancake the source for sales and profit".

---

### Task 15: Home, Campaigns, Creatives and the drawer

**Depends on:** 11, 12. **Parallel with:** 14.

**Files:**
- Create: `src/ui/pos-data.ts`, `src/ui/pos-blocks.tsx`, `src/ui/unmatched-drawer.tsx`, `src/app/actions-attribution.ts`, `e2e/pos-screens.spec.ts`
- Modify: `src/ui/home-data.ts` (`homeBlocks` returns one more field), `src/ui/home-blocks.tsx`, `src/app/b/[brandId]/page.tsx`, `src/app/b/[brandId]/campaigns/page.tsx`, `src/app/b/[brandId]/campaigns/[campaignId]/page.tsx`, `src/app/b/[brandId]/creatives/page.tsx` (the detail of one creative), `src/app/b/[brandId]/creatives/performance/page.tsx`
- Not modified: `src/cycle/numbers.ts`, `src/ui/campaign-data.ts`'s `loadCampaigns`, `src/library/query.ts`
- Test: `tests/84-pos-screens.test.ts`, `e2e/pos-screens.spec.ts`

**Interfaces:**
- Consumes: `shopSummary`, `adReport`, `creativePosReport`, `campaignPosColumns`, `unmatchedOrders`, `feedState`, `roasText`, `Figure` (Task 11); `shadowVerdict` (Task 12); `correctMatch` (Task 9); `attributionSettings`, `attributionInstalled` (Task 1); `savepoint`; `brandRead`.
- Produces (`src/ui/pos-data.ts`):
  ```ts
  export const POS_UNREADABLE = "Could not be read";
  export const POS_SOURCE_SENTENCE = "Order records now come from Pancake POS";
  export async function posHome(tx: Db, brandId: string, accountIds: string[], window: { from: string; to: string }, now: Date): Promise<{ on: boolean; authority: "crm" | "pos"; summaries: ShopSummary[] | null; error: string | null }>; // on:false when the switch is off or 0019 is absent; a failed read is contained in a savepoint and returns error POS_UNREADABLE
  export function figureText(f: Figure<bigint>, currency: string): string; // formatMoney, or "Unavailable: <reason>"
  export function homeLines(s: ShopSummary): Record<"title" | "spend" | "net" | "cpp" | "contribution" | "pendingCod" | "stages" | "coverage" | "unmatched" | "feeds", string>;
  ```
- `homeBlocks` (`src/ui/home-data.ts`) gains `verifiedNote: string | null`: when `attributionSettings(tx, brandId).purchaseAuthority === "pos"` it does not call `verifiedProfit`, returns `verified: []` and `verifiedNote: POS_SOURCE_SENTENCE`; otherwise it behaves exactly as today and `verifiedNote` is null.
- `src/app/actions-attribution.ts`: `correctMatchAction` through `runAction(fd, ["owner"], …)`.

**Copy, exact (§12.2 to §12.5).** Home block title `Collected sales (Pancake POS) · orders placed <from> to <to> · <n>% settled` plus `, still collecting` when not mature; lines `Spend`, `Net collected`, `Kept purchases`, `Collected CPP`, `Collected ROAS`, `Contribution` (`Needs your costs: …` when unavailable), `Pending COD` (`<n> orders, <amount> delivered, not collected yet`), `Placed n · Confirmed n · Shipped n · Delivered n · Collected (per POS status) n · Canceled n · Returned n` (plus `· Status not recognised n` when above zero; R2: status 16 is always labelled "per POS status"), `Matched to an ad: <m> of <e> orders (<p>%) · <amount> of <amount> (<p>%)`, `Unmatched across the shop: <n> orders, <amount>` with the one action `Review unmatched`, and `Orders synced <time> · Meta synced <time>`. With `purchase_authority` `crm` the block is marked `from Pancake POS` and the existing "Verified net profit" line stands; with `pos` that line is replaced by `Order records now come from Pancake POS`. Campaigns: group heading `Pancake POS, by order date` over the columns `Placed`, `Kept`, `Collected CPP`, `Collected ROAS`; the existing purchases column is retitled `Purchases (Meta-reported)`. Campaign page: the ad-level table of §12.3 with the lines `Orders matched to this campaign but not to one ad: <n>`, `Spend not broken down by ad: <amount>` when present, the boundary note when present, and the shadow line. Creatives: the POS columns per creative and, in a creative's detail, one line per ad with its audience, plus `Matched to this post but not to one ad: <n> · Creative on that date not recorded: <n>`. Drawer (`?unmatched=1`, with `&uf=<filter>`): title `Review unmatched · <from> to <to> · <n> orders`, the filters of §12.5 with counts, one row per order (number, date, stage, route, reason in plain words); only conflicts have actions: one `Use <ad name>` button per candidate and `Leave unmatched`. A stale feed prints `Orders not synced since <time>` in place of each unavailable figure. Everything above is rendered only when `posHome(...).on` is true; campaigns made in Ads Manager show the same columns and stay read-only.

- [ ] **Step 1: Write the failing tests** in `tests/84-pos-screens.test.ts`:
  - `Home's block for the worked example`: `homeLines(summary)` gives `net` `PHP 18,000.00`, `cpp` `PHP 400.00`, the ROAS `3.00×`, `Kept purchases` 15 and a `stages` line whose numbers add up to 25 and which contains `Collected (per POS status) 15`.
  - `with authority crm the verified line stands and the POS block is labelled; with pos it is replaced` (`homeBlocks`: `verifiedNote` null and `verified` as before the feature; then `verifiedNote === "Order records now come from Pancake POS"`, `verified` empty and `verifiedProfit` not called, asserted with a spy).
  - `a failed POS read does not take Home down` (the reader mocked to throw: `posHome` returns `error: "Could not be read"`; `homeBlocks`' account blocks are unaffected).
  - `the switch off shows nothing new` (`posHome(...).on` false; `homeBlocks`' result deep-equals its result before the feature's rows were seeded).
  - `the drawer's rows have a reason in plain words and no customer field` (row keys are exactly `orderId`, `displayRef`, `placedAt`, `stage`, `route`, `reasonText`, `candidates`; texts such as `No ad id: the link had no tags`, `Conflict: two different ad ids`, `Unknown ad: not in the last Meta sync`).
  - `only an owner settles a conflict` (the action's role list is `["owner"]`; `correctMatch` by an operator rejects).
  - **Review Focus 4** `a stopped feed prints "Orders not synced since", never zeros` (`homeLines` of a stale summary: `cpp` is `Unavailable: Orders not synced since Dec 3, 12:00 PM`; no line equals `PHP 0.00`).
  - **Review Focus 1** `without 0019 Home is today's Home` (`without0019(async (tx) => { expect((await posHome(tx, brand, [acct], W, NOW)).on).toBe(false); expect((await homeBlocks(tx, brand, [acct], NOW)).verifiedNote).toBeNull(); })`).
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/84-pos-screens.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `src/ui/pos-data.ts` and the `verifiedNote` change in `home-data.ts`.**
- [ ] **Step 4: Write `pos-blocks.tsx`, `unmatched-drawer.tsx` and `actions-attribution.ts`; render them on the five pages.**
- [ ] **Step 5: Write `e2e/pos-screens.spec.ts`** (laptop and phone; `beforeAll` runs `scripts/seed-pos-demo.ts`):
  - `A6.1 the four surfaces`: Home shows `Collected sales (Pancake POS)`, `PHP 18,000.00`, `PHP 400.00`, `3.00×`, `Orders synced` and `Meta synced`, `% settled`; Campaigns shows `Pancake POS, by order date` and `Purchases (Meta-reported)`; the campaign page shows two ad rows with `PHP 500.00` and `PHP 333.33`; the creative's detail shows `PHP 400.00` and the two audiences; `Review unmatched` opens the drawer over the current page with its title and filters; no sideways scroll on the phone.
  - `A3.8 two visits, zero provider calls`: read `select count(*) from pos_calls` and `select count(*) from jobs where kind like 'pos_%' or kind like 'attr_%'`, load Home, Campaigns, a campaign page and Creatives twice each, read both counts again: both equal (a visit neither calls the provider nor queues POS work; no worker runs during the browser tests, so the job count is the assertion that can fail, and Task 16's import-graph test covers the pages' imports).
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/84-pos-screens.test.ts tests/60-home-autopilot.test.ts tests/61-campaign-lines.test.ts tests/58-owner-numbers.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 6b: Browser tests, once, at the end of the task.** First `lsof -i :3201` (expected: no output; if a process is listed, stop and report). Then `E2E_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_e2e npx playwright test e2e/pos-screens.spec.ts e2e/dashboard.spec.ts`. Expected: PASS.
- [ ] **Step 7: Commit** with the message "Home, Campaigns and Creatives show collected POS sales beside Meta's own numbers, with one Review unmatched drawer".

---

### Task 16: Chat facts, guards, retention, documents and the release gate

**Depends on:** all earlier tasks. Last.

**Files:**
- Create: `docs/sales-attribution.md`, `docs/sales-attribution-release.md`
- Modify: `src/autopilot/chat.ts` (the `facts` builder and `ownerFacts` only, plus the word `export` in front of `async function facts`, with no change of behaviour, so a test can call it), `src/domain/retention.ts`, `docs/deployment.md`, `docs/owner-checklist.md`, `.env.example`
- Test: `tests/85-attribution-guards.test.ts`

**Interfaces:**
- Consumes: `shopSummary`, `adReport`, `feedState` (Task 11); `attributionSettings`, `attributionInstalled`, `setAttributionEnabled` (Task 1); `seedPosExample`; `decisionEvidence`, `movesInputFor` (`src/cycle/evidence.ts`); `runCutoff`; `countingFactory`, `cycleBrand`, `cycleSeed`, `setNow` (`tests/cycle-helpers.ts`); `stableStringify`; `jsonSafe`.
- Produces: the chat fact `collected_sales` (present only when the switch is on): `{ source: "Pancake POS, by order date", window, per_currency: [{ currency, spend, net_collected, kept_purchases, placed, collected_cpp, collected_roas, settled, still_collecting, pending_cod, coverage, unmatched_orders }], feeds: { orders_synced, meta_synced, stale }, top_campaigns: [{ id, placed, kept, collected_cpp }] }`, every figure a formatted string or `unknown: <reason>`; the fact carries `collected_basis: "Collected (per POS status)"` (R2); campaign names go to the existing names block. With `purchase_authority` `pos`, `verified_profit` is the string `Order records now come from Pancake POS`. No order number, order id, shop id, ad id, URL or key; no per-order row. The chat gets no new action.
- `applyRetention` gains, only when `attributionInstalled(db)`: delete `pos_orders` whose `placed_at` is older than the brand's `insights_retention_days`; `pos_diagnostic_runs` older than 90 days; `pos_sync_intervals` in state `done` older than 90 days; `pos_calls` older than 7 days.

- [ ] **Step 1: Write the failing tests** in `tests/85-attribution-guards.test.ts`:
  - `A6.2 the planner's and the 10 PM run's inputs are identical`: (a) in one database at one simulated `now`: `E1 = stableStringify(jsonSafe(await decisionEvidence(tx, brand, acct, now)))` and `M1` likewise for `movesInputFor`; then the POS rows and the switch on, isolating the one variable R4 names: the example's two ads, their ad set and campaign rows and their `insights_daily` spend are seeded BEFORE `E1` is taken (so both readings see the same mirror and the same spend), and after `E1` only `seedPosExample(brand, owner.id, { now, mirror: false })` (connection, orders, matches, routes), a tag audit, history rows and the switch are added, with `tag_helper` left false; `E2`, `M2` at the same `now`; `expect(E2).toBe(E1)`, `expect(M2).toBe(M1)`. (b) one scenario function, written in this test file from the body of the `it` named "Duet's routines run the day from midnight to 11:30 PM; only the 10 PM cutoff writes, once per action" in `tests/41-cycle-day.test.ts` (seed, noon plan, approve, `runCutoff` through `countingFactory`), which in BOTH runs first seeds the example's mirror ads and spend; it is run in two fresh databases, once with nothing more and once with `seedPosExample(…, { now, mirror: false })`, the tag audit, history rows and the switch on (`tag_helper` false in both): the ordered `writes` arrays are equal, and the cutoff reports are equal after every UUID is replaced by its order of first appearance. (c) row counts of `tracking_health`, `crm_events`, `discovery_tests`, `plan_actions`, `cycle_authorizations` and `alerts` are equal in both runs.
  - `nothing on the live path imports the new code`: for every `.ts` file under `src/cycle/`, `src/agents/`, `src/autopilot/` except `src/autopilot/chat.ts`, and for `src/domain/guards.ts`, `rules.ts`, `budget.ts`, `executor.ts`, `launch.ts`: no import or `import(` specifier matches `/@\/(pos|attribution)\b|\/(pos|attribution)\//`. And `src/attribution/report.ts`, `readiness.ts`, `reconcile.ts`, `maturity.ts`, every `src/ui/pos-*.ts` and `src/ui/pos-*.tsx`, `src/ui/unmatched-drawer.tsx`, `src/ui/home-data.ts` and the five pages Task 15 edits import nothing matching `@/pos/pancake`, `@/pos/connect`, `@/pos/sync` or `@/pos/sim`; `@/pos/pancake/` is imported only by files under `src/pos/`.
  - `no job arms its own future run`: no file under `src/pos/` or `src/attribution/` contains `runAfter`.
  - `a second import leaves every match as it was` (the second half of A6.4, here because matching now exists): after the example is seeded, every order is applied again through `applyOrderSnapshot` and every queued `attr_rematch` runs: the count of `pos_order_matches` rows and `stableStringify` of the current matches (without ids and `decided_at`) are unchanged.
  - `A6.6 switching a brand off`: with the example seeded, `setAttributionEnabled(…, false)`; then `pos_check`, `pos_backfill`, `pos_reconcile`, `pos_drain` and `pos_diagnose` jobs run through `drain` each return `skipped: "off"` with 0 new `pos_calls`; `handlePosWebhook` throws `InboundError` 404; `tick` enqueues no POS job for the brand; `posHome(...).on` is false; the chat facts hold no `collected_sales`; `stableStringify` of `pos_orders`, `crm_events`, `sync_state` and `insights_daily` equals its value before; switching on again restores the Home block with the same figures.
  - `the chat gets scoped aggregates only`: with the model stubbed as in `tests/23-ask-ads-pilot.test.ts` (`setAgentProvider` capturing `req`), `JSON.stringify(req)` for the owner contains `collected_sales`, `PHP 18,000.00`, `PHP 400.00` and `3.00×`, and contains none of: any order display reference or id from the example, `SHOP_A`, `AD_A`, `AD_B`, `PLANTED_KEY`, `api_key`, `https://`. With authority `pos`, `verified_profit` is the sentence above.
  - `retention prunes POS rows by the brand's own setting and leaves the rest` (an order older than `insights_retention_days` goes, a newer one stays; a 100-day-old diagnostic run goes).
  - **Review Focus 1** `without 0019 retention and the chat behave as today` (`without0019(async (tx) => { await applyRetention(tx); const { f } = await facts(tx, brand, {}, "owner"); expect(f.collected_sales).toBeUndefined(); })` resolves; `facts` is the function Task 16 exports from `src/autopilot/chat.ts`, called with the passed `tx` only).
  - `A2.7 owner-run checks are documented apart and nothing here can go live`: `docs/sales-attribution.md` contains the heading `## Owner-run checks (need RD's approval; never run by tests)`; `tests/setup-env.ts` sets both `META_LIVE_ADAPTER` and `POS_LIVE_ADAPTER` to `forbidden`; no file under `tests/` or `e2e/` or `scripts/seed-pos-demo.ts` contains `pos.pages.fm`.
  - `the repository holds no real identifier`: no file among `tests/fixtures/pos/*`, `tests/pos-*.ts`, `tests/7?-*.ts`, `tests/8?-*.ts`, `src/demo/pos-example.ts`, `scripts/seed-pos-demo.ts` and `e2e/pos-*.spec.ts` contains a 10-digit-or-longer number outside the fixture ranges (`9000…`, `1202100…`, `1000000…`, `2000000…`, `12345678901234567`), an `@` followed by a domain, or `+63`; and every planted customer value in them starts with `MARKER_`.
- [ ] **Step 2: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/85-attribution-guards.test.ts`. Expected: FAIL.
- [ ] **Step 3: Add `collected_sales` to the chat facts and the authority sentence to `ownerFacts`.**
- [ ] **Step 4: Add the four deletes to `applyRetention`.**
- [ ] **Step 5: Write the documents.** `docs/sales-attribution.md`: what the feature reads and never writes; the data stored and never stored; the triggers (R1/R7 table); the money rule; every UNVERIFIED row of §7.7 and §15; the heading `## Owner-run checks (need RD's approval; never run by tests)` with the ten steps of §15; rollback (switch a brand off; `0019_down.sql` and its guard). `docs/deployment.md`: a section for migration 0019 and the note that the Mac worker now queues one reconcile at start. `docs/owner-checklist.md`: the POS key limits (read-only, no "View customers", chosen warehouses), the webhook URL and header, the things to tell RD (R1's staging cost; decision 4 on post-reuse tags; decision 5 on currencies; decision 12: the tag helper's switch has no screen yet). `.env.example`: a comment that the Pancake key is never an environment variable and that `POS_LIVE_ADAPTER=forbidden` is for tests.
- [ ] **Step 6: Run** `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npx vitest run tests/85-attribution-guards.test.ts tests/23-ask-ads-pilot.test.ts tests/32-cycle-refresh.test.ts tests/41-cycle-day.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Check the files R4 names are untouched.** Run: `git diff --stat cf107e5 -- src/cycle/numbers.ts src/cycle/increases.ts src/cycle/evidence.ts src/cycle/moves.ts src/cycle/cutoff.ts src/cycle/refresh.ts src/jobs/queue.ts src/domain/guards.ts src/domain/rules.ts src/domain/crm.ts`. Expected: no output.
- [ ] **Step 8: Release gate (A6.7).** Run `npm run typecheck`, `TEST_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_test npm test`, `npm run build`, then `lsof -i :3201` (expected: no output; if a process is listed, stop and report) and `E2E_DATABASE_URL=postgres://localhost:5432/meta_ads_autopilot_attr_e2e npm run test:e2e`, then `node scripts/ci-shard.mjs --check 5`. Expected: all pass, 0 failed; the shard check prints no file missing from a job.
- [ ] **Step 9: Write `docs/sales-attribution-release.md`** from what Step 8 actually printed: test, type check and build results; checks skipped and why (everything in §15); the changed files (`git diff --stat cf107e5`); sample output of `npx tsx scripts/pos-inspect.ts tests/fixtures/pos/orders.json`; rollback; the remaining shop steps.
- [ ] **Step 10: Commit** with the message "The chat reads collected-sales totals only, and tests prove the live Autopilot reads nothing new".

---

## Self-review (done while writing)

- **Spec coverage.** §6 → Task 1; §7.1–7.2 → Tasks 2, 5; §7.3 → 8; §7.4 → 3; §7.5–7.6 → 5, 6, 10; §3.1 as ruled by R1/R7 → 7; §8.1–8.3 → 3, 9; §8.4, 8.6, 8.7 → 4, 9; §8.5 → 13; §9 → 9, 11, 14, 15; §10 → 3, 11; §11 → 10; §12 → 14, 15, 16; §13 → 12, 16; §6.5 → 16; §15 → documents in 16. No Webcake connector is built (non-goal).
- **Types.** `RouteKey` and `Stage` come from Task 3 everywhere; `MatchDecision` from Task 9 is what Task 10 consumes; `Figure`, `Scope`, `ShopSummary`, `AdRow` from Task 11 are what Tasks 12, 15 and 16 consume; `enqueueReconcile`'s `why` values (`slot`, `manual`, `check`, `hint`) are the same in Tasks 5, 6, 7, 8, 10 and 14.
- **Review Focus.** Each of the five lines has a named test in its owning tasks: 1 → Tasks 1, 4, 7 (tick and recovery), 13, 14, 15, 16; 2 → 3, 6; 3 → 2, 5, 11; 4 → 11, 15; 5 → 5, 14.
