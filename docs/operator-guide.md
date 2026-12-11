# Operator guide

For the people who use the dashboard day to day. Deployment is covered in [deployment.md](deployment.md).

## Roles

Each person has one role per brand. A person sees only the brands they belong to; any other brand returns "not found".

| Role | Can do |
|---|---|
| **Owner** | Everything: spending limits and Autopilot settings, brand setup, mapping ad accounts and Pages, opting campaigns in to automation, resuming automation, approving, connecting and disconnecting Meta |
| **Operator** | Day-to-day work: upload videos, propose launches, pause, request budget changes, mark tracking issues, stop automation, pause managed delivery |
| **Approver** | Approve or reject proposals, review copy flagged by the checklist, acknowledge alerts |
| **Viewer** | Read only |

Sign-in sessions last 12 hours. Eight failed sign-ins in 15 minutes lock the email for the rest of that window.

## Modes

Set on **Autopilot**. Every save creates a new policy version and voids approvals given under the old one.

- **Observe** (default): agents report and suggest; nothing is sent to Meta except changes people make.
- **Approval required**: agents propose; an owner or approver approves one exact version. If the object, its live state or the policy changes before execution, the approval no longer applies.
- **Autopilot**: agents may act alone, but only for the action types the owner ticked and only inside the limits.

## Limits: blank grants nothing

- **Daily envelope**: the most the brand's managed and unmanaged campaigns may be set to spend per day. With no envelope, no change can raise spend.
- **Exposure** counts everything that can spend: active managed ad sets, monitor-only campaigns, scheduled launches, changes in flight, and reservations not yet released. An ad set whose campaign is off does not count.
- **Max increase** (amount and percent), **experiment allocation**, **reserve**, **cooldown** between changes to the same object, **allowed Pages / Instagram accounts / offers / destination URLs**, and an **expiry date** for the whole grant.
- **Minimum evidence**: minimum spend and conversions, attribution maturity (default 72 h), and maximum data age (stale data blocks automation).

Meta can spend up to 75% over a daily budget on a single day and settles billing on its own schedule, so the envelope is a planning limit, not a billing guarantee.

## What blocks a change

The executor re-checks everything just before writing to Meta and refuses when:

- data is older than the allowed age, or tracking for the brand's primary result is down;
- the grant has expired, or the policy changed after approval;
- another policy already controls the same budget, or the campaign is monitor-only;
- the currency is unknown or differs from the policy;
- the change would exceed the envelope, the increase limits or the cooldown;
- the object was paused by a person, rejected by Meta, restricted, or paused in an emergency. **Automation never turns these back on.** A person must resume them.

## Decisions inbox

Each card shows what changes, why, the data window, the spend at risk, the rule that produced it, and when it will be reviewed next.

- **Waiting for a decision**: needs an owner or approver.
- **Queued to run**: allowed by role or Autopilot rules; the worker sends it and reads it back from Meta before marking it done.
- **Could not run**: the executor refused it, with the reason.

## Imported campaigns

Campaigns found in Meta are **monitor-only**: shown and counted towards exposure, never changed by agents. An owner can opt one in on **Campaigns** ("Let automation manage this campaign"). A campaign cannot be managed by two policies.

## Launching a test

1. **Videos**: upload an MP4 or MOV and choose the offer. Each file is validated, thumbnailed, transcribed, described (opening 3 seconds, on-screen text) and tagged once; duplicates are detected.
2. Copy is drafted only from the offer's approved claims. The checklist screens each draft; anything flagged waits for an approver. This is separate from Meta's own review.
3. **Launch**: pick the variants, budget, success metric and length. The strategist pre-registers the test: one variable, a control, minimum evidence, a stop rule and the expected allocation bias.
4. Every object is created **paused** and read back. Activation turns the group on together, or nothing.
5. **Experiments** shows the evaluation hourly. A winner is chosen once, at the end, from matured data. "Inconclusive" is a valid result. Findings are scoped to the brand, offer and audience they came from.

If Meta rejects an ad, the reason is shown as an alert. Do not duplicate or disguise rejected ads to get around review.

## Tracking

**Overview** lists each signal (Meta pixel or dataset, CRM events) with its last event time. When a signal is down, results that depend on it show as **Unknown**, not zero, and scaling stops until it recovers. Operators can mark a signal as broken or repaired on **Brand setup**.

## Emergency controls

Both buttons are at the top of every brand page.

- **Stop automation**: cancels queued changes and blocks new ones from agents and Autopilot. Ads keep delivering exactly as they are. People can still make changes. Only an owner can resume automation, and resuming turns nothing back on.
- **Pause managed delivery**: stops automation, then asks Meta to pause every managed campaign and reads each one back. Type `PAUSE` to confirm. Monitor-only campaigns are not touched. Anything Meta does not confirm is listed with a link to pause it in Ads Manager.

## CRM import

Send paid enrollments, purchases and qualified leads from your CRM or checkout so tests are judged on real business results.

`POST /api/crm/{brandId}/events` with header `X-MAB-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" using CRM_WEBHOOK_SECRET>`. Requests older than 5 minutes are refused. Body (max 5 MB, 5,000 events):

```json
{
  "source": "checkout",
  "events": [
    {
      "external_id": "order-1042",
      "event_type": "paid_enrollment",
      "occurred_at": "2026-12-09T10:15:00+08:00",
      "value": "1999.00",
      "currency": "PHP",
      "ad_id": "120211234567890",
      "utm_content": "ad_120211234567890",
      "customer_email": "buyer@example.com"
    }
  ]
}
```

- `event_type`: `registration`, `paid_enrollment`, `purchase`, `qualified_lead` or `refund`.
- `external_id` deduplicates: sending the same event twice counts it once.
- Match to an ad with `ad_id`, or put the ad id in `utm_content` (`{{ad.id}}` in the ad's URL parameters). Unmatched events are kept and shown as unmatched.
- Email and phone are hashed with a salt before storage and never sent to the model.

## Connecting Meta

**Connections** starts the Meta sign-in. The first connection asks only for read access. Owners can later add ad management (`ads_management`, `pages_manage_ads`) or lead retrieval. After sign-in the app lists every Business Manager, ad account, Page and pixel the connection can reach. Nothing is used until an owner adds it to a brand under **Set up each brand** on the Connections page.

A brand has one or more **accounts**, each with a name the owner chooses ("Account 1", "Promo"). An account is exactly one Business Manager, one ad account, one Facebook Page and at most one pixel. Pick the Business Manager first: only its ad accounts are listed (Meta's own ownership, checked again when saving). Its Pages are listed first, then other Pages the connection can use, since a Page in another Business Manager can still run the ad account's ads. The pixels found on the chosen ad account are listed first. An ad account belongs to one account of one brand. A new ad account is checked with Meta, then its reporting sync starts; the brand's top bar lets reports be read per account or for all accounts together.

**Edit** changes an account; **Delete** removes it. Past reports stay. An ad account, Page or pixel that no other account of the brand uses leaves the brand, so a removed ad account stops syncing and nothing can be created in it. Removing is refused while the app manages campaigns in that ad account or a launch in progress uses the asset. Every change is recorded in Activity history. Brand setup shows the brand's accounts read-only, with a link back to Connections.

**Disconnect** revokes the token and deletes everything the app stored from that connection. Removing the app from Facebook settings does the same through Meta's deauthorize and data-deletion callbacks.

## Connecting Google Drive

Owners sign in once under **Connections → Google Drive**. Uploaded creatives go to the **Ads Pilot** folder in that Drive; Ads Pilot can see only the files it saved there and files you pick yourself. If the connection shows **Needs reconnecting**, press **Reconnect Google**. Setup steps for the Google Cloud side: [google-drive.md](google-drive.md).

## The Mac worker

A Mac does the background work: data refreshes, processing uploads and sending approved ads to Meta. The Account menu shows whether it is online. When it has been away for 2 minutes, every brand page shows a banner with the number of tasks waiting. Nothing is lost while it is off; the work starts again when it is back. Keep it plugged in and awake while ads are waiting to be sent.

## Refreshing data and Meta's limits

Reports update on their own every hour. **Refresh now** on Home and Campaigns downloads the chosen accounts again straight away. It can be used once every 15 minutes per ad account, not while a download is already running, and not while Meta has paused calls for that account; the button says when it can be used again. Viewers cannot start a refresh.

The date button in the top bar opens a calendar of two months (one on a phone): click the first day, then the last, and **Show these dates**. **1D**, **7D**, **1M** and **3M** under the calendar pick today, the last 7, 30 or 90 days. A range can be up to 92 days within the last 400. Days are the ad account's own days, so 1D (today) is always partial.

The first download of an ad account fetches its last 30 days. After that each hourly sync also fetches the next 30 older days, until 6 months are stored (3 months plus the 3 before them, for comparisons). Until then, a range that reaches back further says so, and a comparison is shown only when its whole period has been downloaded.

The app keeps itself well inside Meta's rate limits and never retries around a refusal:

- Every Meta call is logged (method, path without its query string, status, error class; never a token) and kept for 7 days.
- Each ad account, each connection and the whole app has an hourly call budget. On Meta's development tier: 200 per ad account, 400 per connection and 1,500 for the app; standard tier: 1,500, 3,000 and 15,000. A tier Meta has not reported counts as development. When a budget is used up, reads and writes wait until the hour rolls over; pausing a campaign is never held back.
- Reads stop while less than 40% of Meta's own usage allowance is left (25% on the standard tier), so writes and pauses always have room.
- After 10 refused calls in an hour (permission, invalid request, not found, policy), the app stops asking that account for 30 minutes.
- Asset scans run one at a time per connection, at most once every 10 minutes unless the permissions changed, and skip Instagram and lead-form lookups the connection has no permission for.
- Scheduled syncs skip an account synced in the last 10 minutes, and report downloads are polled with a growing wait instead of a tight loop.

Connections shows each connection's calls in the last hour against its budget, refused and throttled calls, and any account Meta has paused.

## Organic posting and comments

Off by default. This version does not post to Pages or reply to comments.
