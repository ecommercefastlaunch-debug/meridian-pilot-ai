# Ads Pilot Autopilot: how to start, steer and stop it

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

- **Home** shows a compact Autopilot panel: the budget split, running tests and the latest decisions.
- **Autopilot page**: the full view, with tests and winners, the decisions log (each with its evidence and
  its next check), and the controls.
- **Ask Ads Pilot** (top right on every page) answers from the dashboard's own numbers. You can say:
  - "Start three tests": starts at once, inside the testing budget. Tests that don't fit wait in a queue.
  - "Stop all testing until Monday 8:00": starts at once. Running tests pause at the next check;
    winners keep running.
  - "Pause Autopilot": starts at once.
  - Raising a budget, changing limits, or setting an offer's numbers comes back as a card with
    **Confirm**. Nothing changes until the owner clicks it.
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
| No new tests for a while | "Stop testing until" on the page, or in the chat | Running tests pause at the next check; winners keep running |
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
