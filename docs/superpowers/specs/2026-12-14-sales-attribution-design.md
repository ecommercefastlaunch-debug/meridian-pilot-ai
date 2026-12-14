# Sales attribution: match Meta spend to collected sales (design)

**Brief (binding):** `docs/superpowers/specs/2026-12-14-sales-attribution-brief.md`. Its "Claude Code build prompt" (steps 1–6) is the authority; RD's eight additions at its end override it where they differ.
**This document:** the design for the offline build, checked against the code at `f4a6668` (branch `feat/sales-attribution`, cut from `main` `cf107e5`). No product code is written here. A plan comes next.
**Decisions already made by RD:** Pancake first, offline first; Webcake only if essential data is missing; live Autopilot unchanged.

Words used below. **Ledger**: the tables that hold POS orders. **Kept purchase**: a collected, fulfilled order that still has positive retained value after returns and refunds. **Route**: how an order entered the shop (landing-page form, chat, typed in by staff, marketplace). **Mirror**: the copy of Meta's campaigns, ad sets, ads and creatives that Ads Pilot already stores.

## Controller rulings (binding; they override the text below where it differs)

Made on 2026-12-14 after RD said "Yes, run with it" and asked to proceed without waiting. Each can be changed by RD.

- **R1. No self-chaining.** Section 3.1 path 2 is dropped: a job that schedules its own next run is a local fallback scheduler, which the project's standing constraints forbid ("No dedicated Cloud Worker, polling daemon or local fallback scheduler"; Duet supplies the schedule). Reconciliation is enqueued by (a) `tick` inside the cycle refresh at 00:00, 06:00, 12:00 and 18:00 Manila (this is RD's "every six hours" whenever the system runs), (b) a webhook, (c) "Sync now", (d) the connect step, and (e) **recovery when the Mac worker reconnects**, which RD asked for explicitly: once at worker start, and once each time the worker regains the database after losing it, it enqueues the current slot's `pos_reconcile` for every enabled connection whose watermark is more than six hours old. That is a one-off on an event, not a timer, and nothing re-arms itself. Cost if wrong: on staging while Duet does not call, reconciliation runs only on webhooks, "Sync now" or a worker restart; Connections must say "Last reconciled <time>" and, when that is more than six hours ago, "Waiting for the next data refresh. Press Sync now to read Pancake now." TELL RD.
- **R2. Open questions 1–8: the defaults in section 17 are adopted as written.** History import starts by itself after a clean sample (read-only, amounts hidden until confirmed); at most 180 days back; Pancake becomes the authority only after RD confirms amounts, and until then the CRM import and `verifiedProfit` are untouched; customer-paid shipping is not sales and is shown on its own; POS status 16 counts as collected, labelled "per POS status"; creative stays empty for orders before history exists; one brand per shop; the new-launch tag helper (adds the ad set id) is built behind its own switch, off. Question 9 is answered by R1.
- **R3. The two gaps found in section 16 are part of this build:** log redaction must also strip `api_key` (and any key passed in a query string) everywhere it applies, and the test-time fetch guard must refuse Pancake and Webcake hosts as it refuses Meta's. Both get tests.
- **R4. Live Autopilot paths read nothing new.** No change to `src/cycle/numbers.ts`, `src/cycle/increases.ts`, the planner, the 10 PM run, limits or guards; new metrics live in new modules that only screens, the chat's scoped aggregates and a future (separately approved) decision step may read. A test asserts the planner's and the 10 PM run's inputs are byte-identical with the feature on and off.
- **R5. Ads made by hand in Ads Manager are read-only in every path** (no tag edits, no creative edits, no republishing); their tracking is reported, never fixed by Ads Pilot. Existing-post ads keep their post id (social proof) in every path; verifying their tagging is a read of what Meta already returns, never a write.

- **R6. Base and numbering.** This build sits on `main` (cf107e5), not on `feat/meta-sync` (PR #19, another session's work, not merged). To stay out of its way: the migration is `0019_sales_attribution.sql` with `migrations/rollback/0019_down.sql` (0018 is left to meta-sync; the migrator applies files in name order and tolerates a gap); new test files are numbered from `tests/70-` upward; edits to files meta-sync also changes (`src/domain/sync.ts`, `src/library/sync.ts`, `src/meta/graph-adapter.ts`, `src/meta/demo-adapter.ts`, `src/meta/types.ts`, `src/jobs/handlers/index.ts`, `src/jobs/queue.ts`, `src/domain/retention.ts`, `src/cycle/refresh.ts`) are kept small and additive (a registry line, a hook call, an added field), never rewrites. The backfill bound is computed at run time from the Meta spend days Ads Pilot actually holds for the account (at most 180 days), so it stays right whichever sync code is merged. Whichever branch merges second rebases onto the other. Cost if wrong: one rebase with small conflicts.
- **R7. What R1 bans, exactly.** Banned: a job that arms a FUTURE slot of itself (a `run_after` later than now chosen by the job). Allowed: an immediate continuation of the same unit of work (the next page or the next interval of a backfill, `run_after` now), as the library sync already does; a window left pending waits for the next trigger (tick, webhook, Sync now, worker recovery). The worker may change: `src/worker/*` and `tests/64-worker-reaper.test.ts` are owned by the ingestion task; tests/64 keeps asserting that the reaper enqueues nothing, and gains the assertion that the recovery step enqueues only `pos_reconcile` for enabled connections whose watermark is more than six hours old (once at start, once per database reconnect). `pos_reconcile` itself resumes an incomplete backfill or drain by enqueuing its immediate continuation; the worker never restarts anything else. Section 7.6 step 7 ("enqueue the next slot") is dropped.
- **R8. The authority switch is the owner's, never automatic.** Confirming the sample amounts does NOT change `purchase_authority`. It stays `crm` until an owner presses a separate, confirmed control on the Connections Pancake panel ("Use Pancake for sales and profit"), which can be switched back. While it is `crm`, `verifiedProfit`, Home's verified line and the chat facts are unchanged, and Pancake figures are shown beside them, labelled. Task 11 owns the control, its owner-only server check, its audit row and its tests; tasks 12 and 13 start in the `crm` state.

## 0. Where the facts come from

| Fact | Source | State |
|---|---|---|
| How Ads Pilot works today (everything in section 2) | Read in this worktree | Verified in code |
| Pancake API base `https://pos.pages.fm/api/v1`, key passed as `?api_key=` | Pancake developer docs, Introduction | Documented, not run |
| Money: `PHP`, `VND` and nine other currencies are whole units; every other currency is ×100; `PHP100` and `VND100` are POS-internal codes | Same page | Documented, not run |
| Times are ISO 8601 in UTC, written without a zone suffix | Same page | Documented; the Orders example mixes forms with and without `Z` |
| `GET /shops/{SHOP_ID}/orders` with `page_size` (default 30), `page_number`, `updateStatus`, `startDateTime`, `endDateTime`, `option_sort`, `include_removed`, `fields[]`; response has `total_entries`, `total_pages`; `GET /shops/{SHOP_ID}/orders/{ORDER_ID}` | Orders page | Documented. The unit of `startDateTime` (seconds or milliseconds) is **UNVERIFIED** |
| The order example carries `ad_id`, `post_id`, `page_id`, `conversation_id`, `p_utm_*`, `link`, `status_history`, `order_currency`, `cod`, `money_to_collect`, `transfer_money`, `partner`, `order_returned_ids` | Orders page | Documented as an example. What each means per route, and which the list returns, is **UNVERIFIED** |
| Status codes: 0 New, 17 Waiting for confirmation, 11 Restocking, 12 Wait for printing, 13 Printed, 20 Purchased, 1 Confirmed, 8 Packaging, 9 Waiting for pick up, 2 Shipped, 3 Received, 16 Collected money, 4 Returning, 15 Partial return, 5 Returned, 6 Canceled, 7 Deleted recently | Data models page | Documented. The order-workflow guide the brief links did not load its table; the meaning of 11, 12, 13 and 20 in RD's shop is **UNVERIFIED** |
| Limits: under 30 reads a second per shop; over the limit answers 429, `error_code` 106, `Retry-After: 1`; 403 with 105 (bad key) or 114 (IP not allowed); 109 locks for 5 minutes after wrong keys | Errors page | Documented, not run |
| A shop key can be limited to read-only ("the key can only call GET"), to chosen permissions, warehouses and up to 50 IPs; without "View customers" phone numbers are hidden | Authentication page | Documented, not run. No field-level limit exists |
| Webhooks: set in Settings › Apps › Webhook/API; custom headers are sent with every request; answer 2xx within 30 seconds; a failure is retried after 10 and then 30 minutes, then deliveries pause; duplicates are possible; **no signature** | Webhooks page | Documented. The order payload (`WebhookOrderResponse`) lists no fields: its shape is **UNVERIFIED** |
| Everything about Webcake, the Pancake Ads report and how RD's hand-made ads are tagged | Not read | **UNVERIFIED** |

Nothing was run against Pancake, Webcake or Meta. No account, order or credential was looked at.

## 1. Intent

RD spends on Meta and sells cash on delivery. Meta counts a purchase when the form is submitted. Many of those orders are never delivered, never paid, or come back. So the ad that looks cheapest at checkout can be the one that loses money. Ads Pilot today knows spend and Meta-reported purchases; it does not know which orders were collected.

This feature reads the orders from Pancake POS, follows each one until it is collected, canceled or returned, and ties it to the ad that brought it, only where the order itself carries the ad's id. RD then sees, per ad, audience and creative: spend, orders placed, orders kept, net collected sales, collected cost per purchase and collected ROAS.

### Goals

1. One row per POS order, kept current as its status and money change.
2. One ad credit per order at most, from evidence on the order, by a versioned rule.
3. Reports for ad, ad set (audience), campaign and creative that reconcile to the shop's own totals.
4. A diagnostic report, 30 recent orders, made automatically after Pancake is connected.
5. History imported once; then webhooks, a reconciliation every six hours, and repair after the Mac was away.
6. Works for campaigns Ads Pilot launched and for the ones RD made by hand in Ads Manager, which is where all of today's spend is.
7. Read functions a later Autopilot decision step can use. Today's Autopilot reads none of them.

### Non-goals

- No change to ads, budgets, the shop, orders, customers or tracking settings. No purchase events sent back to Meta.
- No Webcake connector in this build. It is built only if the diagnostic shows the ad id does not reach the POS order (sections 9 and 15).
- No POS-driven Autopilot decisions. A later, separately approved step.
- No customer profiles, repeat-buyer analysis or lifetime value. No customer field is stored.
- No click-date cohorts. No click time is recorded anywhere, so cohorts use the order date.
- No new top-level page, cloud worker, cron or timer.

### Anti-goals: this is a failure even if it runs

- Revenue counted twice: once from POS and again from the CRM import, a Webcake form or Meta's purchase count; or once per candidate creative of an ad.
- A 100-fold peso error from reading `PHP` as `PHP100` or the reverse.
- Credit given by guesswork: spread by spend, product, phone, time or `fbclid`.
- An undelivered COD order read as a failed ad, or a delivered one read as cash in hand.
- Any write to Meta or to the shop, or any change in what the noon plan, the 10 PM run or the limits read.
- A key, a customer's name or phone, a raw payload or a URL reaching a log, an error, the browser, the chat or a model.
- A dashboard visit that calls Pancake.
- One tenant's or brand's orders visible to another.
- A feed that stopped, shown as a day with no sales.

## 2. What the code does today (audit)

Each line was checked in this worktree. Where it differs from what the brief assumes, section 16 lists it.

**Orders.** `importCrmEvents` (`src/domain/crm.ts`) inserts into `crm_events` with `on conflict (brand_id, source, external_id, event_type) do nothing`. A second event for the same order and type is dropped, so a COD order's later status cannot be recorded. It takes an ad id from `utm_content` with `/\b(\d{6,}|demo_ad_\d+)\b/`, which accepts a number embedded in other text. The route is `src/app/api/crm/[brandId]/events/route.ts`, signed with `x-mab-signature` (`handleCrmImport`, `src/server/inbound.ts`). It updates `tracking_health` signals `crm:<type>`.

**Readers of `crm_events`** (`git grep`): `src/domain/measurement.ts` (`brandMetrics`, `crmOutcomesByAd`, `evaluateTrackingHealth`), `src/domain/creative.ts` (`creativeReport`, `reconcile`, `maturedCpa`), `src/domain/experiments.ts`, `src/agents/media-buyer.ts`, `src/agents/runtime/tools.ts`, `src/domain/retention.ts`, `scripts/seed-cycle-cases.ts`. `verifiedProfit` (`src/cycle/numbers.ts`) reads it through `reconcile`; Home (`src/ui/home-data.ts`) and the chat (`src/autopilot/chat.ts`) call `verifiedProfit`.

**`tracking_health` is read by live guards**: `src/domain/guards.ts`, `src/domain/rules.ts`, `src/domain/launch.ts`, `src/domain/experiments.ts`. Anything that writes a signal there can block or unblock spend.

**Tags.** The same string, `utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_content={{ad.id}}`, is written in three places: `src/agents/strategist.ts:101`, `src/domain/schedule.ts:735`, `src/launch/publish.ts:496`. There is no helper and no ad set id. `createCreative` (`src/meta/graph-adapter.ts:400`) sends `url_tags` on every branch, including `object_story_id` (an existing post) and `source_instagram_media_id`. Whether Meta applies `url_tags` on those two branches is UNVERIFIED.

**What Ads Pilot reads back from Meta.** `CREATIVE_FIELDS` does not include `url_tags`, so the tags on RD's hand-made ads are unknown to Ads Pilot today. `OBJECT_FIELDS.adset` asks for `targeting`, but `applySnapshot` (`src/domain/objects.ts`) keeps only the placements; the audience is thrown away for ad sets Ads Pilot did not launch.

**History.** None. `meta_objects.creative_meta_id` is overwritten by each sync (`coalesce(new, old)`). `library_ads` maps each ad to one asset, also current only. `meta_activity` (0017) stores Meta's log for managed campaigns only, and only budget, status and schedule values.

**Spend.** `insights_daily` has one row per account, level (`account`, `campaign`, `adset`, `ad`), object, date and attribution setting. Dates are account-local. `syncInsights` keeps 180 days (`HISTORY_DAYS`).

**Money.** `src/lib/money.ts`: bigint minor units plus an ISO code; `parseDecimalToMinor` for decimals; no notion of `PHP100`.

**Jobs.** `src/jobs/queue.ts`: unique `idempotency_key`, `for update skip locked`, lanes, a 15-minute lease. `fail()` treats only `MetaApiError` as throttled; `LaneDeferred` requeues without using an attempt; `NonRetryableError` fails at once; any other error on a read is retried with backoff up to `max_attempts`. The worker (`src/worker/run.ts`, `main.ts`) reclaims expired leases about once a minute and **enqueues nothing** (`tests/64-worker-reaper.test.ts` asserts it). A read job that crashes the worker is reclaimed without limit (`docs/deployment.md`).

**Scheduler.** `tick` (`src/jobs/scheduler.ts`) only enqueues, with time-bucket keys. It is called from one place: the end of `refreshData` (`src/cycle/refresh.ts`), and only if the refresh still has time left. `refreshData` runs when Duet calls `refresh_data` (00:00, 06:00, 12:00, 18:00 Manila) or the owner presses Refresh. There is no timer. `/api/cron/tick` answers 410. If Duet's routines are paused, as on staging today, `tick` never runs.

**Secrets.** No general secret store. The pattern is an encrypted column on a connection row: `meta_connections.token_ciphertext` + `token_key_version`, `google_connections.credential_ciphertext`, written by `encryptSecret` (AES-256-GCM, `TOKEN_ENCRYPTION_KEYS`). `src/lib/log.ts` redacts by key name and value pattern; neither covers `api_key` (the key regex has `access_key`; the URL pattern needs `key=` directly after `?` or `&`).

**Isolation.** Row-level security by `brand_id` (`brand_isolation` policy, role `mab_app`); pages use `withBrandScope`, jobs use `withSystem` and must name the brand in each query. Tables have no `tenant_id`; the tenant is the brand's.

**Tests.** `tests/setup-env.ts` blocks outbound calls to Meta hosts only. `META_LIVE_ADAPTER=forbidden` stops a live Meta adapter being built.

**Meta call budget.** `src/meta/guard.ts`: 200 calls an hour per ad account, 400 per connection on the development tier. One full refresh has used all 400.

## 3. Constraints

1. **Read-only.** No call that changes Meta or the shop. The Pancake client can only send `GET`. The key RD creates is read-only as well.
2. **Per-brand switch, default off.** No row in `attribution_settings` means off. Off: no screen shows anything new, no POS job runs, the webhook answers 404 for that brand's hook.
3. **Mac worker and Postgres queue only.** Every call to Pancake happens inside a job the Mac worker runs. Vercel only receives webhooks and enqueues.
4. **No new scheduler.** See 3.1.
5. **No new top-level page.** Setup is a panel on Connections. Results appear on Home, Campaigns and Creatives. Review is a drawer.
6. **Secrets** stay on the server: encrypted in the database, never in an environment variable, a log line, an error text, a job's `last_error`, an alert, the audit log, a page, the chat or a model prompt.
7. **Isolation.** Every new table has `brand_id` and the `brand_isolation` policy. No query joins across brands.
8. **Migrations** are additive, safe to run twice, with a rollback file that refuses to drop tables holding imported orders.
9. **Offline.** Simulated adapter and synthetic fixtures only. Tests make zero outbound calls: the fetch guard in `tests/setup-env.ts` is extended to Pancake's hosts, and `POS_LIVE_ADAPTER=forbidden` stops a live client being built.
10. **Public repository.** No real id, name, domain, phone or order in code, fixtures, docs or commit messages. Fixture ids are obviously fake.
11. **Meta reads.** No new call. Two existing reads gain a field (section 8.4).

### 3.1 How the six-hour reconciliation is triggered

The job is `pos_reconcile`, one per connection per six-hour Manila slot, with the key `pos_reconcile:<connection id>:<slot start, ISO>`. Three things enqueue that same key, so there is one job per slot however many of them fire:

1. **`tick`**, inside the cycle refresh at 00:00, 06:00, 12:00 and 18:00. This is the path the brief describes.
2. **The job itself.** When a `pos_reconcile` commits its watermark, it enqueues the next slot's job with `run_after` set to that slot's start. This uses only the queue's own `run_after`. It is what keeps reconciliation going when the refresh is paused.
3. **Events**: a webhook arriving, the owner pressing "Sync now", and the connect step. Each enqueues the current slot's key. This restarts the chain if it ever broke.

The worker is not changed. It still enqueues nothing.

**When the refresh is paused (staging today):** paths 2 and 3 carry it. Reconciliation runs every six hours as long as the Mac is on.
**When the Mac is off:** jobs wait in Postgres. On wake the worker runs the overdue job once. The job reads from the stored watermark to now, not from its slot's start, so one run covers the whole gap. Then it chains the next slot.
**When the key stops working:** the job fails without retry, the connection shows "Needs attention", and the chain stops on purpose. Saving a working key restarts it.
**When the brand's switch is off:** `tick` skips it, the job exits without calling Pancake and does not chain.

If the controller rules that path 2 counts as a new scheduler, drop it. Then reconciliation runs only when the refresh runs or a webhook arrives, and RD's "every six hours" is not met on staging while Duet is paused. That trade is stated in section 5.

## 4. Shape of the solution

```
Pancake POS ──webhook (hint)──▶ Vercel route ──▶ pos_order_refresh (dirty set) ──▶ job pos_drain ─┐
     ▲                                                                                            │
     └──── GET orders / order (Mac worker only) ◀── jobs pos_backfill, pos_reconcile, pos_drain ──┤
                                                                                                  ▼
                                                              ledger: pos_orders, status events, adjustments
                                                                                                  │
Meta mirror (existing sync) ──▶ history: ad→creative, ad set→audience, tag audit ──▶ job attr_rematch
                                                                                                  ▼
                                                                  pos_order_matches (one current per order)
                                                                                                  ▼
insights_daily (spend, existing) ──▶ report readers (src/attribution/report.ts) ──▶ Home, Campaigns, Creatives, drawer, chat
```

New code lives in two folders. `src/pos/` talks to the provider and owns the ledger. `src/attribution/` owns history, matching and reports. Nothing under `src/cycle/`, `src/autopilot/` (except the chat's facts), `src/agents/` or the guards in `src/domain/` imports either folder. A test enforces that (section 12).

## 5. Approaches

### 5.1 Where the order truth lives

| | A. Extend `crm_events` | B. A new POS ledger (recommended) | C. Ledger, plus a derived copy into `crm_events` |
|---|---|---|---|
| What | Allow updates: add status, revision and adjustment columns; relax the unique key | New tables for orders, status events, adjustments. `crm_events` untouched | B, and write one `purchase` and one `refund` row per kept order into `crm_events` |
| Good | One table; `verifiedProfit` picks it up | Each order has one current row and a full history; existing readers and guards cannot change | Old readers see POS sales with no new code |
| Bad | Eleven readers assume append-only events and sum them; any of them could double count or move a guard. `tracking_health` would follow POS and could block live spend | Two places hold sales until RD picks one authority per stream | Two copies of the same sale in the database: the exact thing the brief forbids; the copy also feeds live guards |

**Recommendation: B.** The CRM import is an event log; a COD order is a state that changes for weeks. Making one table do both puts live guards at risk. C is rejected: it manufactures the double count.

### 5.2 How ingestion is driven

| | A. Webhook-first: apply the payload | B. Poll only | C. Webhook as a hint, the API as the truth (recommended) |
|---|---|---|---|
| What | The route parses the payload and updates the order | No webhook. Every six hours, list what changed | The route records "order X changed" and returns 2xx. The worker reads the order from the API |
| Good | Fresh without the Mac | Simplest; nothing public | Fresh within a minute when the Mac is on. A forged, replayed, partial or out-of-order delivery can do no harm: it only causes one read |
| Bad | The payload's shape is undocumented. Deliveries carry no signature, only a fixed header, so a leaked header lets anyone write orders. Out-of-order deliveries need a version the payload may not carry | Up to six hours stale. RD asked for webhooks | Changes wait while the Mac is off (shown as "N changes waiting"). One read per changed order: far under 30 a second |

**Recommendation: C.** It is how this repo already treats Meta's webhooks ("hints, never the source of truth", `handleMetaWebhook`). It stays correct if every assumption about the payload is wrong. A later switch can let a verified payload be applied directly; it stays off.

### 5.3 How matching is versioned

| | A. Overwrite the match on the order row | B. Append-only attempts, one marked current (recommended) | C. Compute the match at read time |
|---|---|---|---|
| Good | Smallest | Every credit has a rule version, the evidence it used and when. A rule change re-matches and keeps the old row. Owner corrections are rows too | Nothing stored |
| Bad | A rule change silently rewrites history; no audit | One more table | Reports slow and unstable; no place for a correction; totals can change between two visits |

**Recommendation: B.** `MATCH_RULE_VERSION` is a number in code. Each route's settings carry their own version. A match row records both.

### 5.4 The six-hour trigger

Covered in 3.1. **Recommendation:** all three paths. The alternative (refresh and webhooks only) is the fallback if self-chaining is ruled out.

### 5.5 Where the API key lives

| | A. Environment variable | B. Encrypted column on the connection row (recommended) |
|---|---|---|
| Good | No form | Per brand and shop; rotates without a deploy; same pattern and key ring as Meta and Google |
| Bad | One key for the whole deployment; staging's Vercel variables are not marked sensitive (`docs/deployment.md`) and are copied to a file on the Mac | A form that accepts a secret |

**Recommendation: B.**

## 6. Data model

One migration, `0019_sales_attribution.sql`, creates everything, so later tasks add no schema and can run side by side. Every table has `brand_id uuid not null references brands(id) on delete cascade`, row-level security forced, the `brand_isolation` policy and grants to `mab_app`, written the way 0017 does it. All money columns are `bigint` minor units with a `currency` column beside them. All ids from Pancake and Meta are `text`.

### 6.1 Tables

**`attribution_settings`**: the switch. Primary key `brand_id`. `enabled boolean default false`, `enabled_at`, `enabled_by`, `purchase_authority text default 'crm' check in ('crm','pos')` (section 9), `tag_helper boolean default false` (section 8.5), `maturity_days int` (null: derived, section 10.6).

**`pos_connections`**: one shop connected to one brand.
`id`, `brand_id`, `provider` (`'pancake'`), `adapter` (`'pancake'` or `'sim'`), `environment`, `shop_external_id text`, `shop_label text` (untrusted, length-bound), `key_ciphertext`, `key_version`, `hook_id text unique` (random, in the webhook URL), `hook_secret_sha256 text`, `status` (`pending`, `checking`, `active`, `needs_attention`, `paused`, `disconnected`), `status_code text` (our own short code, never the provider's text), `shop_currency_raw text`, `backfill_cutoff_at timestamptz`, `watermark_at timestamptz`, `last_hint_at`, `last_reconciled_at`, `last_applied_at`, `money_confirmed_at`, `money_confirmed_by`, `contract jsonb` (what the diagnostic verified: which id is the key, time form, window unit, fields the list returns), `created_by`, `created_at`.
Unique `(provider, environment, shop_external_id)` where `status <> 'disconnected'`: a shop is connected once, so two brands or two tenants cannot both import it. Reconnecting reuses the row, so history stays attached.

**`pos_shop_accounts`**: which ad accounts may earn credit from this shop. `(connection_id, ad_account_meta_id)` primary key, `brand_id`. An ad id that belongs to an account not listed here is a conflict, never a match.

**`pos_brand_rules`**: only for a shop that sells for more than one brand. `connection_id`, `match_field` (`page_id` or `tag`), `match_value`, `target_brand_id`. An order no rule matches stays on the connection's own brand with `brand_state = 'needs_brand'`, counts in no report, and appears only in that brand's review drawer.

**`pos_routes`**: one row per route per connection, versioned.
`connection_id`, `route_key` (`form`, `chat`, `manual`, `marketplace`, `unknown`), `state` (`disabled`, `provisional`, `verified`), `ad_fields text[]` (which fields count as ad evidence on this route, e.g. `{ad_id}` or `{ad_id,p_utm_content}`), `config_version int`, `verified_by`, `verified_at`, `superseded_at`. Unique `(connection_id, route_key)` where `superseded_at is null`.

**`pos_orders`**: one current row per order.
- Identity: `id uuid`, `brand_id`, `connection_id`, `order_external_id text` (the immutable POS id), `display_ref text` (the number staff see), `system_ref text`. **Unique `(connection_id, order_external_id)`.** The connection fixes tenant, brand, provider and shop, so order 42 in two shops is two rows.
- Kind: `order_kind` (`sale`, `return`, `exchange`, `replacement`, `unknown`). Only `sale` can be a purchase.
- State: `status_code int`, `stage` (section 10.1), `brand_state` (`ok`, `needs_brand`), `removed boolean`.
- Times: `placed_at` (the provider's `inserted_at`), `source_updated_at` (the provider's `updated_at`), and the first time each stage was reached: `confirmed_at`, `shipped_at`, `delivered_at`, `collected_at`, `canceled_at`, `returned_at`. Each has a twin `*_basis` (`provider`: from the order's status history; `observed`: the first time Ads Pilot saw it).
- Money (section 6.3): `currency text` (ISO), `currency_raw text`, `money_state` (`ok`, `unknown_currency`, `bad_amount`, `unconfirmed`), `merchandise_minor`, `discount_minor`, `shipping_charged_minor`, `total_minor`, `cod_due_minor`, `prepaid_minor`, `collected_minor`, `refunded_minor`, `courier_fee_minor`, `retained_minor`, `payment_kind` (`cod`, `prepaid`, `mixed`, `unknown`), `collection_basis` (`status`, `remittance`, `none`), `raw_amounts jsonb` (the provider's integers and its currency code, nothing else, so a wrong rule can be re-run without a new read), `normalizer_version int`.
- Evidence, as received: `route_key`, `ev_ad_id`, `ev_utm_source`, `ev_utm_medium`, `ev_utm_campaign`, `ev_utm_term`, `ev_utm_content`, `ev_post_id`, `ev_page_id`, `ev_has_conversation boolean`, `ev_has_fbclid boolean`, `ev_link_host text`, `ev_source_label text`, `ev_tags text[]` (shop order tags, length-bound).
- Bookkeeping: `payload_sha256`, `fields_seen text[]` (which fields the last authoritative read carried), `first_seen_at`, `applied_at`, `applied_from` (`list`, `detail`).
- Indexes: `(brand_id, placed_at)`, `(connection_id, source_updated_at)`, `(brand_id, stage)`, partial on `ev_ad_id` where not null.
- **Not stored, ever:** name, phone, email, address, customer id, conversation id, staff names, notes, item text, the landing URL, `fbclid` itself, the raw payload.

**`pos_order_status_events`**: status history. `order_id`, `brand_id`, `status_code`, `stage`, `occurred_at`, `basis` (`provider`, `observed`), `event_key text`. Unique `(order_id, event_key)`. The key is `st:<code>:<provider time>` when the order's status history supplies it, else `obs:<code>:<source_updated_at>`. Applying the same history twice adds nothing.

**`pos_order_adjustments`**: signed money movements. `order_id`, `brand_id`, `kind` (`collection`, `refund`, `partial_refund`, `return_value`, `courier_fee`, `shipping_deduction`, `correction`), `amount_minor bigint` (signed: a collection is positive, a refund negative), `currency`, `occurred_at` (the settlement time: the cash view's date), `basis`, `event_key text`. Unique `(order_id, event_key)`. A refund never creates an order row. Two partial refunds are two rows with two keys.

**`pos_order_links`**: `order_id`, `related_order_id` (nullable until seen), `related_external_id`, `kind` (`return_of`, `exchange_of`, `replacement_of`). A return order's value is applied as an adjustment to the order it points to; it earns no credit of its own.

**`pos_order_evidence`**: append-only. `order_id`, `field`, `value`, `source` (`list`, `detail`), `seen_at`. Unique `(order_id, field, value)`. A second, different value for the same field is kept as a second row and makes the order a conflict. Evidence is never erased because a later, thinner payload omitted the field.

**`pos_order_matches`**: append-only attempts. `id`, `order_id`, `brand_id`, `is_current boolean`, `level` (`ad`, `adset`, `campaign`, `post`, `non_meta`, `none`), `state` (section 8.2), `reason text` (a code), `ad_account_meta_id`, `campaign_meta_id`, `adset_meta_id`, `ad_meta_id`, `post_id`, `creative_meta_id`, `asset_id`, `audience_key`, `resolved_basis` (`history`, `unchanged_since`, `not_recorded`), `method` (`native_ad_id`, `utm_content`, `both_agree`, `owner_correction`), `rule_version int`, `route_config_version int`, `provisional boolean`, `decided_at`, `decided_by` (`system` or a user id). Unique partial index `(order_id) where is_current`: **one credit per order at most.**

**`pos_order_xref`**: the crosswalk. `order_id`, `brand_id`, `source` (`crm`, `webcake`, `meta`), `external_id`. Unique `(brand_id, source, external_id)`.

**`pos_sync_intervals`**: the interval ledger. `connection_id`, `kind` (`sample`, `backfill`, `incremental`), `basis` (`inserted_at`, `updated_at`), `range_start`, `range_end`, `state` (`pending`, `running`, `done`, `failed`, `contract_violation`), `next_page int`, `total_pages int`, `total_entries int`, `orders_applied int`, `attempts int`, `error_code text`, `started_at`, `finished_at`. Unique `(connection_id, kind, range_start, range_end)`.

**`pos_order_refresh`**: the dirty set. Primary key `(connection_id, order_external_id)`, `brand_id`, `requested_seq bigint`, `applied_seq bigint`, `requested_at`, `reason` (`hint`, `partial`, `ambiguous`, `unresolved`, `late_refund`). A row is dirty while `applied_seq < requested_seq`.

**`pos_diagnostic_runs`**: `id`, `connection_id`, `brand_id`, `kind` (`auto`, `manual`, `fixture`), `state`, `sample_size`, `report jsonb` (counts, and per order only: display reference, route, stage, classes; section 11), `created_at`.

**`pos_cost_inputs`**: versioned, per connection. `effective_date`, `currency`, `cogs_basis` (`per_order`, `percent`), `cogs_value`, `outbound_shipping_minor`, `failed_delivery_minor`, `return_cost_minor`, `payment_fee_bp`, `other_variable_minor`, `verified_by`, `verified_at`, `superseded_at`. Contribution is shown only for dates with a verified row.

**`attr_ad_creative_history`**: `brand_id`, `ad_account_meta_id`, `ad_meta_id`, `creative_meta_id`, `asset_id`, `object_story_id`, `valid_from`, `valid_from_basis` (`unchanged_since`: Meta's own `updated_time` for the ad when first recorded; `first_seen`), `valid_to` (null while current), `recorded_at`. Index `(ad_account_meta_id, ad_meta_id, valid_from)`.

**`attr_adset_audience_history`**: same shape for ad sets. `audience_key` (a hash of the normalized targeting), `audience_kind` (`broad`, `interest`, `lookalike`, `custom`, `retargeting`, `mixed`, `unknown`), `summary jsonb` (ids of included and excluded audiences and interests, countries, age range, automatic-expansion flags; no names).

**`attr_tag_audit`**: `brand_id`, `ad_account_meta_id`, `ad_meta_id`, `creative_meta_id`, `uses_existing_post boolean`, `tag_state` (section 8.6), `has_ad_macro`, `has_adset_macro`, `has_campaign_macro`, `checked_at`.

One existing table gains one nullable column: `library_creatives.url_tags text`. The existing `webhook_deliveries` table is reused as it is (`object_type = 'pos_order'`) for delivery de-duplication.

### 6.2 Keys and the id question

Which Pancake field is the immutable order id (`id`, `system_id` or `display_id`) is UNVERIFIED. The design uses `id`, the value the detail path takes. The connect check proves it on the sample: `GET …/orders/{id}` must return the same order, and `id` must be unique in the sample. If not, the connection stops at "Needs attention: order ids do not behave as documented" and imports nothing.

Ids are read as text from the response's own characters. If the provider sends an id as a JSON number, the parser takes its source digits (Node 22's `JSON.parse` reviver exposes them); a number that cannot be read without loss is rejected, never rounded.

### 6.3 Money: normalised exactly once

One function, in `src/pos/pancake/normalize.ts`, turns a provider amount into Ads Pilot minor units. Nothing else in the codebase may multiply or divide a POS amount; ledger code receives a branded `Minor` type only.

| Provider `order_currency` | Provider amount means | Stored `currency` | Stored minor units |
|---|---|---|---|
| `PHP` | whole pesos: 1299 = ₱1,299 | `PHP` | ×100 → 129900 |
| `PHP100` | centavos: 129900 = ₱1,299 | `PHP` | as is → 129900 |
| `VND` | whole dong | `VND` | as is |
| `VND100` | dong ×100 | `VND` | ÷100, and only if it divides exactly |
| Another documented whole-unit currency (`JPY`, `IDR`, …) | whole units | same | ×10^digits from `minorUnitDigits` |
| Any other ISO code (`USD`, `THB`, …) | ×100 | same | as is for two-digit currencies; ÷100 exactly for a zero-digit one |
| Missing or unknown code | unknown | null | null; `money_state = 'unknown_currency'` |

An amount that is not an integer, or does not divide exactly where it must, sets `money_state = 'bad_amount'`. Such orders are counted, never valued, and appear in the diagnostic and the reconciliation line.

Because the 100-fold risk rests on a documented convention nobody has run, there is one more guard: **money figures stay hidden until RD confirms them.** The diagnostic shows three sample orders by their order number with the amount Ads Pilot computed and asks "Do these match what POS shows?" Until he says yes, `money_state` is `unconfirmed` for the shop and every peso figure reads "Amounts not confirmed yet". Counts still show.

The shop's cost prices are a separate input (`pos_cost_inputs`), in the shop's currency. Currencies are never mixed: a report that would combine two is split by currency, as `verifiedProfit` does today. The join with Meta spend requires the order currency to equal the ad account's currency; otherwise the row shows spend and sales side by side with "different currencies" and no ratio.

### 6.4 Times

- Pancake times are parsed as UTC whether or not they carry `Z`. A value that does not parse leaves the field null and marks the order `time_unparsed`; it is never dated "now".
- Stored as `timestamptz`.
- Screens show Manila time.
- The acquisition cohort date of a matched order is its `placed_at` on the calendar of the ad account that earned it (`meta_assets.timezone_name`), because that is how `insights_daily.date` is cut. Unmatched orders use Manila.
- If the shop's day and the ad account's day differ, the report says so under the table: "Orders are grouped by the ad account's day (UTC+X); the shop's day is Manila."
- The cash view uses the Manila date of each adjustment's `occurred_at`.

### 6.5 Retention

Orders hold no personal data, so they are kept as long as the spend they are compared with: `brands.insights_retention_days` (760). `applyRetention` gains three deletes: orders older than that, diagnostic runs older than 90 days, finished sync intervals older than 90 days. `webhook_deliveries` is already pruned at 30 days. Disconnecting keeps the orders; "Delete imported orders" is a separate owner action with a confirmation.

## 7. Ingestion

### 7.1 The adapter

```
interface PosAdapter {
  shopInfo(): { shopId, label, currencyRaw }
  listOrders(q: { basis: 'inserted_at' | 'updated_at', from: Date, to: Date, page: number, pageSize: number }):
    { orders: RawOrder[], page, totalPages, totalEntries }
  getOrder(orderId: string): RawOrder | null
}
```

`RawOrder` is the provider's JSON kept as text until `normalize.ts` picks the allow-listed fields from it. Two implementations:

- **`PancakeAdapter`** (`src/pos/pancake/adapter.ts`). Host is the constant `https://pos.pages.fm/api/v1`; no setting changes it. `GET` only: the client has no other method. `redirect: "error"`, so the key never follows a redirect. A 20-second timeout. Built only inside a job handler, from a key decrypted there.
- **`SimPosAdapter`** (`src/pos/sim.ts`). Reads a scripted shop from the test database: orders, their revisions over a simulated clock, and faults to inject (429 with `Retry-After`, 500, a page that shifts while paging, a list that omits fields, a detail that returns 404). All acceptance tests use it. `adapter = 'sim'` is the only kind `APP_ENV=demo` can create.

### 7.2 Keeping the key out of every log

1. The key is appended to the URL in one place, at the `fetch` call. The URL string never leaves that function.
2. Every failure becomes a `PosApiError` with: HTTP status, the provider's numeric `error_code`, and an endpoint template such as `GET /shops/{shop}/orders`. It carries no URL, no `cause`, and **not the provider's `message`** (for code 114 that message contains an IP address). Our own wording is chosen from the code.
3. `src/lib/log.ts` gains `api_key` in both the key-name pattern and the URL-parameter pattern, as a second line of defence.
4. A test plants a recognisable fake key, drives every failure (403, 429, 500, timeout, bad JSON, redirect) through a real job run, then searches every log line, `jobs.last_error`, `jobs.result`, `alerts`, `audit_log` and every thrown message for it. It must appear nowhere.
5. The Connections form posts the key to a server action that encrypts and stores it. The page never renders it back, not even its last characters; it shows "Key saved on <date>".

### 7.3 The webhook receiver

Route: `POST /api/pos/pancake/[hookId]` (`src/app/api/pos/pancake/[hookId]/route.ts`, handler in `src/server/pos-inbound.ts`). It does not use, reuse or weaken the CRM endpoint or `x-mab-signature`.

RD pastes two things into POS (Settings › Apps › Webhook/API › Webhook URL): the URL, and one header, `X-Ads-Pilot-Secret: <secret>`, with data type "orders" only. Ads Pilot generates both, shows the secret once, and stores only its SHA-256.

In order, the handler:
1. Rejects a body over 256 KB with 413, before reading it all.
2. Looks up `hookId`. Unknown, disconnected, or the brand's switch off: 404.
3. Hashes the header and compares it with the stored hash in constant time. Wrong or missing: 401. Nothing about the body is logged.
4. Parses JSON. Extracts only: an order id and, if present, a shop id and an update time. It looks for the id in a short allow-list of places (`id`, `data.id`, `order.id`), because the payload's shape is UNVERIFIED. If a shop id is present and is not this connection's shop: 202, counted as "wrong shop", nothing queued.
5. In one transaction: inserts a de-duplication key into `webhook_deliveries` (hash of hook, order id, update time, body hash); if new, upserts `pos_order_refresh` with `requested_seq = requested_seq + 1`; enqueues `pos_drain` for the connection (key bucketed by minute) and the current slot's `pos_reconcile`; sets `last_hint_at`.
6. Returns 200. Persist, then 2xx.

If no order id can be found, the handler still returns 200 after enqueueing an early `pos_reconcile`, and counts "hint without an order id" for the Connections panel. So an unexpected payload degrades to polling; it never loses a change and never makes POS pause deliveries.

Because the secret is a fixed header and deliveries are unsigned, a leaked secret lets someone send hints. A hint can only cause a read of an order from RD's own shop with RD's own key. It cannot create, change or credit anything.

**Duplicates:** the delivery key drops an identical retry; a repeat with a different body only bumps the sequence, and the drain reads the order once.
**Out of order:** the hint's content is never applied, so its order does not matter.
**Coalescing without losing a newer change:** `pos_drain` reads a dirty row's `requested_seq`, fetches the order, applies it, then sets `applied_seq` to the value it read. A hint that arrived during the fetch raised `requested_seq`, so the row is still dirty and is read again.

### 7.4 Applying a snapshot (the one rule)

Every path (sample, backfill, reconcile, drain) ends in the same function, `applyOrderSnapshot(tx, connection, raw, from)`, in one transaction per order:

1. Normalize (ids, times, money, evidence, kind, stage). A snapshot whose shop is not the connection's is refused and counted.
2. If the stored row has a newer `source_updated_at`, the snapshot changes no state. Its evidence is still merged where the stored row has none.
3. If the times are equal but the content hash differs, mark the order dirty (`ambiguous`) and stop: the detail read decides.
4. Otherwise update the row. A field the snapshot does not carry is left as it was (`fields_seen` records what was carried). Evidence fields are write-once: a different non-empty value is added to `pos_order_evidence` and never replaces the first.
5. Add status events and adjustments by their keys (`on conflict do nothing`).
6. If the snapshot came from a list that lacks any field the ledger needs, mark the order dirty (`partial`) so the detail fills it.
7. If stage, money or evidence changed, enqueue `attr_rematch` for the order (DB only).

Applying the same snapshot twice changes nothing. Applying snapshots in any order ends in the same row. That is what makes "recovery equals one clean sync" testable.

### 7.5 Connect, sample, backfill

1. **Connect.** RD saves the shop id and key. `backfill_cutoff_at` is set to that moment and never moves. `watermark_at` starts at the same moment. Job `pos_check`: `shopInfo`, one page of orders, one detail read. It records the contract (section 6.2) and the shop's currency code. A 403 gives "Needs attention" with the reason by code (key refused; IP not allowed; a permission is missing).
2. **Sample.** Job `pos_diagnose` reads the 30 most recent orders (one list page, then each detail) and stores them through the normal path. That is 31 reads. It writes the diagnostic report (section 11).
3. **Backfill.** If the contract checks passed, `pos_backfill` starts by itself: the 30 days before the cutoff first, then older 30-day intervals, back to the first day Ads Pilot holds Meta spend for the mapped ad accounts (`historyFrom`, at most 180 days today). Basis `inserted_at`, `include_removed=1`, so canceled, returned and deleted orders come too. Each interval is a `pos_sync_intervals` row; each page commits its orders and `next_page` in one transaction; a crash resumes at that page. A job run handles at most 10 minutes of pages, then re-enqueues itself, well inside the 15-minute lease.
4. **Concurrent changes.** Anything changed after the cutoff, on an old or a new order, has `updated_at` after the watermark, so the incremental path catches it while the backfill runs.

History is imported once. A finished interval is never fetched again; "Sync now" only runs the incremental path.

### 7.6 Incremental reconciliation

`pos_reconcile`, per connection, triggered as in 3.1:

1. Window: from `watermark_at` minus 15 minutes to the job's start time. If that is longer than 24 hours (the Mac was away), it is cut into 24-hour windows, oldest first, each an interval row.
2. Basis `updated_at`, pages 1 to `total_pages`, each page committed with its cursor.
3. **Page drift:** if `total_entries` changes between pages, an order moved in or out while paging and another may have been skipped. The window restarts from page 1 (at most three times; then it is left `pending` for the next run). Upserts make the repeat harmless.
4. **Contract check:** every returned order's `updated_at` must lie inside the window, give or take the overlap. If not, the window unit or the filter does not mean what the docs say: the interval becomes `contract_violation`, the watermark does not move, and the connection shows "Needs attention". Fail closed.
5. The watermark moves to the window's end only after all its pages are committed with a stable count.
6. Then, DB only: mark for refresh the orders that are still open after their expected settlement time and the ones in `returning`; enqueue `attr_rematch` for orders whose ad was unknown; enqueue `attr_snapshot` (section 8.4).
7. Enqueue the next slot.

**Rate limits.** A 429 becomes `LaneDeferred` on the lane `pos:<connection id>` until `Retry-After` (at least one second, plus jitter). The queue already requeues that without using an attempt. 5xx and timeouts are plain errors: backoff, up to five attempts, then the interval stays `pending` and the next slot picks it up. 403 is `NonRetryableError`. Code 109 (locked for five minutes) defers the lane for six. Between pages the client waits long enough to stay under five reads a second, a sixth of the documented limit.

**Mac worker reconnects.** Nothing special runs. Queued `pos_drain`, `pos_reconcile` and `pos_backfill` jobs are in Postgres with `run_after` in the past; the worker claims them. The reconcile covers watermark to now. The Connections panel shows what was waiting.

**No provider calls from a page.** Readers in `src/attribution/report.ts` take a database handle and nothing else. They cannot build an adapter: `src/pos/pancake/` is imported only by `src/pos/jobs.ts`. A test loads Home, Campaigns and Creatives twice against the simulated shop and asserts its call counter did not move.

### 7.7 What is UNVERIFIED about Pancake, and what keeps the build safe

| Assumption | If wrong | Safe because |
|---|---|---|
| `id` is the immutable order key and the detail path takes it | Orders could merge or split | The connect check proves it on the sample or stops |
| `startDateTime` is in seconds and filters by the chosen basis | Windows return too much or nothing | Every result is checked against its window; a miss stops the watermark |
| The list returns the fields the example shows | Thin rows | Missing fields mark the order dirty; the detail read fills it |
| Times are UTC | Cohorts shift by eight hours | The diagnostic shows three orders with Manila times for RD to compare with POS |
| `PHP` is whole pesos, `PHP100` is centavos | 100-fold error | Amounts hidden until RD confirms three sample orders |
| Status 16 means the COD money was collected by the shop | "Kept" counts orders not yet remitted | Shown as "Collected (per POS status)"; remittance can replace the basis later (10.3) |
| The webhook payload has an order id somewhere obvious | Hints carry no id | Falls back to an early reconcile; counted on the panel |
| `ad_id` on a chat order is the ad that started the conversation | Wrong credit | Each route starts unverified; nothing counts in headline figures until RD confirms the route |
| Return orders point at their original through `order_returned_ids` or a field like it | Returns not linked | An unlinked return is an exception in the drawer, never a negative sale on its own and never a second purchase |
| Meanings of status 11, 12, 13, 20 | Wrong bucket among "placed" and "confirmed" | The status map is per connection and versioned; none of the four affects kept purchases or money |

## 8. Matching

### 8.1 What counts as evidence

For each order the matcher looks only at fields its route's settings name in `ad_fields`.

- **Native `ad_id`**: the POS order's own ad id field.
- **`p_utm_content`**: counts only on a route where it is verified to carry `{{ad.id}}`.
- **The original link**: for history only, and only on a route whose settings say the link's tags are trustworthy. The allow-listed parameters (`utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`) and the host are taken at ingestion; the URL is then discarded.
- **`p_utm_campaign`, `p_utm_term`**: hierarchy checks and campaign-level or ad-set-level credit.
- **`post_id`**: post-level credit on a route where it is verified.
- **Never, alone or together:** `fbclid`, phone, customer, product, order time, spend share, conversation id, order tag.

A value is a valid Meta id only if the whole string matches `^[0-9]{10,20}$`. Rejected with a named reason: an unresolved macro (`{{ad.id}}` or its URL-encoded form), a number inside other text, an empty string, `0`, `null`, `undefined`, a value longer than 20 digits. The CRM import's looser pattern is not reused.

### 8.2 The rule (version 1)

For a `sale` order on a route that is not `disabled`:

1. Collect valid ad ids from the route's ad fields.
2. **None.** If valid campaign or ad set ids are present and known, credit that level only (`level = 'adset'` or `'campaign'`, state `partial_level`). If only a verified `post_id` is present, credit the post. If the source is a known non-Meta one (a marketplace source, a `utm_source` that is not Meta's), state `non_meta`. Otherwise `unattributed`, with the reason: `no_evidence`, `unresolved_macro`, `invalid_format`.
3. **One id, or several that agree.** Look it up among ads of the ad accounts mapped to this shop (`pos_shop_accounts`): `meta_objects` first, then `library_ads` (ads known only from insights).
   - Not found: `unknown_ad`. Retried by `attr_rematch` after every reconcile, since the Meta sync may have brought the ad in since. No extra Meta read is made for it.
   - Found in an account not mapped to the shop, or in another brand: `conflict`, reason `wrong_account`. Nothing crosses a brand.
   - Found, but the order's campaign or ad set id disagrees with the ad's parents in the mirror: `conflict`, reason `hierarchy_mismatch`.
   - Found, but the ad had no impressions in the 28 days before the order (from `insights_daily`): `conflict`, reason `ad_not_delivering`. This is the stale-id case: a saved link or an old tab from an earlier visit. RD decides in the drawer.
   - Otherwise `matched`, `level = 'ad'`, with `method`.
4. **Several ids that disagree** (native id against `p_utm_content`, or two values over time): `conflict`, reason `ids_disagree`.
5. If the route is `provisional`, the match row has `provisional = true`.

Orders that are not a `sale` (returns, exchanges, replacements) get `level = 'none'`, state `not_a_purchase`. A replacement inherits nothing; its original keeps its credit.

A match is evidence that the order carried the ad's id. It is not proof the ad caused the sale. The screens say "matched to", never "caused by".

**Owner corrections.** In the drawer RD can settle a conflict: pick one of the ids the order carries, or mark it unattributed. That writes a new current match with `method = 'owner_correction'` and an audit entry. He cannot assign an ad the order carries no evidence for. An automatic re-match never replaces an owner correction.

**Re-matching.** A new `MATCH_RULE_VERSION`, a change to a route's settings, an order's evidence changing, or an unknown ad arriving all enqueue `attr_rematch`. It inserts a new attempt and flips `is_current` in one transaction. Totals move only when the new attempt differs.

### 8.3 Routes

`classifyRoute(order)` is deterministic and versioned: `chat` when the order has a conversation; `form` when it has a landing link or `p_utm_*` and no conversation; `marketplace` when its source says so; `manual` when it has none of these; else `unknown`. The exact tests are per connection, because how RD's shop marks each kind is UNVERIFIED.

Every route starts `disabled` except those the diagnostic can support, which start `provisional`. RD turns a route to `verified` on the Connections panel after reading the diagnostic. Headline figures count only matches on verified routes; provisional matches appear in their own line ("14 more matched on routes you have not confirmed").

### 8.4 Creative, post, asset and audience at the time of the order

**What exists today:** the current creative of each ad and the current asset, nothing dated; no audience for hand-made ad sets.

**What is added, with no new Meta call:**
- `url_tags` is appended to `CREATIVE_FIELDS`, so the library sync's existing creative reads return it. Stored in `library_creatives.url_tags`.
- `syncStructure` already receives each ad set's `targeting`. One guarded hook in `src/domain/sync.ts`, after the snapshot is stored and only when the brand's switch is on, hands the targeting to `recordAudience`. It runs in a savepoint and cannot fail the sync. `applySnapshot`, `state_hash` and `local_version` are untouched.
- Job `attr_snapshot` (DB only) compares the mirror with the last history row for each ad and ad set and appends a row when the creative or the audience key changed, closing the old row's `valid_to`.

**When history starts.** The first row for an ad is dated from Meta's own `updated_time` for that ad when that is known (`valid_from_basis = 'unchanged_since'`): Meta says nothing about the ad changed since then, so its creative was the same. Otherwise it is dated from when Ads Pilot first saw it. That any creative change moves `updated_time` is UNVERIFIED; the demo adapter models it and the staging smoke check is listed in section 15.

**Resolution.** An ad credit resolves creative, post, asset and audience from the history rows that cover the order's `placed_at`. If no row covers it, those four are left empty (`resolved_basis = 'not_recorded'`): the order still counts for its ad, ad set and campaign, and the Creatives screen shows it under "Creative on that date not recorded". The resolved values are stored on the match row, so **changing an ad's creative tomorrow does not move yesterday's sales**.

**Several candidate assets.** An ad whose creative has more than one asset (`library_creatives.is_multi_asset`, flexible or carousel) earns ad-level credit; `asset_id` stays empty unless the order names the asset, which no known field does. Revenue is never copied to each candidate.

**Two ads, one video.** Each order has one current match naming one ad. The ad report groups by `ad_meta_id`: two rows. The creative report groups the same match rows by `asset_id`: one row whose spend is the sum of the two ads' spend from `insights_daily` (each ad counted once, through `library_ads`) and whose orders are the union. No order appears twice in either.

### 8.5 Ads Pilot's own launches: one tag helper

`src/domain/url-tags.ts` exports the one builder. With `attribution_settings.tag_helper` off (the default) it returns today's string, byte for byte, and the three call sites use it instead of their own copies. With it on it returns

`utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}&utm_term={{adset.id}}`

It checks the destination link first. If the link already carries one of these parameters, the helper leaves that parameter out of the tags rather than overwrite it, and returns a warning the launch review shows ("This link already sets utm_content; this ad cannot be told apart from others using the link"). `utm_source` stays `facebook`: it is the family label and says nothing about Facebook against Instagram. Macros are sent intact.

This is the only part of the build that changes what a future launch sends to Meta. It is its own task, off by default, and can be left out of the first release.

### 8.6 Ads made by hand in Ads Manager

They are in the mirror (`management = 'monitor_only'`) and have ad-level spend in `insights_daily`. They are matched exactly like any other ad: an order carrying a valid id of one of them earns it credit. Nothing is written to them. Whether today's orders carry those ids depends on how RD tagged them, which the tag audit and the diagnostic show.

**Tag audit** (`attr_tag_audit`, job `attr_tag_audit`, DB only, from `library_creatives.url_tags` and `link_url`):

| State | Meaning | What RD sees |
|---|---|---|
| `ok` | Tags carry `{{ad.id}}` | "Tracked per ad" |
| `partial` | Campaign or ad set macro, no ad macro | "Tracked to the ad set only" |
| `hardcoded` | A fixed value where the ad id should be | "Every ad using this link reports the same value" |
| `stale` | A fixed number that is another ad's id | "Points at a different ad" |
| `collision` | The destination link sets the same parameter | "The link overrides the tag" |
| `missing` | No tags | "Not tracked" |
| `unverifiable` | Meta returned no tags field, or the ad has no web destination (a message ad) | "Cannot be checked here" |

Ads Pilot never fixes these. The Connections panel lists the count per state and, for hand-made ads, the plain instruction for RD to apply himself in Ads Manager.

### 8.7 Existing-post ads and their social proof

An ad that reuses a post has `object_story_id` or `effective_object_story_id` on its creative. Several ads can share one post.

- **Verify, read-only:** the tag audit above, marked `uses_existing_post`. The check uses only fields the library sync already reads plus `url_tags`.
- **Credit:** an order with a valid ad id is credited to that ad even when five ads share the post. An order with only the post id is credited to the post (`level = 'post'`) and shown on the Creatives row, never split between the ads.
- **"Preserve social proof" forbids:** creating a new post or a dark post to carry tags; editing the post; editing or replacing an existing creative; duplicating the ad. Ads Pilot does none of these, for its own ads or RD's.
- **The one route that keeps the post's likes, comments and shares:** a new creative that points at the same `object_story_id` with `url_tags` set. `createCreative` already does this for Ads Pilot's own post-reuse launches. Whether Meta honours `url_tags` there, and on the Instagram-media branch, is UNVERIFIED. It is checked on the next owner-approved launch by reading the creative back; until then such ads show "Tracked per ad (not confirmed by Meta yet)". No launch is made to test it.
- A post-reuse ad whose tags cannot work is marked "limited coverage" and stays in every table with its spend.

## 9. One source of truth per sales stream

Four things can report the same sale: the POS order, a CRM import event, a Webcake form, and Meta's purchase count.

1. **The purchase is the POS order.** Only a `pos_orders` row of kind `sale` is counted as an order in the new reports. Status changes, refunds and returns change that row or add adjustments; they never add an order.
2. **Meta-reported purchases** stay in `insights_daily.actions`. They are shown in their own column, labelled as Meta's, and are never added to, subtracted from or averaged with POS figures.
3. **Webcake forms** are not ingested in this build. If a connector is built later, a form is a lead: it joins a POS order through `pos_order_xref (source = 'webcake')` on a shared order-level reference, or it is listed as "form without an order". It is never a sale.
4. **CRM events.** `crm_events` and every reader of it are left exactly as they are. `verifiedProfit` is not edited. A brand has one `purchase_authority`:
   - `crm` (default, and the only value while the switch is off): screens are as today. If the switch is on, POS figures show in their own block marked "from Pancake POS".
   - `pos`: Home and the chat show the POS block as the sales figure. The "Verified net profit" line from the CRM import is replaced by one sentence, "Order records now come from Pancake POS", so two profit figures from overlapping sources are never side by side. Nothing is deleted; switching back restores the line.
   - Under either value, a CRM `purchase` or `refund` whose `external_id` equals an imported order's id or display reference is linked in `pos_order_xref (source = 'crm')`. The Connections panel shows the count: "37 order records arrive through both the CRM import and Pancake. Only the chosen source is counted."
5. **No sum of the two exists anywhere.** No reader takes both sources. A test seeds one sale as a POS order, a CRM event, a simulated form and a Meta purchase and asserts every screen's order count is one.
6. **POS health is not tracking health.** POS feed status lives in `pos_connections`. Nothing in this build writes `tracking_health` or raises an alert kind that `guards.ts`, `rules.ts` or `launch.ts` read. A stale POS feed cannot pause, block or release live spend.

## 10. Status and money

### 10.1 Stages

Each Pancake status maps to one stage. The map is per connection and versioned.

| Pancake status | Stage | Shown under |
|---|---|---|
| 0 New; 17 Waiting for confirmation; 11 Restocking; 20 Purchased | `placed` | Placed |
| 1 Confirmed; 12 Wait for printing; 13 Printed; 8 Packaging; 9 Waiting for pick up | `confirmed` | Confirmed |
| 2 Shipped | `shipped` | Shipped |
| 3 Received | `delivered` | Delivered |
| 16 Collected money | `collected` | Collected |
| 4 Returning | `returning` | Returned (line "on the way back") |
| 15 Partial return | `partial_return` | Returned (line "partly returned") |
| 5 Returned | `returned` | Returned |
| 6 Canceled | `canceled` | Canceled |
| 7 Deleted recently | `removed` | Canceled (line "deleted in POS") |
| anything else | `unknown` | "Status not recognised" |

The seven groups RD listed (placed, confirmed, shipped, delivered, collected, canceled, returned) are shown separately. Each order is in exactly one, by its current stage, so the seven plus "not recognised" add up to the shop's order count. `returning`, `partial_return` and `refunded` are tracked on their own underneath, as the brief requires.

**For COD, 3 is delivered and 16 is collected.** A delivered COD order is "pending COD", not a kept purchase and not a failure.

### 10.2 Payment kind

`cod` when money is due on delivery and nothing was prepaid; `prepaid` when the prepaid fields cover the total; `mixed` for a deposit; `unknown` otherwise. Which provider fields prove a captured prepayment is UNVERIFIED; until the diagnostic confirms them, an order with any prepaid amount is `unknown` and its collection is "Pending reconciliation".

### 10.3 Collected, kept, net

- **Collected (COD):** the order reached status 16. `collection_basis = 'status'`: POS says the money was collected. The collection adjustment is dated from the status history when it gives a time, else from when Ads Pilot first saw 16.
- **Collected (prepaid):** payment captured **and** stage `delivered` or `collected`. A captured payment on an unshipped order is "paid, not fulfilled".
- **Never proof of collection by itself:** the COD amount due, a submitted form, a deposit, `buyer_paid_amount`.
- **Kept purchase:** a `sale` order that is collected and whose `retained_minor` is above zero. `retained_minor` = collected merchandise minus refunds and return value. A partial refund lowers the value once; a full refund removes the kept purchase. The order row and every adjustment stay.
- **Net collected sales:** the sum of `retained_minor` over kept purchases. What is in "merchandise" is defined per shop in the connection's money policy and shown on the panel: by default, item prices after order discounts, **excluding** shipping charged to the customer and excluding courier fees (which are costs, section 10.5). No amount is subtracted in two places: discounts are inside merchandise, shipping charged is its own column, courier deductions are their own adjustment kind.
- **Pending reconciliation:** when the collected amount or a refund amount cannot be read, the order is counted as "collected, amount pending" and left out of net sales, and every figure built on net sales carries "incomplete: N orders pending". Zero is never assumed.
- **Actual remittance** (what the courier paid the shop) is a later input from Pancake's reconciliation data. The model has the place for it (`collection_basis = 'remittance'`); it is not built now.

### 10.4 Ratios

All are ratios of totals over the same scope, dates and currency.
- **Cost per placed order** = spend ÷ placed orders (matched to the ad).
- **Collected CPP** = spend ÷ kept purchases.
- **Collected ROAS** = net collected sales ÷ spend.
- A zero denominator, days of spend Meta has not finalised, or incomplete money shows "unavailable" with the reason. Never zero, never infinity.

**How the join is done.** Spend is summed first, from `insights_daily` at `level = 'ad'`, one attribution setting per account. Orders are summed separately, from current matches. The two totals are joined by ad id. Ads with spend and no orders stay (zero orders). Matched orders whose ad has no spend rows stay (spend "not available"). Spend is never multiplied by orders, items, creatives or settings. The ad rows' total is checked against the account-level rows; a difference is shown as "Spend not broken down by ad", not added in.

### 10.5 Contribution

**Contribution after ads** = net collected sales − cost of goods − outbound shipping − failed-delivery and return costs − payment and COD fees − other variable costs − ad spend. It is shown only for dates covered by a verified `pos_cost_inputs` row. Otherwise the line reads "Contribution: needs your costs" and names the inputs still missing. An offer's existing economics (`offer_economics`) may prefill the form when the brand has one offer; RD still has to confirm.

### 10.6 Cohorts, maturity, cash

- **Acquisition view (default for ad performance):** orders grouped by `placed_at`. Later collections, refunds and returns change the figures of the cohort the order was placed in. Labelled "by order date".
- **Cash view:** adjustments grouped by the day they happened. Used for "collected this week".
- A late refund is one adjustment row. It lowers its original cohort and appears once in the cash view on the day it happened. It does not appear as a negative sale today.
- **Maturity.** An order is settled when it is collected, canceled or returned and the shop's usual return time has passed. From earlier settled cohorts the reader derives the shop's time to settle (the 90th percentile of days from placed to settled, once at least 50 orders have settled; 14 days before that, or `attribution_settings.maturity_days`). A cohort is **mature** when it is older than that. Every table shows "82% settled" for its cohort, and a cohort that is not mature is labelled "still collecting".
- **Never** is an order that is merely not delivered yet counted against an ad.

### 10.7 Coverage and reconciliation

Shown wherever a matched figure is shown, with both numbers:
- **Paid order match coverage:** matched orders ÷ orders on routes that can carry an ad id.
- **Revenue coverage:** their net collected sales ÷ the same denominator's.
- **Unknown source across the whole shop:** count and value of unattributed orders, so missing tags stay visible.

Every `sale` order is in exactly one bucket: matched to an ad; ad set or campaign only; post only; conflict; unknown ad; unattributed; known non-Meta; route not confirmed; needs a brand. The reconciliation reader returns the buckets' counts and amounts and the shop's totals for the same dates, currency and filters. They must be equal. If they are not, the difference is a row of its own ("3 orders with unknown currency", "1 order with an unreadable time"), never hidden.

A second check compares the ledger's order count for a closed day with `total_entries` from a list call for the same day, run inside `pos_reconcile` once per day (one read). A mismatch marks the day "needs a re-read" on the panel.

## 11. The diagnostic report

**When.** Automatically, as soon as the connect check passes; it is the "small sample" step of the import. Again on demand ("Run again"), and for order numbers RD types in (up to 30, each optionally with the ad he believes it came from, so known cases and an organic control can be tested). The same code runs offline over a local file: `scripts/pos-inspect.ts <file.json>` reads no network and no database.

**What it shows.**
1. Contract: which id is the key; whether list and detail agree; time form; whether the list returns each needed field ("list: 9 of 12 fields; detail: 12 of 12").
2. Per route: how many of the 30; how many carry each evidence field.
3. Attribution classes, with counts and the order numbers: **matched** to a known ad (and the ad's name); **missing id**; **unresolved macro**; **invalid format**; **unknown ad**; **conflict** (ids disagree, wrong account, hierarchy mismatch, ad not delivering); **wrong shop**; **non-Meta**.
4. Money: the currency codes seen with counts; **unknown currency** and bad amounts; three sample orders with the computed amount for RD to confirm.
5. Status: how many in each stage; any unrecognised status code; whether status history carries times.
6. Payment evidence: which fields were present for COD and for prepaid orders.
7. List against detail against webhook for the same order, when hints have arrived: which source supplies which field.
8. A verdict per route: "Can be confirmed", "Needs your check", "Cannot carry an ad id: see why".

**Redaction.** The report holds counts, order numbers, stages, classes, ad names already known to Ads Pilot and ad ids. It never holds a name, phone, address, email, URL, note, item text or raw payload: the normalizer has already dropped them, so the report cannot see them. It is rendered only to the brand's owners. The offline script prints the same and nothing more.

## 12. Screens

No new top-level page. Everything below appears only when the brand's switch is on. Every figure comes from `src/attribution/report.ts`; pages compute nothing. Each block is read inside a savepoint as Home's blocks are, so a failure shows "Could not be read" and the rest of the page stands.

### 12.1 Connections: Pancake POS panel (`src/app/connections/page.tsx`, new `src/ui/pos-panels.tsx`)

```
Pancake POS · Brand A                                              [Active]
Shop: Shop One · read-only key saved Dec 14 · Replace key · Disconnect
Webhook: last change received 4 min ago · 2 changes waiting for the Mac
Orders: last reconciled 12:00 PM · next 6:00 PM · history imported back to Jun 18
Amounts: confirmed by you on Dec 14
Ad accounts that can earn credit: Account One (PHP)

Report from 30 recent orders (Dec 14, 2:10 PM)                [Run again]
  Form orders    19   ad id present 17 · matched 15 · unknown ad 1 · conflict 1
  Chat orders     8   ad id present 6 · matched 6
  Typed in        3   no ad id (expected)
  Currency: PHP 30 · Status not recognised: 0
  [See the 30 orders]   [Confirm route: Form]   [Confirm route: Chat]

Tags on your ads (from the last Meta sync)
  Tracked per ad 12 · Ad set only 3 · Not tracked 4 · Cannot be checked 2 (message ads)
  [See which ads]
```

Before a connection exists the panel is a form: shop id, API key (a password field), and the list of ad accounts. After saving it shows the webhook URL and the secret once, with the POS menu path. States: "Checking the key", "Needs attention: <reason in plain words>", "Mac offline: N tasks waiting".

### 12.2 Home (`src/ui/home-data.ts`, `src/ui/home-blocks.tsx`)

One block under the existing account blocks, per currency:

```
Collected sales (Pancake POS) · orders placed Dec 1 to Dec 7 · 82% settled, still collecting
Spend              PHP 6,000.00      (Meta, synced today 12:02 PM)
Net collected      PHP 18,000.00     Kept purchases 15
Collected CPP      PHP 400.00        Collected ROAS 3.00×
Contribution       Needs your costs: cost of goods, courier fee
Pending COD        7 orders, PHP 8,400.00 delivered, not collected yet
Placed 25 · Confirmed 2 · Shipped 3 · Delivered 7 · Collected 15 · Canceled 4 · Returned 2
Matched to an ad: 21 of 25 orders (84%) · PHP 16,800.00 of PHP 18,000.00 (93%)
Unmatched across the shop: 9 orders, PHP 10,800.00            [Review unmatched]
Orders synced 12:00 PM · Meta synced 12:02 PM
```

The existing account blocks, `ownerNumbers` and the one button are not changed. The "Verified net profit" line follows section 9.

### 12.3 Campaigns (`src/ui/campaign-data.ts`, `campaigns/page.tsx`, `campaigns/[campaignId]/page.tsx`)

The list gains four columns after the existing ones, under a group heading "Pancake POS, by order date": Placed, Kept, Collected CPP, Collected ROAS. The existing purchases column is retitled "Purchases (Meta-reported)". Campaigns made in Ads Manager show the same columns and stay read-only.

The campaign page gains an ad-level table:

```
Ad                Audience      Spend       Meta purch.  Placed  Kept  Cost/placed  Collected CPP  Net collected  ROAS    Settled
Ad A · Video 1    Broad         PHP 3,000   14           15      6     PHP 200      PHP 500.00     PHP 7,200      2.40×   100%
Ad B · Video 1    Interest set  PHP 3,000   11           10      9     PHP 300      PHP 333.33     PHP 10,800     3.60×   100%
Orders matched to this campaign but not to one ad: 2
If Autopilot used collected sales: Ad A would hold (above your PHP 400 target). Not used for decisions.
```

### 12.4 Creatives (`src/library/query.ts`, `creatives/page.tsx`, `creatives/performance/page.tsx`)

The Performance tab gains the same POS columns per creative (spend summed over its ads; orders the union). A creative's detail lists its ads with their audience, so RD can compare one video across audiences:

```
Video 1 · 2 ads · Spend PHP 6,000 · Placed 25 · Kept 15 · Collected CPP PHP 400.00 · ROAS 3.00×
  Broad         Ad A   Kept 6   CPP PHP 500.00
  Interest set  Ad B   Kept 9   CPP PHP 333.33
Matched to this post but not to one ad: 1 · Creative on that date not recorded: 0
```

### 12.5 Review unmatched (drawer)

One action, on Home and Campaigns. It opens a drawer over the current page (`?unmatched=1`, `src/ui/unmatched-drawer.tsx`), filtered to the page's dates.

```
Review unmatched · Dec 1 to Dec 7 · 9 orders
Filter: All · No ad id (4) · Conflict (2) · Unknown ad (1) · Route not confirmed (2) · Needs a brand (0)
#10432   Dec 3   Collected   Form   No ad id: the link had no tags
#10441   Dec 3   Delivered   Chat   Conflict: two different ad ids      [Use first] [Use second] [Leave unmatched]
#10460   Dec 4   Shipped     Form   Unknown ad: not in the last Meta sync
```

Each row: order number, date, stage, route, reason in plain words. No customer field exists to show. Only conflicts have actions.

### 12.6 Chat (`src/autopilot/chat.ts`)

The facts gain one object, `collected_sales`, only when the switch is on: for the brand and the selected accounts and dates, the totals of 12.2, coverage, feed times and maturity, and the top rows of 12.3 by name. No order number, order id, shop id, ad id, URL or key; no per-order row. The chat gets no new action and cannot call the provider. Names pass through `untrustedText` as other names do.

## 13. Ready for a later Autopilot step

`src/attribution/readiness.ts` exports read functions. Nothing calls them from the cycle.

- `leadingIndicators(tx, brandId, scope, window)`: for early tests. From Meta: spend, link clicks, landing page views, Meta-reported purchases. From POS, by order date: placed orders, confirmed orders, confirmation rate, cost per placed order, cost per confirmed order, early cancel rate. Each with its count. Labelled as leading: none of them is a verdict.
- `matureOutcomes(tx, brandId, scope, cohort)`: for scaling. Kept purchases, net collected sales, collected CPP ("actual CPP"), collected ROAS, contribution (or what is missing), settled share, coverage. Returns `unavailable` with a reason for a cohort that is not mature.
- `marginalCpp(tx, brandId, adsetMetaId, baseline, test)`: (spend in test − spend in baseline) ÷ (kept in test − kept in baseline), for two periods of the same ad set that are both mature and equally long. Returns the figure with both volumes and a plain range, or a block.
- `posReadiness(tx, brandId, scope)`: the list of blocks. A POS-based recommendation to scale is blocked by: a non-positive increase in kept purchases; fewer than 10 kept purchases in either period; a cohort still collecting; a feed older than 12 hours; an open reconciliation difference; match coverage under 70%; unconfirmed amounts or routes.
- `shadowVerdict(...)`: what a collected-sales rule would say for an ad set, next to what Autopilot decided (read from `autopilot_decisions`). Shown only as the one line in 12.3.

**The guarantee for today's Autopilot:**
1. No file under `src/cycle/`, `src/agents/`, `src/autopilot/` (except the facts builder in `chat.ts`), and none of `src/domain/guards.ts`, `rules.ts`, `budget.ts`, `executor.ts`, `launch.ts`, imports `src/pos/` or `src/attribution/`. A test walks the import graph and fails on the first such import.
2. A test seeds a brand, records the noon evidence bundle, the allowed moves and the 10 PM run's actions, then adds POS orders, matches and history and turns the switch on, and records them again. They must be equal, value for value.
3. Nothing new writes `tracking_health`, `alerts` of a kind a guard reads, `crm_events`, `discovery_tests`, `plan_actions` or any authorization or limit.
4. `src/cycle/increases.ts`, `evidence.ts`, `moves.ts`, `cutoff.ts` and `numbers.ts` are not edited by this build.
5. Turning POS-driven decisions on is a separate change with RD's separate approval. No setting in this build does it.

## 14. Tasks

Thirteen tasks. Each is testable alone against the simulated shop. "Owns" lists the acceptance items of section 14.1.

| # | Task | Delivers | Files | Owns | After |
|---|---|---|---|---|---|
| 1 | Schema and switch | Migration 0018 and its guarded rollback; `attribution_settings`; RLS on every new table; a job registry with stubs so later tasks add no shared lines; the Pancake hosts in the test fetch guard | `migrations/0018_sales_attribution.sql`, `migrations/rollback/0018_down.sql`, `src/attribution/settings.ts`, `src/pos/jobs.ts`, `src/pos/jobs/*.ts` (stubs), `src/jobs/handlers/index.ts` (one line), `tests/setup-env.ts`, `src/lib/env.ts` (`POS_LIVE_ADAPTER`) | A1.2, A6.6 (rollback part), R8 | — |
| 2 | Provider contract | `PosAdapter`; Pancake client (GET only, fixed host, typed errors); simulated shop with fault injection; normalizer for ids, times, money and evidence; synthetic fixtures; key redaction and its leak test | `src/pos/types.ts`, `src/pos/pancake/client.ts`, `adapter.ts`, `normalize.ts`, `src/pos/sim.ts`, `src/lib/log.ts` (two patterns), `tests/fixtures/pos/*` | A5.7, A4.2 (parse), A3.6 (client) | 1 |
| 3 | Ledger | `applyOrderSnapshot`; status events; adjustments; links; kinds; kept and retained value; dirty-set helpers | `src/pos/ledger.ts`, `src/pos/status.ts`, `src/pos/money.ts` | A4.1, A5.2, A5.3, A5.4, A5.5, A5.6 | 2 |
| 4 | Meta-side history and tag audit | `url_tags` read; audience capture hook; creative and audience history; `attr_snapshot`; `attr_tag_audit`; known-ad lookup | `src/meta/graph-adapter.ts` (field list), `src/meta/types.ts`, `src/meta/demo-adapter.ts`, `src/library/sync.ts`, `src/domain/sync.ts` (one hook), `src/attribution/history.ts`, `src/attribution/tag-audit.ts`, `src/pos/jobs/attr_snapshot.ts`, `attr_tag_audit.ts` | A4.4 (history), A2.6 (audit), R1, R7 | 1 |
| 5 | Connect, backfill, reconcile | Connection store with encrypted key; `pos_check`, `pos_backfill`, `pos_reconcile`, `pos_drain`; interval ledger; watermark; page drift; contract checks; rate limits; the three triggers | `src/pos/connect.ts`, `src/pos/sync.ts`, `src/pos/jobs/pos_*.ts`, `src/jobs/scheduler.ts` (one block) | A3.3, A3.4, A3.5, A3.6, A3.7, A6.4, R4 | 3 |
| 6 | Webhook receiver | Route and handler: size, header, shape, de-duplication, dirty set, enqueue | `src/app/api/pos/pancake/[hookId]/route.ts`, `src/server/pos-inbound.ts` | A3.1, A3.2 | 3 |
| 7 | Matching | Evidence validation; routes; rule v1; conflicts; unknown-ad retry; owner corrections; resolution from history; crosswalk and authority | `src/attribution/evidence.ts`, `routes.ts`, `match.ts`, `crosswalk.ts`, `src/pos/jobs/attr_rematch.ts` | A2.1–A2.6 (offline), A4.2 (end to end), A4.5, R2 | 3, 4 |
| 8 | Diagnostic | The 30-order report; `pos_diagnose`; the offline inspector; money and route confirmation | `src/pos/diagnostic.ts`, `src/pos/jobs/pos_diagnose.ts`, `scripts/pos-inspect.ts` | A1.1, R3 | 5, 7 |
| 9 | Reports | Spend and order aggregates; joins; stages; coverage; reconciliation; cohorts and cash; maturity; creative and audience roll-ups | `src/attribution/report.ts`, `maturity.ts`, `reconcile.ts` | A5.1, A5.8, A4.3, A6.5, R5 | 7 |
| 10 | Tag helper for new launches | One builder; three call sites; collision warning; identical output when off | `src/domain/url-tags.ts`, `src/agents/strategist.ts`, `src/domain/schedule.ts`, `src/launch/publish.ts` | A2.8 | 1 |
| 11 | Connections panel | Setup form and actions; status; diagnostic view; route and amount confirmation; tag-audit summary; cost inputs form | `src/app/connections/page.tsx`, `src/ui/pos-panels.tsx`, `src/app/actions-pos.ts` | A6.1 (setup part) | 5, 6, 8 |
| 12 | Home, Campaigns, Creatives, drawer | The four surfaces of 12.2 to 12.5 | `src/ui/home-data.ts`, `home-blocks.tsx`, `src/app/b/[brandId]/page.tsx`, `src/ui/campaign-data.ts`, `campaigns/page.tsx`, `campaigns/[campaignId]/page.tsx`, `src/library/query.ts`, `creatives/performance/page.tsx`, `src/ui/unmatched-drawer.tsx`, `e2e/` | A3.8, A6.1 | 9 |
| 13 | Chat, readiness, guards, docs | `collected_sales` facts; `readiness.ts`; shadow line data; import-graph and equal-bundle tests; retention; `docs/sales-attribution.md`, deployment and owner checklist; the release report | `src/autopilot/chat.ts` (facts only), `src/attribution/readiness.ts`, `src/domain/retention.ts`, `docs/*`, `.env.example` | A6.2, A6.3, A6.6, A6.7, A2.7, R6 | 9 |

**Parallel groups** (no file in common within a group):
- After 1: **2, 4, 10**.
- After 3: **5, 6** (and 4 or 10 if still open).
- After 9: **11, 12, 13** (11 can start as soon as 8 is done).
- 7 → 8 → 9 are sequential.

Shared files are touched once each: `src/jobs/handlers/index.ts` and `tests/setup-env.ts` by task 1 only, `src/lib/log.ts` by task 2 only, `src/jobs/scheduler.ts` by task 5 only, `src/domain/sync.ts` by task 4 only, `src/autopilot/chat.ts` by task 13 only.

### 14.1 Acceptance items and owners

From the brief's six steps. Step 6 has no paragraph headed "Acceptance test"; its release conditions are treated as A6.

| Id | Acceptance item | Task |
|---|---|---|
| A1.1 | The diagnostic distinguishes missing ids, unresolved macros, unknown ads, conflicts, wrong shops and unknown currency | 8 |
| A1.2 | Zero outbound calls in tests | 1 |
| A2.1 | Ads A and B, same video, same landing page: two submissions match the intended ads | 7 |
| A2.2 | A clean organic visit gets no paid credit | 7 |
| A2.3 | Multi-page redirects (the order arrives with and without its tags) | 7 |
| A2.4 | Stale ids on repeat visits | 7 |
| A2.5 | Messenger handoff (a conversation without an ad id earns nothing; with a native ad id on a confirmed chat route it matches) | 7 |
| A2.6 | A reused post (credit to the ad when the id is present, to the post when only the post id is; audit state) | 7, 4 |
| A2.7 | Offline tests kept apart from the later owner-approved checkout validation; no new live spend | 13 |
| A2.8 | One deterministic tag helper; macros intact; collisions detected; nothing overwritten silently | 10 |
| A3.1 | Duplicate webhooks | 6 |
| A3.2 | An older event after a refund | 6 |
| A3.3 | A missed notification | 5 |
| A3.4 | A crash mid-page | 5 |
| A3.5 | An old order updated today | 5 |
| A3.6 | A temporary API rate limit | 5, 2 |
| A3.7 | Recovery produces the same state as one clean sync | 5 |
| A3.8 | A second dashboard visit makes zero provider calls | 12 |
| A4.1 | Two shops with order number 42 stay separate | 3 |
| A4.2 | A 17-digit id round-trips exactly | 2, 7 |
| A4.3 | Two ads sharing one video: two ad rows, one combined creative total | 9 |
| A4.4 | Changing an ad's creative tomorrow does not move yesterday's sales | 4, 7 |
| A4.5 | One POS order plus one Webcake submission plus one Meta purchase is one order | 7 |
| A5.1 | The worked example: ₱3,000 each; 15 placed and 6 kept; 10 placed and 9 kept; ₱1,200 net each; collected CPP ₱500 and ₱333.33; combined ₱400; combined ROAS 3.00× | 9 |
| A5.2 | COD delivered on day 2, collected on day 5 | 3 |
| A5.3 | A prepaid refund | 3 |
| A5.4 | Two partial refunds | 3 |
| A5.5 | A canceled order | 3 |
| A5.6 | Shipping deductions | 3 |
| A5.7 | Both PHP encodings | 2 |
| A5.8 | A late refund revises the original cohort without duplicating today's cash movement | 9 |
| A6.1 | Home, Campaigns, Creatives, the drawer show what step 6 lists, with both feed times and maturity | 12, 11 |
| A6.2 | The decision engine is unchanged | 13 |
| A6.3 | Marginal CPP with its blocks; undelivered COD is never failure evidence | 13 |
| A6.4 | Repeated ingestion changes no totals | 5 |
| A6.5 | Shop totals reconcile exactly, or every difference is explained | 9 |
| A6.6 | Rollback turns ingestion and new reads off per brand without touching CRM, Meta sync or stored orders | 1, 13 |
| A6.7 | Offline suite, type check and build pass; the report lists results, skipped checks, files, sample output, rollback and remaining shop steps | 13 |

RD's additions: R1 hand-made and historical campaigns, read-only (4, 7); R2 Pancake first, Webcake only if needed (7; sections 9 and 15); R3 automatic 30-order report (8); R4 import once, webhooks, six-hourly, Mac recovery (5, 6); R5 seven stages shown apart, no duplicate revenue (9, 7); R6 reporting layer for later decisions, live behaviour unchanged (13); R7 existing-post ads (4, 7); R8 separate branch and worktree (done).

## 15. What RD does later, and what stays unverified until then

Nothing below is needed for the offline build.

1. **Apply migration 0018 on staging** (the controller, with RD's go-ahead).
2. **Create a shop API key in POS**: Settings › Apps › Webhook/API › API Key › Add. In Limits: read-only; no "View customers" permission; only the warehouses that ship this brand. An IP allow-list is not advised, because the Mac's address changes.
3. **Save the shop id and key** in Connections › Pancake POS, and tick the ad accounts that advertise this shop.
4. **Paste the webhook URL and the secret header** into POS (Settings › Apps › Webhook/API › Webhook URL), data type "orders" only.
5. **Read the 30-order report.** Confirm the three sample amounts. Confirm each route that looks right.
6. **Look at three orders in POS** he knows the origin of (two from known ads, one organic) and type their numbers into "Check specific orders".
7. **Enter costs** (cost of goods, courier, failed delivery, fees) if he wants contribution.
8. **Choose the authority** for order records if a CRM import is also running.
9. **Meta:** no new permission. The read-only connection is enough. `url_tags` is one more field on a read that already happens.
10. **Later, when he approves one:** a launch with the new tags, followed through the real checkout, to confirm the ad id arrives on the POS order.

**Unverified until these are done:**
- Every row of section 7.7.
- That `url_tags` is returned for RD's creatives, that Meta applies it on existing-post and Instagram-media creatives, and that an ad's `updated_time` moves when its creative changes.
- Whether today's hand-made ads carry any usable id. If they do not, history for today's spend will be "unattributed" and only new or re-tagged ads will match. The tag audit tells RD this on day one.
- Whether the ad id survives Webcake's form, redirects and the handoff to Pancake. If it does not, section 8.2 yields "missing id" for form orders, and the next step is fixing how the link's parameters are passed on, then a Webcake connector only if an order-level shared reference exists.
- Whether Pancake's own Ads report agrees with these numbers. Comparing them is a manual check for RD; a closed order there is not a collected sale.

## 16. Where the brief and the code differ

1. **`AGENTS.md` does not exist** in the repo. The conventions used are those of the existing migrations, tests and docs.
2. **"At 00:00, 06:00, 12:00 and 18:00"**: nothing in the app keeps time. The scheduler runs only inside the refresh Duet calls, and not at all while Duet is paused. Section 3.1 is the answer.
3. **"Recovery when the Mac worker reconnects"**: the worker enqueues nothing, by design and by test. Recovery is the durable queue plus a reconcile that starts from the watermark.
4. **"The existing server-side secret store"**: there is none. The pattern is an encrypted column per connection.
5. **"Resolve … at the time of the order using historical snapshots"**: no history exists, and ad set audiences are discarded for hand-made ad sets. History starts when this feature is switched on (or from Meta's `updated_time` where that proves no change). For older orders the creative and audience on that date cannot be known and are left empty.
6. **Tenant in the key**: tables are scoped by brand, not tenant. A connection belongs to one brand; the unique shop index keeps a shop from being imported twice.
7. **`src/cycle/numbers.ts` and `src/cycle/increases.ts`** are in the brief's table for "add separate reporting metrics". Both are on the live path (`reviewIncreases` runs in every refresh; `ownerNumbers` feeds the plan's surfaces). This design does not edit them; the new figures have their own readers.
8. **Webhook verification**: Pancake signs nothing. "Verify the header safely" can only mean a fixed secret header, which is why the payload is not trusted (5.2).
9. **A key "restricted to the necessary … fields"**: Pancake has no field-level limit. Read-only, permissions, warehouses and IPs are what exist.
10. **Insights history is 180 days**, so the backfill stops there by default; older orders would have no spend to compare with.
11. **`crm.ts` accepts a number embedded in other text** as an ad id, which the brief's matching rules forbid. It is left alone for compatibility and not reused.
12. **The log redactor and the test network guard** do not cover Pancake today. Tasks 1 and 2 extend them.
13. **Cannot be done offline at all:** proving that ids survive real redirects, the real checkout and the real Messenger handoff. The offline tests model the orders those paths would produce; the real check is step 10 of section 15.
14. **Click-date cohorts** are impossible: no click time is recorded. Order-date cohorts only.

## 17. Open questions for RD

Each has a default, so the build does not wait.

1. **Start the history import without asking?** After the key check and the 30-order sample pass the contract checks, import the last 30 days and then older months automatically. It is read-only, and amounts stay hidden until confirmed. **Default: yes.**
2. **How far back?** **Default: as far as Ads Pilot holds Meta spend for those ad accounts, at most 180 days.** Going further needs a longer Meta history first, which costs Meta calls.
3. **Which source is the authority for order records?** **Default: Pancake, once RD has confirmed the amounts; the CRM import's profit line is then replaced by one sentence.** If he relies on the CRM import today, keep `crm` and show Pancake beside it.
4. **Does shipping the customer pays count as sales?** **Default: no.** Net collected sales are merchandise only; shipping charged is shown as its own figure.
5. **Is "Collected money" in POS good enough to call an order collected**, or must it wait for the courier's remittance? **Default: POS status 16 is enough, labelled "per POS status".** Remittance is a later addition.
6. **Orders placed before history began: leave the creative empty, or assume the ad's creative has not changed?** **Default: leave it empty** (the brief's rule). They still count for the ad, ad set and campaign.
7. **Is this shop used by one brand only?** **Default: yes.** If not, RD maps pages or tags to brands and unmapped orders wait in the drawer.
8. **Include the new-launch tag helper (ad set id in the tags) in the first release?** It changes what future launches send to Meta, behind its own switch. **Default: build it, leave it off.**
9. **Keep reconciling every six hours while the daily cycle is paused?** **Default: yes**, by the job scheduling its own next run (3.1).
