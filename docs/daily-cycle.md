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

Do this after the connector is reconnected and before you turn the cycle on. These checks are harmless: the
cycle is still off, so nothing can run, and a refresh only reads Meta.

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

3. Time one real refresh on staging, against the real ad account, before switching anything on. At 10 PM the
   cutoff reads Meta itself when the 6 PM data is too old, and it gives that read at most 2.5 minutes (less if
   the run has less time left). If the read does not finish in time, nothing that adds spend runs that night.
   The 2.5 minutes is an estimate (each insights report waits on Meta before it answers), not a measurement.
   Call `refresh_data` once and note how long it took from the call to the reply. If it took more than about
   2 minutes, tell the developer before going live.

Record what happened:

| Check | Date | Calls that ran (times) | Did Duet ask for approval? | Result text | Notes |
| --- | --- | --- | --- | --- | --- |
| `cycle_status` every hour, 3 times | | | | | |
| `run_cutoff` with the cycle off | | | | | |
| One real refresh on staging, timed | | | | | How long it took: |

If Duet asked for approval on `run_cutoff`, follow the last point of section 2: the cycle stays on, and the
owner presses **Run approved actions now** each night after review closes.

## 4. Turn it on

On the brand's **Autopilot** page (owner only):

1. Open **Setup**. Save your **Limits** and **What an order is worth** for the offer, if you have not.
   Enter the offer's real costs (price paid, refunds, product cost, payment fees, shipping, profit wanted
   per order) and tick **These costs are real**. Until you do, the offer shows "Profit unverified": the
   plan may still offer new tests for it, but nothing for it is ever raised or promoted.
2. In **Account authorizations**, fill in **Authorize this account** for the ad account. This is your
   spending grant, so nothing is filled in for you:
   - **What the 10 PM run may do**: pause ad sets that lose money, lower budgets, resume paused winners,
     raise budgets of winners, launch new tests, schedule tests for a later start, and **Test a second
     audience you already approved** ("Off: tests use a broad audience only."). That last box is off unless
     you tick it, also on every authorization saved before it existed. See "A second audience" in section 5;
   - **Existing campaigns it may change**. Leave all unticked to allow only the campaigns Autopilot manages;
   - **Daily budget**, in the account's currency: the most all of tonight's changes may add up to each day;
   - **Each test, a day**, for example PHP 300. This amount belongs to this account only; another account
     can use a different one;
   - **Keep unassigned, a day**: the part of the daily budget no change may use (0 keeps nothing back). It
     belongs to this account only;
   - optional stop conditions: **Stop above cost per purchase** for **this many days** (1 if left empty),
     **Stop below ROAS**. They are checked every noon on the account's managed ad sets combined, on
     matured days only: cost per purchase above the stop on each of the last N matured days, or ROAS
     below the stop from the day the authorization was saved. On a breach the plan offers only pauses
     of the managed spend, with the reason ("Stopped: cost per purchase above PHP 400.00 for 2 days"),
     and no budget increase, resume or new test until results recover or you change the authorization.
     Saving the authorization again restarts the ROAS count;
   - optional **Most it may spend in total from today until the last day**: a hard cash ceiling. Nothing new
     that adds spend is offered or sent unless the worst case (spend so far, plus 175% of each managed daily
     budget for every day left) still fits. Meta may spend up to 175% of a daily budget on any one day, so
     that is what each day is counted at. The total counts from the day the authorization is saved; saving
     again starts a new total (the form shows what was spent under the current one, and is never prefilled,
     so leaving the field empty saves no total limit). It counts only what Ads Pilot manages. Other campaigns
     in this account are outside it;
   - **Last day it lasts**. The 10 PM run stops after it. Winners stop on the last day of the authorization
     they were promoted under. A new test also needs it: no test runs past it (see "When a test starts and
     ends" in section 5). With no last day the plan offers no new test and says "A new test needs the last
     day of your authorization, so it ends on time. Set one in Setup". A test needs at least three whole days
     (72 hours) from its start, 10:30 PM on the plan's day, to the last day's end; with less, the plan offers
     none and says "Too close to the last day of your authorization to finish a test".

   Press **Save authorization**.

   In **Limits**, **Days per test** is 3 to 30 (a test needs three days to be judged; the form and the server
   both refuse less). A value under 3 saved before this change offers no test and says "Days per test is under
   3; set it in Limits".

   In **Limits**, **Creatives to test** says where new tests come from: **Approved files from Drive**,
   **Existing Page posts** (both ticked unless you untick them) and **Instagram posts (reused as they are)**,
   which is off until you tick it. Only the owner can change them. Unticking one stops its creatives: they
   stay listed with '"Approved files from Drive" is switched off in Limits' or '"Existing Page posts" is
   switched off in Limits' and are not offered, a planned launch from it is removed at 6 PM and skipped at
   10 PM, and nothing new is prepared from it.

   Saving **Limits** says "Limits saved. The next noon plan uses them. Tonight's plan keeps the amounts it was
   made with, except that a planned test is removed at the next re-check if you changed Days per test or
   lowered Most one test spends; disapprove anything else you no longer want." The 6 PM re-check (and the one
   before the first 10 PM write) removes such a test with "Days per test changed after the plan" or "The most
   one test spends was lowered after the plan". What a post or an Instagram post needs
   is in [Creatives: published posts and Instagram](creative-library-and-launch.md#6-published-posts-and-instagram).
   Do not tick **Instagram posts** for a real account before the live check listed there: the way Ads Pilot
   builds an ad from an Instagram post has never been sent to Meta.

   An authorization saved before December 2026 has no test amount and no "keep unassigned" amount for the
   account. Until you save it again, the plan offers no new test ("Confirm the test amount for this
   account") and no budget increase, promotion or resume ("Confirm the reserve for this account"). Pauses
   and lowered budgets are still offered. Nothing is filled in for you.
3. Press **Turn on the daily cycle**.

The account must be on Manila time. Otherwise the page says "Daily cycle needs a Manila-time account".
"Live" means the cycle is on and at least one account has an active authorization.

The brand's **Settings, Automation** page offers only Observe and Approval. Brand-wide Autopilot is gone:
the account authorization above is the only standing grant, and outside the 10 PM run every change
(the media buyer, rules, the MCP connector, the chat) waits for a person's approval.

Testing money is 20% of the account's daily budget, at the account's own amount per test (1 campaign, 1 ad
set, 1 ad). At PHP 5,000 a day and PHP 300 per test that is PHP 1,000 for tests: 3 tests, and PHP 100 of the
testing money left over. The rest of the daily budget, minus what you keep unassigned, is for scaling
winners.

On staging (`APP_ENV=preview` without `ALLOW_ACTIVATION=1`) ads are never switched on. A test the 10 PM run
launches there stops at a paused draft that was read back from Meta, and the test then shows as stopped
("Paused before it delivered"). That is expected on staging.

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

### When a test starts and ends

The noon plan sets each new test's calendar. You never type a date, and Duet never sends one.

- **Start**: 10:30 PM Manila on the plan's day, 30 minutes after the 10 PM run. Results are daily, so there
  is no evidence yet for a better time; every test takes this earliest slot.
- **End**: whichever comes first: the start plus **Days per test** (Limits), or the authorization's last day.
  An end on the last day is that day's 11:59 PM (Setup saves the last day to the second; the test ends on the
  whole minute before it).
- A test needs at least three whole days (72 hours) between its start and its end. When the authorization's
  last day leaves less, no test is offered ("Too close to the last day of your authorization to finish a
  test"). With no last day, none either ("A new test needs the last day of your authorization, so it ends on
  time. Set one in Setup").
- **Planned spend**: the test's amount a day times its days.
- **Pause point**: **Most one test spends** (Limits), when that is less than the planned spend. A **Most one
  test spends** of 0 means "not set", never "no money". The test is paused once it has spent that much, and
  this is checked at the nightly run, not as it spends: the noon plan sees the spend so far and offers the
  pause, and the pause runs at 10 PM. So a test can pass its pause point by more than a day's spend: spend that
  reaches the point just after one noon is seen at the next noon and paused that night, about 34 hours of
  delivery later, and Meta can spend up to 175% of a daily budget on one day. Seen in the multi-day test
  (`tests/41-cycle-day.test.ts`) against the simulated Meta, which spent above the daily amount: a five-day PHP
  300 test with a PHP 1,200 pause point, started December 1 at 10:30 PM, had between about PHP 1,240 and PHP
  1,340 spent when the noon plan of December 5 offered its pause, and between about PHP 1,530 and PHP 1,620
  spent in all once the 10 PM run had paused it: above the card's planned spend of PHP 1,500, although it was
  paused a day early. The exact figures change from run to run of the simulator. These are the simulator's
  numbers; real Meta may deliver differently. After **End this authorization** no pause runs at all (see section 6). The
  account's **Most it may spend in total** counts the worst case: 175% of each daily budget for every day
  left.

The card of a new test shows its calendar on one line, for example:

```text
Dec 12, 10:30 PM to Dec 17, 10:30 PM Manila time · PHP 300/day for 5 days (PHP 1,500) · paused once PHP 1,200 is spent
```

The last part shows only when the pause point is less than the planned spend. Its reason ends with the same
calendar ("Starts Dec 12, 10:30 PM, ends Dec 17, 10:30 PM (Manila). PHP 300.00 a day for 5 days is PHP
1,500.00. It is paused once PHP 1,200.00 is spent, checked at the nightly run."). The card's title reads
"Schedule a test of …". You can still move the start on the card
(**Start (Manila time)**), but not earlier than 10:30 PM of the plan's day: an earlier one is refused with "A
test cannot start before 10:30 PM, 30 minutes after tonight's 10:00 PM run". The end, the planned spend and
the pause point are worked out again from the new start, by the same rules.

At 10 PM the run sends exactly the start and end you reviewed. It never moves a start. A launch the run
reaches less than 15 minutes before its start (for example a plan published late, or a slow night) is
skipped with "Its start time passed before it could be sent". One that reaches Meta less than 10 minutes
before its start fails with "Its start time was less than 10 minutes away when it was about to be sent, so
nothing was sent. The next plan can offer it again.". Either way nothing is made on Meta, and the creative is
offered again in the next plan.

### Which creative is tested

- Each creative is its own candidate, with one identity: a Drive video with one copy variant and one offer,
  or one post (Facebook or Instagram) and one offer. Two copy variants of one video are two candidates. The
  10 PM run sends exactly the creative that was planned: never another copy of the same video, never a copy
  written at launch.
- Disapproving a new test blocks every launch of that creative (any copy variant, offer or audience) for the
  rest of that day. A different post is not blocked. The next day's plan may offer it again.
- At 6 PM, and again just before the 10 PM run sends its first action, each launch is checked against the
  creative it was planned on, version included. A launch is removed or skipped when:
  - "The creative changed after the plan" (its copy was replaced, or the post's text, button, link or media
    changed);
  - "The post is no longer available", or "The creative is no longer available";
  - the copy no longer passes the claims check: "The copy no longer passes the claims check", or "The claims
    check asked a person to read this copy; the daily cycle does not approve it".
  At 6 PM the reason reads "No longer qualifies: <reason>. The next plan is made at …".
- A post (Facebook or Instagram) is also read once from Meta right before it is launched, read-only. If Meta
  asks Ads Pilot to wait, or is briefly unavailable, the launch waits ("Meta asked Ads Pilot to wait, or was
  briefly unavailable, so this was not sent yet. A later run before 11:59 PM can still send it.") and a later
  call the same night tries it again, as long as that is still at least 15 minutes before its start. If Meta
  refuses the read, the launch is skipped with "The post could not be checked with Meta, so it was not sent.
  The next plan can offer it again." (or "The Instagram post could not be checked with Meta, so it was not
  sent. The next plan can offer it again."): nothing is made that night. If part of that test already reached
  Meta on an earlier attempt, it is not skipped but left unconfirmed ("The post could not be checked with Meta
  after part of this test was created (<ids>); it will not be sent again. Check it in Ads Manager."), with its
  money held.
- Every other change the 10 PM run cannot send because of Meta shows one of these, with Meta's own words only
  in the action's receipt, never in the reason: "This could not be read on Meta, so nothing was sent. The next
  plan can offer it again."; "Meta refused a step of this action before anything was changed, so it was not
  sent. Meta's answer is in the receipt."; "Meta did not confirm this change. It may have applied, so it will
  not be sent again. Check it in Ads Manager."; and for a launch "The pre-launch checks did not pass, so
  nothing was sent to Meta. The receipt says which.", "Meta did not accept the ad, so nothing was switched on.
  Meta's answer is in the receipt." or "Not everything was created on Meta as approved, so nothing was
  switched on. Meta's answer is in the receipt.".
- A creative Meta refuses when the 10 PM run creates it (Meta saying the creative itself is invalid or against
  its policies; never a sign-in, permission or ad account problem, a request to wait, an outage or a lost
  answer) is not offered again while it is the same version, for up to 7 days: it stays listed with "Meta
  refused this creative on <date>; it is not offered again until its source changes or 7 days have passed".
  A new copy, or a changed post or Instagram media, is offered again at once; the same version is offered
  again 7 days after the refusal.
- Just before a launch is switched on, the run checks again for **Stop automation**, **Pause the daily
  cycle**, and a changed or ended authorization. If one happened while the launch was being created, nothing
  is switched on and it fails with, for example, "Automation stopped: the launch was created paused on Meta
  and was not switched on, so nothing can spend.". If Meta refuses a step of the switch-on, what was switched on is
  paused again ("Meta refused a step of the switch-on, so everything was paused again. Meta's answer is in the
  receipt."); a refused step before it says "Meta refused a step of this launch, so nothing was switched on.
  Meta's answer is in the receipt.". If pausing it again also fails, the test is left
  unconfirmed with its money held, and the reason names what may still be on: "This test was switched on, did
  not read back as approved, and pausing it again failed for <ad set …>; it may be live and will not be sent
  again. Check it in Ads Manager."
- A launch that failed or was skipped before anything reached Meta is withdrawn: no test, no schedule and no
  money is left behind. A launch whose answer from Meta was lost stays "Unconfirmed: check Meta" with its
  money held, as before (see "How a test is followed"). So does one whose Meta sign-in expired or was revoked
  during the switch-on calls; its launch alert says "Meta sign-in expired or was revoked while the launch was being
  switched on, so it could not be paused again: <ad …, ad set …, campaign …> may be on. Reconnect Meta in
  Connections and check Ads Manager now."

### A second audience

- The same creative is never planned twice with the same audience, today or on a later day.
- A creative already being tested (broad audience) can be offered once more, to ONE other audience. That
  audience must be one a person already approved in an audience test (Creatives, **Test new audience**) and
  that Meta already created in this account. This happens only when you ticked **Test a second audience you
  already approved** on the account's authorization. It is off by default and off for every existing
  authorization. With the box off, a planned second-audience test is removed at 6 PM and skipped at 10 PM.
- The second-audience test is its own test: one campaign, one ad set, one ad, at the normal test amount. Its
  result never changes the creative's own status, which follows the broad test only. A second-audience test
  that wins can be promoted like any winner, inside the same authorization and limits.
- Prospecting and retargeting results are counted apart.

### A plan made before this change was deployed (once)

A post launch planned before the deploy is compared against the post's new, more precise version. Where the
two differ, that one launch is removed once as "The creative changed after the plan" and offered again in the
next plan. This happens only on the first day.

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

### How a test is followed

A test the 10 PM run launches moves through these states. Only verified facts move it: what the launch read
back from Meta, the 10 PM run's own receipts, the ad set as the last refresh saw it, and the results
synced from Meta. The refreshes move it along; they never change anything on Meta.

| State | What it means | What moves it on |
| --- | --- | --- |
| Launching | The 10 PM run is creating it on Meta. | The launch is read back from Meta. |
| Scheduled | It is on Meta (campaign, ad set and ad), waiting for its start: 10:30 PM on the plan's day unless you moved it, with the end you reviewed. | Meta reports delivery. |
| Testing | It is spending. Its start is the ad set's start time. | Enough results, its approved limit, or a pause. |
| Awaiting attribution | Its window ended or its ad set was paused. Late purchases are counted for the "Wait for late purchases" hours before it is judged. | The wait ends, then it is judged. |
| Ready to scale | At least "Purchases to scale" purchases, cost per purchase within the limit and ROAS above the floor, after the wait for late purchases. | The plan offers a promotion once its first three full days have matured. |
| Scaling | The promotion ran at 10 PM and Meta read back the new budget and end date. | An increase is measured (next section), or the ad set is paused. |
| Stopped, inconclusive | Judged not worth more money, paused on Meta, or paused before it ever delivered. | Nothing. It is never restarted automatically. |
| Failed, unknown | The launch did not happen ("failed"), or part of it may be on Meta and needs a look in Ads Manager ("unknown"). Neither is ever sent again. | An unknown test becomes failed once a later sync shows nothing of it can spend. |

A test that should be paused (it lost money, or it reached its approved limit while it waits for room) is
offered as a pause in the noon plan. The pause itself only ever happens at 10 PM.

A test to a second approved audience moves through the same states on its own. Its reasons name the audience
("The test to <audience>: …"), and it never changes the state of the creative's broad test. When it wins, its
promotion names the audience too ("Promote <creative> (its test to <audience>) to scaling and raise it from
…").

### How an increase is measured

Every budget increase, including a promotion, is recorded once the 10 PM run has read the new budget back
from Meta. The record keeps:

- **The baseline, frozen at noon**: the last three full days before the change, counted in the account's
  time zone. A day counts only once its late purchases are in ("Wait for late purchases") and its numbers
  were fetched after that. With a 72-hour wait, a day counts from 12:00 AM three days later, that is 48 hours
  after the day ended. The change day itself is never used, because it mixes two budgets.
- **The review date**: the three days after the change day are compared with the baseline. The review is
  due at 12:00 AM once the last of those days has matured. With a 72-hour wait, a raise on the 7th is
  reviewed by the 12:00 AM refresh on the 13th. If the numbers for those days never arrive, the record
  expires with the reason, unmeasured.

A step is the smaller of **Increase per step** and **Largest single increase** (Settings, Automation),
because the 10 PM run refuses any change above the second. When no Largest single increase is set, no
increase or promotion is offered. A review needs at least your maximum cost per purchase in extra spend over
those three days. A step too small to measure is never offered: the plan holds it, says by how much it falls
short, and names both settings. For example, 20% of a PHP 300 test adds PHP 180 over three days, less than a
PHP 400 limit; 50% adds PHP 450, which barely clears it, so a larger test amount is the more reliable route.

While an increase is being measured, nothing else changes that ad set's budget. The review gives one of
five verdicts. The plan, the 11 PM learning, the morning summary and the action card all show this same
verdict:

- **Increase allowed**: the extra spend brought extra purchases within your cost per purchase limit and
  added profit. The next step can be offered once three new full days qualify.
- **Hold**: the evidence is not clear enough, or the extra purchases cost too much. No further increase.
- **No further increase**: the extra spend brought no extra purchases, so there is no extra cost per
  purchase to report. It is also the verdict for an increase that lost money when **Undo an increase that
  lost money** is not ticked.
- **Reverse**: it lost money, and you ticked **Undo an increase that lost money** in Limits.
- **Profit unverified**: the offer's costs are not entered as real, so it cannot be judged.

After a hold, a reversal, a "no further increase" or an expired record, that ad set is never raised
automatically again. A budget you change by hand is not measured.

A reversal is offered only when the verdict was **Reverse** and the budget is still exactly what the
increase set. It goes back to the amount Meta confirmed before the increase. If anyone changed the budget
since, nothing is restored.

A promotion also moves the ad set's end date to the last day of your authorization, so a winner keeps
running after its test window. Without a last day, no promotion is offered. Winners stop on the last day of
the authorization they were promoted under: saving a new authorization does not restart them, and the plan
shows each one as ended.

### Decision records

Every decision the cycle makes leaves a record, whether it ran or not. Records are kept in
`autopilot_decisions` under these keys (`src/cycle/records.ts`):

| Key | Written when |
| --- | --- |
| `cycle:<action id>` | A change ran, or a later read-back settled an unconfirmed change as run |
| `cycle-not:<action id>` | An action did not run: you disapproved it, the 6 PM re-check removed it, or the 10 PM run skipped, cancelled, expired or failed it |
| `cycle-hold:<account>:<date>:<target>` | Noon held something (the target is the ad set, test or candidate) |
| `cycle-omit:<account>:<date>:<move id>` | An allowed move the plan did not choose, or chose and then refused |
| `cycle-omit:<account>:<date>:refused:<hash>` | Duet sent an id that was not an allowed move (only a hash is kept, never the text) |
| `cycle-test:<test id>:<judged or retired>` | A test was judged, or retired (paused on Meta, its creative marked tested) |
| `cycle-day:<account>:<date>` | No plan was made that day: "No plan was made: the noon call did not arrive", or "Automation was switched on after noon, so no plan was due" |

A record is never an action. Nothing reads a record to decide what runs, so a hold, an omitted move or a
refused id can never be submitted, approved, sent, or have money reserved for it. Records are written inside
the routines Duet already calls (noon, 6 PM, each refresh, 10 PM, 11 PM, 8 AM). If one cannot be saved, the
routine carries on with the same result and an alert says "A decision record was not saved".

A record of an action that did not run keeps your choice: approved or disapproved, in the app or in the
chat, and when. If nobody chose, it says so: on Campaigns that reads "No one disapproved it before the review
closed". A record never keeps a person's name.

Where you see them: **Held today** on Autopilot, the **Evidence** section on each campaign's page ("See
evidence" under the campaign's line on Campaigns), and the chat ("Why was … held today?"). Holds, moves that
were not chosen or did not run, and the cost per purchase limit are shown to owners only. A member sees what
ran and what will run. The Evidence section shows a campaign's last 10 records.

### Edits made outside Ads Pilot

Four times a day, each refresh reads Meta's account activity log for every managed account, after the day's figures
(at most 10 pages of the log per refresh). It is read only after that account's figures synced in the same refresh:
when they fail or are deferred, the log is not read that time, no attempt is recorded, and Connections does not
change. Ads Pilot also keeps a journal of every change it sends to Meta itself. An
entry in Meta's log that no journal row explains is an edit made outside Ads Pilot. The matching rules, the
permissions and what Meta's log does not promise are in
[Meta capabilities, "Account activity log"](meta-capabilities.md#account-activity-log).

**The switch.** Autopilot's Setup, under Limits, has a checkbox only the owner can change:
"Use Meta's activity log to notice changes made outside Ads Pilot", with the help text "Off: changes are noticed by
comparing snapshots, as before. Switch on only after the live check in the docs." It is off for every brand, existing
ones included; nothing turns it on but the owner.

- **Off:** the log is still read and stored, and Ads Pilot's own changes are still journaled, but nothing acts on
  the log. Edits are noticed by comparing snapshots, as before. Every review reads "Edits checked by snapshots
  only", and Connections says "Activity log: read, not used yet (switch it on in Limits)".
- **On:** the log acts from the moment the owner switched it on. An entry from before that moment never holds
  anything, and an increase that took effect before it is checked by snapshots: "Ads Pilot started using it on
  Dec 7; edits before that are checked by snapshots." Switch it on only after the live check in section 9.

With the switch on, an outside edit to a budget, a status or a schedule on a managed campaign, ad set or ad does
the same as a change found by comparing two snapshots:

- The object is left alone for 7 days from the edit (never shortened), with the note "Edited outside Ads
  Pilot; left alone for 7 days". At noon that ad set is held with "You changed this ad set yourself on Dec 7.
  Ads Pilot leaves it alone until Dec 14.". When the change was found by comparing snapshots, the time is when
  the refresh noticed it: "You changed this ad set yourself (noticed on Dec 7). Ads Pilot leaves it alone
  until Dec 14.".
- An increase is held for an edit only when the edit falls inside the days it is measured on (from the moment
  the increase took effect to the end of its review days). It is then held without figures, for example "Its
  budget was changed outside Ads Pilot on Dec 7, so this increase is not measured". A pause or turn-on reads "It
  was paused or turned on outside Ads Pilot on …", a schedule change "Its schedule was changed outside Ads Pilot
  on …". An edit after the review days still leaves the object alone for 7 days, but never holds that
  measurement, and the review does not wait for it.
- In a campaign that owns the budget (campaign budget), an edit to one of its ad sets puts the 7-day hold on that
  ad set, and on the campaign only while the campaign's own increase is being measured.
- The alert: "This was changed outside Ads Pilot. Ads Pilot leaves it alone for 7 days and does not measure
  increases made before the change." with "Nothing to do if the change was yours."
- An entry is acted on only once it is 30 minutes old, because the last 24 hours are matched again on every
  read and a younger match may still change. An increase whose review time runs out while an entry on it is
  younger than that waits for the next refresh.
- A change entry on an object that Meta logs from 2 minutes before to 10 minutes after Ads Pilot's call that
  created that object is Ads Pilot's.
  An entry whose time Meta gives in a form Ads Pilot cannot read is stored and never acted on. An entry on a
  campaign that is no longer managed is set aside.

How an increase's review checked for outside edits depends on the account's log over the review days:

- **Complete** (the log was read to the end): the result is judged and labelled "Edits checked by the
  activity log".
- **Incomplete** (a read failed, was throttled, or the sign-in expired, and left a gap): the review waits.
  Connections says "Activity log: on, but the last read failed on Dec 9; increases wait until it is read" while
  the last read failed. At noon an increase that is due is held, and its Campaigns line reads "Waiting: edits
  outside Ads Pilot could not be checked for Dec 8, Dec 9". If the gap is still there when its time runs out,
  the record expires with "Edits outside Ads Pilot could not be checked for Dec 8, Dec 9" and one warning alert,
  "An increase could not be reviewed: edits outside Ads Pilot could not be checked", saying Ads Pilot will not
  raise that budget again automatically.
- **Not available**: judged as before and labelled "Edits checked by snapshots only". What Connections says
  depends on why:
  - the switch is off: "Activity log: read, not used yet (switch it on in Limits)";
  - Meta refused the log, its permission or its paging, or returned a page oldest first: "Activity log: off."
    with the reason, for example "Activity log: off. Meta returned the log in an order Ads Pilot does not
    expect. Edits are checked by snapshots only.";
  - part of the log was too long to read (a read ran out of its 10 pages, about 250 entries, before it got back
    to where the last good read ended, as after an outage of a few days or one very busy day): reviews over those
    dates are judged on snapshots, with the reason "That part of the log was too long to read", and Connections says
    "Activity log: on, but part of it was too long to read (Dec 6, Dec 7); those days are checked by snapshots";
  - an entry's time could not be read: reviews over the week before that read are judged on snapshots, with the reason "Some
    entries had a time Ads Pilot could not read", and for a week after that read Connections says "Activity log: on,
    but some entries had a time Ads Pilot could not read (Dec 2, Dec 3, Dec 4, Dec 5, Dec 6, Dec 7, Dec 8, Dec 9);
    those days are checked by snapshots". When part of the log was also too long to read, only the "too long to
    read" line shows, and the days with an unreadable time are not named;
  - the log was never read, or the days are before the journal started or before the switch-on (the reason is
    given with the review's coverage; Connections says "Activity log: not read yet" for an account never read,
    otherwise "Activity log: on").

Edits made before Ads Pilot started recording its own changes for an account cannot be told apart from its
own. They are never treated as someone else's. A pause is never stopped by the journal: if its journal row
cannot be written (a database failure, or an object neither the mirror nor the journal can place), the pause is
still sent. A change the journal refused is never sent, and reads "Not sent: Ads Pilot could not record the
change first." (or, when migration 0017 is missing, "Not sent: the own-writes journal is not installed: apply
migration 0017.").

### The owner's numbers

One reader (`src/cycle/numbers.ts`) gives every figure the owner sees: Home, Autopilot, the chat and the
morning summary all read it, so they cannot disagree. It reads stored rows only and decides nothing.

There are two profit lines, and they are never mixed:

- **"Est. profit after ads, <dates>"**: purchases times the offer's contribution per order, minus ad spend,
  with the note "Estimate. Not verified profit.". When the offer's costs are not entered as real it reads
  "Profit unverified: enter this offer's real costs" (on Home, a link to Setup), or "Profit unverified: no
  offer is chosen for these ads".
- **"Verified net profit, <from> to <to>"**: order revenue minus refunds, payment fees, cost per sale and ad
  spend, from your signed order import. It is shown once per currency for the whole brand, never per account
  or campaign, to owners only. It covers final days only: a day counts once its ad spend is final, so the
  title names the days it covers and a second line names the rest ("Dec 12 to Dec 15 are not final yet"). An
  order imported twice is counted once, and a refund is subtracted. When a figure
  cannot be given, the line names the first thing missing and where to enter it: "Needs your order records",
  "Needs healthy payment tracking", "Needs costs for <offer>: tick "These costs are real (any may be zero)"
  under "What an order is worth" in Autopilot's Setup", "Needs costs for <offer>: enter its payment fees and
  cost per sale in Settings, "Costs and margin"", "Needs complete ad spend for <days>", "Needs accounts in one
  time zone", "Some order records have no currency", or "Not shown for accounts with more than one offer". When
  an account in another currency spent in those days (or has days in them that are not final), no figure is given:
  "Needs ad spend in one currency: this brand's accounts report in PHP and USD", because the orders carry no ad
  account and nobody can tell which spend earned them.
- **"Last change"** on Home names a change Ads Pilot made with its new value ("PHP 1,200/day by Ads Pilot,
  Dec 6"). A change found only by comparing snapshots says just that it happened and when it was noticed:
  "Changed by you, noticed Dec 8".

The cooldown noon applies is the longer of **Between increases** and the brand policy's **Cooldown between
changes**, which the 10 PM run enforces. A promotion inside the cooldown is held at noon, so the plan never
offers one the 10 PM run would refuse: "Its budget changed 20 h ago; the next change waits for the 24-hour
cooldown (Between increases: 24 h; Cooldown between changes: 24 h).".

### The screens

- **Home** opens with one block per account ("Account total (prospecting and retargeting)"): spend,
  the brand's outcome (counted from the same rows and the same event as the headline numbers below it, and named:
  "Purchases", "Leads" or "Registrations", with the same words as the headline numbers), its cost and ROAS (always
  from purchases, as in the chat and the morning summary); for owners the estimate (with "(from 12 purchases)"
  when the count is another event), **Last change** and **Room left today**;
  then verified net profit; then one button ("See today's plan", "Review today's plan" or "See what ran").
- **Autopilot** opens with the strip: "Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM ·
  PHP 450/day held", with the time left counted beside it. Before review it says "plan made, review opens at
  8:00 PM". A draft not yet published between 8 and 10 PM says "Tonight: Not published for review yet. If it
  is published before 10:00 PM it gets its full two-hour review; it then runs only when you press Run approved
  actions now, before 11:59 PM." (its review closes after the 10 PM call, which leaves it alone). From 10 PM an
  unpublished draft says "Tonight: nothing runs · The plan was not published for review, so nothing from it runs
  tonight". When nothing will run it says "Tonight: nothing runs" with the reason, and each waiting action's chip
  reads "Does not run tonight". A plan published late (say 9:30 PM) keeps its own deadline and countdown after
  the 10 PM call ("you can veto until 11:30 PM"). Once review has closed and a run finished with actions still
  waiting (a run stopped at its time limit, or an action Meta asked to wait for), it says "Tonight: 2 waiting;
  press Run approved actions now before 11:59 PM". Only a plan that is done reads as run: "Ran at 10:02 PM · 1
  change ran · 1 did not run". Each account's line follows its own plan: one account's finished run never
  changes another's. Home's button reads "See what ran" only once the plan is done. Disapproving an action takes it out of the strip's amount and
  count at once. **Held today** lists the holds in four groups: "Does not pass the profit
  rule", "Not enough data yet", "No room" and "Not allowed", each with its stored reason.
- An unconfirmed change reads "Not confirmed". It is never sent again. The next refresh reads it back from
  Meta; once Meta shows the change it reads "Ran", its alert is closed and its record is written.
- **Campaigns**: under each managed campaign, "Last increase" and one line, for example "Morning routine ·
  Raised PHP 1,000/day → PHP 1,200/day on Dec 6 · +PHP 1,000 spend, +2 purchases · cost per extra purchase
  PHP 500 (limit PHP 400) · Hold · Observed before and after", then "See evidence". An increase that was set
  back reads "Set back to PHP 1,000/day on Dec 8". One still being measured reads "Still measuring". A
  campaign Ads Pilot has not raised reads "No budget increase by Ads Pilot yet".
- **Creatives** opens with **Next to test** (see [Creatives](creative-library-and-launch.md#7-next-to-test)).
- **The chat** answers from the same reader and names its source line ("Meta, synced …"). A question about
  tonight's plan shows tonight's card, and "Why was … held today?" shows the held card with the same reasons as Autopilot.

The same verdict reads the same on every screen. A PHP 1,000 increase that brought 2 extra purchases, against
a PHP 400 limit, reads "cost per extra purchase PHP 500 (limit PHP 400)" and "Hold" on Campaigns, Autopilot,
the chat, the 11 PM learning and the morning summary (`tests/62-owner-agreement.test.ts`).

### Manual launches

A launch you send yourself (Launch from folder, an existing post or a new audience) is not part of the
daily cycle, but its money is counted the same way. If Meta's answer to switching it on is lost, the launch may
be live, so its money stays counted by every limit: the alert says "The money stays counted until Ads Pilot
has read the ad's state again.". The next refresh reads it back. If it is live, the alert then says "The
launch was read back live; it is now counted as a running ad.". If Ads Pilot cannot tell which part reached
Meta, it says "Ads Pilot cannot tell what part of this launch reached Meta. Check Ads Manager, pause or
remove what the launch left there, then press Refresh now." A manual launch's lost answer is also settled by
**Refresh now** (and by the next scheduled refresh), the same way.

## 6. Emergency stop

| You want | Do this | What happens |
| --- | --- | --- |
| Nothing new tonight, ads keep running | **Pause the daily cycle** on the Autopilot page | Tonight's actions are skipped with "The daily cycle is paused". Duet's calls still refresh and report. |
| Block every change now | **Stop automation** in the menu (top right, with Settings and Sign out) | Queued changes are cancelled, tonight's pending actions are dropped, every write is refused until you lift it. Ads keep running as they are. |
| Ads off on Meta | **Stop managed delivery** in Setup (type STOP) | Asks Meta to pause every managed campaign, and reads each one back. |
| Duet off | Pause or delete the routines in Duet, or remove the connector | No calls, so nothing runs. The page shows the slots as missed. |
| End an account's authorization | **End this authorization** under the account in Setup (owner only; type END) | Nothing new is scheduled or sent on this account: the 6 PM re-check removes tonight's launches, increases and resumes, and the 10 PM run skips everything not yet sent with "This account has no standing authorization". Tests already on Meta still start on their own. Ads already running keep spending, and Ads Pilot no longer pauses losing ad sets. To stop spend, use Stop managed delivery. An alert is raised every time: "Tests still scheduled on Meta" (naming each test, its start and its amount a day) when tests are waiting to start, else "This account is no longer managed". Ending it again changes nothing. To authorize again, fill in **Authorize this account**: that starts a new cash-ceiling total, and Setup shows what was spent under the authorization you ended (when it had a total limit). The alert lists a test whose launch answer was lost as "may be on Meta". |
| Nothing added on old numbers | Nothing to do: the 10 PM run does it | The last regular refresh is at 6 PM, which is too old by 10 PM (the limit is 3 hours). Once review closes, the run reads Meta itself first, read-only. If that read fails or takes too long, nothing that adds spend (increases, resumes, new tests) is sent by that run. Pauses and lowered budgets still run. A later run the same night, once its read succeeds, can still send what was held back. |

## 7. Rollback

1. Turn the cycle off (**Pause the daily cycle**) and pause the Duet routines.
2. Redeploy the previous build in Vercel (Deployments, the previous production deployment, Promote), and put
   the Mac worker back on the same previous commit (`bash scripts/mac-worker/install.sh <environment>`): the web
   app and the worker always run the same build. Then save each account's authorization again in Setup, so the
   previous build's limits are written fresh.
3. Then, only if you also want the tables gone, run the rollbacks against the database, newest first:
   `migrations/rollback/0017_down.sql`, then `0016_down.sql`, then `0015_down.sql`, then `0014_down.sql`,
   then `0013_down.sql`.
   - `0017_down.sql` removes the account activity log (entries and each account's state), the journal of
     Ads Pilot's own writes, the review's edits label and the owner's switch. It refuses, and changes nothing,
     once any log entry has been dealt with (acted on or set aside: "Edits outside Ads Pilot already held
     increases; this rollback would lose that history. Keep migration 0017.") or once any increase record says
     how its edits were checked, which every review judged on its figures does ("Increase records say how their edits were
     checked; this rollback would lose that history. Keep migration 0017."). Once the system has been used,
     none of the four rollbacks runs: rolling back means the previous build with the schema left in place. Decision records need no rollback: they are rows in the existing decisions table.
   - `0016_down.sql` removes the imported published posts and Instagram media with their organic numbers and
     source states, each candidate's organic standing, and Instagram as a creative source (Instagram
     candidates that never had a test are deleted). It refuses, and changes nothing, while any Instagram
     test, schedule item or plan action exists, so that history is kept ("Instagram tests exist; this
     rollback would lose their history. Keep migration 0016."). Library rows a Facebook post created stay.
   - `0015_down.sql` removes the creative's identity and calendar from stored plan actions (candidate key,
     source, version, end, pause point, next check, hypothesis and audience), the copy variant from
     candidates, and the audience and funnel from tests. Plan actions keep their move id, asset and post,
     which the previous build reads. It refuses, and changes nothing, while any plan action carries a
     candidate key or a stored calendar, or any test runs to an audience other than broad ("Plan actions
     carry a candidate key or a stored calendar, or a test runs to an approved audience; this rollback would
     lose them. Keep migration 0015.").

   Each rollback file runs once: it cannot be run again (its check reads what it removes). To repeat one,
   apply its migration again first. `0014_down.sql` in particular cannot run twice: its first step reads the
   columns it removes, so a second run stops with an error and changes nothing.
   - `0014_down.sql` refuses, changing nothing, while any increase record exists or any test is scheduled or
     unknown ("Increase records exist, or a test is scheduled or unknown; this rollback would lose them. Keep
     migration 0014."). Otherwise it removes the increase records table, the per-account test and reserve
     amounts (a brand with one active authorization gets its amounts back in its settings first), and the new
     test states.
   - `0013_down.sql` deletes the cycle's plans, runs, authorizations, research and guidance history.

   None of them restarts the old loop: old routines stay stopped and the brand policy stays in approval mode
   (brand-wide Autopilot can no longer be turned on).

## 8. What was checked here, and what depends on you

Checked here on December 12, 2026, again on December 13, 2026 after the core fixes (part 1 of finishing
Ads Pilot), on December 14, 2026 after part 3 (decision records, edits outside Ads Pilot, the owner's numbers
and the screens), and before that on December 14, 2026 after part 2 (tests from published posts and Instagram, and the
calendar set in the plan), again on December 14, 2026 after the final fixes to part 2, and once more after its last corrections, with the simulated Meta adapter and the simulated clock. No real Meta account, no
spend.

| Verified here | How | Count |
| --- | --- | --- |
| A full Manila day through the connector, the way Duet calls it: 12 AM, 6 AM refresh, 8 AM summary, noon refresh and plan, 6 PM refresh, 8 PM publish, review in the app, 10 PM cutoff, 11 PM learning | `tests/41-cycle-day.test.ts` | 11 cases, all pass |
| Only the 10 PM cutoff writes to Meta, one write per action (one 1:1:1 launch per test); every other routine only reads | same file, counting every Meta read and write | 3 actions ran, 3 sets of writes, 0 writes from other routines |
| No response means pending actions run; a disapproved action is skipped | same file | pass |
| Duet unavailable: no calls, the missed slots are listed, nothing runs and Meta is not even read | same file | 5 missed slots at 11:59 PM, 7 after midnight, 0 Meta calls |
| The midnight boundary: a plan published late (9:50 PM) is reviewed until 11:50 PM, so the 10 PM call sends nothing ("Review still open until 11:50 PM"); the 11:50 PM call is still that day's 10 PM run, and reserves its money on that account day; the night's test, whose 10:30 PM start had passed, is skipped ("Its start time passed before it could be sent"), never moved past midnight; a 12:10 AM refresh belongs to the next day; a 12:15 AM cutoff call is refused ("The cutoff opens at 10:00 PM Manila time.") | same file | pass |
| Every routine called twice. The first two 10 PM calls arrive at the same moment, on a plan nothing was sent for yet: each action is sent exactly once, and later calls send nothing more. One run per slot | same file | pass |
| The 10 PM run stops taking new actions at its time limit, says how many were not sent, and the next call sends only those | `tests/34-cycle-cutoff.test.ts` | pass |
| An increase whose funding pause Meta asked to wait is never sent unfunded: it waits, runs after the pause, and is skipped (or expires) with the reason if the pause never runs. A finished plan with an unconfirmed change never says "nothing sent" | `tests/34-cycle-cutoff.test.ts`, `tests/35-cycle-learning.test.ts` | pass |
| A chat budget change during the cutoff waits for the cycle lock (two real database connections), drops nothing already sent, and is made against the new budget | same file | pass |
| The 6 PM refresh (and the housekeeping it queues) launches nothing | same file | pass |
| A five-day PHP 300 test with a PHP 1,200 pause point, launched and followed day by day through the connector until its pause: the noon plan offers the pause once it sees PHP 1,200 spent, and the 10 PM run makes it | `tests/41-cycle-day.test.ts` | pass: started December 1, 10:30 PM; about PHP 1,240 to PHP 1,340 spent at the noon of December 5 that offered the pause; about PHP 1,530 to PHP 1,620 spent in all after the 10 PM pause, above both the pause point and the planned PHP 1,500 (the simulator's numbers, which change from run to run; real Meta may deliver differently). The test checks only bounds true in every run |
| Fourteen Manila days in a row (December 1 to 14, then the next 12 AM refresh) through the connector, every routine called twice, nobody reviewing, no test row seeded. The owner's limits for it, saved through the settings form's own path: a 50% increase per step and PHP 600 per test (a 50% step on PHP 600 adds enough spend over the 3 review days to be measured; see "How an increase is measured"). One trace, from a published Facebook post: **Posts** is ticked in the owner's settings, the library refresh reads the Page through its own jobs, and the post is the only launch the plan offers on day 1. It is launched at 10 PM (scheduled, its ids read back, built from the post itself with no upload), delivers, is judged ready to scale once 72 hours have passed, and is promoted at the first noon with three full matured days (PHP 600 to PHP 900 a day, its end date moved to the authorization's last day). It then sells less at PHP 900. The 12 AM refresh that reviews the raise holds it: "No further increase", no extra cost per purchase (the simulator's sales; the PHP 500 marginal-cost hold is pinned in `tests/62-owner-agreement.test.ts`). That night's learning labels it contradicted, and the next morning summary shows the same verdict. When it stops selling, the plan offers the loss pause, and after the 10 PM run the test is stopped. The decision records follow the same post: the launch, the test's judgment and retirement carry its candidate key; the holds after the promotion are recorded against its ad set. Late purchases and partial delivery are not part of this trace: they are covered in `tests/47-increase-records.test.ts` and `tests/34-cycle-cutoff.test.ts`. A Drive video, a dark post and an Instagram post are traced in `tests/55-source-traces.test.ts` | same file, the last case | pass: 3 actions ran (the launch, the promotion, the pause), all Meta writes from 10 PM runs; 1 test created, by the cycle; no write outside managed campaigns; no increase offered or planned after the promotion; no token or secret in any of the connector's replies |
| Tests never reach Meta: outbound Meta traffic is blocked and a live adapter is refused | `tests/42-offline-guard.test.ts` | 2 cases, all pass |
| One clock: syncs, the data age check, reservations and execution all read the same (simulated) time | `tests/43-time-source.test.ts` | 2 cases, all pass |
| Each account has its own test amount and "keep unassigned" amount; an authorization without them offers no new test and no increase | `tests/44-account-limits.test.ts` | 12 cases, all pass |
| The cash ceiling: worst case at 175% of each managed daily budget, only managed campaigns, a new total on every save, and what was spent under an authorization you ended | `tests/45-cash-ceiling.test.ts` | 13 cases, all pass |
| The one verdict on an increase (Increase allowed, Hold, Reverse, No further increase, Profit unverified), exact to the centavo | `tests/46-assess-increase.test.ts` | 10 cases, all pass |
| Increase records: frozen baseline, review only on matured days fetched after they matured, late purchases, missing days, outside edits, the reversal | `tests/47-increase-records.test.ts` | 17 cases, all pass |
| Revalidation at 6 PM and before the first 10 PM write only removes actions; worse results since noon stop an increase | `tests/48-revalidation.test.ts` | 10 cases, all pass |
| One identity per creative: each copy variant, offer and post is its own candidate and move; the 10 PM run launches exactly the planned one; a disapproval blocks the creative for the day; a changed or deleted creative is removed at 6 PM or skipped at 10 PM; a launch that never reached Meta is withdrawn; a refused post read on a partly sent test is unconfirmed; a library row read in a fixed order; the 0015 rollback, which refuses while plan actions or tests use what 0015 added; rows stored before 0015 and 0016 still run at noon, 6 PM and 10 PM after the upgrade | `tests/49-candidate-key.test.ts` | 20 cases, all pass |
| The calendar: start 10:30 PM on the plan's day, end on the test's days or the authorization's last day (11:59 PM), "Too close…" and no last day, the card line (planned spend and pause point), "Days per test" under 3 and changed or lowered limits after noon, one cleaner for untrusted names, an owner's start edit (not before 10:30 PM), the 10 PM run sends exactly the reviewed start and end and skips a late one; PHP 5,000 at 20% and PHP 300 a test gives three tests and PHP 100 left; no duplicate launch and one second approved audience, only when ticked; ending an authorization and its alerts, a lost launch answer listed as "may be on Meta"; a dot between two words (Dr.Wells) is not a link | `tests/50-calendar.test.ts` | 40 cases, all pass |
| Reading published Page posts, Instagram media and their numbers from the simulated Meta: fields, paging, ids refused before any call, permissions, throttles. The library's Page posts listing with a fake Meta: `published_posts` then `ads_posts` as one listing across pages, never `promotable_posts`; a permission refusal or Meta's #100 on `ads_posts` ends it with its fixed reason and never Meta's text (a #100 on `published_posts` stays the error); `exclude_dynamic_ads=true` is sent; a throttle, an outage or an expired sign-in there stays that error | `tests/51-organic-adapter.test.ts` | 53 cases, all pass |
| The Page posts import against the simulated Meta: it succeeds end to end with published and dark posts, a post on both lists stored once; with `ads_posts` refused for permission the published posts are kept, the import completes, and "Posts made inside ads are not listed: Meta needs campaign management allowed for that." is recorded and counted as needing attention; Meta's #100 on `ads_posts` completes the same way with "Posts made inside ads are not listed: Meta did not accept the request for them.", while on `published_posts` it fails the import; a throttle on `ads_posts` is retried, never a silent success | `tests/17-creative-library.test.ts` (last 6 cases) | 21 cases in the file, all pass |
| Importing them: first import, regular refresh back to 90 days, the weekly complete pass that notices deletions, partial passes, lost access and missing permissions as notes (never an empty library), numbers only with their permission, the extra permissions asked for only on purpose; the 0016 rollback, which refuses while Instagram history exists | `tests/52-organic-sync.test.ts` | 45 cases, all pass |
| Ranking by organic numbers within platform, format and age band (reach 500, 3 comparable posts, up to 30 points); the one-in-three exploration slot for published posts with no ranking; organic numbers never reach a budget; a 10 PM post read Meta refuses, or asks to wait for; a post's own link never repeated in its reason | `tests/53-organic-ranking.test.ts` | 22 cases, all pass |
| Instagram posts: off until the owner ticks them, built from the media's own id (never re-uploaded), each refusal with its reason, a 10 PM read that skips or defers, a lost switch-on answer stays unconfirmed with its money held, one offer per account, unticked Drive and post sources, a creative Meta refused set aside until its source changes or for 7 days, a caption that is only a link named "an Instagram post" | `tests/54-instagram-reuse.test.ts` | 19 cases, all pass |
| Each valid source (a Drive video, a published Facebook post, a dark post, an Instagram reel) traced through the connector the way Duet calls it, from the library to the creative the simulated Meta received and one receipt, with the same identity at every step; no token, Meta address or caption tail in any connector reply; an Instagram post made ineligible after noon is skipped with nothing made | `tests/55-source-traces.test.ts` | 6 cases, all pass |
| A decision still being measured is looked at again at the next night's 11 PM learning, even when that call lands a few seconds earlier in the minute | `tests/35-cycle-learning.test.ts` | 21 cases, all pass |
| Every decision leaves one record under a stable key (ran, not run with the owner's choice and its time, held, omitted, refused, judged, retired, no plan); a record never runs, is never submitted and never reserves money; a record that cannot be saved raises an alert and changes nothing else | `tests/56-decision-records.test.ts` | 21 cases, all pass |
| Meta's account activity log and the journal of Ads Pilot's own writes: matching, the three coverage states, unknown objects, edits before the journal, paging faults, a pause never stopped by the journal, a fixed cause word in the journal's log line | `tests/57-account-activity.test.ts` | 66 cases, all pass |
| The one reader of the owner's numbers: the estimate and verified net profit kept apart, verified only for final days with their dates, once per currency for the brand, every "Needs …" sentence, the cooldown rule | `tests/58-owner-numbers.test.ts` | 20 cases, all pass |
| Next to test: the plan's own launches and offer, blocked and retired rows, the Instagram picture rule | `tests/59-candidates-view.test.ts` | 27 cases, all pass |
| Home and Autopilot's top blocks, the strip in every plan state (including "Not published for review yet…"), Held today; Home's Top campaigns table and trend chart name the counted event as the blocks do ("Registrations", "Cost per registration"); "(from 1 purchase)" in the singular | `tests/60-home-autopilot.test.ts` | 33 cases, all pass |
| Campaigns: each managed campaign's line, "Set back to …", the evidence, holds and limits for owners only | `tests/61-campaign-lines.test.ts` | 17 cases, all pass |
| One PHP 500 hold: Autopilot's Held today shows the stored verdict word for word and the strip the same held amount; the chat, Campaigns (owner only), the 11 PM learning and the morning summary say the same; Home shows the same figures (spend and purchases) and no verdict, since Home never shows one; the connector's read tools are called with real seeded ids; with the demo brand on its own preset (it counts registrations), Home's ROAS equals the chat's and the morning summary's; a hold is never sent; nothing private (tokens, Meta picture addresses, captions' links, the app's own signed storage links) reaches Duet, the chat, logs, audit, Notion or records; Notion down and hostile research change nothing | `tests/62-owner-agreement.test.ts` | 5 cases, all pass |
| An outside edit holds the increase it touches (also inside a campaign-budget campaign), leaves the ad set alone for 7 days, waits 30 minutes, never acts twice; a log too long to read, a log oldest first and an unreadable time are checked by snapshots, and Connections names the days an unreadable time moves to snapshots | `tests/63-outside-edits.test.ts` | 34 cases, all pass |
| A launch's own read-backs never cost it its outcome: with Meta's hourly call budget gone exactly at the campaign's read-back the launch still succeeds with its money committed, and with it gone at a pause-back's first read every pause is still sent and the money released; only the stored state is missing; a pause-back stores every object it tried to pause as Meta reads it back, so a campaign whose pause was refused raises no false manual edit | `tests/34-cycle-cutoff.test.ts` | 121 cases, all pass |
| The worker reclaims jobs whose lease expired, at start-up and about once a minute: a read is queued again and runs, a write becomes blocked and is never sent again, a job whose lease has not expired is untouched, nothing new is enqueued | `tests/64-worker-reaper.test.ts` | 4 cases, all pass |
| The discovery tests at six times of day (03:00, 08:10, 14:00, 14:30, 15:20 and 23:50 UTC on December 12, 2026, by a fake clock in a temporary file, then deleted). The start-offset variable `SIM_START_HOURS` was tried first: with offsets 6, 13, 21 and 23 hours, 3 tests stay "launching" because the simulated clock and the database's own clock disagree, so it was not used | `tests/22-autopilot-discovery.test.ts` | 16 of 16 at each of the six times, and on the real clock |
| The six owner cases in the browser, each on a laptop (1280×900) and a phone (375×812): the PHP 500 hold, missing profit, a refunded order imported twice, an Instagram permission lost after noon, a veto, an unknown receipt settled by a read-back. On the phone: no sideways scroll on Home, Autopilot, Campaigns, Creatives and the chat panel; Approve, Disapprove, Stop automation and See evidence inside the screen; the answer blocks first; a failed picture reads "No preview" with no broken-image icon | `e2e/owner-screens.spec.ts`, seeded by `scripts/seed-cycle-demo.ts --case <name>` | 6 of 6 pass (12 case-and-size checks) |
| The whole test suite, types, the build and the browser tests | `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e` | December 14, 2026, after the Page posts fix (`published_posts` and `ads_posts` in place of `promotable_posts`) and its corrections (Meta's #100 on `ads_posts`, `exclude_dynamic_ads`): types clean; 1,232 tests in 65 files, all pass; build passes; browser tests 34 of 34 pass: `audience-test` 1, `autopilot-cycle` 8, `dashboard` 10, `floating-assistant` 5, `owner-screens` 6, `scheduling` 4. Before it, after the follow-ups to the staging rollout (U1 to U6) and their last corrections (V1 to V5): types clean; 1,219 tests in 65 files, all pass; build passes; browser tests 34 of 34 pass: `audience-test` 1, `autopilot-cycle` 8, `dashboard` 10, `floating-assistant` 5, `owner-screens` 6, `scheduling` 4. Before them, after part 3, its final fix wave and its last corrections: types clean; 1,209 tests in 64 files, all pass; build passes; browser tests 34 of 34 pass, none flaky: `audience-test` 1, `autopilot-cycle` 8, `dashboard` 10, `floating-assistant` 5, `owner-screens` 6 (each case on a laptop at 1280×900 and a phone at 375×812, all pass), `scheduling` 4. Earlier, after the last corrections to part 2: types clean, 930 tests in 56 files, all pass, build passes. The browser tests were run after the final fixes were merged: 28 of 28 pass. The phone-layout case (`e2e/floating-assistant.spec.ts`) is no longer flaky: the test measured the chat panel before it had followed the window size, and the test now waits for it (a change to the test only). Before the final fixes, after part 2: types clean. 897 tests in 56 files, all pass (no test is expected to fail any more: the post-only launch passes). Build passes. Earlier record: December 13, 2026, after part 1: 725 tests in 49 files, 724 passed and 1 expected to fail |

The discovery tests (`tests/22-autopilot-discovery.test.ts`) at six times of day, by a fake clock:

| Time (UTC, December 12, 2026) | Manila time | Result |
| --- | --- | --- |
| 03:00 | 11:00 AM | 16 of 16 pass |
| 08:10 | 4:10 PM | 16 of 16 pass |
| 14:00 | 10:00 PM | 16 of 16 pass |
| 14:30 | 10:30 PM | 16 of 16 pass |
| 15:20 | 11:20 PM | 16 of 16 pass |
| 23:50 | 7:50 AM (next day) | 16 of 16 pass |
| Real clock | | 16 of 16 pass |

| Depends on you (not checked here) | What to do |
| --- | --- |
| Duet routines running every day, and whether Duet asks before `run_cutoff` | Sections 2 and 3 |
| Reconnecting the connector with "Run the daily cycle" | Section 1 |
| A Meta login with `ads_management` for real changes (staging is read-only) | Meta app setup in [deployment](deployment.md) |
| `YOUTUBE_API_KEY` on the server, for research | Vercel environment variables |
| `NOTION_TOKEN`, for the Notion Brain | Vercel environment variables, then the Mac worker install |
| The Claude CLI signed in on the Mac (`claude login`) | Terminal on the Mac |
| Saving the account authorization and turning the cycle on | Section 4 |
| A live, read-only check of the new reads (published posts, Instagram media, organic numbers) and, before ticking **Instagram posts** for a real account, one live check of the Instagram creative with an account you own | [Creatives, "Verified here, and what needs live access"](creative-library-and-launch.md#verified-here-and-what-needs-live-access) |
| Organic numbers: reconnect with **Allow organic numbers** on Connections; with a Meta login configuration, add `read_insights` and `instagram_manage_insights` to it in Meta | [Creatives, section 6](creative-library-and-launch.md#6-published-posts-and-instagram) |
| Choosing to test a second approved audience, or Instagram posts (both off until you tick them) | Section 4 |

## 9. What is not verified against live Meta

Everything below was exercised only against the simulated Meta adapter. Each item must be checked once, with
an account the owner controls, read-only wherever the item allows it, before the owner relies on it. This is the
summary; the full list, with each Graph contract and what goes wrong if the assumption is false, is in
[Meta capabilities](meta-capabilities.md) ("Account activity log", "What is UNVERIFIED", and section 9).

1. Published Page posts (`{page}/published_posts`): the field set the edge accepts, and its paging. If wrong,
   the library refresh fails for posts and says so; nothing is launched from them.
   The library's Page posts listing reads `published_posts` and then `ads_posts` (`include_inline_create=true`,
   `exclude_dynamic_ads=true`);
   `promotable_posts` no longer exists. Not verified: the fields both edges accept (in particular
   `is_eligible_for_promotion`, `promotable_id`, `call_to_action` and the `attachments{media_type,target{id}}`
   expansion), that `ads_posts` pages with cursors, that Meta accepts `exclude_dynamic_ads=true` on `ads_posts`, which error Meta gives on `ads_posts` without `pages_manage_ads`
   and `ads_management` (a permission error ends the listing with "Posts made inside ads are not listed: Meta
   needs campaign management allowed for that.", Meta's #100 with "Posts made inside ads are not listed: Meta did
   not accept the request for them."; another error fails the posts import and says so), and Meta's note
   that `published_posts` returns about 600 ranked posts a year (older published posts may not be listed).
2. Instagram media (`{ig-user}/media`, `{ig-media}`): the field set, its paging, and that both listings come
   newest first. If not newest first, a regular refresh may read one extra page; the weekly pass reads all.
3. Organic numbers (`insights`): every metric name, and the permission each needs (`read_insights`,
   `instagram_manage_insights`). If wrong, posts sync without numbers and the source names what is missing.
4. The shape of Meta's eligibility answer on Instagram media (`boost_eligibility_info`). If wrong, every
   Instagram post reads "not confirmed" and is not offered.
5. The Instagram creative: the body Ads Pilot sends to build an ad from an Instagram post's media id (field
   names, that `object_id` is the Page, that copy fields are ignored). It has never been sent to Meta: check
   it once before **Instagram posts** is ticked for a real account. If wrong, Meta refuses the launch.
6. The Instagram media owner field (`owner{id}` on the single media read at 10 PM) and the form of its id. If
   the form differs, Instagram posts are refused at 10 PM as another account's.
7. The account activity log (`act_x/activities`), before the owner switches it on. First: that it lists newest
   first (a page oldest first switches the log off for the account, "Meta returned the log in an order Ads Pilot
   does not expect.") and that each entry's time reads (while an entry with a time Ads Pilot could not read is
   stored, the week before its read is checked by snapshots, "Some entries had a time Ads Pilot could not
   read"). Then: its parameters, its paging and look-back (Meta's default window is one week; if shorter, days
   could read as covered that were never listed), its rate limit and the permission it needs; the shape of
   `extra_data` and the unit of budget values in it (if not minor units, Ads Pilot's own budget changes read as
   outside edits and hold); the run-status words for paused and resumed; whether one change is logged as two
   entries; whether creating an object also logs budget, status or schedule entries; whether Meta's own systems
   write entries that would read as outside edits; how late an entry appears after a write; and what
   `application_id` means. Most wrong assumptions make Ads Pilot fall back to snapshots or hold more. Two can do
   worse while the switch is on: a false outside edit puts the 7-day hold on Ads Pilot's own ad set, which also
   stops its own loss pause and its undo of an increase on that ad set; and a change Meta shows only after the
   review ran cannot hold that review. That is why the switch is off until the live check.
8. That every older Meta listing returns a cursor on a page that has more. Each now fails loudly with a paging
   fault if it pages another way, instead of silently stopping at its first page.
9. Whether Instagram picture addresses load in the owner's browser with no referrer, and how long one lasts. If
   not, the card reads "No preview".
10. Earlier items still open (Part 1 and before, in [Meta capabilities, section 9](meta-capabilities.md)): the
    deauthorize callback, `owned_ad_accounts`, the webhook permission, the preview formats, the access-tier
    header, the ThruPlay definition, and how long a signed video address must stay valid while Meta fetches it.
11. One real refresh, timed on staging.
12. The screens on the owner's phone.

## Known limits of the demo

- A stop (**Stop automation**, **Stop managed delivery**, **Pause the daily cycle** or ending the
  authorization) is checked just before a launch is switched on. One pressed during the switch-on calls
  themselves, a window of a few seconds, is not seen by that launch. After a stop near 10 PM, check the run's
  results.
- A creative Meta refused is set aside until its source changes or for 7 days. After 7 days the same version
  is offered again, and Meta may refuse it again.
- Before ticking **Instagram posts** for a real account, the Instagram creative needs one live check with an
  account you own (see the table above).
- A pause sent while the journal of Ads Pilot's own writes cannot be written (a database failure, or an object
  neither the mirror nor the journal can place) has no journal row. With the activity log switched on, Meta's
  log entry for it can then be read as an outside change, and the ad set is left alone for 7 days. This needs
  one of those at the moment of the pause, so it should be rare.
- A read takes at most 10 pages of Meta's log, about 250 entries at Meta's default page size (UNVERIFIED),
  counting every entry of the account, managed or not. After an outage of a few days, or one very busy day, the
  older part is never read: Ads Pilot keeps no cursor between reads, and later reads reach less far, not
  further. Those dates are checked by snapshots ("That part of the log was too long to read"); the increases
  measured over them are judged and labelled "Edits checked by snapshots only", never left waiting.
- A person's change within 10 minutes after Ads Pilot creates an object is taken for Ads Pilot's in the log. The
  snapshot comparison still notices it if it is still there at the next refresh.
- A plan published between 8:00 and about 8:02 PM closes its review within the two minutes the 10 PM call
  waits, so it can still run by itself at 10 PM; the screens' sentence about plans published after 8 PM errs on
  the safe side.
- Switching the activity-log setting is recorded by field name only, and switching it off clears the time it
  was switched on.
- With the switch off, the log is still read, up to the page budget (10 pages) per account per refresh. A
  refusal shows on Connections as "Activity log: off." with its reason.
- An increase's review can only wait for the log once its time runs out when an entry on it is younger than 30
  minutes; because only edits inside the review days hold it, this is rare.
- Not done yet (deferred): the journal of Ads Pilot's own writes and the stored activity log are never pruned;
  the noon plan checks up to 400 candidates one by one, and **Next to test** runs the same selection on each page
  view; the manual reuse flow (reuse a post by hand) still shows the post's own link; a web address written in
  Title case inside a name is kept as text; a non-owner can read a limit inside
  the stored reason of a raise that ran, as Autopilot's cards already show them.
- If Meta records one change as two log entries of the same kind, the second can be read as an outside change
  (UNVERIFIED: check on the first live reads of the activity log).
- The web app and the Mac worker must be deployed together, from the same commit (see
  [deployment](deployment.md#release-0014-to-0017-the-daily-cycle-records-and-screens)).
- Edits made before Ads Pilot started recording its own changes for an account cannot be told apart from its
  own; they are never treated as someone else's.
- A person's change of the same kind and value, made within minutes of one of Ads Pilot's own changes, can be
  taken for Ads Pilot's.

- The media-buyer guidance (`skill_versions`) is one set for the whole installation, not one per tenant: a
  version promoted by one workspace admin is used by every brand's noon plan. With a single tenant (RD's
  setup) this changes nothing; a second tenant would share it.
