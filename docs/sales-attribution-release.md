# Sales attribution: release record

The release gate for sales attribution (Pancake POS), branch `feat/sales-attribution` on `main` at `cf107e5`.
Everything below ran offline, on the simulated Meta and the simulated shop, against a local test database. Nothing
called Meta, Pancake or Webcake, and nothing touched staging. What the feature does: [sales-attribution.md](sales-attribution.md).

## Results

| Check | Command | Result |
|---|---|---|
| Type check | `npm run typecheck` | passed, no errors |
| Unit and integration tests | `npm test` (local test database) | 81 files, 1,601 tests passed, none failed or skipped (1,127 s), at `d94e672` |
| Production build | `npm run build` | compiled; one warning, the existing one about the Drive folder reader tracing the project (not this feature) |
| Full browser suite (the final release gate) | `npm run test:e2e` | 42 of 42 passed (3.0 min), at `d94e672`, run alone after the review of the whole branch and its fixes; the screenshots it writes were restored afterwards |
| Browser test of the Connections panel only (Task 16 check, not the gate) | `npx playwright test e2e/pos-connections.spec.ts` (own database, port 3201) | 4 of 4 passed (laptop and phone layouts, the report run again, a viewer sees no panel) |
| CI split | `node scripts/ci-shard.mjs --check 5` | all 81 test files are in exactly one job; about 470 to 477 s per job |
| Live Autopilot files | `git diff --stat cf107e5 -- src/cycle/numbers.ts src/cycle/increases.ts src/cycle/evidence.ts src/cycle/moves.ts src/cycle/cutoff.ts src/cycle/refresh.ts src/jobs/queue.ts src/domain/guards.ts src/domain/rules.ts src/domain/crm.ts` | no output: none changed |
| The cutoff tests, alone, five times | `npx vitest run tests/34-cycle-cutoff.test.ts` | 121 of 121 passed each time (43 s a run) |

The acceptance tests of the owner's brief that guard the live Autopilot are in `tests/85-attribution-guards.test.ts`:

- **A6.2** the planner's and the 10 PM run's inputs are byte-identical with the feature on and off, in one database and
  across two fresh databases running the same day, "on" meaning the switch on and Pancake chosen as the source for sales and profit (same writes to Meta in the same order, same cutoff report, same
  counts of tracking health, CRM events, tests, plan actions, authorizations and alerts).
- The whole import graph from the live path (the cycle, the agents, the Autopilot, guards, rules, budget, executor,
  launch) reaches the new code only through nine named edges, and never a provider client, the ledger or a POS job;
  each bridge file (Home's data, the scheduler, the two syncs) is pinned to the live-path files that load it today.
- No POS or attribution code passes `runAfter`: nothing arms its own future run.
- A second import of every order leaves every match as it was.
- **A6.6** a brand switched off: every POS job stops before any call, the webhook keeps nothing (200 to an authentic delivery), `tick` queues nothing,
  Home and the chat show nothing new, stored orders, CRM events, sync state and insights are unchanged; on again, the
  same figures.
- The chat gets scoped totals only (no order number, order id, shop id, ad id, link or key).
- One purchase authority per stream: with `crm` no POS sale reaches the CRM figures; with `pos` no CRM sale reaches the
  POS figures; Meta's purchases are their own labelled column; the CRM overlap shows "Not measured yet", never 0.
- Retention prunes POS rows by the brand's own setting and keeps every history row a current match needs.
- Without migration 0019, retention and the chat behave as before.
- **A2.7** the owner-run checks are documented apart, and nothing in the tests can reach a live shop.
- The repository holds no real identifier in the POS fixtures, tests, demo or browser tests.

## Checks skipped, and why

Every step of [the owner-run checks](sales-attribution.md#owner-run-checks-need-rds-approval-never-run-by-tests):
each needs a real shop, Meta, staging or RD's approval, and none runs in tests. So these stay unverified: every row of
the design's section 7.7 (Pancake's ids, time filter, fields, time zone, currency units, status 16, the webhook payload,
`ad_id` on chat orders, return links, statuses 11, 12, 13 and 20); whether Meta returns and applies `url_tags` for
RD's creatives; whether today's hand-made ads carry a usable id; whether the ad id survives the landing page, redirects
and the handoff to Pancake; and whether Pancake's own Ads report agrees.

The full browser suite (`npm run test:e2e`) has not run yet: it is the final release gate, run once after the review of
the whole branch, and its result goes in the table above. In this step only the Connections panel changed on screen (the
CRM overlap line and how a sample's order number is printed), so only that panel's browser test ran, as a check.

## Changed files

`git diff --stat cf107e5` with this step's commit included (this file itself left out of the count):

```
 .env.example                                                  |    4 +
 docs/deployment.md                                            |   28 +
 docs/owner-checklist.md                                       |   25 +
 docs/sales-attribution.md                                     |  157 +++++
 docs/superpowers/plans/2026-12-14-sales-attribution.md        | 1162 ++++++++++++++++++++++++++++++++++++
 docs/superpowers/specs/2026-12-14-sales-attribution-brief.md  |  138 +++++
 docs/superpowers/specs/2026-12-14-sales-attribution-design.md |  837 ++++++++++++++++++++++++++
 e2e/pos-connections.spec.ts                                   |  114 ++++
 e2e/pos-screens.spec.ts                                       |  148 +++++
 migrations/0019_sales_attribution.sql                         |  433 ++++++++++++++
 migrations/rollback/0019_down.sql                             |   45 ++
 scripts/pos-inspect.ts                                        |   71 +++
 scripts/seed-pos-demo.ts                                      |   41 ++
 src/agents/strategist.ts                                      |    3 +-
 src/app/actions-attribution.ts                                |   25 +
 src/app/actions-pos.ts                                        |  192 ++++++
 src/app/api/pos/pancake/[hookId]/route.ts                     |   40 ++
 src/app/b/[brandId]/campaigns/[campaignId]/page.tsx           |   10 +-
 src/app/b/[brandId]/campaigns/page.tsx                        |   50 +-
 src/app/b/[brandId]/creatives/page.tsx                        |   16 +-
 src/app/b/[brandId]/creatives/performance/page.tsx            |   16 +-
 src/app/b/[brandId]/page.tsx                                  |   26 +-
 src/app/connections/page.tsx                                  |   37 +-
 src/app/connections/webhook-secret/route.ts                   |   43 ++
 src/attribution/crosswalk.ts                                  |   41 ++
 src/attribution/evidence.ts                                   |   51 ++
 src/attribution/history.ts                                    |  236 ++++++++
 src/attribution/labels.ts                                     |   12 +
 src/attribution/match.ts                                      |  500 ++++++++++++++++
 src/attribution/maturity.ts                                   |   39 ++
 src/attribution/readiness.ts                                  |  477 +++++++++++++++
 src/attribution/reconcile.ts                                  |  120 ++++
 src/attribution/report.ts                                     | 1252 +++++++++++++++++++++++++++++++++++++++
 src/attribution/routes.ts                                     |   61 ++
 src/attribution/settings.ts                                   |   59 ++
 src/attribution/tag-audit.ts                                  |  105 ++++
 src/autopilot/chat.ts                                         |   95 ++-
 src/demo/pos-example.ts                                       |  263 ++++++++
 src/domain/retention.ts                                       |   28 +-
 src/domain/schedule.ts                                        |    3 +-
 src/domain/sync.ts                                            |   10 +
 src/domain/url-tags.ts                                        |   92 +++
 src/jobs/handlers/index.ts                                    |    2 +
 src/jobs/scheduler.ts                                         |   12 +-
 src/launch/publish.ts                                         |    3 +-
 src/lib/env.ts                                                |    2 +
 src/lib/log.ts                                                |    5 +-
 src/library/sync.ts                                           |    4 +
 src/meta/demo-adapter.ts                                      |    2 +
 src/meta/graph-adapter.ts                                     |    3 +
 src/meta/types.ts                                             |    5 +
 src/pos/connect.ts                                            |  528 +++++++++++++++++
 src/pos/diagnostic.ts                                         |  544 +++++++++++++++++
 src/pos/hook-secret.ts                                        |   31 +
 src/pos/jobs.ts                                               |   27 +
 src/pos/jobs/attr_rematch.ts                                  |   25 +
 src/pos/jobs/attr_snapshot.ts                                 |   17 +
 src/pos/jobs/attr_tag_audit.ts                                |   17 +
 src/pos/jobs/pos_backfill.ts                                  |    9 +
 src/pos/jobs/pos_check.ts                                     |   21 +
 src/pos/jobs/pos_diagnose.ts                                  |   27 +
 src/pos/jobs/pos_drain.ts                                     |    9 +
 src/pos/jobs/pos_reconcile.ts                                 |   10 +
 src/pos/keys.ts                                               |   70 +++
 src/pos/ledger.ts                                             |  632 ++++++++++++++++++++
 src/pos/lossless.ts                                           |   39 ++
 src/pos/money.ts                                              |   39 ++
 src/pos/owner.ts                                              |  309 ++++++++++
 src/pos/pancake/adapter.ts                                    |   74 +++
 src/pos/pancake/client.ts                                     |  161 +++++
 src/pos/pancake/normalize.ts                                  |  308 ++++++++++
 src/pos/refs.ts                                               |   19 +
 src/pos/route.ts                                              |   24 +
 src/pos/schedule.ts                                           |   65 ++
 src/pos/sim.ts                                                |  188 ++++++
 src/pos/status-text.ts                                        |   16 +
 src/pos/status.ts                                             |   49 ++
 src/pos/sync.ts                                               |  570 ++++++++++++++++++
 src/pos/types.ts                                              |  125 ++++
 src/server/pos-inbound.ts                                     |  156 +++++
 src/ui/home-blocks.tsx                                        |    9 +-
 src/ui/home-data.ts                                           |   43 +-
 src/ui/pos-blocks.tsx                                         |  224 +++++++
 src/ui/pos-data.ts                                            |  373 ++++++++++++
 src/ui/pos-panel-data.ts                                      |  301 ++++++++++
 src/ui/pos-panels.tsx                                         |  394 ++++++++++++
 src/ui/pos-secret-frame.ts                                    |   39 ++
 src/ui/unmatched-drawer.tsx                                   |   98 +++
 src/worker/main.ts                                            |   12 +-
 src/worker/run.ts                                             |   81 ++-
 tests/34-cycle-cutoff.test.ts                                 |   40 +-
 tests/42-offline-guard.test.ts                                |    6 +-
 tests/64-worker-reaper.test.ts                                |  173 +++++-
 tests/70-attribution-schema.test.ts                           |  200 +++++++
 tests/71-pos-provider.test.ts                                 |  479 +++++++++++++++
 tests/72-pos-ledger.test.ts                                   |  675 +++++++++++++++++++++
 tests/73-attribution-history.test.ts                          |  383 ++++++++++++
 tests/74-pos-connect.test.ts                                  |  561 ++++++++++++++++++
 tests/75-pos-sync.test.ts                                     |  872 +++++++++++++++++++++++++++
 tests/76-pos-triggers.test.ts                                 |  173 ++++++
 tests/77-pos-webhook.test.ts                                  |  475 +++++++++++++++
 tests/78-attribution-match.test.ts                            |  649 ++++++++++++++++++++
 tests/79-pos-diagnostic.test.ts                               |  496 ++++++++++++++++
 tests/80-attribution-report.test.ts                           |  801 +++++++++++++++++++++++++
 tests/81-attribution-readiness.test.ts                        |  298 ++++++++++
 tests/82-url-tags.test.ts                                     |  398 +++++++++++++
 tests/83-pos-owner.test.ts                                    |  657 ++++++++++++++++++++
 tests/84-pos-screens.test.ts                                  |  474 +++++++++++++++
 tests/85-attribution-guards.test.ts                           |  749 +++++++++++++++++++++++
 tests/fixtures/pos/orders.json                                |   32 +
 tests/pos-fixtures.ts                                         |   37 ++
 tests/pos-helpers.ts                                          |  137 +++++
 tests/setup-env.ts                                            |    8 +-
 113 files changed, 21542 insertions(+), 57 deletions(-)
```

## Sample output of the offline inspector

`npx tsx scripts/pos-inspect.ts tests/fixtures/pos/orders.json` reads the 30 synthetic orders of the fixture (no
database, no key, no network) and prints the diagnostic report. Abridged:

```
{
  "sampleSize": 30,
  "contract": { "idIsKey": false, "listDetailAgree": false, "timeForm": "utc_no_zone", "listFields": 12, "detailFields": 0, "neededFields": 12 },
  "routes": [
    { "route": "form", "orders": 25, "fields": { "ad_id": 20, "p_utm_content": 22, "fbclid": 15, "link": 25, ... }, "matched": 0, "verdict": "needs_check" },
    { "route": "manual", "orders": 3, ..., "verdict": "cannot_carry" },
    { "route": "marketplace", "orders": 1, ..., "verdict": "cannot_carry" },
    ...
  ],
  "classes": {
    "missing_id": { "count": 6, ... }, "unresolved_macro": { "count": 2, ... }, "invalid_format": { "count": 1, ... },
    "unknown_ad": { "count": 17, ... }, "conflict": { "count": 2, ... }, "wrong_shop": { "count": 1, ... }, "non_meta": { "count": 1, ... }
  },
  "money": {
    "currencies": { "PHP": 28, "XXX": 1 }, "unknownCurrency": 1, "badAmount": 0,
    "samples": [
      { "displayRef": "10409", "amount": "PHP 1,299.00", "placedManila": "Dec 6, 4:03 AM" },
      { "displayRef": "10424", "amount": "PHP 1,199.00", "placedManila": "Dec 6, 1:48 AM" },
      { "displayRef": "10419", "amount": "PHP 1,299.00", "placedManila": "Dec 5, 3:13 PM" }
    ]
  },
  "stages": { "delivered": 6, "shipped": 3, "confirmed": 3, "placed": 3, "canceled": 3, "collected": 8, "returned": 3 },
  ...
}
```

With no ads in a mirror the inspector matches nothing ("unknown_ad"); the id checks report false because a file has no
detail reads to compare with. A real shop's report comes from the connect step, on the Connections panel.

## Rollback

- Switch the brand off on Connections › Pancake POS: jobs stop before any call, the webhook keeps nothing (200 to an authentic delivery), screens and the
  chat show what they showed before; stored orders stay.
- Code: roll back the web app and the Mac worker together (previous deployment, previous commit).
- Schema: `migrations/rollback/0019_down.sql`, before `0017_down.sql`. It refuses, and changes nothing, while any
  imported order exists.

## Remaining shop steps (RD)

1. Apply migration 0019 on staging (with RD's go-ahead), only to a database that never ran an earlier 0019.
2. Turn Vercel Deployment Protection off for `/api/pos/pancake/<hook id>`.
3. Create the read-only POS key (no "View customers", only this brand's warehouses, no IP list) and save it with the
   shop id on Connections; tick the ad accounts.
4. Paste the webhook URL and the `X-Ads-Pilot-Secret` header into POS, orders only.
5. Read the 30-order report; confirm three amounts and each route; check three orders of known origin.
5a. Before the first real shop counts money, settle the contract settings only the demo writes today, from the
    report's "Before counting this shop's money" lines (no owner control exists yet; a developer sets them in the
    connection's contract): prepaid fields (if wrong: prepaid orders are never counted as collected), the refund field
    (if wrong: refunds unseen, net collected overstated), exchange and replacement rules (if wrong: an exchange counts
    as a second sale), split shipments (if wrong: one sale counted per parcel) and the `order_returned_ids` direction
    (if wrong: returns take value from the wrong order; the report flags a return placed before its original).
6. Enter costs for contribution; choose the authority if a CRM import also runs.
7. Later, with RD's approval: one launch with the new tags followed through the real checkout.
