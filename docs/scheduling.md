# Scheduled paid tests

## How a test gets onto Meta

1. **Launch template** (per offer): ad account, Page, Instagram, destination, conversion event, optional parent campaign, countries, test daily budget, weekly slot times in the account's time zone, test length, review lead time, how many tests may overlap, what to do with a missed slot, and an optional end date. Every value comes from mapped, verified assets; nothing is guessed. Changing a template makes a new version.
2. **Batch**: videos from the Drive inbox, the dashboard, or the chat connector. Claude reviews footage, writes copy, screens it and places each video in an open slot. Videos without a free slot wait and are placed automatically when one frees up.
3. **Approval**: in **Approval required** mode an owner or approver approves the batch on one page, with a preview, start and end in account time and in your own time, the daily budget and the maximum the test can spend. In **Autopilot**, a **standing authorization** for that exact template version (with its own daily and weekly limits and an expiry) can approve it instead. A folder name, an upload, a calendar drag or a chat message never grants spend.
4. **Execution** (worker, just before sending): re-checks the approval, item version, template version, Drive source, policy, stop switches, permissions, time and budget envelopes, then reserves budget atomically. It creates a **separate test ad set** (in its own campaign, or inside a parent campaign you chose, which it never edits) with Meta's own start and end time, reads everything back, then switches it on so Meta holds delivery until the start time.
5. **Monitoring**: every 15 minutes. "Delivering" is only shown once Insights report impressions in the window, with the time they were fetched.

## States

| State | Shown as | Meaning |
|---|---|---|
| draft | Draft (Claude preparing) | Claude is reviewing and placing it |
| awaiting_capacity | Waiting for a free slot | Every approved slot is taken or past the template's end |
| review_pending | Awaiting your approval | Ready, with preview and cost |
| queued | Approved, sending to Meta | Waiting for the worker |
| paused_draft_verified | Paused draft verified (activation off) | Staging: built on Meta and read back, never switched on |
| meta_scheduled | Meta schedule confirmed | Meta accepted the start and end time |
| eligible | Eligible to deliver | Start passed, Meta reports it active; Insights not in yet |
| delivering | Delivering (seen in Insights) | Impressions observed in the window |
| completed | Completed | Window ended with observed delivery |
| missed | Missed window | Not sent before its start; never activated late |
| held | Held for you | A person paused it (or its campaign), its Drive file changed, a check failed, or a cancel is in progress |
| cancelled | Cancelled | Paused on Meta and read back (if it existed there) |
| failed | Failed | Meta refused it; the draft is kept for correction, never duplicated or disguised |
| excluded | Excluded | Left out at approval |

## Rules that always hold

- **Any change after approval needs approval again.** Moving a slot or changing copy bumps the item version; jobs queued for the old version do nothing.
- **Missed slot: hold.** The default never activates late. `deliver_within_window` (set explicitly on the template) may deliver the rest of the window if at least 6 hours remain; it never extends the end date or spends the unspent remainder.
- **People win.** If someone pauses the test ad set, or its campaign, in Ads Manager, the item is held and never switched back on automatically.
- **Cancel is confirmed by reading back** each object from Meta; a partial failure raises a critical alert.
- **A delivering creative is never replaced.** Cancel it and schedule a new test.
- **Rate limits are "try later", not failures.** Budget is released and the item stays queued.
- **Budgets:** each test counts against the brand envelope, the account envelope and the experiment allocation for every day its window touches, together with other scheduled tests that overlap it.

## Time zones and daylight saving

Slots are defined in the ad account's time zone. The dashboard shows account time and your browser's local time side by side. A slot time that does not exist on a daylight-saving day is skipped and marked; a time that happens twice is marked and must be chosen explicitly. The maximum commitment counts every account-local day the window touches.

## Maximum commitment

Meta may spend up to 75% more than the daily budget on a given day while keeping the weekly average at the daily budget. The dashboard shows the maximum as `1.75 × daily budget × account days touched`, and the batch total. Example: PHP 500/day for 72 hours starting 19:00 touches 4 account days, so at most PHP 3,500.

## Meta capability matrix (scheduling)

| Capability | Used how | Notes |
|---|---|---|
| Ad set `start_time` / `end_time` | Native schedule on each test ad set | Set at creation; changed with an update before the start, then read back |
| Ad set daily budget with an end time | Each test has its own ad set budget | A parent campaign with its own (Advantage+) campaign budget is refused for tests |
| Status ACTIVE with a future start | Meta holds delivery until the start | The dashboard says "Meta schedule confirmed", not "live" |
| Ad review | Meta reviews new ads before delivery, usually within 24 hours | The template's review lead time (default 24 h) keeps slots far enough ahead; rejection moves the item to failed with Meta's reason |
| Effective status (`ADSET_PAUSED`, `CAMPAIGN_PAUSED`) | Detects a person's pause on a parent | The item is held |
| Insights | The only source for "delivering" | Lags by hours; shown with the fetch time |
| Rate limits (Business Use Case headers) | Per ad account lane; writes keep 25% headroom for reads | A throttle defers the job |

See [meta-capabilities.md](meta-capabilities.md) for permissions, API version and sources.

## Rules (automation)

Rules combine conditions with AND/OR over a window (spend, impressions, link clicks, CTR, CPM, results, cost per result, ROAS, 3-second view rate) and either pause or change the ad set budget by a percentage. Before saving, run a **dry run over history** to see which days and ad sets would have matched. When several rules hit one ad set, the stronger action wins (stop beats decrease beats increase), including while a stronger rule is in its cooldown. Every skip is logged with its reason (metric unavailable, monitor-only, a person's change, campaign budget, tracking down, automation stopped, cooldown, already applied today). A rule creates a proposal; whether it executes alone depends on the brand's mode and policy.
