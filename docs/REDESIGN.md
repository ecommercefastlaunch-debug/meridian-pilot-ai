# Ads Pilot redesign (Meridian AI)

The dashboard was reorganised around three places people work in every day — **Home**, **Campaigns** and
**Creatives** — with everything else under **Settings**. Spending authority, approvals, Meta writes and the
domain code are unchanged: the redesign moves and restyles screens; it does not change what may spend.

## Routes

Old URLs redirect (temporary, query string kept) via `MOVED_ROUTES` in `next.config.ts`.

| Old | New |
|---|---|
| `/b/:id/decisions` | `/b/:id/review` |
| `/b/:id/launch` | `/b/:id/campaigns/new` (3-step draft) |
| `/b/:id/experiments` | `/b/:id/campaigns/experiments` |
| `/b/:id/schedule` | `/b/:id/campaigns/scheduled` |
| `/b/:id/videos` | `/b/:id/creatives/uploads` |
| `/b/:id/drive` | `/b/:id/creatives/drive` |
| `/b/:id/creative` | `/b/:id/creatives/performance` |
| `/b/:id/setup` | `/b/:id/settings/brand` |
| `/b/:id/autopilot` | `/b/:id/settings/automation` |
| `/b/:id/rules` | `/b/:id/settings/rules` |
| `/b/:id/profit` | `/b/:id/settings/costs` |
| `/b/:id/research` | `/b/:id/settings/research` |
| `/b/:id/agents` | `/b/:id/settings/agents` |
| `/b/:id/history` | `/b/:id/settings/activity` |

New: `/b/:id/campaigns/:campaignId` (details), `/b/:id/campaigns/export` (CSV of aggregates), `/b/:id/creatives` (library).

## New campaign drafts

`migrations/0004_campaign_drafts.sql` adds `campaign_drafts` (one open draft per person and brand, RLS by brand).
A draft never reaches Meta. **Create paused** re-checks the whole draft on the server, claims it (a second submit is
refused), then runs the existing launch planner (`proposeLaunch` + `prepare_launch`), which builds everything paused
and reads it back. Turning it on is a separate **Activate** decision in Review.

Nothing is guessed: a missing Page, conversion event, market, landing page, budget (when no test allocation is set)
or an unconfirmed special ad category is a validation error that names what is missing and where to set it.

## Mixed currencies

Owner's decision (2026-12-11): each view uses the currency Meta reports. When one view mixes currencies,
Home adds a combined row in PHP at a fixed rate of **PHP 65 = USD 1** (`src/ui/fx.ts`), and campaigns
across currencies are ranked by their PHP equivalent. This is for reporting only: budgets, limits, approvals
and Meta writes stay in each ad account's own currency. A currency with no rate is never converted.

## Assumptions

- No Meridian brand guideline exists in the repo; the brief's defaults were used (navy canvas `#0B1320`, steel
  `#719EBB`, mint `#A8F5DF` for primary actions only, Inter, 10px corners, 44px touch targets).
- "Ask Pilot" is not shown: there is no in-context ask endpoint, and Claude is not connected on staging.

## Not verified

- Two currencies, an expired Drive connection and Claude being unavailable were checked on local demo data only.
- Nothing has been deployed. Staging needs migration 0004 before this branch is deployed.
