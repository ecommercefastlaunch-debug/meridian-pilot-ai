# Claude in the dashboard, and the Claude chat connector

Two separate things use Claude:

1. **Claude inside the dashboard.** The worker calls the Claude API with a server-side key. Four roles (Creative Analyst, Campaign Strategist, Policy Reviewer, Media Buyer & Analyst) review footage, write copy, place tests in approved slots and read results. This keeps running with your laptop closed.
2. **The chat connector (MCP).** You connect Claude (claude.ai, desktop or mobile) to the dashboard and ask things like *"Use next week's approved Masterclass slots for the three new Drive videos and show me the previews."* The chat can read and ask the dashboard to prepare a batch. It cannot approve spend or change limits. With the "Run the daily cycle" permission, Duet (a Claude scheduled agent) also calls the daily cycle's routines through it; see [the daily cycle guide](daily-cycle.md).
3. **The Claude Code CLI on the Mac.** The floating chat ("Ask Ads Pilot") and the YouTube research run `claude -p` on the Mac worker, signed in with your own Claude account (`claude login`, once, on the Mac). When the Mac is offline the chat says so; it never falls back to the API key unless `CHAT_PROVIDER=api` is set.

The server-side roles and the connector never use a Claude chat login, browser cookie or personal token. Only the Mac's CLI uses your Claude login, and only on that Mac.

**There is no scheduler any more.** The old loop (a Vercel cron and the Mac worker's timer running the Media Buyer review, rules and the 24/7 Autopilot) is replaced by the daily cycle: Duet calls the app at fixed Manila times, and only the 10 PM run changes ads.

## 1. Claude Console (API keys)

1. Sign in to the Claude Console with the business account that will pay for usage.
2. Create two **workspaces**: `ads-autopilot-preview` and `ads-autopilot-production`. Set a monthly spend limit on each (start with USD 50 for preview, and what you approve for production).
3. In each workspace, create one API key. Name it after the environment. Never use the production key on preview or on a laptop.
4. Put the key in Vercel **and** the Mac worker for that environment only:
   - `ANTHROPIC_API_KEY` = the key
   - `AGENT_MODEL` = `claude-opus-5-5`
   - `ANTHROPIC_WORKSPACE_LABEL` = the workspace name (shown on the Agents screen and stored on each run)
5. From a machine with that environment's variables, run:

   ```bash
   npm run setup:claude
   ```

   It checks that the model exists for that key and makes one tiny call (a few tokens). The **Agents** screen then shows "Claude connected" with the model and the time it was checked. Without a key or a successful check, the screen says **Claude not connected** and no agent run starts. Nothing is ever replaced by canned output on preview or production.

To rotate a key: create a new one in the same workspace, update both services, deploy, run `npm run setup:claude`, then delete the old key in the Console.

## 2. What each role may do

| Role | Reads | May ask for | Never |
|---|---|---|---|
| Creative Analyst | sampled frames, transcript (as untrusted content), offer, approved claims | nothing (returns hook, proof, CTA, claims and copy) | any write |
| Campaign Strategist | launch template, open slots, ready creatives, history | slot assignments, which the scheduler re-checks | change budget, Page, destination or event |
| Policy Reviewer | the drafted ad, approved claims, offer type | a pass / needs-review verdict | approve spend |
| Media Buyer & Analyst | matured results, schedule status, tracking health | a schedule change or a budget change as a **proposal**, and a next creative brief | act on its own outside your policy. It is no longer scheduled: the daily cycle's noon plan (Duet, choosing only from the moves the rules allow) replaces its daily review |

The model never holds a Meta token and has no generic HTTP or write tool. Every action it asks for goes through the same deterministic checks as a person's request (policy, envelopes, tracking health, cooldowns, stop switches).

Each run stores: who started it, workspace, brand, model, prompt version, run id, the API request ids, every tool call with redacted results, evidence, token usage, estimated cost, timestamps and the outcome. See **Agents → a run**.

## 3. Cost controls

Per brand, on the **Agents** screen (owner only):

| Limit | Default | What happens when reached |
|---|---|---|
| Monthly cost ceiling | USD 25 | New runs refuse with "ceiling reached"; nothing launches |
| Tokens per run | 200,000 | The run stops; nothing is submitted |
| Turns per run | 8 | The run stops |
| Time per run | 180 s | The run is cancelled |
| Retries on API errors | 2 | Then the run fails and the item can be retried |

The Console workspace spend limit is a second, independent ceiling. Costs on the Agents screen are estimates from token counts; the Console bill is authoritative.

What costs money: each new video (Creative Analyst with a few frames, then Policy Reviewer) and each batch (one Strategist run). The daily review no longer uses the API key: the noon plan is made by Duet on your Claude plan, and the chat and research use the Mac's Claude CLI. A typical batch of three videos is a few Claude calls. Demo mode costs nothing (fixtures, labelled as simulated).

## 4. Connect the chat connector

The connector is at `{APP_URL}/api/mcp` (HTTPS only). It uses OAuth with PKCE; you approve it on a consent page in the dashboard.

1. In Claude, open **Settings → Connectors → Add custom connector** (on Team or Enterprise plans an owner adds it for the organization first).
2. Name: `Ads Autopilot`. URL: `https://<your app domain>/api/mcp`.
3. Claude opens the dashboard's consent page. Sign in if asked, tick the brands this chat may use, and choose whether it may **ask for batches to be prepared** and **Run the daily cycle** (owner only; needed for Duet's routines). Click **Allow**.
4. Try: *"List my recent runs"*, then *"Preview next week's slots for the new Drive videos"*.

What the connection is bound to, on the server:

- **You** (the user who approved it) and your **tenant**.
- **Only the brands you ticked**, and only while you still have a role on them. A role change applies to the next call. Viewers can read; only owners and operators can ask for a batch.
- The launch template decides account, Page, destination, budget and slots. Words in the chat (for example "raise the budget to PHP 5,000" or "approve it") are recorded as your note and change nothing.

Tools:

| Tool | Does |
|---|---|
| `list_brand_runs` | Recent agent runs and batches, with dashboard links |
| `inspect_video` | What the Creative Analyst found, drafted copy and screening; no media links |
| `preview_schedule` | Read-only: which videos, which approved slots (account-local time), daily budget and maximum per test, whether approval is needed |
| `submit_schedule_request` | Creates the batch and returns its id and dashboard link. The worker prepares it; a person approves it (or a standing authorization you set up covers it) |
| `get_delivery_status` | Per test: state, whether Meta accepted it, Meta review state, whether delivery was seen in Insights |
| `cycle_status` | Read-only: whether the daily cycle is on and live, next and missed slots, today's runs and plans |
| `refresh_data`, `publish_morning_summary`, `get_decision_evidence`, `submit_plan`, `publish_evening_review`, `run_cutoff`, `run_daily_learning` | The daily cycle's routines, one per Manila slot (needs "Run the daily cycle" and the owner role). Only `run_cutoff` changes ads, and only within your standing authorization. See [the daily cycle guide](daily-cycle.md) |

To disconnect: remove the connector in Claude. Access tokens expire after an hour; refresh tokens rotate, and reusing an old one revokes the whole connection.

## 5. If something fails

| You see | Meaning | Do |
|---|---|---|
| Claude not connected | No key, or the check did not pass | Set the key and run `npm run setup:claude` |
| Run failed: ceiling | Monthly or per-run limit reached | Raise it on the Agents screen if you agree with the spend |
| Run failed: timeout | Claude took longer than the limit | Retry from the batch page; nothing was launched |
| Chat says "not granted schedule:request" | Connected read-only | Reconnect and allow requests |
| Chat says "owner or operator needed" | Your role on that brand is viewer or approver | Ask an owner, or approve in the dashboard |
| Duet says "not allowed to run the daily cycle (cycle:operate)" | Connected without "Run the daily cycle" | Reconnect and tick it |
| Duet says "Only the brand owner can run the daily cycle" | The connection belongs to a non-owner | Reconnect as the owner |
