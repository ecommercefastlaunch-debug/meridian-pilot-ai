# Ads Pilot 24/7 AI media buyer: design

Source brief: `Ads-Pilot-24-7-Autopilot.md` (RD, 2026-12-11), with RD's decisions in chat the same day.

## Intent

A media buyer that keeps working on RD's Mac: it watches the actual results of the managed Meta
campaigns, keeps testing new creatives, scales what earns money and stops what doesn't. RD steers it
by talking to it ("Ask Ads Pilot"). The goal RD set is: **always profitable**: high ROAS, low cost
per purchase, low CPC, and as much ad spend as stays profitable.

## RD's decisions (2026-12-11)

1. **No Astra.** The agent runs on the existing Claude runtime (`src/agents/runtime`, AGENT_PROVIDER).
2. **Budgets come from actuals and conversation.** No spend rules are invented up front. The agent
   first reads the actual spend and results, then proposes budgets, allocations and thresholds;
   RD agrees them in the chat. Only an owner-confirmed policy gives spend authority. The brief's
   numbers (20% testing, PHP 300 tests, PHP 5,000/day) are offered as starting suggestions, never applied silently.
3. **Videos: RD picks them.** No automatic YouTube searching or 50/10-a-day targets. RD pastes links;
   the Mac worker opens each video in a browser like a viewer (YouTube's own transcript panel plus
   screenshots of on-screen demonstrations), nothing downloaded. Claude writes the lesson. If the
   transcript or page is unavailable it says so and skips. Counts shown are what was actually reviewed.

## Goals

- Autopilot panel on Home: scope, offers, goal, targets, budgets agreed, commitments, available
  budget, next action, heartbeat, last sync, recent decisions; Start / Pause automation / Stop
  managed delivery / Resume, each distinct.
- Discovery tests: ranked queue of approved Drive creatives and reusable existing posts; each test is
  one campaign, one ad set, one ad (1:1:1) with its own daily budget, linked by a test id to its
  source, hypothesis and results; states Testing, Awaiting attribution, Ready to scale, Inconclusive,
  Stopped, Scaling; slots limited by the agreed test allocation in the same budget ledger.
- Decision loop: sync -> diagnose -> ranked typed plan -> deterministic validation -> execute through
  the existing executor -> evaluate later. Profit maths: contribution, max CPP and min ROAS from offer
  economics; marginal check after each increase (the PHP 600 / PHP 200 / PHP 1,000 acceptance case).
- Ask Ads Pilot: right sidebar (drawer on mobile) on Home, Creatives, Campaigns; English and Taglish;
  history per brand and user; answers from real data with range, currency, last sync; commands become
  typed actions with targets and money effect; clear commands inside current authority run; changes to
  spending authority show old/new/scope/effective time and need the owner's confirm click.
- Notion Brain: RD shares a parent page with a Notion integration; Ads Pilot creates or reconnects
  Offer economics, Research and playbook, Decisions and outcomes, Daily summaries; upserts by stable
  ids, queues failed writes, aggregates only; lessons retrieved before decisions.
- Video study: RD's links -> browser review on the Mac -> paraphrased notes with timestamps, tactics
  as hypotheses with evidence strength, conflicts, proposed skill updates (non-executable guidance only;
  anything touching permissions or limits needs RD).
- Worker: one Autopilot leader per brand via a durable lease, heartbeat, checkpoints, cadence
  (delivery check 5–15 min, insights 30 min, review hourly when new evidence, daily plan at the account
  day boundary, daily report), Offline shown when the Mac is asleep.

## Non-goals / anti-goals

- No live spend, activation or policy without RD's explicit action in the product. Tests and demos
  use the demo adapter and simulated spend only.
- Never touch campaigns outside the scope RD selects; never assume existing unmanaged ads are in scope.
- No raw Meta token, SQL, shell or HTTP tool for the model; chat output is a typed action validated
  in code, never executed directly.
- No automated YouTube discovery or scraping; nothing downloaded; never "watched" from a title.
- No customer-level data to Claude or Notion; aggregates only.
- The agent never raises RD's total budget by itself.

## Approach

Build on what exists instead of new parallel systems:

| Need | Reuse |
| --- | --- |
| Spend authority | `policies` / `policy_versions` (mode autopilot, actions, envelopes, experiment allocation) |
| Never allocating money twice | `reserveBudget` (advisory lock per tenant+currency, owner row lock, unique proposal) |
| 1:1:1 test launch | Launch from folder batch with one item (`schedule_batches` kind `discovery`), its publish/readback path and existing-post reuse |
| Approval without a click per test | new Autopilot approval of a folder batch, allowed only when the policy is autopilot with `launch_test` and the test fits the agreed allocation (like `matchingStandingAuthorization`) |
| Executing changes | proposals + `executeProposal` (pause, resume, change_budget), readback, idempotent jobs |
| Stop controls | `stopAutomation` / `resumeAutomation` / `startEmergencyPause` |
| Model calls | agent runtime roles with typed zod outputs and fixtures in demo/CI |
| Learnings | `media_learnings` (versioned per brand) |

Alternatives considered: a separate "autopilot engine" with its own ledger (rejected: two ledgers can
allocate the same money twice), and letting the chat model call Meta adapters directly (rejected by the
brief's safety rules).

## Data model (migration 0011)

- `autopilot_settings` (brand): status (off/running/paused/stopped), scope (account ids, campaign ids,
  offer ids, creative sources), goal event, test budget per test (minor, currency), test allocation
  (minor), max days and max spend per test, review horizon, conversion lag hours, min evidence,
  suppress_replacements_until, policy_version_id it runs under, started_by/at.
- `offer_economics` (offer, versioned): revenue per order, refunds %, COGS, payment fees, fulfilment,
  desired contribution per order, source, effective date, approved_by; derived max CPP and min ROAS.
- `discovery_tests`: test id, brand, account, offer, source (library asset / video / post id),
  hypothesis, why it earned a slot (rank reasons), batch id, campaign/ad set/ad Meta ids, daily budget,
  max spend, started_at, state, evidence snapshot, next review, decided_at.
- `discovery_queue` view/table: candidate key (asset version / post / context), rank, reasons, status.
- `autopilot_decisions`: brand, kind, targets, hypothesis, baseline window, old/new values, budget
  change, expected outcome, evidence, policy version, status, next evaluation, outcome (filled later),
  notion page id.
- `chat_threads`, `chat_messages` (brand, user), `chat_actions` (typed action, targets, money effect,
  status, idempotency key, job id, result).
- `notion_links` (brand: token ref, parent page, database ids, last sync), `notion_outbox` (upserts
  queued with stable keys, attempts, last error).
- `study_videos` (brand, YouTube id, url, title, channel, published, duration, status, skip reason,
  transcript coverage, reviewed_at), `study_notes`, `study_tactics` (claim, evidence strength,
  status hypothesis/testing/supported/contradicted/retired, sources), `skill_proposals`.
- `worker_leases` (name, holder, expires_at) for the Autopilot leader.

## Decision rules (deterministic, in code)

- Contribution = net sales - variable non-ad costs - ad spend. Max CPP = contribution per order
  before ads - desired contribution per order. Min ROAS = revenue basis / max CPP.
- Missing economics -> use RD-approved CPP/ROAS targets, label "profitability unverified", ask once.
- A test is never judged before its conversion lag has passed; zero purchases in the first hours is
  not a stop; it stops at its approved max spend even if evidence is incomplete.
- Ready to scale needs min purchases, CPP <= max CPP, ROAS >= min ROAS, matured window.
- Marginal check after an increase: (extra purchases, extra contribution) vs extra cost on comparable
  matured windows; if contribution is negative -> hold (and reverse when the policy allows).
- Every write re-checks stop state, data age and the ledger immediately before calling Meta.

## Build order

1. Migration 0011 + profit maths + offer economics + settings.
2. Discovery queue, 1:1:1 test launch with Autopilot approval, test states, slot accounting.
3. Decision loop job + leader lease + cadence; scaling, hold, reverse; decisions log.
4. Autopilot panel on Home.
5. Ask Ads Pilot sidebar: threads, typed actions, confirmations, receipts.
6. Notion Brain: connect, create databases, outbox sync, lesson retrieval.
7. Video study: links, browser review worker, notes, tactics, skill proposals.
8. Multi-day simulation, acceptance cases, docs (startup/stop guide, CLI), screenshots, report.

## Needs from RD before live use

- Notion: create an internal integration, share one parent page with it, put its token in the
  Ads Pilot env (never in chat).
- Offer economics or CPP/ROAS targets per offer (asked once, in the chat).
- Agreement of the first policy in the chat, then "Start Autopilot" on Home.
