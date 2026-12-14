# Faster Meta reporting and data handling

What changed in how Ads Pilot reads Insights from Meta, how to install it, how to undo it, and what is still the owner's to check. Built from the brief "Ads Pilot | Faster Meta reporting and data handling" (14 December 2026). Everything here was tested on simulated Meta and an isolated Postgres database. Nothing was run against a live account.

## What is different

**One record of what is already downloaded.** The dashboard import and the Creative Library import both store daily results in the same table, but each used to track its own progress, so the same ad-level days could be downloaded twice. Both now go through one coverage record (`insights_coverage`, `src/domain/coverage.ts`, `src/domain/insights-fetch.ts`):

- A day is claimed before it is asked of Meta, and marked complete in the same database transaction that stores its rows. After a crash a day is either stored and complete, or still missing.
- Two imports that want the same day cannot both fetch it. One fetches; the other uses the result.
- A day with no activity is recorded as complete with 0 rows. A day that was never read has no complete record. The two are never confused.
- A result that was asked of Meta earlier never replaces one that was asked later.

**The refresh reads recent days only.** Opening a page, reloading it or changing the date range reads Postgres and nothing else. A refresh re-reads today plus the 7 days before it for all four levels (results are reported on the day of the impression, so a later purchase changes an earlier day). Older days are filled by a separate low-priority job (`insights_history`, 30 days per level per job) that asks only for days the coverage record lacks, never older than the brand's retention.

**Freshness per scope.** The `insights` freshness stamp moves as soon as the recent daily results of all four levels are complete. Exact-window reach has its own stamp (`insights_window`) and can fail without holding the daily results back. Older history has its own (`insights_history`). A single-object read, a history batch or a reach query never marks an account's data as fresh. The cutoff's own bounded read skips reach and history.

**Fewer calls for the same data.**

- Reach: the three windows (last 7 days, last 30 days, the 7 days before the last 7) are asked in one `time_ranges` query per level, 3 calls where there were 9. A window is asked on its own only when Meta refuses the combined query, or returns no row for a window in which the stored daily results show delivery.
- Daily results: a small result is read with one plain GET (the account level always; other levels once the size of the last read is known). Large or unknown results still go through an asynchronous report.
- An asynchronous report's id is stored. An interrupted read polls the same report again in the next 15 minutes instead of submitting a second one.
- A range Meta calls too large is halved until it fits, down to single days.
- A refresh that failed part-way is retried from the start for the recent days (they are what decisions rest on); history and library batches resume from the last complete day.
- Rows are written in batches (one statement per 400 rows) instead of one statement per row.

**Pacing state is kept on every path.** A throttled call now suspends its lane for Meta's own recovery estimate wherever the call was made. Before, only a failed worker job did this; the refresh Duet calls directly and the cutoff's own read did not. Polls and pages of an asynchronous report are counted under the ad account's own lane (their URLs hold only a report id). Calls running at the same time no longer share request state.

**Webhooks.** A verified `in_process_ad_objects` or `with_issues_ad_objects` event that names a campaign, ad set or ad queues a read of that one object (`sync_object`). An event that names nothing usable queues one structure read of the account. Bursts about the same object collapse into one waiting job; an event that arrives while its job is running queues exactly one more. What is stored comes from the readback, never from the event, and a readback older than what is stored is dropped. No event writes to Meta, approves anything or marks an account as fresh.

**The Creatives page during an import.** It no longer re-reads the whole page every 5 seconds. It asks for a short fingerprint of the brand's background work (`/api/b/<brand>/sync-version`, Postgres only) and re-reads only when that changes. Filters, the date range and the scroll position stay.

**Retention and deletion.** Reach windows and the coverage record now expire with the daily results they belong to. Disconnecting Meta, or a signed data deletion request, now also removes for the affected ad accounts and Pages: reach windows, the coverage record, Meta's activity log, the Creative Library's copies of Meta's ads, creatives, media and Page posts (with their cached previews and downloaded files in storage) and the organic inventory. Queued jobs for those accounts are cancelled, and a result that arrives late is discarded where it would be stored. Kept on purpose: an account another active connection still provides, files the owner supplied, files already archived to the owner's Drive, the audit log and the journal of Ads Pilot's own writes.

## Measurements (simulated)

`scripts/measure-meta-sync.ts` runs the real Graph adapter against a fake Graph server where every report is ready at its first poll and returns one empty page. The same script was run on the commit before this change. One ad account. Real accounts need more polls and pages; production latency needs live measurement.

| Scenario | HTTP requests before | after | Built-in polling delay before | after |
|---|---:|---:|---:|---:|
| Regular refresh after history is complete | 21 | 7 | 16 s | 0 s |
| Regular refresh, the first one after installing (report sizes not yet observed) | 21 | 13 | 16 s | 12 s |
| Regular refresh while one older batch is still missing | 33 | 7 | 32 s | 0 s |
| That older batch, now read by the background history job | (in the refresh) | 4 | (in the refresh) | 0 s |
| One Creative Library history batch, nothing stored yet | 3 | 3 | 4 s | 4 s |
| First import: dashboard, then the library's first window | 24 | 13 | 20 s | 12 s |

In the last scenario the library asked for 22 ad-level days the dashboard had just stored; it now asks for none. At four refreshes a day the steady case is 28 Insights requests a day where it was 84.

A full import of the same simulated account with the old and the new code stored identical rows at every level (same spend, purchases, purchase value, CPP, ROAS, CTR, CPC, row for row) and identical reach windows.

Not measured, because it needs live traffic: time to first saved result, time until an account is ready for decisions, p50 and p95 dashboard latency, throttles and failed jobs in production.

## Installing

1. Apply `migrations/0018_insights_coverage.sql` (`npm run db:migrate` with the target database). It adds three tables, allows the `insights_history` freshness kind, and records as complete the days an install already holds. It reads nothing from Meta and deletes nothing.
2. Deploy the app and reinstall the worker on the same commit.

A stored day is carried over as complete only when it has rows at that level and was last downloaded at least 7 days after the day itself. Other days are read once more by the history job. Expect one round of low-priority history reads after installing.

## Undoing

Run `migrations/rollback/0018_down.sql`, then deploy the previous commit. No reporting data is lost: `insights_daily` and `insights_window` are untouched, and the older code goes back to its own history cursors, which this change keeps up to date.

## Still the owner's to check

These need a live account, Meta's dashboards or a decision, and were not done here.

- **Live behaviour of the new requests.** `time_ranges` for reach, the plain GET for daily results and the wording Meta uses for "too much data" are written from Meta's documentation and not verified against live traffic. Time one real refresh on staging first.
- **Webhook payload shape.** The handler expects `{ id, level }` in the event value. If Meta sends something else, the event falls back to one structure read of the account, which is safe but not targeted.
- **Permissions and App Review.** Which permissions the live app holds, its access level, business verification and reviewed use cases.
- **Records that are not removed on disconnect or deletion.** Ads Pilot's own operating records name ad accounts and hold figures derived from Meta: plans and plan actions, decisions, increase records, tests and candidates, launches, budget reservations, alerts, created audiences, chat actions, the journal of its own writes. They are kept today. Whether a deletion request must cover them is a policy decision.
- **Creative Library retention.** Library rows, cached previews and downloaded files have no expiry of their own; only disconnect or deletion removes them.
- **Processors named on the privacy page.** It names Meta, Anthropic (for drafting ad copy), OpenAI, Vercel, Neon and Amazon S3. It does not mention that ad results are sent to Claude for the daily cycle and the chat, the Duet connector, or Notion when the Brain sync is on, and staging stores files in a Neon bucket, not S3. Copies already written to Notion are not removed by a disconnect.
- **Meta's Platform Terms and Developer Policies** were not reviewed. Nothing here is a claim of compliance.
- **Incremental structure reads** (`updated_since`) were not added: the endpoint's behaviour could not be verified here, and a partial scan must never mark an unseen ad as deleted.
- **Deferring video and daily-reach fields.** Every screen that reads them was checked: Creatives, experiments, rules and measurement use them at several levels, so the field set was left whole. A stored value is never replaced by "not reported".
