# Ads Pilot Autopilot: how to start, steer and stop it

> **Replaced by the daily cycle.** The 24/7 loop described below no longer runs. There is no timer on the
> Mac or on Vercel any more: Duet calls the app at fixed Manila times, Duet makes one plan per account at
> noon, you review it from 8 PM, and only the 10 PM run changes ads. **Start Autopilot** and **Pause
> Autopilot** are now **Turn on the daily cycle** and **Pause the daily cycle**, and they need an account
> authorization. Recurring chat instructions ("every morning at 9...") are retired; the chat points you to
> the daily plan. Set it up with [the daily cycle guide](daily-cycle.md). The limits, offer numbers, Notion
> Brain and video study below still apply.

Autopilot is the 24/7 media buyer. It finds new creatives, runs each one alone as a small test, scales
the winners, and stops the ones that don't pay for themselves. It works only inside limits the owner
agrees on the **Autopilot** page. Every change goes through the same checks as a person's: stop state,
data age, policy, cooldowns and the budget ledger, with a read-back from Meta afterwards.

It runs on the Mac worker. When the Mac is off or asleep, Autopilot does nothing, and the page says when
it last checked.

## Before the first start (owner)

1. **Limits you agree** on the Autopilot page:
   - the ad accounts, offers and markets it may use
   - the total daily budget and the reserve it never touches
   - the testing budget per day, the budget per test, the max spend per test, and the test length in days
   - the scale step (default 20%) and the purchases needed before scaling
2. **What an order is worth**, for each offer: price, product cost, fees, shipping and the profit you want
   per order. Ads Pilot works out the highest cost per purchase that still makes that profit. For example,
   PHP 600 before ads minus PHP 200 profit wanted gives a limit of PHP 400 per purchase. Without these
   numbers it says "profitability unverified" and does not scale.
3. Press **Start Autopilot**. This saves a policy version that covers new tests and budget steps inside
   these limits only. Changing a spending limit later pauses Autopilot until you start it again.

Your workspace's daily limit still caps everything. Autopilot never raises its own limits.

## Every day

- **Autopilot page**: the full view, with tests and winners, the decisions log (each with its evidence and
  its next check), and the controls.
- **Ask Ads Pilot** is the round button near the right edge of every page. It starts closed.
  - Drag it anywhere; a drag never opens it. It remembers the spot on this device. With the keyboard:
    Alt + arrow keys move it, Alt + Home puts it back.
  - Click or tap it to open the chat beside it. Escape or Close shuts it; the conversation and any
    pending results stay when you close it or move to another page.
  - Opening, closing or dragging it never changes anything. Only Send and the Confirm buttons do.
  - It uses the ad account and dates chosen in the top bar, and the creative open on the Creatives page.
    Each action keeps the account it was asked for, even if you switch accounts before confirming.
- What you can say (English or Taglish):
  - A question, such as "Which creatives should I test next?": an answer, with the ranked creatives and the
    evidence for each. Nothing changes.
  - A one-time order, such as "Test this creative at ₱300/day" (with the creative open): one campaign,
    one ad set and one ad, inside the testing budget. Above your per-test cap it tells you the cap; with no
    cap saved it asks for one. If the testing budget is full, the test is queued.
  - An ongoing instruction, such as "Every morning at 9 Manila time, find a new creative to test within my
    testing budget": a card with the amount, account, how often and when it stops. Nothing runs until the
    owner clicks **Confirm**. The card then shows the next run.
  - "Stop looking for new tests. Keep my current ads running.": starts at once. No new tests launch,
    queued tests won't start and the daily find-a-test job stops. Running ads keep delivering.
  - "What did you do today?": today's verified actions for the selected account, each linked to its record.
  - "Start three tests", "Stop all testing until Monday 8:00", "Pause Autopilot": start at once.
  - Raising a budget, changing limits, setting an offer's numbers or turning new tests back on comes back
    as a card with **Confirm**. Nothing changes until it is clicked.
  - Each card shows the real state of the work: queued, running, confirmed or failed.
  - Anything outside its list of actions is refused, whatever the wording.
- **Videos to study**: paste YouTube links on the Autopilot page or in the chat.
  - The Mac worker opens each video in Chrome like a viewer: YouTube's transcript panel and a few still
    frames. Then Claude writes the lesson.
  - Nothing is downloaded. It never searches for or picks videos.
  - A video behind a sign-in, bot check or age gate is skipped, and the reason is recorded.
  - Lessons become "ideas to test" inside your limits. They never raise a budget.
- **Notion Brain** (optional): copies decisions, daily summaries, offer numbers and video lessons to a
  Notion page. Notion is a notebook here: nothing written there changes spending.

## Stopping

| You want | Do this | What happens |
| --- | --- | --- |
| No new tests, current ads keep running | "Stop looking for new tests" in the chat | Nothing new launches, queued tests and the daily find-a-test job stop; running tests keep delivering |
| No tests at all for a while | "Stop testing until" on the page, or in the chat | Running tests pause at the next check; winners keep running |
| Autopilot to stop deciding | **Pause Autopilot** | Ads keep running exactly as they are; nothing new is started or changed |
| Ads off on Meta | **Stop managed delivery** (type STOP) | Asks Meta to pause every campaign Autopilot manages, then confirms each one |
| Everything frozen | Sidebar: cancel queued changes and block new ones | The global stop: every write is refused until you lift it |

Resuming after a pause needs the owner or an approver. Starting again after a limit change needs the owner.

## Setting up the Notion Brain (owner, once)

1. In Notion: Settings, Connections, then **Develop or manage integrations**. Create an internal
   integration named "Ads Pilot" with insert and update content permissions.
2. Put its token in the worker's environment as `NOTION_TOKEN`: in Vercel's env for the environment, then
   re-run `bash scripts/mac-worker/install.sh staging`. Never paste the token into the dashboard or a chat.
3. Make a page, for example "Ads Pilot Brain". In its ••• menu, choose Connections and add "Ads Pilot".
4. Paste the page link in **Notion Brain** on the Autopilot page.

Within 15 minutes the worker creates four databases there (Decisions, Daily summary, Offer economics,
Research) and starts copying. If Notion can't see the page, the panel says so.

## Video study needs, on the Mac worker

- Google Chrome installed. It opens a fresh profile with no sign-in.
- `ANTHROPIC_API_KEY` set for the worker (the same key as the other agents). In demo mode without Claude,
  videos are skipped with "Claude is not connected"; no lesson is invented.
- `STUDY_BROWSER_HEADED=1` shows the browser window while it works.

## Database

Migration `0011_autopilot_24_7.sql` adds the Autopilot tables. Roll back with
`migrations/rollback/0011_down.sql`; that removes Autopilot's history. Discovery batches stay, minus
their label, because their ads exist on Meta.

Migration `0012_floating_assistant.sql` adds the account each chat action is bound to, the "stop looking
for new tests" switch and the table of confirmed recurring jobs. It creates no job and changes no
spending. Roll back with `migrations/rollback/0012_down.sql` (roll back 0012 before 0011); that deletes
the recurring jobs.
