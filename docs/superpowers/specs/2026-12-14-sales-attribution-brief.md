# Ads Pilot | Match Meta spend to collected sales

Implementation plan and one Claude Code prompt • 14 December 2026 • Philippines

## What to build first

Use one POS order per sale. Meta supplies ad spend and the relationship between ad, audience and creative. Webcake carries the ad identifier through the landing page. Pancake POS supplies the order, its changing status and payment evidence. Begin with one brand, one shop, one ad account and one Webcake funnel. Keep the feature read-only.

First test the existing Webcake to Pancake integration. Inspect the POS records for two known ads and an organic visit. If the ad ID already arrives reliably, skip a separate Webcake API integration. Each additional data feed needs a specific gap to solve.

Pancake also offers an [Ads report](https://docs.pancake.biz/pancake/st-f6/st-p8/st-s3?lang=en). Compare its closed orders with the test results, using identical dates and filters. A closed order and a collected COD sale measure different stages.

### How the decision changes

Illustrative mature cohort. Both ads reuse one video. Each retained order contributes ₱1,200 in net collected sales. The example assumes a ₱400 maximum cost per retained purchase.

| Metric | Ad A, broad | Ad B, interest | Video total |
|---|---:|---:|---:|
| Meta spend | ₱3,000 | ₱3,000 | ₱6,000 |
| POS orders placed | 15 | 10 | 25 |
| Cost per placed order | ₱200 | ₱300 | ₱240 |
| Collected orders kept | 6 | 9 | 15 |
| Cost per kept purchase | ₱500 | ₱333.33 | ₱400 |
| Net collected sales | ₱7,200 | ₱10,800 | ₱18,000 |
| Collected ROAS | 2.40× | 3.60× | 3.00× |

Ad A looks cheaper at checkout. Ad B meets the collected CPP target. Test the next increase on B only after checking margin, data quality and volume. If another ₱1,200 produces only two additional retained purchases relative to a credible baseline, marginal CPP is ₱600. Hold further increases even if the historical average looks good.

### Sources and verification

- [Webcake UTM links](https://docs.pancake.biz/webcake/st-f7/st-p1/st-s1?lang=en), [POS connection](https://docs.pancake.biz/webcake/st-f6/st-p1?lang=en), [product form](https://docs.pancake.biz/webcake/st-f6/st-p1/st-s1?lang=en) and [order tagging](https://docs.pancake.biz/webcake/st-f6/st-p1/st-s4?lang=en) are documented. An order tag helps identify the funnel. It does not distinguish ads sharing the funnel. The accessible guides do not establish which fields survive every custom checkout or redirect.
- [Pancake Orders API](https://pos.pancake.ph/developers/api/en/order) shows ad_id, post_id, page_id, conversation_id, p_utm_source, p_utm_medium, p_utm_campaign, p_utm_term, p_utm_content and link in its example. The example even uses different numbers for ad_id and p_utm_content. Treat these as candidates. Verify the meaning per channel. Never assume a webhook contains all fields from the order endpoint.
- [Order workflow](https://docs.pancake.biz/pos/st-f13/st-p3?lang=en) distinguishes 3, delivered, from 16, collected. [API amounts](https://pos.pancake.ph/developers/api/en) distinguish PHP from PHP100. Ignoring this distinction introduces a 100-fold revenue error.
- [Meta ad creative](https://developers.facebook.com/docs/marketing-api/reference/adcreative/) documents url_tags for supported formats. [Dynamic parameter examples](https://www.jonloomer.com/url-parameters-facebook-ads/) describe the ID macros. [Meta Insights](https://developers.facebook.com/docs/marketing-api/insights/) supplies spend. Verify the resolved values on the actual destination for each format.
- Reviewed [Meridian Pilot, commit 44eb500](https://github.com/ecommercefastlaunch-debug/meridian-pilot-ai/tree/44eb50056df493eacd9ef97e52feda915de00325). Existing launch code already tags some ads. The post reuse branch needs its own check. The generic CRM import ignores subsequent duplicates with the same event key. It needs a separate current order state for COD updates. No live accounts, order records, credentials or checkout settings were inspected.

## Claude Code build prompt

Give Claude Code this entire file in the existing Meridian Pilot repository, or paste the prompt below through the end.

You are the senior TypeScript, Postgres and ecommerce measurement engineer for Ads Pilot. Implement read-only sales attribution in small, tested increments. The owner wants to see which ad, targeting and creative produced collected sales and profitable incremental volume. Preserve current behavior behind a per-brand flag, default off. Use simulated adapters and synthetic or sanitized fixtures. Do not change live ads, spend, shop configuration, customer data or tracking integrations. Do not send purchase events back to Meta. Keep the existing Mac worker, Postgres queue and Manila daily cycle. Add no cloud worker or new top-level page.

### 1. Inventory and prove the data contract

Inspect the current branch before editing. Check AGENTS.md, migrations, docs/daily-cycle.md and these paths against the checkout. Report differences from 44eb500. Trace the browser, ingestion, job, storage and reporting paths. Preserve unrelated work.

| Existing area | Work |
|---|---|
| src/agents/strategist.ts, src/domain/schedule.ts, src/domain/launch.ts, src/launch/publish.ts, src/meta/graph-adapter.ts | Find all tag builders, new creative and postCreative branches, plus existing creative reuse. |
| src/domain/sync.ts, src/library/sync.ts | Reuse insights_daily, meta_objects, library_ads and library_creatives. Verify historical mapping coverage. |
| src/domain/crm.ts, src/server/inbound.ts, src/domain/measurement.ts, src/domain/creative.ts | Keep signed CRM compatibility. Audit existing conversions and revenue queries for double counting. |
| src/lib/money.ts, src/domain/retention.ts, src/jobs/queue.ts, src/jobs/handlers/index.ts | Reuse minor units, scoped access, retention, retries and durable jobs. |
| src/ui/home-data.ts, src/ui/campaign-data.ts, src/ui/autopilot.tsx, src/cycle/numbers.ts, src/cycle/increases.ts | Add separate reporting metrics. Keep live decisions unchanged. |

Write a small, local fixture inspector. Output counts by route, missing fields, distinct ID matches and conflicts, currency units, payment evidence and status distribution. Redact personal data and URLs. For the owner-run pilot, inspect up to 30 recent known Meta-origin orders across ads plus organic controls before importing history. Distinguish Webcake, chat and manual sales. Compare order list, detail, webhook and POS UI for the same order. Record which route supplies each field and which amount reconciles to receipts and returns. Keep unverified routes disabled. Continue offline development if real fixtures are unavailable.

Acceptance test. A diagnostic report distinguishes missing IDs, unresolved macros, unknown ads, conflicts, wrong shops and unknown currency. It makes zero outbound calls in tests.

### 2. Carry identifiers from the ad into the order

Use one deterministic helper for eligible new website ads. Preserve existing source conventions unless a verified change is needed. Proposed URL parameters, without a leading question mark, are

    utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}&utm_term={{adset.id}}

The ad ID is the primary key. Resolve campaign, ad set and creative from synced Meta data. The proposed source is the legacy Meta family label. Never infer Facebook versus Instagram placement from it. If distinct placement reporting is required, verify {{site_source_name}} on the route before switching. Keep macros intact, detect collisions with destination parameters and preserve unrelated values. Never overwrite custom tracking silently.

Check Webcake entry, every redirect, checkout and resulting POS order. Verify utm_content reaches p_utm_content unchanged, or verify another explicit ad-ID field. Keep the mapping configurable per tested route. Use a non-personal, stable funnel tag for diagnosis. For Webcake to Messenger, test the [chat plugin](https://docs.pancake.biz/pancake/st-f1/st-p6/st-s9/st-ss2?lang=en) separately. A conversation source alone does not prove which order followed it. Direct message ads need reliable order-level ad evidence.

For existing posts, read current tags when supported. Flag a missing, hardcoded, stale or unverifiable tag. Preserve post identity and engagement. Do not silently modify an existing creative or republish a post. Validate supported forms of tagging on a future approved launch. Mark unsupported routes as limited coverage.

If the native integration loses IDs, first fix query propagation. Only then consider [Webcake Connect API](https://docs.pancake.biz/webcake/st-f6/st-p5/st-s1?lang=en). Verify an order-specific shared identifier in both records before building the connector. A fallback is an opaque random checkout reference if both sides support it. Store it with the ad ID at submission and match once to the POS order. Keep Webcake forms as leads, even if the order sync fails. Surface missing POS orders as exceptions. No shared identifier means no exact join.

Acceptance test. Ads A and B use the same video and identical landing page. Two independent submissions match the intended ads. A clean organic visit receives no paid credit. Verify multi-page redirects, stale IDs on repeat visits, Messenger handoff and a reused post. Separate offline tests from later operator-approved checkout validation. No new live spend for testing.

### 3. Receive changes once and repair gaps

Use a [read-only shop key](https://pos.pancake.ph/developers/api/en/authentication) restricted to the necessary shops, warehouses and fields. Keep it in the existing server-side secret store. The API uses api_key in the query. Strip it from logs, telemetry, errors and traces. Use a fixed authorized host. Never expose secrets, customer identifiers or raw payloads to AI, browsers, Notion or chat.

- Configure a distinct authenticated POS receiver following [Receiving webhooks](https://pos.pancake.ph/developers/api/en/webhooks). In POS, open Settings → Apps → Webhook/API → Webhook URL. Select orders only, HTTPS and a strong secret header per integration. Verify the header safely against the server record, check tenant and shop binding and validate size and shape. Do not weaken or reuse the CRM endpoint's x-mab-signature scheme.
- Persist minimal verified event data or a durable refresh job before returning 2xx. Deduplicate repeated deliveries, handle out-of-order updates and coalesce work by shop and order without losing a newer revision. The HTTP handler only accepts and queues work. If the Mac sleeps, show pending work and last applied sync time. On wake, resume from Postgres and repair missed changes.
- Use GET /shops/{SHOP_ID}/orders and GET /shops/{SHOP_ID}/orders/{ORDER_ID} under the documented API base. Fetch detail only when needed. Compare list versus detail field coverage. Never erase known evidence solely because a newer partial payload omitted a field. Reconcile ambiguous revisions from an authoritative read.
- Set a fixed backfill cutoff. Import a small sample first, then the latest 30 days, then older missing ranges within authorized retention and Meta coverage. Use inserted_at for history. Include canceled and returned orders. Keep an interval ledger, persist pagination and avoid reloading complete history. Capture concurrent changes from the cutoff.
- At 00:00, 06:00, 12:00 and 18:00 Manila time use updateStatus=updated_at, startDateTime and endDateTime as Unix timestamps. Use bounded windows with a short overlap and page_number through total_pages. Advance a per-shop watermark only after all pages commit. Check for page drift. Revisit unresolved orders and handle late refunds. Honor [limits and Retry-After](https://pos.pancake.ph/developers/api/en/errors). Retry transient failures with backoff and jitter. Surface permissions failures. No provider fetches from dashboard reads.

Acceptance test. Deliver duplicate webhooks, an older event after a refund, a missed notification, a crash mid-page, an old order updated today and a temporary API rate limit. Recovery produces the same state as one clean sync. A second dashboard visit makes zero provider calls.

### 4. Build the order ledger and match once

Add forward migrations using existing tenant isolation and indexes. Use one current order row per tenant, brand, provider, shop and immutable POS order ID. Verify id versus display code and system_id in the shop. Store timestamps, original source, money, status, attributed IDs, method, reason, evidence version and last source update. Store status history and signed financial adjustments separately, keyed by stable event IDs. Handle repeated partial refunds, split shipments, replacements and returns referencing another order. Never create a second purchase for a refund, status update, Webcake form or Meta conversion. When POS and existing CRM both report a purchase, use one configured authority per sales stream and explicit crosswalks. Never sum overlapping sources.

Match by a versioned rule per route. Preserve IDs as lossless strings. Reject unresolved macros, embedded numeric substrings and invalid formats. Check the authorized brand, shop, ad account and Meta hierarchy. Never transfer data between tenants. When a shop serves multiple brands, require an explicit mapping or place ambiguous orders in an authorized shop-level review queue.

1. Validate the native ad_id and any ad ID from verified p_utm_content or a verified shared checkout reference. For history, parse an allowlist from the original tagged link only if provenance is established, then discard the raw URL.
2. Agreement or a single valid source with verified route semantics earns one ad credit. Disagreement or mismatched hierarchy goes to Conflict. Retry unknown IDs after Meta sync and log audited corrections. A recorded ad link is attribution evidence, not proof the ad caused the purchase.
3. Only campaign or ad set present means keep that level only. Post-only evidence stays at post level if verified. Keep known non-Meta sources separate from Unattributed. Never distribute missing credit by spend, product, phone, timestamp or fbclid alone.
4. Resolve creative, post, asset and audience at the time of the order using historical snapshots. Preserve changes going forward. Leave uncertain historical asset identity blank. An ad with multiple candidate assets earns ad-level credit only unless exact asset evidence exists. Never multiply revenue across candidate assets.

Acceptance test. Two shops with order number 42 stay separate. A 17-digit ID round-trips exactly. Two ads sharing one video produce two ad rows and one combined creative total. Changing an ad's creative tomorrow does not move yesterday's sales. One POS order plus one Webcake submission plus one Meta purchase still yields one order.

### 5. Reconcile cash, spend and profit

Track placed, confirmed, shipped, delivered, collected, canceled, returning, partial return, returned and refunded independently where financial evidence requires it. Use the documented [order statuses](https://docs.pancake.biz/pos/st-f13/st-p3?lang=en). For COD, status 3 is delivered and 16 indicates collection. Verify actual amount against receipts. For prepaid orders verify capture and fulfillment separately. Never treat COD due, a submitted form, a deposit or buyer_paid_amount alone as proof of final collection. If remittance or refund amounts are unavailable, show Pending reconciliation and keep realized KPIs incomplete. Do not infer zero.

Normalize each order_currency using Pancake conventions, then convert to Ads Pilot integer minor units exactly once. PHP 1299 and PHP100 129900 both mean ₱1,299 or 129900 centavos. Verify cost prices separately in shop currency. Never mix currencies without an approved dated conversion. Parse POS times using the documented UTC convention. Show Manila operations time. Compare order cohorts with Meta dates in the ad account timezone. If a store and account use different reporting days, show the boundary explicitly.

- Keep transaction-date cash reporting separate from acquisition reporting. Use order-created date cohorts for matched ad performance by default. This is an order-date proxy. Only report click cohorts when the click time is recorded. Apply subsequent collections and returns to the original acquisition cohort and to the actual settlement day in the cash view.
- Aggregate Meta spend and order outcomes separately first. Use insights_daily at level ad with one reporting configuration per ad account, date, ad ID and currency. Join the aggregates, retain ads with zero orders and orders with missing spend. Never multiply spend by orders, items, creatives or multiple attribution settings. Reconcile ad totals to account totals without adding account rows.
- Kept purchases count distinct collected, fulfilled orders with positive retained merchandise value after reversals. A partial refund reduces value once. A full refund removes the retained purchase. Keep gross order and refund history.
- Net collected sales equal collected merchandise proceeds after actual refunds and adjustments. Define discounts, shipping charged, taxes, fees and courier deductions explicitly per shop. Do not subtract an amount twice. Reconcile any difference from POS cash receipts with a visible breakdown.
- Collected CPP equals spend divided by kept purchases. Collected ROAS equals net collected sales divided by spend. Use ratios of totals. Zero denominators or incomplete spend show unavailable. Show contribution after ads only when verified COGS, shipping, failed-delivery and return costs, payment fees and other variable costs are present. Label missing cost inputs.
- Display known paid order match coverage and revenue coverage separately, with denominators. Also show unknown-source count and value across the entire shop so missing tags stay visible. Reconcile all mutually exclusive buckets to POS order counts and amounts for identical scopes, filters, currency and dates.

Acceptance test. Reproduce this example with two ads sharing one video. Each spends ₱3,000. A has 15 orders and 6 kept. B has 10 orders and 9 kept. Each kept order earns ₱1,200 net. Expect collected CPP of ₱500 and ₱333.33, combined ₱400 and combined collected ROAS of 3.00×. Verify a COD order delivered on day 2 and collected on day 5, a prepaid refund, two partial refunds, a canceled order, shipping deductions and both PHP encodings. A late refund revises the original cohort without duplicating today's cash movement.

### 6. Show results and protect Autopilot

Home shows spend, net collected sales, kept purchases, collected CPP, collected ROAS, contribution when known, pending COD and unmatched sales. Campaigns shows Meta-reported purchases separately beside POS outcomes, with ad-level drill-down. Creatives rolls up verified matches across ads and lets the owner compare audiences. Use one action, Review unmatched, opening a filtered drawer with order reference, reason and source status. Show both feed timestamps and cohort maturity. Chat gets scoped aggregates only.

Keep the current decision engine unchanged during the pilot. Shadow-test the effect of POS outcomes. Estimate time to collection and returns by shop using prior completed cohorts. Compare equally mature groups. A credible marginal CPP uses extra spend divided by extra retained purchases against a comparable baseline, with assumptions, volume and uncertainty displayed. Nonpositive incremental purchases, weak evidence, stale data or unresolved reconciliation block a POS-based recommendation to scale. Never use yesterday's undelivered COD as failure evidence.

Require separate owner approval before enabling POS-driven decisions. Keep existing authorization, limits, review window, pause protections and managed-only writes. Never edit an unmanaged ad or raise a cap. No AI access to provider credentials or direct provider calls.

Release only when test orders map correctly, repeated ingestion changes no totals, shop totals reconcile exactly or every difference is explained, and the owner sees remaining coverage gaps. Run the repository's offline test suite, type checks and build. Report actual results, skipped checks, changed files, sample output, rollback and the remaining shop verification steps. Rollback disables ingestion and new reads per brand without disturbing existing CRM, Meta sync or historical orders.

## Owner's additional requirements (RD, 2026-12-14, with "Yes, run with it")

Start the offline implementation immediately using the complete brief above. Additional requirements:

1. Support historical and current campaigns, including ads manually created in Meta Ads Manager. Keep unmanaged campaigns read-only.
2. Build the Pancake POS integration first. Only build a separate Webcake integration if essential attribution data is missing.
3. After connecting Pancake, automatically generate a diagnostic report from 30 recent orders showing attribution coverage, matched ad IDs, conflicting IDs and missing tracking information.
4. Import historical orders once and store them in PostgreSQL. Use webhooks for subsequent changes, with incremental reconciliation every six hours and recovery when the Mac worker reconnects.
5. Display placed, confirmed, shipped, delivered, collected, canceled and returned orders separately. Prevent duplicate revenue across Meta, Webcake and Pancake.
6. Prepare the reporting layer for future Autopilot decisions. Early testing should use leading indicators. Scaling should use mature collected sales, actual CPP, contribution profit and marginal CPP. Keep live Autopilot behavior unchanged until separately approved.
7. Verify the tracking behavior of existing-post ads and preserve their social proof.
8. Use a separate Git branch and worktree so this implementation does not interfere with the ongoing CI optimization.

Follow the complete acceptance tests in the original brief. Do not change live ads or spend during development. Proceed without waiting for Pancake credentials.
