# Finish Ads Pilot, Part 3: edit detection, decision records and the screens (design)

**Brief:** `docs/superpowers/specs/2026-12-13-finish-ads-pilot-brief.md` (RD's brief, verbatim; binding). Part 3 is "Implementation sequence" steps 9 and 10, plus the "Completion criteria" no earlier part closed.
**Builds on:** Part 1 (`docs/superpowers/specs/2026-12-13-finish-core-design.md`) and Part 2 (`docs/superpowers/specs/2026-12-13-finish-sourcing-calendar-design.md`).
**This file:** `docs/superpowers/specs/2026-12-13-finish-records-screens-design.md`. The plan: `docs/superpowers/plans/2026-12-13-finish-records-screens.md`.
**Code read at:** Track A `30277f4` (Part 2 tasks A0 to A4 built), Track B `c3e8b89` (B1 to B4 built). Part 2 tasks A5 to A7 and J1 to J4 were not built at those commits; their names come from the Part 2 plan and are marked so in the plan.
**Activity-log contract:** `graph-contracts-activity.md` in the Part 2 workspace (Task 0, controller). What it SEEN and what stays UNVERIFIED is summarised under D9.

## 1. What this part delivers, and why

Ads Pilot already plans, sends and measures. Three things are still missing for the owner to trust it day to day:

1. **It does not see a change made and undone between two reads.** A budget raised by hand in Ads Manager and set back before the next sync leaves the same snapshot, so an increase under review is judged as if nothing happened. Part 3 reads Meta's account activity log, tells our own writes from anyone else's, and holds the affected increase.
2. **It forgets what it did not do.** Holds, vetoes, skipped actions, removed actions, omitted choices and quiet days leave no record. The owner cannot see why something was held yesterday, and the screens cannot agree because each adds up its own numbers.
3. **The screens do not answer first.** Home, Campaigns, Creatives, Autopilot and chat each lack the figure or the one action the brief names.

Part 3 closes those, then runs the full gate and writes the final report.

## 2. Goals

- One read-only adapter method for the account activity log, with a simulated twin; it runs inside the four daily refreshes (D9).
- An unmatched change on a managed object holds the increase being measured, even when it was undone (D10). Incomplete coverage waits, then expires; no coverage at all falls back to snapshots with a label (D11).
- A stored record for every decision, run or not, with stable keys and one block of links (D1 to D8).
- One reader for the owner's numbers, used by Home, Autopilot, chat and the morning summary; estimated and verified profit shown apart (D14 to D17).
- The five screens show first what the brief's table names, each with one main action (D18 to D22). No new page.
- The six named cases pass on desktop (1280×900) and phone (375×812); one trace runs from a published post to a measured hold (D25 to D27).
- The full gate, test counts in `docs/daily-cycle.md`, and a final report that says what was not verified live.

## 3. Non-goals

- **Experiment cells (brief step 9, third bullet): dropped by the owner.** Every measured result is labelled "Observed before and after" instead (D17).
- **The owner-provided order and cost import (brief step 10): deferred by the owner.** Costs stay entered by hand per offer. The existing signed order import is reused; no upload flow is built (D26).
- No "Let Ads Pilot manage this again" button (D13). The 7-day hold ends on its own.
- No live call, no deployment, no remote migration, no live smoke command.
- Parked, reported, not fixed: two refresh flights from one dead flight (`src/cycle/freshness.ts`, C7); `settleGone` trusting `not_found` (`src/meta/errors.ts:74`, C8); `migrations/rollback/0014_down.sql` cannot run twice (C9, documented only); a paused winner resumed when its step is too small, a scaling ad set past its end staying `scaling` (C12).

## 4. Constraints

The brief's "Constraints for every step" bind every task. The ones that bite here:

- Simulated Meta adapter, synthetic data, a disposable local test database and a fake clock. Tests refuse a live adapter. The repository is public: demo ids only, no real account data or screenshots.
- Duet supplies the schedule through the eight Manila routines. No cloud worker, second scheduler, extra AI pass, new model dependency or `runCycle`. Records are written only inside routines Duet already calls (D3).
- The model never sees the Meta token, signed URLs or raw paging URLs, never sets an amount, never gets a generic Graph tool. The server owns every number and link the chat shows (D22).
- Posts, captions, names, hooks, Meta error text and activity entries are untrusted: shown as text, length-bounded, never in an identifier, a path or SQL.
- A hold is a record, never an action. It can never be submitted, approved, dispatched or reserve money. No record-writing path changes what runs.
- New reads sit behind the adapter with a simulated twin. No refresh writes to Meta. Unmanaged campaigns are never changed; activity on them is counted and ignored.
- One additive migration, `0017`, with rollback, RLS and grants in the style of 0014 and 0016, and idempotency keys. Who made an edit is never stored (D12).
- Every time decision reads the application clock (`clockOf`, `appNow`).
- Screens: plain words a non-developer reads on a phone as easily as on a laptop; no internal ids on screen; money formatted by the existing `formatMoney` (`src/lib/money.ts`, "PHP 1,000.00") and `perDay` / `amount` (`src/ui/cycle/labels.ts`, "PHP 900/day", "PHP 1,000").

### The brief's figures, used by every test

One synthetic offer: PHP 600 contribution per order before ads, PHP 200 kept per order, so the most a purchase may cost is PHP 400. One managed ad set raised from PHP 1,000/day to PHP 1,200/day on Dec 6.

| | Spend | Purchases | Cost per purchase |
| --- | --- | --- | --- |
| Three days before the increase | PHP 3,000 | 10 | PHP 300 |
| Three days after | PHP 4,000 | 12 | PHP 333.33 |
| The extra | PHP 1,000 | 2 | PHP 500, over the PHP 400 limit |

The blended figure looks fine; the extra purchases cost too much, so the review holds: "Hold: no further increase". Estimated profit after ads for the three days after is 12 × PHP 600 − PHP 4,000 = PHP 3,200. This "PHP 500 hold" is the case every surface must show the same way (D14, R25).

The six browser cases (brief step 10): the PHP 500 hold; missing profit data; a duplicate refunded order; a late Instagram permission failure; a veto; an unknown receipt.

## 5. What exists today (audit, shortened)

**Edits made outside Ads Pilot.** `applySnapshot` (`src/domain/objects.ts:61`) compares a state hash (status, budgets, bid strategy, goal, name). A difference that is not our own write bumps `local_version`, sets `manual_override_until` to now + 7 days on a managed object, supersedes pending proposals, audits `object.external_edit_detected` and raises the `manual_override` alert (key `manual:<metaId>`). Its text promises "until you release the override" and "release the override in Campaigns"; nothing can release it. The cutoff and executor re-read before a write; 6 PM compares stored hashes; a review holds an increase whose budget moved (`OUTSIDE_EDIT`, `src/cycle/increases.ts:71`). It misses a change undone between reads, fields outside the hash, and the planner never reads the override, so noon can offer what 10 PM refuses ("Manual override is active on this object", `src/domain/guards.ts:112`).

**Activity log.** No adapter method exists. The contract note (Task 0) found: `GET /act_<id>/activities`; 13 field names SEEN; no delete event for campaigns, ad sets or ads; `application_id` exists but its meaning is UNVERIFIED; `extra_data` is a JSON string of unknown shape; the endpoint returns one week by default and "doesn't have any parameters", so time range, limit, cursors, look-back and the permission are UNVERIFIED.

**Simulated twin.** `DemoAdapter.humanEdit` (`src/meta/demo-adapter.ts`) patches an object and stamps `updated_time` with the wall clock. Nothing journals a change, ours or a person's.

**Decision records.** `autopilot_decisions` holds only what ran (`cycle:<action id>`, written in `cutoff.ts` `recordCycleDecision`). Its `kind` already allows `hold`, `no_action`, `stop_test`; `status` allows `held`, `rejected`, `failed`. `recordDecision` queues every row for Notion. Holds are computed (`Hold { subject, reason, category, metrics? }`, `src/cycle/moves.ts:267`) and returned to Duet, never stored, and carry no id. Skipped, vetoed and removed actions live only on `plan_actions`. Omitted and refused moves, and days with no plan, leave nothing. `cycle_summaries.kind` allows `daily`, unused. Readers of `autopilot_decisions`: `recentDecisions` (noon evidence, chat facts, Autopilot data), learning (already filters `key like 'cycle:%'`), the Notion queue, the chat activity card (`src/autopilot/chat.ts` near line 1021) and legacy adoption in `increases.ts` (near line 394).

**Lost receipts.** Budget and status writes are settled by read-back (`settleProposal`, `src/cycle/unknown-writes.ts`), launches by `followUnknownLaunches`. A settled write gets no decision record, so 11 PM learning never looks at it. The `launch_failed:<batch>:<version>` alert stays open after a launch is read back live.

**Carried items.** The planner's cooldown reads Autopilot's "Between increases"; the executor reads the brand policy's "Cooldown between changes" (C3). `closeFailedLaunch` can turn a `scheduled` batch `failed` (C4). A partly-on lost-answer launch stays unknown and its alert does not ask the owner to act (C5). C6 (the unused-room hold counting ad sets that will never be raised as "waiting for cooldown") is **already fixed** at `30277f4` (`tests/31` "a line in its cooldown counts as waiting only if it could be raised afterwards").

**Screens.** Home shows four numbers per currency (`brandMetrics`), "Needs review", top campaigns and a trend; nothing about profit, the last change, room or the plan. Campaigns rows have no budget by default, no increase, no verdict, no evidence link. Creatives shows library items, not candidates; Instagram posts have no library row and no thumbnail. Autopilot has the cards and the countdown, but "tonight's amount" is small text and holds are not shown anywhere. Chat builds its own facts, with no source or last sync and no link to an action. The shared `ThumbImg` (`src/ui/thumb-img.tsx`) sends a referrer.

**Profit.** Contribution is never called profit; unknown costs give "Profit unverified". Verified records exist: `crm_events` from the signed import (deduplicated by brand, source, order id and event type), `offer_costs`, and `reconcile()` (`src/domain/creative.ts:92`). None is on Home. The account figure uses the first offer in scope for every purchase (`offerThresholds`, `src/cycle/summary.ts`).

**Already proven, to be named in the report.** Notion and research never grant or block spend (`tests/38` "research text cannot change spending moves", "a research database error does not fail the learning run"; `tests/35` "a Notion outage retries without duplicates"). The adapter has no delete method. Plan actions come only from allowed moves.

## 6. Decisions

Every decision below is DECIDED. "Owner sees it" marks wording or behaviour the owner meets.

### Records

**D1. Every decision lives in `autopilot_decisions`, with stable key prefixes.** `cycle:<action id>` ran; `cycle-not:<action id>` did not run (vetoed, removed, skipped, cancelled, expired, failed); `cycle-hold:<account>:<date>:<target>` held at noon; `cycle-omit:<account>:<date>:<move id or refused:hash>` allowed but not chosen, or refused; `cycle-test:<test id>:<state>` a test judged or retired; `cycle-day:<account>:<date>` a day with no plan. No migration. Every reader except the records' own filters out `key like 'cycle-%'` (the `cycle:` prefix is not matched by it), each with a test. If wrong: moving them to their own table later is additive.

**D2. One day sheet per brand and Manila date in `cycle_summaries`, kind `daily`.** Per account: the plan or why there is none, tonight's amount and action count, the veto deadline, room left, held spend, holds counted by group, and that day's record keys. Rewritten whole each time. If wrong: a bad sheet heals at the next routine.

**D3. Records are written only inside routines Duet already calls.** Noon (`submitPlan`): holds, omitted and refused moves, the sheet. 6 PM refresh: what was removed. 10 PM cutoff: what ran, was skipped, vetoed, cancelled, failed or expired. Any refresh: what a read-back settled, tests judged or retired. 11 PM: the sheet's final state. 8 AM: yesterday's sheet if none exists, with "No plan was made: the noon call did not arrive". If wrong: a missed noon leaves only that sentence, which is the truth.

**D4. Holds and omitted choices stay out of lessons and out of one-by-one Notion entries.** `recentDecisions` returns only records of changes that ran. Record-only rows are not queued for Notion; the Notion day entry carries their counts. If wrong: a single hold cannot be opened in Notion; it is in the app.

**D5. A hold carries ids, its failed checks and its amount.** `Hold` gains optional `metaId`, `testId`, `candidateKey`, `failedChecks`, `amountMinor`. Its sentence is unchanged. If wrong: a hold without an id still has its sentence; a test counts them.

**D6. Each record carries one block of links** (`evidence.links`): plan id and version, action id, move id, candidate key, authorization id, policy version, skill version, economics version, increase record id, proposal id, funding action ids, the owner's review (choice, via, when) and the key of the record it corrects (a reverse names its increase). `expected` is filled from the move. If wrong: JSON links cannot be enforced by the database; a test checks each kind.

**D7. "Retired" names what already happens, plus a record.** A test paused on Meta (verified) whose candidate is marked tested is retired: never retried on its own, never deleted. A `stop_test` record keeps the figures. Creatives says "Retired, not retried automatically". Owner sees it. If wrong: none; behaviour does not change.

**D8. A lost answer settled by a later read gets the same record as a normal run, and its alerts close** (including `launch_failed`). Keyed by the action id, so never two rows. If wrong: a write settled twice would show twice; the key makes that impossible and a test checks it.

### Edits outside Ads Pilot

**D9. One read-only adapter method for the account activity log, with a simulated twin, run in the four daily refreshes after each account's structure sync.** The 10 PM run does not read it; it keeps its own live check. From the contract: the live adapter asks `GET /act_<id>/activities` with an explicit field list that never includes `actor_id` or `actor_name`, sends no time range or limit, follows a returned cursor only as an UNVERIFIED parameter, and parses `extra_data` defensively (unknown shape gives null old and new values). The twin journals our own writes and every `humanEdit` on the simulated clock and can be told to fail after N pages, for a permission or as unsupported. If wrong: an edit made and undone between 6 PM and 10 PM is seen at midnight; the 10 PM live check still refuses anything that differs at send time.

**D10. An entry is "ours" when a receipt matches it.** Same object, same kind of change (budget, status or schedule), the same new value when Meta reports one, and within 10 minutes after the time we sent it (2 minutes before allowed for clock drift). The time we sent it is the plan action's `dispatched_at` when one exists, else the proposal's `executed_at`. Objects our own launch created are ours for 30 minutes after Meta's own created time. `application_id` equal to our app id is recorded as a second signal, never decisive. Everything else on a managed object is unmatched. An unmatched change to budget, status or schedule is stored; sets the same 7-day hold a snapshot difference sets (never shortens one); holds the increase being measured on that ad set (or under that campaign) with the reason "Its budget was changed outside Ads Pilot on Dec 7, so this increase is not measured" (status and schedule have their own sentence, see the plan); raises the existing manual-edit alert (same key). Entries on unmanaged objects are counted and ignored. "Created" and anything else is counted, never acted on. Owner sees it: a change and undo in Ads Manager now holds that ad set for 7 days. If wrong: one of our writes Meta logs late or oddly holds one ad set for 7 days. It fails closed and never lifts a hold.

**D11. Three coverage states.** Owner sees it (money).
- *Complete* (the log was read with no gap through the end of the review days): the review runs as today, and the record says "Edits checked by the activity log".
- *Incomplete* (a read failed, was throttled, stopped part-way, or more than 7 days passed between good reads, which the default window cannot cover): the review waits; at the horizon it expires with "Edits outside Ads Pilot could not be checked for Dec 8, Dec 9". Under Part 1's rule that ad set is then not raised again automatically.
- *Not available* (Meta refuses the call as unsupported, refuses an unverified parameter, or for a permission): the capability is off for that account, Connections says why, and reviews run on snapshots as today, labelled "Edits checked by snapshots only". An increase that took effect before the first good read is judged the same way.

**D12. Who made an edit is never stored.** Only "this app", "someone else" or "unknown", the time, the object, the kind and the old and new values (each at most 200 characters). If wrong: none for privacy; the owner loses nothing he uses today.

**D13. The planner holds what is under the 7-day hold, and the alert tells the truth.** Noon holds the ad set: "You changed this ad set yourself on Dec 7. Ads Pilot leaves it alone until Dec 14." The alert no longer promises a release. No button. Owner sees it. If wrong: an owner who wants an ad set back sooner waits up to 7 days; a button can be added later without a migration.

### One set of numbers

**D14. One reader (`src/cycle/numbers.ts`) gives the figures to Home, Autopilot, chat and the morning summary:** spend, purchases, cost per purchase, ROAS for a window; estimated profit after ads with its basis; verified net profit or what it needs; the last change; room left; tonight's totals from the day sheet; the source and last sync. One test compares all surfaces on the PHP 500 hold. If wrong: a slow reader slows every screen at once; it reads stored rows only, never Meta.

**D15. Two profit lines, never mixed.** Owner sees it.
- "Est. profit after ads": purchases × contribution per order before ads − ad spend. Under it: "Estimate. Not verified profit." Without verified costs: "Profit unverified: enter this offer's real costs", linking to Setup.
- "Verified net profit": shown only when the period has order records from the signed import, healthy payment tracking and the offer's costs entered (`reconcile()` returns a figure with nothing missing). Otherwise one line says what is missing: "Needs your order records" or "Needs costs for <offer>". It is counted once per currency for the brand, never per account or campaign, and says "31 of 40 orders matched to an ad". Accounts with more than one offer show "Not shown for accounts with more than one offer".

If wrong: the owner reads an estimate as real profit. Both labels say which is which, and the verified figure never appears without all three sources.

**D16. More than one offer in an account: no guessing.** Estimated profit is summed per ad set by that ad set's own offer. Purchases not tied to an offer are named: "12 purchases are not tied to an offer, so they are left out". One offer: all purchases use it, as today. If wrong: the estimate is lower than the truth, never higher, because the left-out purchases' spend stays in.

**D17. Every measured result says "Observed before and after"** on the card's verdict line, the morning summary, the campaign line and the chat. The step 5 checks do not change. If wrong: none; it is a label.

### Screens (owner sees all; no new page)

**D18. Home.** At the top, one block per selected account: spend, purchases, cost per purchase, ROAS, "Est. profit after ads", "Last change" and "Room left today", then one button: "See today's plan" before 8 PM, "Review today's plan" from 8 PM until review closes, "See what ran" after the 10 PM run. Verified net profit sits under the blocks, once per currency. Everything else on Home stays below, unchanged. If wrong: a crowded top on the phone; the blocks stack in one column and the rest moves down.

**D19. Campaigns.** Each managed row gains one line, e.g. "PHP 1,200/day · raised from PHP 1,000 on Dec 6 · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Hold: no further increase · Observed before and after", and "See evidence". Monitor-only rows say "Not managed by Ads Pilot". "See evidence" opens a section on the existing campaign page with the last decisions for its ad sets. Figures come from stored records, never recomputed on the page. If wrong: a line shows yesterday's verdict until the next review, which is what the record says.

**D20. Creatives.** A "Next to test" section at the top lists ranked candidates (Drive videos, Facebook posts, Instagram posts): thumbnail, source, organic signal in one sentence with its denominator, paid results, status ("Eligible", "Testing", "Retired, not retried automatically", "Blocked: <reason>"), next slot ("Tonight 10:30 PM", "Next plan", "Waiting for a free slot"), and "Review candidate", which opens the details in place. Instagram thumbnails use Meta's own picture address in the owner's browser only: a plain image with no referrer, never proxied, never cached by us, never in connector evidence, chat facts or logs; "No preview" when it fails. The library grid below is untouched. If wrong: a Meta picture address expires and the row shows "No preview"; nothing is stored, so nothing goes stale on our side.

**D21. Autopilot.** One strip at the top: "Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min) · PHP 450/day held" and "Review plan", which jumps to the plan. Under the cards, "Held today", grouped "Does not pass the profit rule", "Not enough data yet", "No room", "Not allowed". The Instagram thumbnail appears on its card. If wrong: the strip repeats what the plan header says; it is one line and links to the plan.

**D22. Chat.** Facts come from the same reader and name the source: "Meta, synced 6:02 PM". Two new server-built cards, "Tonight's plan" (each action links to its own card on Autopilot) and "Held today". The model picks a card; it never writes a link or a figure. If wrong: a card the model does not pick is not shown; the facts still carry the figures.

### Process

**D23. `THIRD_PARTY_NOTICES.md` at the repo root.** GoMarble: origin, commit `a3b555a12dff5b888b172ef9113dd1f36d69e525`, MIT, "Copyright (c) 2025 Gomarble.", consulted as a reference, no code copied. Meta's Node.js Business SDK at `46fb58375a4cc0858ab435e6a7cf23f9d03e2985`: Meta's platform licence, field and enum names only. The dropped experiment reference gets no entry. If wrong: a missing credit; the file is plain text and easy to extend.

**D24. Cooldown: noon uses the longer of "Between increases" (Autopilot setup) and "Cooldown between changes" (Settings, Automation), and the hold names both.** Fails closed. Owner sees the wording. If wrong: an ad set waits longer than one setting alone says; the hold names both so the owner can see why.

**D25. Browser tests live in the last task only.** Screen tasks prove their view through their data loader in vitest. The last task seeds the six cases and runs each at 1280×900 and 375×812. If wrong: a screen bug is found late, in A7; the loaders are tested earlier, so only layout can surprise.

**D26. "A duplicate refunded order" is proven on the existing signed order import.** The same order and its refund sent twice count once. If wrong: none; no new import is built.

**D27. The final trace starts from a published Facebook post** and runs through the connector: synced, ranked, tested, promoted, raised, measured, held. It is the multi-day case at the end of `tests/41`. If wrong: a longer test; it stays the last case so it fails alone.

## 7. Running order

Two builders, exactly as the plan's "Track separation" table allows:
- **Builder A** (main checkout, default test database): A1 carried fixes; A2 records; A3 outside edits (after B1 is merged); A4 numbers; A5 Home and Autopilot; A6 chat; A7 cases, trace, docs, gate.
- **Builder B** (second checkout, `meta_ads_autopilot_b_test`): B1 activity log (merged before A3); B2 Creatives; B3 Campaigns (after its branch has A2).

Waits: A3 waits for B1; B3 waits for A2; A7 waits for B2 and B3. Nothing else waits. No file is edited by both builders (see the plan's "Track separation" table). Browser tests run only in A7, on Builder A's checkout.

What the owner sees, by task:
- A1: the cooldown hold names both settings; a partly-on test launch raises a plain alert.
- A2: nothing on screen yet; records start building up.
- A3: a manual change holds the ad set for 7 days with the D13 sentence; Connections shows whether the activity log is on.
- A4: the morning summary's figures and "Observed before and after".
- A5: Home's blocks; Autopilot's strip and "Held today".
- B2: "Next to test" on Creatives.
- B3: the line under each managed campaign.
- A6: chat's two new cards and the source line.
- A7: nothing new; the cases pass on laptop and phone.

## 8. Rollback

One additive migration, `0017_account_activity.sql`: tables `meta_activity` and `meta_activity_state`, and `increase_records.edits_checked`. `migrations/rollback/0017_down.sql` drops them. No other schema change.

## 9. Changes from the draft

1. **Task 4's tests move out of `tests/57`.** `tests/57` belongs to Builder B; the outside-edit cases go in a new `tests/63-outside-edits.test.ts` (Track A).
2. **The column Task 4 might need is declared up front in 0017 by B1** (`increase_records.edits_checked`), so 0017 stays Track B's alone.
3. **Coverage gets its own table (`meta_activity_state`)** instead of widening `sync_state.kind`, whose check list is restated by `0008_down.sql`.
4. **`src/ui/thumb-img.tsx` is a shared component the draft missed.** A5 owns it (adds `referrerPolicy="no-referrer"` for the Autopilot card). B2 does not import it: "Next to test" draws its own plain image from `src/ui/candidates.tsx`, so neither track waits on the other.
5. **`src/app/connections/page.tsx` (D11's reason) goes to B1**, as in Part 2. **`docs/meta-capabilities.md` stays Track B only**; A7 no longer edits it.
6. **Two more readers of `autopilot_decisions` must filter**: the chat activity card and legacy adoption in `increases.ts`. A2 fixes both.
7. **Labels shared across tracks have one home each:** "Observed before and after" in `src/cycle/records.ts` (A2; B3 imports it after rebasing); "Edits checked by snapshots only" in `src/domain/activity.ts` (B1; A3 imports it); "Retired, not retried automatically" in `src/ui/candidates-data.ts` (B2).
15. **Test files are renumbered** to continue after Part 2: records `tests/56`, activity `tests/57`, numbers `tests/58`, Creatives `tests/59`, Home and Autopilot `tests/60`, Campaigns `tests/61`, agreement `tests/62`, outside edits `tests/63`.
16. **Builder B's branch** is `feat/finish-records-b` in the second checkout with its own database; it is merged into Track A after B1, after B2, and after B3. B3 starts only after a rebase that brings in A2.
8. **Money reads "PHP", not "₱".** The code has no peso sign; D19 and D21 examples are written with the existing formatters.
9. **No "deleted" activity kind.** Meta has no delete event for these objects; the structure sync still finds deletions.
10. **D10 names the receipt times** (`dispatched_at`, `executed_at`, Meta's created time for our launches) because a read-back settlement stamps `executed_at` hours late.
11. **C6 is already fixed**; A1 only names its test. **D13 has no button.**
12. **`src/ui/kpis.ts` is not touched**; Home's new block is its own component.
13. **A `cycle-day:` key** records a day with no plan, next to the day sheet.
14. **`tests/22` runs at several simulated hours** through a start-offset variable read in its own setup (A7 edits `tests/22`).

## 10. Needs the owner

1. **D11.** If Meta never serves the activity log for an account, Ads Pilot falls back to today's snapshot checks and labels each result "Edits checked by snapshots only". The stricter choice, holding every increase, would end automatic scaling for good if one unverified field is wrong.
2. **D10.** A change he makes and undoes in Ads Manager now holds that ad set for 7 days. Today it goes unnoticed.
3. **D13.** There is no button to hand an ad set back early; the 7 days end on their own.
4. **D15 wording.** "Est. profit after ads" and "Verified net profit". The second will say "Needs your order records" until order records are connected, and is not shown for accounts with more than one offer.
5. **A Meta permission, possibly.** The activity log's permission is not stated by Meta (`ads_read` is assumed). If it needs more, he reconnects on purpose; until then Connections says the capability is off and why.
6. **Two cost entries exist** (Settings, Costs and margin; and "What an order is worth" in Setup). The estimate uses Setup's; the verified line uses Costs and margin. They are not joined.
7. **Before any live use:** every UNVERIFIED Graph contract from Parts 2 and 3 checked once live, one real refresh timed on staging, and the "TELL RD" items gathered in the final report.
8. **The screens** should be seen on his phone before the final gate, not after.

## 11. Requirement map

| Item | What | Task |
| --- | --- | --- |
| R1 | New call behind the adapter with a twin; unsupported switched off with a reason | B1 |
| R2, R3, R4 | Activity matched to receipts; hashes and overrides kept; change-and-undo test | B1, A3 |
| R5 | Incomplete coverage labelled; increase held | A3 |
| R6 | "Observed before and after" | A2 (label), A4, A5, B3, A6 |
| R7 | Notices; no copied code | B1 |
| R8, C1 | Instagram thumbnails | B2 (Creatives), A5 (card) |
| R9, R10, R11 | Records for every kind, omitted, failed checks, no-action days; links | A2 |
| R12 | Retired; never delete | A2, B2 |
| R13 | Holds never run | A2 |
| R14 | Lost receipts reconciled and recorded | A1 (alerts), A2 (records) |
| R15 | Notion and research never touch authority | A7 (named in the report; existing tests) |
| R16 | Same look, no new page, plain words | A5, A6, B2, B3, A7 |
| R17 | Home | A4, A5 |
| R18 | Campaigns | B3 |
| R19, C2 | Creatives | B2 |
| R20 | Autopilot | A5 |
| R21 | Chat | A6 |
| R22 | Estimated and verified profit apart | A4 |
| R23 | Controls in reach | A7 |
| R24 | Six cases, desktop and phone | A7 |
| R25 | Surfaces agree | A4, A7 |
| R26 | Full gate | A7 |
| R27 | Multi-day connector cycle | A7 (`tests/41`; other faults named per ruling R34) |
| R28 | Five proofs | A7 (`tests/41`, `tests/62`) |
| R29 | Trace from a post | A7 |
| R30 | Final report | A7 |
| R31 | Docs; nothing live | A7 (`daily-cycle.md`, `creative-library-and-launch.md`), B1 (`meta-capabilities.md`) |
| C3 | Cooldown | A1 |
| C4, C5 | Lost-answer launch alerts and batch | A1 |
| C6 | Unused room | A1 (already fixed; test named) |
| C7, C8, C12 | Parked | A7 (report) |
| C9 | Stale test title; rollback documented | A7 |
| C10 | `tests/22` at several hours | A7 |
| C11 | No Meta picture address in evidence or chat | B2, A6, A7 (`tests/62`) |
| C13 | Things to tell the owner | A7 (report) |
| C14 | Live check of UNVERIFIED contracts | Owner, before activation (not buildable) |
| X1, X2 | Dropped, deferred | none |
