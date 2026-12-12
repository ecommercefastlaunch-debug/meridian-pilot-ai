# The daily cycle: setting up Duet and turning it on

The daily cycle replaces the old 24/7 Autopilot loop. Once a day, Duet (a Claude scheduled agent on your
Claude account) makes a plan for each ad account at noon. You review it in the app from 8 PM. At 10 PM the
app runs what you did not disapprove, inside the limits you agreed. Nothing else changes your ads.

- Times are Manila time (Asia/Manila).
- Duet only supplies the clock and the noon choice. The app owns every rule, every amount and every call to
  Meta. Duet cannot approve, disapprove or edit anything, and it cannot change limits or settings.
- If Duet misses a call, nothing runs for that slot. The Autopilot page shows the slot as missed.
- Installing this change turned nothing on. The cycle stays off until you turn it on and authorize an
  ad account.

Spec: [the design](superpowers/specs/2026-12-12-autopilot-daily-cycle-design.md).

## The day at a glance

| Manila time | Duet calls | What the app does | Can it change ads? |
| --- | --- | --- | --- |
| 12:00 AM, 6:00 AM, 6:00 PM | `refresh_data` | Reads your ad accounts from Meta, checks tracking, copies to Notion. At 6 PM it also re-checks tonight's plan. | Never |
| 8:00 AM | `publish_morning_summary` | Writes the morning summary (yesterday's spend and results, what last night's plan did). | Never |
| 12:00 PM | `refresh_data`, then `cycle_status`, `get_decision_evidence` and `submit_plan` | Fresh data, then the evidence and the moves the rules allow today. Duet picks moves; the app checks and prices them and stores the plan. | Never |
| 8:00 PM | `publish_evening_review` | Publishes the plan for your review and tells you in the app. | Never |
| 10:00 PM | `run_cutoff` | Closes review and runs what you did not disapprove. | Yes, only here |
| 11:00 PM | `run_daily_learning` | Looks again at past changes whose results are now in, writes the day's summary, and queues the day's research. | Never |

Review lasts until 10 PM, or two hours after the plan was published if that is later. It never lasts less
than two hours. Pending actions run at 10 PM unless you disapprove them.

## 1. Reconnect the connector (once)

The connector needs a new permission, "Run the daily cycle".

1. In Claude, open Settings, then Connectors. Remove the old "Ads Autopilot" connector.
2. Add a custom connector. Name: `Ads Autopilot`. URL: `https://<your app domain>/api/mcp`
   (for staging: `https://meta-ads-autopilot-staging.vercel.app/api/mcp`). The URL must end in `/api/mcp`.
3. Claude opens the app's consent page. Sign in as the owner. Tick the brand, for example OGIMI.
4. Tick **Run the daily cycle**. It is not ticked for you.
5. Click **Allow**.

Only an owner of the brand can run the cycle tools. An approver, operator or viewer connection is refused
with "Only the brand owner can run the daily cycle".

## 2. Create the eight Duet routines

Create each one in Duet as a recurring routine: every day, at the time shown, time zone Asia/Manila.
Copy the text exactly. Each text names one brand and only the tools that routine may use.

These texts use the brand name OGIMI. Use the brand's full name exactly as the app shows it. The tools
match the full name only (capital letters and extra spaces don't matter), so "OGI" or a shortened name is
refused.

**12:00 AM refresh** (every day, 12:00 AM Asia/Manila)

```text
At 12:00 AM Asia/Manila every day, call the Ads Autopilot tool refresh_data for brand OGIMI. Do not call any other tool. Report the result.
```

**6:00 AM refresh** (every day, 6:00 AM Asia/Manila)

```text
At 6:00 AM Asia/Manila every day, call the Ads Autopilot tool refresh_data for brand OGIMI. Do not call any other tool. Report the result.
```

**8:00 AM morning summary** (every day, 8:00 AM Asia/Manila)

```text
At 8:00 AM Asia/Manila every day, call the Ads Autopilot tool publish_morning_summary for brand OGIMI. Do not call any other tool. Report the result.
```

**12:00 PM refresh and noon plan** (every day, 12:00 PM Asia/Manila)

```text
At 12:00 PM Asia/Manila every day, do the noon plan for brand OGIMI using only these Ads Autopilot tools: refresh_data, cycle_status, get_decision_evidence and submit_plan. Do not call any other tool.
1. Call refresh_data for brand OGIMI.
2. Call cycle_status for brand OGIMI. Take the ad account ids from its accounts list where authorized is true.
3. For each of those accounts, call get_decision_evidence for brand OGIMI and that account.
4. For each account, choose moves only from that account's allowedMoves. Use the evidence, the economics, the tests ledger, the prior lessons and the media-buyer guidance it returns. Never invent a move id, an amount or a target. Choosing no moves is fine when the evidence is thin.
5. Call submit_plan once per account, for brand OGIMI, with that account id, a one-sentence summary in plain English, and the move ids you chose (at most 12). Do not call it again for an account that already has a plan today.
Report, per account, which moves you chose and why, and anything submit_plan rejected.
```

**6:00 PM refresh** (every day, 6:00 PM Asia/Manila)

```text
At 6:00 PM Asia/Manila every day, call the Ads Autopilot tool refresh_data for brand OGIMI. Do not call any other tool. Report the result.
```

**8:00 PM publish for review** (every day, 8:00 PM Asia/Manila)

```text
At 8:00 PM Asia/Manila every day, call the Ads Autopilot tool publish_evening_review for brand OGIMI. Do not call any other tool. Report the result.
```

**10:00 PM cutoff** (every day, 10:00 PM Asia/Manila)

```text
At 10:00 PM Asia/Manila every day, call the Ads Autopilot tool run_cutoff for brand OGIMI. Do not call any other tool. Report the result.
```

**11:00 PM learning** (every day, 11:00 PM Asia/Manila)

```text
At 11:00 PM Asia/Manila every day, call the Ads Autopilot tool run_daily_learning for brand OGIMI. Do not call any other tool. Report the result.
```

Good to know:

- Calling a tool twice is harmless. A repeat call for the same slot returns the first result or finishes
  what was left. Nothing is sent to Meta twice.
- A call outside its window is refused with the reason, for example "The cutoff opens at 10:00 PM Manila
  time." Nothing happens.
- The windows: refresh until the next refresh; morning summary 8 AM to noon; noon plan noon to 8 PM;
  publish 8 PM to 11:59 PM; cutoff from review close to 11:59 PM; learning 11 PM to 8 AM.
- Duet's calls are expected to land a few seconds after the minute (not yet checked with Duet). If the
  8 PM call was a little late, review closes a little after 10 PM, and a 10 PM call that comes up to two
  minutes early waits for it. If the plan was
  published much later (say 9:30 PM), the 10 PM call leaves it alone. Press **Run approved actions now** on
  the Autopilot page once review has closed, before 11:59 PM. Otherwise it expires unsent.
- How long the 10 PM reply takes: up to about 2 minutes of waiting for review to close (only when the 8 PM
  call was late), then the sending. The clock for both starts when the call arrives: after about 4 minutes
  in all, the run stops taking new actions, finishes the one it is sending, and answers. So Duet may show
  the reply up to about 5 minutes after 10 PM. Most nights it is much quicker.
- If a big plan doesn't finish in that time, the reply says "Stopped before the time limit", with how many
  actions were not sent yet, and the app shows you an alert saying the same. That is a partial run: what was
  sent stays sent, and the rest waits. Call `run_cutoff` again or press **Run approved actions now** before
  11:59 PM, and it sends only the rest.
- Duet may ask you to allow `run_cutoff`. That is expected: the tool is honestly marked as one that changes
  things (it pauses ads and changes budgets on Meta), and the app does not try to get around Duet's own
  approval step. Allowing it is your choice.
- If Duet keeps asking you to allow `run_cutoff`, keep the daily cycle on, with its authorization. Each
  night after review closes (10 PM), the owner presses **Run approved actions now** on the Autopilot page,
  before 11:59 PM. If the cycle is off, nothing runs at all, and that button sends nothing either.

## 3. Check Duet before going live (spec section 16)

Do this after the connector is reconnected and before you turn the cycle on. Both checks are harmless: the
cycle is still off, so nothing can run.

1. One recurring routine that calls `cycle_status` every hour for 3 hours:

   ```text
   Every hour for the next 3 hours, call the Ads Autopilot tool cycle_status for brand OGIMI. Do not call any other tool. Report the result.
   ```

2. One routine that calls `run_cutoff` while the daily cycle is off, once at 10:05 PM (inside the cutoff's
   window, so it tests the "cycle off" path, not the time window):

   ```text
   At 10:05 PM Asia/Manila today, call the Ads Autopilot tool run_cutoff for brand OGIMI. Do not call any other tool. Report the result.
   ```

   Expected reply: a result with an empty plans list. With the cycle off there is no plan, so nothing is
   sent.

Record what happened:

| Check | Date | Calls that ran (times) | Did Duet ask for approval? | Result text | Notes |
| --- | --- | --- | --- | --- | --- |
| `cycle_status` every hour, 3 times | | | | | |
| `run_cutoff` with the cycle off | | | | | |

If Duet asked for approval on `run_cutoff`, follow the last point of section 2: the cycle stays on, and the
owner presses **Run approved actions now** each night after review closes.

## 4. Turn it on

On the brand's **Autopilot** page (owner only):

1. Open **Setup**. Save your **Limits** and **What an order is worth** for the offer, if you have not.
2. In **Account authorizations**, fill in **Authorize this account** for the ad account. This is your
   spending grant, so nothing is filled in for you:
   - **What the 10 PM run may do**: pause ad sets that lose money, lower budgets, resume paused winners,
     raise budgets of winners, launch new tests, schedule tests for a later start;
   - **Existing campaigns it may change**. Leave all unticked to allow only the campaigns Autopilot manages;
   - **Daily budget**, in the account's currency: the most all of tonight's changes may add up to each day;
   - **Each test, a day**, for example PHP 300;
   - optional stop conditions: **Stop above cost per purchase** for **this many days** (1 if left empty),
     **Stop below ROAS**. They are checked every noon on the account's managed ad sets combined, on
     matured days only: cost per purchase above the stop on each of the last N matured days, or ROAS
     below the stop from the day the authorization was saved. On a breach the plan offers only pauses
     of the managed spend, with the reason ("Stopped: cost per purchase above PHP 400.00 for 2 days"),
     and no budget increase, resume or new test until results recover or you change the authorization.
     Saving the authorization again restarts the ROAS count;
   - **Last day it lasts**. The 10 PM run stops after it.

   Press **Save authorization**.
3. Press **Turn on the daily cycle**.

The account must be on Manila time. Otherwise the page says "Daily cycle needs a Manila-time account".
"Live" means the cycle is on and at least one account has an active authorization.

The brand's **Settings, Automation** page offers only Observe and Approval. Brand-wide Autopilot is gone:
the account authorization above is the only standing grant, and outside the 10 PM run every change
(the media buyer, rules, the MCP connector, the chat) waits for a person's approval.

Testing money is 20% of the managed daily budget, at PHP 300 per test (1 campaign, 1 ad set, 1 ad). At
PHP 5,000 a day that is PHP 1,000 for tests: 3 tests and PHP 100 left unassigned.

## 5. Every day

- From 8 PM, open the **Autopilot** page. It opens on tonight's plan, with a countdown.
- Each action is a card: what, where, why, before and after, and the budget effect. Approve, disapprove,
  or do nothing. Doing nothing means it runs at 10 PM.
- **Approve all** and **Disapprove all** work on the whole plan. You can change your mind until review
  closes. After that the plan is locked.
- A disapproved action does not run tonight, and neither does anything it pays for. The noon plan cannot
  bring it back the same day.
- You can review in the floating chat too ("approve all", "disapprove the pause"). Approving there needs
  your Confirm.
- Any change you make yourself (page, chat or emergency stop) wins: pending actions on that object are
  dropped with the reason.

### The chat runs on your Mac

The floating chat answers through the Claude Code CLI on your Mac (`CHAT_PROVIDER=mac_cli`, the default,
also in demo). The Mac worker runs `claude` with these flags:

```text
claude -p --output-format json --tools "" --no-session-persistence --strict-mcp-config --setting-sources "" --system-prompt <the system text>
```

The message goes in on stdin. The CLI gets no tools, no saved session, no MCP servers and no settings
files, and only a minimal environment (no app secrets). These flags were checked live on Claude Code
2.1.325 on December 12, 2026.

- When the Mac is offline or asleep, the chat says: "Your Mac is offline, so I can't answer right now. You
  can still approve or disapprove tonight's plan on the Autopilot page." It never switches to the paid API
  on its own. The API is used only if you set `CHAT_PROVIDER=api`.
- Signing in to Claude on the Mac is your step: run `claude login` once in Terminal on the Mac.
- The 10 PM run does not need the Mac. It runs on the server.

### Research and media-buyer guidance

- At 11 PM learning queues the day's YouTube research (up to 10 videos; 50 once at the start). The Mac
  studies them with its Claude CLI. It needs `YOUTUBE_API_KEY` on the server.
- If some videos were skipped (no transcript, a sign-in wall), the shortfall is topped up at the next
  11 PM learning slot. To do it by hand on the Mac: `npm run research -- --brand <brand id> --daily`.
- Research proposes changes to the media-buyer guidance. Safe wording changes are promoted on their own;
  anything else waits. Because the guidance is shared by every brand, only a workspace admin who is also an
  owner of the brand can promote or roll back a version. Guidance can never widen what the rules allow.

### Notion

Notion only gets totals, never customer data. Existing Notion databases are only ever added to: the app
never changes a column's type, renames or deletes one. So older databases may still show columns the app
no longer fills: **Next check**, **Result** and **Source** in Decisions, and **Effective** in Offer economics.
The outcome text now goes in a new **Outcome summary** column. You can hide the old columns in Notion.

### What it looks like

Review open (8:45 PM, demo data): [desktop](screenshots/cycle-review-desktop.png),
[phone](screenshots/cycle-review-phone.png). After the cutoff: [desktop](screenshots/cycle-after-desktop.png),
[phone](screenshots/cycle-after-phone.png). There, tonight's plan card (two actions ran, with receipts) is
seeded demo data, not a real run, and so are the Activity days marked "Ran". The oldest Activity day is a real
cutoff on the demo data. It sent nothing, so it shows "Finished, nothing sent". On the phone shots the bottom
menu and chat button are hidden for the full-page capture. Setup
(authorizations, limits, offer numbers, stops, Notion, research, guidance):
[desktop](screenshots/cycle-setup-desktop.png), [phone](screenshots/cycle-setup-phone.png).

## 6. Emergency stop

| You want | Do this | What happens |
| --- | --- | --- |
| Nothing new tonight, ads keep running | **Pause the daily cycle** on the Autopilot page | Tonight's actions are skipped with "The daily cycle is paused". Duet's calls still refresh and report. |
| Block every change now | **Stop automation** in the menu (top right, with Settings and Sign out) | Queued changes are cancelled, tonight's pending actions are dropped, every write is refused until you lift it. Ads keep running as they are. |
| Ads off on Meta | **Stop managed delivery** in Setup (type STOP) | Asks Meta to pause every managed campaign, and reads each one back. |
| Duet off | Pause or delete the routines in Duet, or remove the connector | No calls, so nothing runs. The page shows the slots as missed. |

## 7. Rollback

1. Turn the cycle off (**Pause the daily cycle**) and pause the Duet routines.
2. Redeploy the previous build in Vercel (Deployments, the previous production deployment, Promote).
3. Then, only if you also want the tables gone, run `migrations/rollback/0013_down.sql` against the
   database. It deletes the cycle's plans, runs, authorizations, research and guidance history. It does
   not restart the old loop: old routines stay stopped and the brand policy stays in approval mode
   (brand-wide Autopilot can no longer be turned on).

## 8. What was checked here, and what depends on you

Checked here on December 12, 2026, with the simulated Meta adapter and the simulated clock. No real Meta
account, no spend.

| Verified here | How | Count |
| --- | --- | --- |
| A full Manila day through the connector, the way Duet calls it: 12 AM, 6 AM refresh, 8 AM summary, noon refresh and plan, 6 PM refresh, 8 PM publish, review in the app, 10 PM cutoff, 11 PM learning | `tests/41-cycle-day.test.ts` | 7 cases, all pass |
| Only the 10 PM cutoff writes to Meta, one write per action (one 1:1:1 launch per test); every other routine only reads | same file, counting every Meta read and write | 3 actions ran, 3 sets of writes, 0 writes from other routines |
| No response means pending actions run; a disapproved action is skipped | same file | pass |
| Duet unavailable: no calls, the missed slots are listed, nothing runs and Meta is not even read | same file | 5 missed slots at 11:59 PM, 7 after midnight, 0 Meta calls |
| The midnight boundary: an 11:50 PM cutoff belongs to that day; a 12:10 AM refresh belongs to the next day; a test starting 12:20 AM reserves its money on that account day | same file | pass |
| Every routine called twice. The first two 10 PM calls arrive at the same moment, on a plan nothing was sent for yet: each action is sent exactly once, and later calls send nothing more. One run per slot | same file | pass |
| The 10 PM run stops taking new actions at its time limit, says how many were not sent, and the next call sends only those | `tests/34-cycle-cutoff.test.ts` | pass |
| An increase whose funding pause Meta asked to wait is never sent unfunded: it waits, runs after the pause, and is skipped (or expires) with the reason if the pause never runs. A finished plan with an unconfirmed change never says "nothing sent" | `tests/34-cycle-cutoff.test.ts`, `tests/35-cycle-learning.test.ts` | pass |
| A chat budget change during the cutoff waits for the cycle lock (two real database connections), drops nothing already sent, and is made against the new budget | same file | pass |
| The 6 PM refresh (and the housekeeping it queues) launches nothing | same file | pass |
| The whole test suite, types, the build and the browser tests | `npm test`, `npm run typecheck`, `npm run build`, `npx playwright test` | Types clean. Build passes. 532 tests in 42 files: the first full run had 1 failure in an older 24/7 Autopilot test (`tests/22`, timing-dependent), which passed alone twice and in the next full run (532 of 532). Browser tests: 27 of 28 on the full run; the one known flaky phone test passed when run alone |

| Depends on you (not checked here) | What to do |
| --- | --- |
| Duet routines running every day, and whether Duet asks before `run_cutoff` | Sections 2 and 3 |
| Reconnecting the connector with "Run the daily cycle" | Section 1 |
| A Meta login with `ads_management` for real changes (staging is read-only) | Meta app setup in [deployment](deployment.md) |
| `YOUTUBE_API_KEY` on the server, for research | Vercel environment variables |
| `NOTION_TOKEN`, for the Notion Brain | Vercel environment variables, then the Mac worker install |
| The Claude CLI signed in on the Mac (`claude login`) | Terminal on the Mac |
| Saving the account authorization and turning the cycle on | Section 4 |

## Known limits of the demo

- In the demo, the app's own clock can be moved (the simulated clock). The send step's "is the data fresh"
  check still reads the real clock, and syncs stamp the real clock. So in the demo, a data-age check can
  pass that would fail in simulated time. Production is not affected: there both clocks are the real clock.
  The full-day test runs on a simulated day before today, so both checks see the data the day's refreshes
  just read; the checks themselves are unchanged.
- For the same reason, in the demo a budget increase's reservation is dated by the real clock's Manila
  date. A test launch is dated by its start in the account's time zone.
- The media-buyer guidance (`skill_versions`) is one set for the whole installation, not one per tenant: a
  version promoted by one workspace admin is used by every brand's noon plan. With a single tenant (RD's
  setup) this changes nothing; a second tenant would share it.
