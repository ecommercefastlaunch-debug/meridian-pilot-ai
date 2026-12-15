# Sales attribution (Pancake POS)

Ads Pilot can read a brand's orders from Pancake POS and set them beside Meta's spend: which ad an order came
through, how much of the money was collected, what a kept purchase cost. It is off for every brand until an owner
connects a shop and switches it on. Design: [the design](superpowers/specs/2026-12-14-sales-attribution-design.md);
release record: [sales-attribution-release.md](sales-attribution-release.md).

## What it reads, and what it never writes

**Reads.** Pancake POS, read-only, with the shop's own API key: the shop, the list of orders by time window and one
order's details (`GET` only; the client cannot send anything else). From Meta: nothing new. Two reads Ads Pilot
already makes return one more field each (a creative's `url_tags`; an ad set's targeting, kept as an audience
summary). Webhooks from POS are hints only: a hint names an order to read again, it is never trusted as the order.

**Never writes.** Nothing to Pancake. Nothing to Meta: hand-made ads are reported, never fixed (no tag edits, no
creative edits, no republishing); existing-post ads keep their post id. Nothing the live Autopilot reads: the planner,
the 10 PM run, the limits, the guards, `tracking_health`, alerts, `crm_events` and `verifiedProfit` are untouched.
A stale POS feed cannot pause, block or release spend. The tests in `tests/85-attribution-guards.test.ts` prove the
planner's and the 10 PM run's inputs are byte-identical with the feature on and off, and walk the whole import graph
of the live path.

The chat gets one more fact, `collected_sales`, only while the switch is on: totals per currency for the dates on
screen (spend, net collected, kept purchases, placed, cost per kept purchase, ROAS, share settled, COD still pending,
coverage, unmatched orders), the feed's freshness and the top five campaigns by spend. Never an order number, an
order id, a shop id, an ad id, a URL or a key, and never a row per order.

## Data stored, and data never stored

**Stored, per brand (every table has `brand_id` and the brand isolation policy):**

- The connection: shop id, the API key encrypted (the same helper as Meta tokens), the webhook secret as its SHA-256
  (and, once, encrypted until the owner has seen it), status, watermarks.
- Orders: the POS order id, the order number only when it is fit to show (never one shaped like a phone number, an
  address or a link), kind, status and stage, the dated status changes, amounts in minor units with their currency,
  the ad fields the order carries (ad id, UTM values, page and post ids), links between returns and their orders.
- Matches: which ad, ad set, campaign, creative and audience an order is credited to, by which rule version, with
  every earlier decision kept (`is_current` marks the one in use).
- The Meta side: dated history of each ad's creative and each ad set's audience, from the day the switch is on, and
  the tag audit of each ad's `url_tags`.
- Diagnostics (the 30-order report), sync intervals, cost inputs the owner types, and a log of POS calls (time,
  endpoint, HTTP status; never a query string or key).

**Never stored:** a customer's name, phone number, address, e-mail, note or any customer field; the API key in plain
text, in an environment variable, a log line, an error, a job result, the audit log, a page, the chat or a prompt;
the webhook body as received.

## What starts a POS job (R1, R7)

Nothing arms a future run of itself. Every trigger is an event or the refresh Duet already calls.

| Trigger | What it queues | When |
|---|---|---|
| The cycle refresh (`tick`) | The current six-hour slot's `pos_reconcile` per active connection of an enabled brand; the history snapshot and tag audit per enabled brand | At 00:00, 06:00, 12:00 and 18:00 Manila, whenever the refresh runs |
| A webhook from POS | The order's re-read, or the current slot's reconcile when the hint names no order | When POS sends one |
| "Sync now" (owner) | The current slot's reconcile | On the button |
| Connecting a shop, saving a new key | The connection check, then the sample report and the history import | Once |
| The Mac worker starting, or regaining the database | The current slot's reconcile for each active connection of an enabled brand whose orders watermark is more than six hours old or not set | Once per event |
| A backfill or drain with more to read | Its own next page or interval, to run now | Immediately, same unit of work |

A window that is not finished waits for the next trigger. Banned: a job choosing a later `run_after` for itself.
Switched off, a brand's jobs exit before any call (`skipped: "off"`), `tick` queues nothing for it and its webhook
answers an authentic delivery 200 and keeps nothing (a refusal would make Pancake stop delivering); without the secret, 404.

## The money rule

- Amounts are normalised once, when an order is applied: `PHP` is whole pesos (×100), `PHP100` is centavos, `VND`
  as is, `VND100` ÷100 only when it divides exactly. Any other code, `USD` included, is `unknown_currency`: those
  orders are counted, never valued.
- Net collected sales are merchandise only, from orders POS marks as collected ("Collected (per POS status)",
  status 16), less refunds and returns. Shipping the customer pays is shown on its own, never as sales.
- Meta's own purchases stay in their own column, labelled "Purchases (Meta-reported)", and are never added to,
  subtracted from or averaged with POS figures.
- One source of truth per sales stream. Each brand has one `purchase_authority`: `crm` (the default) keeps Home's
  verified line and the chat's `verified_profit` from the CRM import, with the POS block beside it, labelled; `pos`
  replaces that line with "Order records now come from Pancake POS". The owner chooses, on the Connections panel;
  confirming amounts never switches it. No figure anywhere adds the two.
- An order that arrives through both the CRM import and Pancake is linked, never counted twice. Nothing links them
  yet, so the Connections panel says the overlap is "Not measured yet"; it never shows 0.
- Amounts stay hidden until the owner confirms three sample orders ("Confirm its amounts"). A shop that was retired
  before its amounts were confirmed keeps them hidden until "Confirm its amounts" or "Remove shop".

## Known limits

- **Pancake's shapes are not verified against a live shop.** Field names, the webhook payload, whether POS can send
  a custom header, and the order the list returns rows in all come from Pancake's public documents and offline
  fixtures. The connect check refuses to import when the sample disagrees.
- **The diagnostic samples the newest 30 orders of one page of 100.**
- **Split shipments are not modelled:** an order is one shipment.
- **Existing-post and Instagram-reuse ads send no `url_tags`** (decision 4), with the tag helper on or off; their
  tag audit shows them as "Not tracked", and their orders match only when the link itself carries the ad id.
- **USD orders are counted, not valued** (decision 5).
- **The tag helper's switch is SQL-only** (`attribution_settings.tag_helper`, decision 12): no screen sets it, and it
  takes effect only when the brand's attribution switch is on too.
- **Vercel Deployment Protection must be off for the webhook URL** (`/api/pos/pancake/<hook id>`), or POS gets a
  login page instead of Ads Pilot.
- **Migration 0019 was changed in place during development.** Apply it only to a database that has never run an
  earlier 0019 (staging and production have not).
- **The webhook secret is shown once, in a framed box**, which needs a browser that sends Fetch Metadata headers
  (Chrome, current Safari). Another browser sees a plain line and the secret stays waiting; "Make a new webhook
  secret" replaces it.

## What is unverified about Pancake (design 7.7)

| Assumption | If wrong | Safe because |
|---|---|---|
| `id` is the order's permanent key and the detail read takes it | Orders could merge or split | The connect check proves it on the sample or stops |
| The list's time filter is in seconds and filters by the chosen basis | Windows return too much or nothing | Every result is checked against its window; a miss stops the watermark |
| The list returns the fields the documents show | Thin rows | Missing fields mark the order for a detail read |
| Times are UTC | Order dates shift by eight hours | The report shows three orders with Manila times to compare with POS |
| `PHP` is whole pesos, `PHP100` is centavos | 100-fold error | Amounts hidden until the owner confirms three sample orders |
| Status 16 means the shop collected the COD money | "Kept" counts orders not yet remitted | Labelled "Collected (per POS status)"; remittance can replace it later |
| The webhook payload names the order plainly | Hints carry no id | Falls back to an early reconcile; counted on the panel |
| `ad_id` on a chat order is the ad that started the conversation | Wrong credit | Each route starts unconfirmed; nothing counts in headline figures until the owner confirms it |
| Returns point at their original order | Returns not linked | An unlinked return is listed for review, never a negative sale and never a second purchase |
| What statuses 11, 12, 13 and 20 mean | Wrong bucket between placed and confirmed | None of the four changes kept purchases or money |
| Which fields prove a captured prepayment (`prepaid`, `transfer_money`) | Prepaid orders are never counted as collected (their payment stays "unknown") | The 30-order report says "Prepaid amounts seen: yes/no"; nothing sets `prepaidVerified` but the demo |
| Where refunds live (`refunds` by default) | Refunds go unseen and net collected is overstated | The report says "Refund records seen (field): yes/no"; the field is a contract setting only the demo writes |
| How an exchange or replacement order is marked | An exchange is counted as a second sale | The report says "Exchange or replacement orders seen: yes/no"; no rule recognises them until one is set |
| A split shipment is one order, not several | One sale counted two or three times | Not checked yet: compare the order count with POS for a day that had split parcels |
| `order_returned_ids` sits on the return and names the original | Returns linked the wrong way round; the original loses value it never had | The report flags a return placed before the order it points to |

The prepaid, refund and exchange settings (`prepaidVerified`, `refundField`, `kindRules` in the connection's contract)
have no owner control yet: nothing is live, so setting them from a real shop's report is a step before the first real
shop counts money (see the release notes' remaining shop steps).

Also unverified until the owner-run checks below are done (design 15):

- That Meta returns `url_tags` for the brand's creatives, applies them on existing-post and Instagram-media
  creatives, and moves an ad's `updated_time` when its creative changes.
- Whether today's hand-made ads carry any usable id. If not, history for today's spend is "unattributed" and only new
  or re-tagged ads match. The tag audit says so on day one.
- Whether the ad id survives the landing page's form, redirects and the handoff to Pancake. If not, form orders show
  "missing id"; the next step is fixing how the link passes its parameters on.
- Whether Pancake's own Ads report agrees with these numbers (a closed order there is not a collected sale).

## Owner-run checks (need RD's approval; never run by tests)

Nothing here runs in tests or CI; each step touches a real shop, a real database or Meta, and waits for RD.

1. **Apply migration 0019 on staging** (the controller, with RD's go-ahead). See [deployment.md](deployment.md#release-0019-sales-attribution).
2. **Create a shop API key in POS:** Settings › Apps › Webhook/API › API Key › Add. Limits: read-only; no "View
   customers" permission; only the warehouses that ship this brand. No IP allow-list (the Mac's address changes).
3. **Save the shop id and key** in Connections › Pancake POS, and tick the ad accounts that advertise this shop.
4. **Paste the webhook URL and the secret header** into POS (Settings › Apps › Webhook/API › Webhook URL), data type
   "orders" only.
5. **Read the 30-order report.** Confirm the three sample amounts. Confirm each route that looks right.
6. **Look at three orders in POS** whose origin is known (two from known ads, one organic) and type their numbers
   into "Order numbers to check" on the Pancake POS panel, then "Run again".
7. **Enter costs** (cost of goods, courier, failed delivery, fees) for contribution.
8. **Choose the authority** for order records if a CRM import is also running.
9. **Meta:** no new permission. The read-only connection is enough; `url_tags` is one more field on a read that
   already happens.
10. **Later, when RD approves one:** a launch with the new tags, followed through the real checkout, to confirm the ad
    id arrives on the POS order.

## Rollback

- **Stop it for a brand:** switch the brand off (Connections › Pancake POS). Jobs stop before any call, the webhook
  keeps nothing (an authentic delivery gets 200, so Pancake keeps delivering), screens and the chat show what they showed before. Stored orders stay; switching on again shows the
  same figures.
- **Remove the schema:** `migrations/rollback/0019_down.sql`, before `0017_down.sql` (0018 belongs to another
  branch). It refuses, and changes nothing, while `pos_orders` holds any row: once a shop has been imported, roll
  back the code and leave the schema, or switch the brand off.
- **Retention:** the nightly retention drops orders older than the brand's own insights retention (by order date;
  an old order that a kept return, exchange or replacement still points to stays), diagnostic runs and finished sync intervals after 90 days, and the POS call log after 7 days. The creative and
  audience history is never pruned: re-matching an order reads it.
