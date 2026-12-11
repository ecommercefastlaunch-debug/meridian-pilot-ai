# Autopilot daily cycle, Duet scheduling, Notion Brain and YouTube research

Date: 2026-12-12. Source brief: RD's "Meridian AI | Ads Pilot Autopilot implementation prompt"
(`Ads-Pilot-Autopilot-Master-Prompt.md`). It replaces the 24/7 Autopilot and Daily Cycle briefs.
RD chose to build it in one go (one branch, one PR).

## 1. Intent

RD wants Autopilot to stop changing campaigns all day on its own clock. Instead:

- data is refreshed four times a day;
- one AI plan is made at noon;
- he gets a two-hour evening window (8 to 10 PM Manila) to approve or veto each action;
- at 10 PM only what he approved or did not object to runs, once, after fresh checks.

The scheduling lives in Claude Duet, so it works while his Mac is off. The Ads Pilot backend stays the
only thing that holds money rules and talks to Meta. Learning (Notion Brain, YouTube research, versioned
media-buyer skills) improves the noon decisions but can never widen spending authority.

### Goals

- One predictable cycle per account. Every Meta write is traceable to a published, reviewed plan
  version, or to RD's own explicit command.
- Make the agent hunt for the next ad worth scaling: the 20% testing allocation, PHP 300/day 1:1:1 tests,
  and promotion only on mature, profitable evidence.
- Measure every decision's outcome against offer economics and write lessons to Notion.

### Non-goals

- No new spending authority, markets or accounts through learning, approval or chat.
- No live ads during development. No real-money verification.
- No replacement scheduler of our own: no cloud worker, no polling scheduler, no local fallback clock.

### Anti-goals (would be a failure even if it "works")

- Any path where a disapproved action runs, or a 10 PM call repeated by Duet writes to Meta twice.
- A 6 PM refresh, or any data sync, that launches or changes an ad.
- Silence counted as consent when RD did not get his full two hours.
- Duet (the agent) approving its own plan.

## 2. Verified so far (2026-12-12)

- **Connector reached from RD's account.** RD's claude.ai account has the custom connector
  `https://meta-ads-autopilot-staging.vercel.app/api/mcp`. The URL must end in `/api/mcp`.
- **Unattended scheduled call works.** A one-time Duet scheduled task called the connector's read tool
  with nobody present: staging logged successful calls at 00:25:50–56 Manila for a 00:25:30 slot.
- **Not yet verified:**
  - recurring routines on many slots per day;
  - Duet usage limits;
  - whether Duet asks for approval before tools that change things;
  - real Meta writes (the staging Meta login is read-only).

## 3. Approaches considered

1. **Duet drives coarse "slot" tools; the backend does the work (chosen).** Each routine calls one tool:
   refresh, morning summary, get evidence plus submit plan, publish review, run the cutoff, daily learning.
   The backend owns every rule, check and Meta call, so Duet only supplies the clock and the noon judgment.
   A missed or late Duet call degrades to "nothing happens" plus a visible status, never to a wrong write.
2. **Duet does the reasoning for every step and calls fine-grained write tools.** This gives more
   flexibility, but puts money logic in prompts. It conflicts with "No direct unrestricted execution from
   LLM output", so it was rejected.
3. **Keep our own timer (Vercel cron or the Mac worker) as a backup.** The brief forbids it: "No dedicated
   Cloud Worker, polling daemon or local fallback scheduler". Rejected. Manual buttons in the app are the
   fallback instead.

## 4. The cycle

Owner times are Asia/Manila. Slots are stored as UTC instants. Spending days are account-local.

| Manila time | Duet routine calls | Backend does | May change ads? |
| --- | --- | --- | --- |
| 00:00, 06:00, 12:00, 18:00 | `refresh_data` | Inline Meta reads: structure, insights, delivery state, creative inventory and candidate queue. Then tracking health, Notion sync and housekeeping. At 18:00 it also re-checks tonight's plan and flags actions whose facts changed. | Never |
| 08:00 | `publish_morning_summary` | Builds and stores the morning summary: coverage, spend, purchases, CPP, ROAS, contribution, last night's verified outcomes, exceptions. Writes it to Notion. | Never |
| 12:00 (after refresh) | `get_decision_evidence`, then `submit_plan` | Returns structured evidence and the deterministic "allowed moves" for each account. Duet picks actions; the backend validates them, prices them and stores plan v1 (draft). One ordinary plan per account per day. | Never |
| 20:00 | `publish_evening_review` | Publishes the plan and opens review. Review closes at the later of 22:00 and published time + 2 h. Notifies RD in the app (alert plus Autopilot badge). | Never |
| 22:00 | `run_cutoff` | Closes review and executes eligible actions (see section 5). Writes receipts. | Yes, only here |
| 23:00 | `run_daily_learning` | Revisits decisions whose conversion lag has passed, writes outcomes and the daily Notion summary, and queues today's research batch. | Never |

**Calls are idempotent.**

- Every call is keyed by (brand, routine, Manila slot).
- A repeated call returns the first result.
- A call outside its window is refused with the reason, for example "noon plan already submitted" or
  "review still open until 22:30".

**Missed routines are shown, not invented.**

- The app knows which slots to expect. Any slot with no call is shown as "Missed" on the Autopilot page,
  with a manual button where one is allowed (refresh, publish, run cutoff).
- Nothing runs because a call was missed.

**Late publication.** If publication happens after 20:00, review still lasts a full two hours. A 22:00
`run_cutoff` before review closes does nothing for that plan. If no later call arrives, the actions stay
"Waiting for cutoff". RD can press **Run approved actions now** after review closes. At the next noon the
plan expires unexecuted. This is my call: no extra Duet routine, so the "one decision cycle" rule stays
simple.

**Missing noon plan.** If noon fails, the evening shows "No plan today", the morning summary reports it,
and the next noon runs normally.

## 5. Plans, review and execution

### Data

All tables are added in migration 0013.

**`cycle_settings` (per brand).**

- `enabled`. Off at install.
- Manila slot times, which the cycle uses.
- `review_hours` (2).

**`standing_authorizations_cycle` (per account).** This is what RD agrees to once, at setup.

- Allowed action kinds: pause, resume, budget decrease, budget increase within step, launch test,
  schedule test.
- Eligible campaign ids, or "Autopilot-managed only".
- Budget basis: daily managed budget, currency.
- Stop conditions: CPP above X for N days, ROAS below Y.
- Expiry.

Each authorization binds to a `policy_versions` row through the existing `startAutopilot` path. Without
an active, unexpired authorization the cycle can still refresh, report and plan, but `run_cutoff` executes
nothing.

**`cycle_runs`.** One row per (brand, routine, slot) with status, started/finished times, result, error
and caller (`duet`, `owner_manual`, `test`). Unique on (brand, routine, slot).

**`daily_plans`.**

- Keys: brand, account, `cycle_date` (Manila).
- Version and status: draft, published, review_closed, executing, done, expired, superseded,
  no_authority.
- Times: `published_at`, `review_closes_at`.
- Bindings: `policy_version_id`, `authorization_id`.
- Content: summary sentence, projected spend.
- Unique on (brand, account, cycle_date, version).

**`plan_actions`.** One row per action and plan version.

- What and where: kind; account; campaign, ad set and ad ids; creative/asset id or existing post id.
- Settings: previous and proposed settings, scheduled start.
- Money: spend impact, plus `funded_by` (the ids of actions whose savings pay for it).
- Basis: evidence (metrics and windows), reason, `preconditions` (object state hash, status, budget, data
  age limit), creative approval provenance.
- Timing: requested execution time, expiry.
- Review: `review_status` (pending, approved, disapproved), `material_edit` flag.
- Execution: `exec_status` (not_dispatched, skipped, dispatched, executed, failed, ambiguous, cancelled),
  `skip_reason`, `proposal_id`, receipts (remote ids, readback).

**`plan_review_events`.** Append-only: who, which action, which plan version, choice, via app or chat,
time.

### Rules

**The plan is immutable once published.**

- Owner edits (via the floating chat or the page) create plan version n+1, with only the edited action
  changed.
- An edited action needs explicit approval. Silence does not count for it.
- Review choices on unchanged actions carry over.
- System changes after publication (the 18:00 re-check) never edit an action. They mark it
  `invalidated`, with the reason, and it does not run.

**Reversing a choice.** Choices can be reversed until review closes. After that the version is locked.
**Cancel** is available for actions not yet dispatched.

**Disapproved means blocked for the cycle.**

- A disapproved action, and any action `funded_by` it, cannot run this cycle.
- A Duet resubmission, an agent proposal or a retry for the same (account, object, kind, cycle_date) is
  refused.
- RD's own explicit chat or page command is a manual override. It is recorded in the same ledger and
  invalidates conflicting pending actions.

**Manual changes win.** Any manual change to an object (page, chat command, emergency stop, or a change
seen on Meta at refresh) invalidates pending actions on that object.

### `run_cutoff`

1. Lock the plan. Verify it is the latest version for today, published, review closed, not expired, and
   that the account's authorization is active.
2. Drop actions that are disapproved, invalidated, outside the authorization, or blocked by automation
   stop, discovery stop or tracking health. Then drop actions whose `funded_by` action was dropped.
3. Recompute the combined cost of the survivors against the ledger: testing allocation, scaling envelope,
   reserve, workspace daily limit and existing commitments. Skip the lowest-priority spend actions that no
   longer fit, with the reason.
4. Order the survivors: reductions and pauses first, then budget increases, then new tests.
5. For pause, resume and budget actions:
   - create a proposal with idempotency key `plan:<actionId>:v<version>`;
   - call `executeProposal` inline. It already re-checks input hash, policy, guards and stop state, does
     a live `getObject` comparison, writes, reads back, and reconciles ambiguous writes.
6. For new tests, use the existing 1:1:1 discovery launch:
   - reserve the money first;
   - use the existing post id or the already-prepared creative;
   - if the plan scheduled a future start, set Meta's start time;
   - the idempotency key is per action and version.
7. Record a receipt per action, raise an in-app alert summarising the results, and queue Notion
   decisions.

**Repeated calls are harmless.** A second `run_cutoff` for the same slot returns the stored result.
Action-level keys stop a second Meta write even if two calls overlap.

**Execution never asks Claude anything.** No new AI decision is made at 22:00.

### Concurrency

- A per-brand advisory lock is held during refresh, plan submit, publish and cutoff.
- Chat commands use the same executor and ledger, so a command arriving during the cutoff waits on the
  same budget lock and sees the latest state.

## 6. The noon decision (Duet + deterministic rules)

**`get_decision_evidence(account)`** returns:

- campaigns, ad sets and ads in scope, with windows (yesterday, 3 days, 7 days, and since the last
  change);
- matured flags per the conversion lag;
- the tests ledger (Testing, Awaiting attribution, Ready to scale, Inconclusive, Stopped, Scaling);
- the funded allocation, committed spend and open slots;
- the ranked candidate queue (approved Drive creatives and reusable posts, deduplicated, with the reason
  each earned its place);
- economics thresholds;
- prior decisions and their outcomes for this brand and offer (local records first, Notion lessons as
  supporting text);
- relevant media-buyer skill guidance from the promoted skill version;
- **`allowed_moves`**: what the deterministic rules permit today.

**How `allowed_moves` is decided:**

- Scale only when ROAS, CPP and purchase volume meet the thresholds, conversions are mature, the cooldown
  has passed, the step is within `scale_step_pct`, and the scaling envelope has money.
- A test may be paused at its approved exposure limit (max days or max spend), even if evidence is
  incomplete. Zero purchases in the first hours is not grounds.
- Reverse an increase when the marginal check shows lost contribution and `allow_reverse` is on.
- Launch tests only into fully funded slots. PHP 1,000 at PHP 300 per test gives 3 slots and PHP 100
  unassigned.
- Hold when evidence is immature.

**`submit_plan(account, actions[], summary)`:**

- The input is a typed zod schema.
- Every action must match an allowed move. The backend re-derives ids, preconditions, spend impact and
  provenance itself, so the model cannot supply them.
- Actions that don't match are rejected with reasons, and the plan is stored without them.
- An empty plan ("hold everything") is valid.

**The profit rule is in code, not the prompt.** `marginal()` from `economics.ts` decides whether a scale-up
is allowed. RD's acceptance case: PHP 600 before ads, PHP 200 wanted, so a CPP ceiling of PHP 400; PHP
1,000 extra spend buys 1 extra mature purchase, so incremental CPP is PHP 1,000 and incremental
contribution is −PHP 400. The result: no scale-up move is offered, a hold decision is logged, and it is
re-evaluated if late purchases arrive.

**Non-PHP accounts** must have an explicit test amount in their own currency, or tests are not offered.

## 7. Hosted execution without the Mac

- **Refresh and cutoff run inside the request.** Each call to the MCP route runs inline
  (`maxDuration = 300`, the Hobby ceiling). It uses the existing serverless-safe Meta adapter, lanes and
  call guard.
- **Refresh has a time budget.** It works through accounts until about 240 s, then returns partial
  coverage. Re-calling the same slot resumes it.
- **`LaneDeferred` is recorded per action.** The action stays pending, and RD can retry it from the page.
- **The Mac worker keeps only what needs a Mac:**
  - ffmpeg media preparation for new Drive creatives;
  - the YouTube viewer (Playwright and Chrome);
  - local Claude CLI chat.

  It no longer runs any scheduler: `WORKER_RUN_TICK` is removed from `install.sh`. It only processes jobs
  that a request created.
- **New creatives must be prepared before the cutoff.** A Drive creative is processed by the Mac when it
  is imported. A test for a creative that isn't prepared by noon is not offered. Existing posts need no
  preparation.

## 8. Cutover: disable old triggers first

These are removed or disabled in the same change, and are not reachable from any schedule:

- `vercel.json` cron `/api/cron/tick`. The route stays, but returns 410 Gone.
- `tick()` scheduling of `autopilot_cycle`, `media_buyer`, `rules_evaluate`, `media_buyer_review`,
  `evaluate_experiments`, `routine_run`, `schedule_monitor`, and the hourly and 15-minute syncs. Their
  read-only work moves into `refresh_data`. The decision jobs are gone from scheduling. Their handlers stay
  for history and tests but refuse to run when the cycle owns the brand.
- `assistant_routines`: migration 0013 sets every active routine to `stopped`, with reason "Replaced by
  the daily cycle". The chat action `schedule_find_test` is retired. Recurring requests in chat get an
  explanation pointing at the daily plan.
- Existing preferences carry over: `autopilot_settings` (budgets, test size, economics) and offer
  economics.
- Existing commitments carry over: discovery tests, reservations and decisions stay in the ledger and are
  evaluated at the next noon.
- `cycle_settings.enabled` starts **off** and needs the owner's action plus an account authorization.
  Installing the change enables no job and no spending.

## 9. Interfaces

### Duet connector

These are new tools on `/api/mcp`. The OAuth consent page gets a new checkbox, "Run the daily cycle", for
the scope `cycle:operate`. RD reconnects once to grant it.

- `refresh_data`
- `publish_morning_summary`
- `get_decision_evidence`
- `submit_plan`
- `publish_evening_review`
- `run_cutoff`
- `run_daily_learning`
- `cycle_status`, which is read-only

The connector has **no** approve, disapprove or edit tools. Review belongs to RD, in the app or the
floating chat.

### Floating chat

- It answers through the **local Claude CLI** on the Mac: a `chat_turn` job that the worker claims and
  runs with `claude -p`, given the same system prompt and facts, and with the JSON reply validated by the
  existing zod schema. This is my call; the provider is configurable.
- When the Mac is offline, the chat says so and points to the Autopilot page.
- It never switches to the Claude API silently. The API provider is only used if RD explicitly sets it.
- New chat actions: approve, disapprove, approve all, disapprove all, edit an action (which creates a new
  version), and run approved actions now (after review closes).
- Each action is bound to its account, as today.

### Autopilot page

The page is rebuilt and opens on today's plan.

- **Header:** enabled or paused; managed accounts and offer; approved daily budget; next review and next
  execution time; Duet's last call and any missed slots.
- **Morning summary.**
- **Tonight's plan:**
  - summary sentence, plan version, countdown and projected spend;
  - a card per action: thumbnail, campaign › ad set › ad, action, reason with metrics,
    before → after, schedule, budget effect, and the review status chip;
  - Approve and Disapprove on each card, plus Approve all and Disapprove all;
  - a Details disclosure.
  - The page states clearly: "Pending actions run automatically at 10:00 PM unless you disapprove them."
- **Activity history:**
  - date, plan, owner choices, automatic authorization, job status, Meta ids, receipts, and the next
    evaluation;
  - links to evidence and Notion.
- **Setup** (collapsed): account authorization, limits, economics, Notion Brain, research status.

## 10. Notion Brain

This extends `notion-sync`. It keeps the outbox, stable keys and retry, and isolates each brand.

- **Offer economics.** Exists already. It gains the effective date and data source.
- **Research and playbook.** Tactics with status hypothesis, testing, supported, contradicted or retired;
  source video, timestamp and conditions; linked account experiments; skill version.
- **Decisions and outcomes.**
  - Each decision records: account, campaign, ad set, post id, audience, hypothesis, baseline window,
    old and new settings, budget change, expected outcome and next evaluation.
  - After the conversion lag, `run_daily_learning` writes the before/after comparison: spend, purchases,
    CPP, sales, ROAS and contribution.
  - It labels each comparison observational or controlled, and adds an uncertainty note.
  - Pending outcomes are marked pending.
- **Daily summary.** What changed, what it cost, what it earned, what still needs evidence, and what is
  next.
- The page shows **Open in Notion** and the last successful sync.
- Only aggregate figures are stored.

## 11. YouTube research and versioned skills

**Discovery** uses the YouTube Data API `search.list` (needs `YOUTUBE_API_KEY`):

- rotating topic queries over the brief's list;
- a preference for recent videos and channel diversity;
- deduplication by video id, and near-duplicates by normalised title and topic.

**Bootstrap 50, then 10 per Manila day.**

- `run_daily_learning` queues the day's batch, and the Mac worker processes it with the existing viewer
  (the captions panel and frames; nothing downloaded).
- A video without an accessible transcript is skipped, with the reason, and the next candidate is used.
- The day's report records the real count, never 10 by default.
- A CLI command runs the same thing by hand: `npm run research -- --bootstrap` or `--daily`.

**Each video produces:**

- paraphrased notes, techniques, assumptions, limitations, timestamps and evidence strength;
- tactics in the evidence store.

Conflicts are cross-checked, and anecdotal claims stay hypotheses.

**Skills become versioned in the database.**

- `skill_versions` holds the files, SHA, status (proposed, promoted, rolled_back) and parent. The repo's
  `skills/media-buyer` is version 0.
- Proposed updates are diffs to reference guidance only. They are promoted automatically only when
  `evals/cases.json` passes and a policy check finds no change to permissions, limits or safeguards.
- Anything else waits for owner approval.
- Rollback promotes the parent version.
- The runtime loads the promoted version.

**Costs are capped.** There's a daily token and API budget for research. Research never touches the ad
budget, and a research failure never blocks the noon plan.

## 12. Verification (fixtures and the sim clock, no spend)

New vitest suites use the sim clock and DemoAdapter. They simulate a full Manila day: four refreshes,
08:00 summary, noon plan, 18:00 re-check, 20:00 publish, review, 22:00 cutoff and 23:00 learning. Cases:

- approve, disapprove and no response;
- approve then reverse, and disapprove all;
- late publication, so cutoff moves; a 22:00 call does nothing, and a later call runs it;
- a stale proposal, where the object changed on Meta and the action is invalidated;
- a budget change after publish, so the cutoff skips unfunded actions;
- Mac offline (the cutoff still runs), and Duet unavailable (missed slots shown, nothing runs);
- emergency stop during review, and a chat command during the cutoff;
- the midnight account boundary;
- duplicate scheduler retries, where repeated `run_cutoff` produces exactly one Meta write per action;
- a 6 PM refresh can't launch;
- disapproving a funding pause blocks the dependent increase;
- the profit cases: PHP 400 ceiling and −PHP 400 incremental gives a hold; profitable expansion;
  insufficient evidence; wrong currency;
- Notion outage then reconnect without duplicates; duplicate job replay;
- a later decision retrieving a prior lesson.

Playwright covers the new Autopilot page (desktop and phone): review, bulk actions, countdown, locked
after cutoff. Screenshots go in `docs/screenshots/`.

## 13. Calls I made (RD can change these)

1. **Duet calls coarse slot tools, and the backend owns all money logic** (approach 1).
2. **Late publications get no extra Duet routine.** They wait for a manual "Run approved actions now"
   after their two hours, or expire at the next noon.
3. **Review is RD's only.** Duet's connector cannot approve, disapprove or edit.
4. **The Mac worker stays,** for media preparation, the YouTube viewer and the CLI chat only. It runs no
   scheduler.
5. **Daily learning gets its own Duet routine at 23:00.**
6. **Skill versions live in the database,** so promotion works on Vercel's read-only filesystem.
7. **New Drive creatives must be prepared on the Mac before noon** to be eligible for a plan.

## 14. Left to the builder

- Exact zod schemas.
- Card layout details within the page structure above.
- Query rotation for research.
- How refreshes are split per account within the time budget.

## 15. What needs RD's account (not verifiable here)

- Creating the eight Duet routines (instructions will be in `docs/daily-cycle.md`), and reconnecting the
  connector with "Run the daily cycle".
- A Meta login with `ads_management` for live writes; staging is read-only.
- `YOUTUBE_API_KEY` and `NOTION_TOKEN` on staging.
- Claude CLI signed in on the Mac.
- Capturing the account authorization in the app, which turns on live mode.

## 16. Settled after the builder check

**Slots, retries and resumes.**

- `cycle_runs` records each call, unique on (brand, routine, slot). The slot is the scheduled Manila
  instant the call belongs to.
- Each routine accepts calls inside a window:
  - refresh: [slot, next refresh slot);
  - morning summary: [08:00, 12:00);
  - plan submission: [12:00, 20:00);
  - publish: [20:00, 23:59];
  - cutoff: [review close, 23:59 Manila of the cycle date].
- Outside its window a call is refused, with the reason.
- A repeat call inside the window **resumes** rather than replays:
  - refresh continues where it stopped;
  - the cutoff picks up actions still `not_dispatched` or `deferred` (`LaneDeferred`, or out of time).
- Actions that are dispatched, executed, ambiguous or failed are never sent again. Their state, and the
  per-action idempotency key `plan:<actionId>:v<version>`, are what prevent a second write. The run row
  only helps with that.
- After 23:59 Manila the plan becomes `expired`. Anything not dispatched is shown as expired.

**Authorization and "live mode".**

- Each account's standing authorization is saved as an **account-scoped policy version** in autopilot
  mode. Its `autopilot_actions` are the allowed kinds, `allowed_campaign_ids` the eligible campaigns,
  `daily_envelope_minor` the budget basis, plus the currency and expiry. Stop conditions live in
  `cycle_authorizations`.
- Migration 0013 lowers any existing **brand-level autopilot policy** to `approval` mode, so the old
  unattended path can't write any more.
- Enable and Pause replace Start and Pause Autopilot. `autopilot_settings.status` is kept in step with
  the cycle.
- "Live mode" means the cycle is enabled **and** the account has an active authorization.
- At 22:00, actions run with actor `cycle` under the account policy. RD's approvals are recorded on the
  action, but they don't change the authority. Silence counts only inside a fully completed review window.

**"Run approved actions now".**

- It follows exactly the same rules as the cutoff: approved actions and pending actions without an
  objection, once review has closed.
- It runs the same function, under the same keys, and only until 23:59 Manila of the cycle date.
- RD pressing it is recorded as caller `owner_manual`.

**Time zones.** The cycle can only be enabled for ad accounts whose time zone is Asia/Manila. Today that
covers OGIMI and the demo accounts. Other accounts show "Daily cycle needs a Manila-time account", until a
two-calendar ledger is built. Budget reservations keep using the account-local date, as now. The midnight
case tests that a 23:50 cutoff and a 00:10 refresh fall on the correct account days.

**Skill promotion gate.** It runs where research runs: on the Mac worker, with `npm run research`.
Automatic promotion needs all of:

- the diff touches only `references/*.md` guidance text;
- a policy linter finds no change to limits, permissions, approval words or numbers tied to money;
- a new decision-scenario eval passes. It replays fixed evidence fixtures through prompt assembly and
  checks that the deterministic `allowed_moves` and the validator's verdicts are unchanged, and that
  required safety statements are still present.

Everything else is `proposed`, pending owner approval. Guidance can never widen what the validator
allows, because spending moves are computed in code.

**Duet approval behaviour for write tools.** Checked at deployment, before live mode:

- one recurring Duet routine (every hour for 3 hours) calling `cycle_status`;
- one routine calling `run_cutoff` while the cycle is disabled (it refuses harmlessly).

Results are recorded in `docs/daily-cycle.md`. If Duet asks for approval on `run_cutoff`, live mode
stays off, and the page says the cutoff needs RD's manual button.

## 17. RD's decisions (2026-12-12)

- **Design approved.**
- **Research runs on the Mac's Claude CLI,** RD's subscription. Notes, tactics and skill proposals are
  written by `claude -p` on the Mac worker. The research API budget therefore becomes a cap on videos and
  calls per day rather than on spend. If the Mac is off, research waits; the noon plan is unaffected.
