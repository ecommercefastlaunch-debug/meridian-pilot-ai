# Meta capabilities: what this app uses, what it needs, and what happens when it isn't available

- **Pinned version:** Graph / Marketing API **v27.0** (`src/meta/version.ts`).
- **Verified on:** 2026-12-10, against official developers.facebook.com and transparency.meta.com pages. Each claim has its source URL. Anything marked **UNVERIFIED** could not be confirmed on an official page and needs re-checking during the first live smoke test.
- **Not verified live:** no call has been made to Meta from this codebase yet. Everything below comes from documentation. The demo adapter (`src/meta/demo-adapter.ts`) simulates these behaviours for the tests.

## 1. Version

| Version | Released | Marketing API until | Graph API until |
|---|---|---|---|
| **v27.0 (pinned)** | 2026-11-04 | TBD | TBD |
| v26.0 | 2026-07-29 | TBD | TBD |
| v25.0 | 2026-02-18 | 2027-02-23 | 2028-07-29 |
| v24.0 | 2025-10-08 | **2026-11-10 (expired)** | 2028-02-18 |

Sources: https://developers.facebook.com/docs/marketing-api/marketing-api-changelog and https://developers.facebook.com/docs/graph-api/changelog

- **Two expiry tables.** Marketing API endpoints expire on the Marketing API schedule, which is much earlier than the Graph API date for the same version.
- **Release cadence.** Meta releases a version roughly every four months and supports the previous one for at least 90 days. Calls to an expired version "may fail or be upgraded" (https://developers.facebook.com/docs/marketing-api/overview/versioning).
- **How to upgrade.** Read the changelog, bump `GRAPH_API_VERSION`, run `npm run smoke:meta` against a preview connection, then update this file.

## 2. Access model: permissions, Access Tier, app mode and Business Verification

These are four separate gates. Passing one does not imply passing another.

| Gate | What it controls | How you get it |
|---|---|---|
| **Permission (Standard Access)** | The app can use the permission, but only for people who have a role on the app | Automatic |
| **Permission (Advanced Access)** | Any user can grant the permission, for assets the app's role users don't own | App Review for each permission, plus Business Verification and an annual Data Use Checkup (https://developers.facebook.com/docs/graph-api/overview/access-levels) |
| **Marketing API Access Tier**: *Limited* (formerly "Standard") / *Full* (formerly "Advanced") | Rate-limit quota | Limited is the default. Full needs ≥500 successful calls in 15 days, an error rate under 15%, then "+Upgrade" in App Review → Permissions and Features. Renamed 2026-05-04 (https://developers.facebook.com/docs/marketing-api/marketing-api-changelog). |
| **App mode** | Who can log in. *Development*: role users only. *Live*: anyone, but only for permissions approved in App Review | App Dashboard (https://developers.facebook.com/docs/development/build-and-test/app-modes) |
| **Business Verification** | Required before other businesses can grant permissions, and for Advanced Access | Settings → Basic → Verification (https://developers.facebook.com/docs/development/release/business-verification) |

### Owner-operated accounts vs client-owned accounts

- **Your own accounts.** If RD only manages ad accounts owned by RD's own business portfolio, Standard Access to `ads_read` and `ads_management` is enough. Development mode also works, as long as every operator has a role on the app (https://developers.facebook.com/documentation/ads-commerce/marketing-api/get-started/authorization.md).
- **Client-owned accounts.** These need Advanced Access to every permission used, Business Verification and Live mode. Use **Facebook Login for Business** with a configuration (`config_id`) so the client chooses which assets to share. A **business-integration system user token** is scoped to exactly those assets (https://developers.facebook.com/docs/facebook-login/facebook-login-for-business).
- **Avoid `client_ad_accounts`.** Meta has temporarily restricted the `GET /{business}/client_ad_accounts` edge to apps that called it in the last 30 days. Discovery therefore uses `me/adaccounts`, plus business `owned_*` and `client_*` edges as a best effort. Any edge that fails is reported as *unavailable* in Connections, not as "no accounts".
- **A granted scope is not asset access.** `debug_token.granular_scopes[].target_ids` lists the assets each scope covers. Before every write, the app checks the asset relationship itself (`verifyIdentity`, `verifyDataset`).

## 3. Permissions requested, by enabled feature

The app starts with read access and asks for more only when an owner turns on a feature that needs it.

| Feature (setting) | Permissions | Notes |
|---|---|---|
| Connect and report (always) | `ads_read`, `pages_show_list`, `pages_read_engagement`, `business_management` | `business_management` (Meta: "Manage your business") is the only way to see which Business Manager owns each ad account, Page and pixel, so Brand setup can group them. The owner chose to include it on 2026-12-11; the app only reads with it. If it is declined, discovery skips `me/businesses` and the owner shows as "not shown by Meta" |
| Manage campaigns (Approval or Autopilot mode) | + `ads_management`, `pages_manage_ads`, `pages_read_engagement` | |
| Lead form outcomes (lead-gen preset) | + `leads_retrieval` | The app stores lead **counts** only, never field data |
| Comment summaries (off by default) | + `pages_read_user_content` | Aggregated into creative feedback; comments are treated as untrusted text |
| Organic posting / moderation (off by default) | `pages_manage_posts`, `pages_manage_engagement` | Not implemented in this build; separately permissioned |
| Instagram identity in ads | `instagram_basic` | Needed to list the IG account linked to a Page |
| Organic numbers (reconnect on purpose) | + `read_insights`, `instagram_manage_insights` | Asked for only when an owner reconnects on purpose ("Allow organic numbers" on Connections, `features=organic`), never on a normal sign-in. Until granted, posts and Instagram media still sync without numbers and the source says which permission is missing. **UNVERIFIED:** that these are the permissions the insights edges need |

Source: https://developers.facebook.com/docs/permissions. A permission unused for 90 days must be granted again.

## 4. Tokens and revocation

- **User tokens.**
  - The server exchanges the short-lived token for a long-lived one (about 60 days) with `GET /oauth/access_token?grant_type=fb_exchange_token`.
  - Data access expires separately after 90 days of inactivity (`data_access_expires_at`).
  - Source: https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived
- **System user tokens.**
  - Generate with `POST /{system-user-id}/access_tokens`, passing `set_token_expires_in_60_days=true` so tokens rotate. The old `/ads_access_token` endpoint no longer works.
  - Revoke with `GET /oauth/revoke`.
  - Source: https://developers.facebook.com/docs/business-management-apis/system-users/install-apps-and-generate-tokens
- **Detecting expiry and revocation.** `GET /debug_token?input_token=…` with an app token returns `is_valid`, `expires_at`, `data_access_expires_at`, `scopes`, `granular_scopes` and `error` (https://developers.facebook.com/docs/graph-api/reference/debug_token). The `connection_check` job runs it every 6 hours and on every auth error.
  - **Expired or revoked:** the connection becomes `expired` or `revoked`, all writes are blocked, and a *Reconnect* alert is raised.
  - **Never retried:** error codes 190 and 102 count as auth errors (`src/meta/errors.ts`).
- **Data deletion callback.** Meta POSTs a `signed_request` to `/api/meta/data-deletion`, which is verified with HMAC-SHA256 using the app secret. The app deletes everything it holds for that Meta user and returns `{url, confirmation_code}` (https://developers.facebook.com/docs/development/create-an-app/app-dashboard/data-deletion-callback).
- **Deauthorize callback.** `/api/meta/deauthorize`: the signed_request is verified and the connection is marked revoked. **UNVERIFIED:** the dedicated doc page returned 404 during verification.

## 5. Rate limits and how the scheduler uses them

Sources: https://developers.facebook.com/docs/graph-api/overview/rate-limiting/ and https://developers.facebook.com/documentation/ads-commerce/marketing-api/overview/rate-limiting.md

**Headers parsed** (`src/meta/usage.ts`):
- `X-App-Usage`: `call_count`, `total_cputime` and `total_time`, as a percentage of a rolling hour.
- `X-Ad-Account-Usage`: `acc_id_util_pct`, `reset_time_duration` (seconds) and `ads_api_access_tier`.
- `X-Business-Use-Case-Usage`: per business id and type (`ads_management`, `ads_insights`, …), with `estimated_time_to_regain_access` in minutes.
- `X-FB-Ads-Insights-Throttle`: `app_id_util_pct` and `acc_id_util_pct`.

**Limits we design around:**

| Limit | Limited tier | Full tier |
|---|---|---|
| Ad-account score: read = 1, write = 3 | max 60, 300 s block | max 9,000, 60 s block |
| BUC `ads_management` | 300 | 100,000 (+40 × active ads) |
| BUC `ads_insights` | 600 | 190,000 (+400 × active ads) |

Other limits, the same on both tiers:
- Mutations: at most 100 QPS per ad account.
- Edits to a single object: one every 30 s.
- **Ad set budget changes: 4 per hour per ad set.** The default policy cooldown is far longer.
- Spend-cap changes: 10 per day per account.

**Throttle errors:**
- Codes 4, 17, 32, 613 and 80000–80014.
- Subcodes 2446079, 1487742, 1504022, 1504039, 1885172, 1996, 5044001, 4841018, 1487632 and 1487225.

**Behaviour:**
- **Lanes.** Each ad account is its own lane (`meta:act_…`). App and user calls share a separate lane.
- **Throttle error.** The lane is suspended for `estimated_time_to_regain_access` or `reset_time_duration` when Meta supplies one. Otherwise the job uses capped exponential backoff with jitter.
- **Headroom.** Lanes reserve headroom: reads stop below 25% remaining, writes below 12%. Pause and emergency pause may use the last 2%.
- **Isolation.** A suspended lane never blocks another account's jobs.

## 6. Operations, fields and fallbacks

| Operation | Endpoint / fields | Required permission and role | Limitations | Fallback when unavailable |
|---|---|---|---|---|
| Discover businesses | `me/businesses` (id, name, verification_status) | business_management | | Connections shows "unavailable"; accounts can still be listed via `me/adaccounts` |
| Discover ad accounts | `me/adaccounts`, `{business}/owned_ad_accounts`, `{business}/client_ad_accounts` | ads_read; a task such as ADVERTISE or ANALYZE on the account | `client_ad_accounts` is restricted (§2); GET on `owned_ad_accounts` is documented as unsupported (**UNVERIFIED** in practice) | `me/adaccounts`; Login for Business asset selection |
| Discover Pages | `me/accounts`, `{business}/owned_pages`, `client_pages` | pages_show_list | | Owner enters the Page id; it is verified via `promote_pages` |
| Instagram identity | `{page}?fields=instagram_business_account` | instagram_basic | | Ads run Facebook-only, and the preview says so |
| Datasets (pixels) | `act_x/adspixels` (id, name, last_fired_time) | ads_read | | Launch is blocked with one actionable request |
| Lead forms | `{page}/leadgen_forms` | leads_retrieval, pages_manage_ads | | Lead-gen preset falls back to "raw CPL" without forms |
| Verify Page ↔ account | `act_x/promote_pages` | ads_management | | Write is blocked |
| Read structure | `act_x/campaigns`, `adsets`, `ads` with explicit `fields=` | ads_read | Paginated with cursors, checkpointed in `sync_state.cursor` | Last good snapshot, marked stale |
| Daily insights | Async `POST act_x/insights` (`level`, `time_increment=1`, `use_unified_attribution_setting=true`) → poll `async_status` → `GET {run}/insights` | ads_read | Data refreshes every 15 min and is final after 28 days. Since 2026-01-12, `7d_view` / `28d_view` windows are no longer returned. Run ids expire after 30 days (https://developers.facebook.com/docs/marketing-api/insights/best-practices) | Last good snapshot, marked stale |
| Deduplicated reach | Sync `GET act_x/insights` for the exact window, with no time_increment | ads_read | Not additive across levels or days. Hourly breakdowns return 0 reach | "Unavailable" (never summed) |
| Video upload | `POST act_x/advideos` with `file_url` (short-lived signed URL). Chunked: `upload_phase=start/transfer/finish` | ads_management | **UNVERIFIED:** how long the signed URL must stay valid while Meta fetches it | Chunked upload from the worker (`filePath`) |
| Video status | `GET {video}?fields=status` → `video_status` ready / processing / error | ads_management | | Poll with backoff. `error` fails that variant only |
| Create campaign | `POST act_x/campaigns` with `status=PAUSED` and `special_ad_categories` (required; `[]` when none) | ads_management | **Since v24:** `is_adset_budget_sharing_enabled` is required when budgets sit on ad sets (error 4834011) | |
| Create ad set | `POST act_x/adsets` with `status=PAUSED`, `promoted_object`, `targeting` | ads_management | Special-ad-category ad sets must set `targeting_automation.advantage_audience` explicitly (v26) | |
| Create creative | `POST act_x/adcreatives` (`object_story_spec.video_data`) | ads_management, pages_manage_ads | | |
| Create creative from an Instagram post | `POST act_x/adcreatives` with `object_id` (the Page), `instagram_user_id`, `source_instagram_media_id` and `call_to_action {type, value.link}`; read back with `source_instagram_media_id`, `instagram_user_id` in `CREATIVE_FIELDS` | ads_management, pages_manage_ads, instagram_basic | **UNVERIFIED:** the whole body (field names, that `object_id` is the Page, that copy fields are ignored), and that the media must be `boost_eligibility_info.eligible_to_boost`. Off by default: the owner ticks "Instagram posts" in Setup. `instagram_actor_id` is never used. The simulated adapter enforces the assumed rules | None: an Instagram post is never re-uploaded or turned into a Facebook post id. A refused creative fails that launch once |
| Create ad | `POST act_x/ads` with `status=PAUSED` | ads_management | Only ACTIVE or PAUSED are valid on create | |
| Previews | `{creative}/previews?ad_format=MOBILE_FEED_STANDARD` | ads_read | Full list of `ad_format` values is **UNVERIFIED** | Internal mock preview with the actual Page name, labelled "not Meta's preview" |
| Activate / pause | `POST {id}` with `status=ACTIVE` or `PAUSED` | ads_management | One edit per object per 30 s | Pause failure shows an Ads Manager link |
| Change budget | `POST {id}` with `daily_budget` in minor units | ads_management | 4 changes per hour per ad set. Daily budgets are averages. Ads Pilot assumes up to 175% of the daily budget on any one day (`OVERDELIVERY_BP` in `src/domain/budget.ts`), the stricter of the two figures Meta documents (75% in the v24 changelog, 25% on the budgets page). From documentation, not verified live. The authorization's total limit ("Most it may spend in total from today until the last day") counts from the day the authorization is saved, and saving again starts a new total. It counts only what Ads Pilot manages. Other campaigns in this account are outside it. | |
| Native split test | `POST {business}/ad_studies` with `type=SPLIT_TEST` (or `SPLIT_TEST_V2` for creative tests) | ads_management, business_management | 2–7 cells for V2 (https://developers.facebook.com/docs/marketing-api/guides/split-testing) | Directional comparison, labelled with allocation bias |
| Webhooks | Ad account fields `with_issues_ad_objects`, `in_process_ad_objects`; verified with `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the app secret) | **UNVERIFIED:** subscription permission | Retried for 36 h, up to 1,000 updates per delivery, duplicates expected | Scheduled structure reads every 15 min |
| Published Page posts | `GET {page}/published_posts` with the Page's own token, explicit `fields=` (`PUBLISHED_POST_FIELDS` in `src/meta/graph-adapter.ts`), `limit=50`, `after` cursor | pages_read_engagement; a role on the Page | Published posts only (dark posts made inside ads are not listed). Docs: up to 100 a page. **UNVERIFIED:** the exact field set this edge accepts | The permission error is kept as the source's state with the permission's name, never read as an empty library |
| Page posts for the creative library (`listPagePosts`) | One listing over two edges, with the Page's own token and the same explicit `fields=` on both (`POST_FIELDS` in `src/meta/graph-adapter.ts`), `limit=50`: first `GET {page}/published_posts`, then `GET {page}/ads_posts?include_inline_create=true&exclude_dynamic_ads=true` (the unpublished posts made for ads: dark posts and the posts created inside ads, without the posts catalog (dynamic) ads generate). The caller's cursor says which edge and holds that edge's own `after` cursor (`src/meta/page-posts.ts`). `promotable_posts`, which used to give both, was deprecated in Graph API v3.3 and no longer exists (Meta answers `(#100) Tried accessing nonexisting field (promotable_posts)`); it is never asked for | `published_posts`: pages_read_engagement; a role on the Page. `ads_posts` (Meta's reference): pages_manage_ads, pages_show_list, ads_management and the ADVERTISE task on the Page | A read-only connection (the default) is refused `ads_posts`. Every post from `ads_posts` is stored as not published unless Meta says otherwise; a post on both edges is one library row. Docs: `published_posts` returns about 600 ranked posts a year. **UNVERIFIED:** see section 9 | A permission refusal of `ads_posts` keeps the published posts, ends the import as complete and records "Posts made inside ads are not listed: Meta needs campaign management allowed for that." Meta's invalid-request refusal of `ads_posts` (code 100, class `invalid`, not a paging fault) does the same with "Posts made inside ads are not listed: Meta did not accept the request for them." Both count on Creatives as a source that needs attention, never as a failed import, never with Meta's text. A code 100 on `published_posts` or on the Page token read still fails the import. Any other error on `ads_posts` stays the error it is: a throttle or an outage is retried; an expired sign-in is recorded as the source's error and not retried |
| Instagram media | `GET {ig-user}/media` and `GET {ig-media}` with the Page's token, `fields=` `IG_MEDIA_FIELDS` (images, videos/reels, carousels with `children{id,media_type}`, `boost_eligibility_info`), `limit=50`, `after` cursor | instagram_basic; the account linked to a Page the user has a role on | **UNVERIFIED:** the shape of `boost_eligibility_info` (assumed `{eligible_to_boost, boost_ineligible_reason}`) | As above; a deleted media is reported gone |
| Organic numbers | `GET {post or ig-media}/insights?metric=…` (`FB_POST_METRICS`, `IG_MEDIA_METRICS` in `src/meta/types.ts`); views asked for videos only. Page posts: reach, views, engagements, clicks. Instagram: reach, views, engagements, saves, shares | read_insights (Page posts), instagram_manage_insights (Instagram) | Reach is the denominator. A figure Meta leaves out is null and named as unavailable, never zero. **Facebook saves and shares are always unavailable**: there is no saves metric, and shares are only a post field (`shares`) that this build does not read. **Engagements differ by platform**: Facebook is reactions only (`post_reactions_by_type_total`), Instagram is total interactions (likes, comments, saves, shares); compare them only within one platform. The simulated adapter reports exactly the same figures. **UNVERIFIED:** the metric names | A missing permission is an error stored with its name; posts still sync without numbers |
| Paging (every listing) | Each list read follows `paging.cursors.after` | | A page that says there is a next page (`paging.next`) but gives no cursor is a paging fault (`PagingFault` / `nextAfter` in `src/meta/errors.ts`), an error the caller sees, never the end of the list: structure, insights reach, discovery, the identity check, the client-reference searches, the creative library, the Page posts listing (both of its edges), audiences, the organic listings and the activity log all use the same rule | The read fails like any other failed read: it is recorded and retried later; nothing is marked removed |
| Id and host checks (organic reads) | Page, Instagram account, media and post ids must be numeric Graph ids (`123` or `123_456`) or the read is refused before any call. The Graph client refuses any absolute URL that is not https on `graph.facebook.com` (or the configured `META_GRAPH_BASE` host), because it attaches the token | | No caller passes an absolute URL today; paging uses the `after` cursor | |
| Account activity log | `GET act_x/activities?fields=event_time,event_type,object_id,object_type,application_id,extra_data` (`ACTIVITY_FIELDS` / `activityPath` in `src/meta/graph-adapter.ts`); `after` only when Meta returned a cursor | **UNVERIFIED:** none is stated; `ads_read` is assumed | Meta's docs: one week's data by default and no parameters. Who made an edit is never asked for. See "Account activity log" below | Switched off for that account with a plain reason; edits are then checked by snapshots only, as before |
| Batch reads | `POST /` with `batch=[…]`, max 50 | | Each item counts against limits; failed items return `null` | Sequential reads |

### Currency

- **Units.** Budgets are in the account currency's smallest unit, so `daily_budget=2000` USD means $20.00 (https://developers.facebook.com/documentation/ads-commerce/marketing-api/bidding/overview/budgets.md).
- **Insights.** Insights return decimal strings, which are parsed into minor units without float math (`src/lib/money.ts`).
- **CONFLICT:** the ad account `spend_cap` read and update sections disagree on units. This app never writes the account `spend_cap`.

### Billing cutoffs: what a local cap can and cannot do

A local envelope cannot guarantee a precise billing cutoff:
- Meta may spend above a daily budget on a given day; see the budget flexibility row above.
- Insights lag by up to roughly 15 minutes for delivery data, and conversions arrive days later.

The dashboard shows this caveat next to every envelope.

## Account activity log

Ads Pilot reads Meta's account activity log so that an edit made in Ads Manager and undone between two reads is still seen. It is a read only, behind the same adapter as every other call, with a simulated twin (`src/meta/demo-adapter.ts`); the code is `src/domain/activity.ts`. The daily cycle acts on it only for a brand whose owner switched it on (see below); otherwise it is read and stored and nothing acts on it.

**The call.** `GET act_<id>/activities` with an explicit field list of six fields and nothing else: `event_time`, `event_type`, `object_id`, `object_type`, `application_id`, `extra_data`. No time range and no limit are sent. A cursor (`after`) is sent only when Meta's own page returned one. A page that says there is more (`paging.next`) without a cursor is a paging fault, never the end of the log.

**Who made an edit is never read.** `actor_id` and `actor_name` are never requested, stored or logged; neither are `object_name` and `application_name` (untrusted names the design does not need). An entry is only "ours", "unmatched" (someone else, or unknown), "unknown_object", "before_journal" or ignored, with its time, object and kind. Old and new values are kept only for budget, status and schedule entries and only in a normalised form (a budget in minor units as digits, a status word from a known set, an ISO time); anything else, and every other kind (a rename, for one), keeps no value, so names Meta puts in `extra_data` are never stored.

**How Ads Pilot tells its own changes from someone else's.** Ads Pilot records every change it sends to Meta, at the moment it sends it: one row per write call in a journal of its own writes (`meta_write_journal`, written in `src/meta/journal.ts` at the one place every adapter is built, `src/meta/index.ts`, for the live adapter and the simulated twin alike). Each row holds the object, the kind of change (created, budget, status, schedule or other), the new value in the same normalised form as the log's entries, the time it was sent (the application clock, just before the call) and the outcome: accepted, refused (Meta answered that it did not apply it, or our own limits stopped it before sending) or unknown (no answer: Meta may have applied it). The row is written on its own transaction, so a rollback of the caller never removes it, and a write whose row cannot be written is not sent, with one exception: a pause (setting a campaign, ad set or ad to PAUSED) only stops spend, so it is sent even when its row cannot be written (the journal table missing, a database error, an object the mirror and the journal do not know yet); the failure is logged and the row is written after the call if it can be by then. Before refusing any other write on an object neither the mirror nor the journal knows (one just created whose answer was lost and found again by its client reference), Ads Pilot reads that one object from Meta once, as a normal read within the call budget, to learn its ad account. A POST that reaches Meta outside one of these journaled write calls is refused before it leaves, except the two reads Meta takes over POST (the insights report run and a batch of GETs), so a future write method cannot slip past the journal. It never holds a token, a request body, a name, a caption, Meta's error text or anything about a person. An entry in Meta's activity log is ours when an accepted or unknown row of the same object and kind was sent from 10 minutes before the entry to 2 minutes after it, with the same value when both sides have a comparable one; a created entry is ours when the row that created it returned its id. Each row matches one entry at most, nearest first, and the last 24 hours are matched again on every read, so a match made before a later entry or a late outcome is corrected. Entries on campaigns Ads Pilot does not manage are counted and ignored; an entry on an object the mirror does not know yet is kept without values (`unknown_object`), decided on a later read and deleted after 30 days if it stays unknown. Known limits: a person's change of the same kind and value made within that window right around one of Ads Pilot's own changes can be taken for Ads Pilot's; and edits made before the journal started for an account (its first journaled write or its first read of the log) cannot be told apart: they are stored as `before_journal`, never as someone else's, and coverage for those dates is "not available" with the reason "Ads Pilot started recording its own changes on <date>; edits before that cannot be told apart". `application_id` equal to this app's id is stored as a second signal only and never decides. There is no delete event for campaigns, ad sets or ads in Meta's list; deletion is still found by the structure sync.

**The switch.** Each brand has an owner-only setting in Autopilot's Setup, under Limits: "Use Meta's activity log to notice changes made outside Ads Pilot" (`use_activity_log` in `autopilot_settings`, added by migration 0017, off for every brand with no backfill). Off: the log is read and stored, the journal is written, and nothing acts on the log; coverage is "not available" with the reason "Not switched on yet", reviews read "Edits checked by snapshots only", and Connections says "Activity log: read, not used yet (switch it on in Limits)". On: entries from the moment it was switched on (stored as `use_activity_log_since`) act as described below; earlier ones are treated like entries from before the journal started.

**Before the owner switches it on:**
- Apply migration 0017 first. Without it pauses still go through, but every other write to Meta is refused with "the own-writes journal is not installed: apply migration 0017".
- Deploy the web app and the worker together: both must run the code that journals their writes. A worker still on older code makes unjournaled changes, which the log would show as someone else's and hold for 7 days.
- Do the live, read-only check of every UNVERIFIED item below.
- Until then, edits are checked by snapshots, as before.

**What the daily cycle does with it** (A3, `src/cycle/outside-edits.ts`): each of the four daily refreshes reads the log for every account after the structure sync and the day's figures, and only when that account's figures synced in the same refresh (when they fail or are deferred the log is not read that time and no attempt is recorded). It is a read; a failed or refused read never fails the refresh, it only sets coverage. A read takes at most 10 pages (`PAGES_PER_READ`; about 250 entries at Meta's default page size, UNVERIFIED) and stops early at the page that reaches back to what an earlier read already covered (less 24 hours, which are matched again); a read cut short at 10 pages leaves the unread older part as a gap marked as left by the page budget, whose dates are "not available" (below). With the switch on, an entry no journaled write of ours explains, on a managed campaign, ad set or ad, of kind budget, status or schedule, made after the switch-on and older than 30 minutes, sets the same 7-day hold a snapshot difference sets (never shortened), and when it falls inside an increase's measured days (from the increase to the end of its review days) holds that increase (on that ad set, or under that campaign) with "Its budget was changed outside Ads Pilot on Dec 7, so this increase is not measured" and no figures, and raises the usual manual-edit alert. Entries from before the journal's start for the account, entries on objects the mirror does not know, creations and anything else never hold. An increase's review waits while a failed read's gap lies over its days (then expires naming the dates), and runs on snapshots, labelled "Edits checked by snapshots only", whenever coverage is "not available" (below). The 10 PM run does not read the log: an edit made between the 6 PM refresh and 10 PM is still refused at send time by the 10 PM run's own live check when the live state differs, and the midnight refresh reads the entry and holds what it touches.

**What was SEEN** (Meta's Node.js Business SDK at commit 46fb58375a4cc0858ab435e6a7cf23f9d03e2985, and Meta's "Ad Account, Activities" reference page, read on 2026-12-13; names only, no code copied, see `THIRD_PARTY_NOTICES.md`):
- The edge `act_<id>/activities` (the SDK's `AdAccount.getActivities`); it is read-only.
- The field names above, among the 13 the SDK lists.
- The event types Ads Pilot sorts into budget, status, schedule and created (`EVENT_KINDS` in `src/domain/activity.ts`). Anything else is "other": counted, never acted on.
- That the docs say the edge "returns one week's data by default" and "doesn't have any parameters".

**What is UNVERIFIED** (exercised only against the simulated twin; not verified live):
- The `after` cursor, and any paging at all on this edge (`limit`, `before`, `since`, `until` and `time_range` are never sent).
- The look-back: one week is what the docs say; the real maximum is unknown. More than 7 days between good reads is recorded as a gap. Consequence if it is shorter than a week: a read that reaches the end of the log fills every gap in the last 7 days, so days could read as covered that were never listed.
- Any rate limit of its own on this edge.
- The permission needed (none is stated; `ads_read` is assumed).
- What `application_id` means: that it names the app that made the write. It never decides alone.
- The shape of `extra_data`. Ads Pilot reads `old_value` and `new_value` only when they are a string or a number at the top level of a JSON object; any other shape gives no old or new value, never an error. Also the units of a budget's value (assumed minor units, as Ads Pilot sends them): if Meta reports another unit, our own budget writes are seen as unmatched, which holds rather than lifts.
- Which run-status entries mean paused and which mean resumed (the new status must come from `extra_data` or from our own snapshot).
- The values of `object_type` (stored by no one; the object's level comes from Ads Pilot's own mirror).
- That entries are listed newest first, and that an entry is never re-sent with different text. Consequence if not newest first: a page whose first entry is older than its last switches the log off for the account ("Activity log: off. Meta returned the log in an order Ads Pilot does not expect. Edits are checked by snapshots only."): the log is not used, and edits are checked by snapshots; no day is marked covered from that read. A log in some other order that this does not catch would have its later pages missed on every read, not only until a later one.
- Whether Meta logs one change as two entries of the same kind. Consequence: the second entry finds no journal row of ours and reads as an outside change (a 7-day hold, and the increase it touches held).
- Whether creating an object also logs budget, status or schedule entries for it. Ads Pilot treats such an entry, within minutes of its own journaled creation of that object, as its own; if Meta logs them much later, they read as outside changes.
- Whether Meta's own systems (automatic rules, delivery or policy actions, budget optimisation) write entries that look like a person's edits. Consequence: they would read as outside changes and hold what they touch.
- How late an entry appears after a write, and the format of `event_time`. Entries are matched to our writes: an entry Meta logs from 2 minutes before to 10 minutes after our write; one that appears later is still matched when its own time is inside that window. A time Ads Pilot cannot read is stored, dated at the read, and never acted on; while such an entry is stored, coverage of any period in the week before its read is "not available" with the reason "Some entries had a time Ads Pilot could not read", so those reviews run on snapshots.
- That every listing returns `paging.cursors.after` on a page that has more (this edge and every older live listing, which now use `nextAfter` in `src/meta/errors.ts`). Consequence: a listing that pages another way (only a `paging.next` URL, say) now fails loudly with a paging fault instead of silently ending at its first page.

**Coverage** (`coverage` in `src/domain/activity.ts`), per account and period. First **the switch**: off for the brand, coverage is "not available" with the reason "Not switched on yet", and a period that starts before the owner switched it on is "not available" with "Ads Pilot started using it on Dec 7; edits before that are checked by snapshots." With the switch on, three states:
- *Complete*: the log was read through the end of the period with no error, and no gap lies over it.
- *Incomplete* (the review waits, then expires naming the dates): a transient failure, a throttle or an expired sign-in left a gap over the period, or more than 7 days passed between the last covered moment and the start of a good read's window, or the last good read is before the end of the period. The covered-until mark stays where it was, the span is kept as a gap and the Manila dates are named. A failed read is never read as "no edits". Connections says "Activity log: on, but the last read failed on Dec 9; increases wait until it is read" while the last read failed.
- *Not available* (judged on snapshots, labelled "Edits checked by snapshots only"): Meta refused the call as unsupported or for a permission, refused the cursor, or the read hit a paging fault (a next page without a cursor, a cursor that repeats), or a page came back oldest first; Connections then says "Activity log: off." with the plain reason ("Meta did not give this connection permission to read it.", "Meta does not offer it for this account.", "Meta serves it, but did not let Ads Pilot page through it for this account." or "Meta returned the log in an order Ads Pilot does not expect."), never Meta's own error text, and a later good read turns it back on. Also not available, with the log still on: dates only a read cut short by the page budget left unread ("That part of the log was too long to read"; Connections says "Activity log: on, but part of it was too long to read (Dec 6, Dec 7); those days are checked by snapshots"); a period in the week before a read that stored an entry whose time did not parse ("Some entries had a time Ads Pilot could not read"); a period that starts before the first read could reach, or before the journal of Ads Pilot's own writes started; and an account whose log has no good read yet ("Activity log: not read yet").

A later good read fills the gaps only back to where it reached (where it stopped, or the oldest entry it read when the page budget cut it); a gap further back, or older than Meta's one-week window, stays.

**Check it once live, read-only, before the owner switches it on:** first that the log lists newest first and that each entry's time reads, then every other UNVERIFIED item above, with one read of one owned ad account (no write), comparing an edit made by hand in Ads Manager with what the log returns.

## 7. Advertising Standards and special ad categories

Base: https://transparency.meta.com/policies/ad-standards/

The internal checklist (`src/domain/compliance.ts`) links each check to the relevant section:
- Prohibited commercial practices: /deceptive-content/prohibited-commercial-practices/
- Unacceptable business practices (fraud and scams): /fraud-scams/unacceptable-business-practices/
- Discriminatory practices, which covers the special ad categories: /unacceptable-content/discriminatory-practices/
- Restricted goods and services (financial services, health and wellness, and others): /restricted-goods-services/
- Social issues, elections or politics: /SIEP-advertising/SIEP/

**Special ad categories**
- **Values:** `HOUSING`, `EMPLOYMENT`, `FINANCIAL_PRODUCTS_SERVICES` (replaced `CREDIT` in January 2025), `ISSUES_ELECTIONS_POLITICS` and `ONLINE_GAMBLING_AND_GAMING`.
- **Who must declare:** US advertisers, or anyone targeting the US, Canada or certain parts of Europe, must declare housing, employment and financial ads.
- **Targeting restrictions:**
  - Age is fixed at 18–65+, and gender can't be chosen.
  - Locations need a radius of at least 15 mi / 25 km.
  - No location exclusions, and no zip codes or neighbourhoods.
  - No behaviour or demographic targeting.
  - No lookalike or saved audiences.
  - Source: https://developers.facebook.com/docs/marketing-api/audiences/special-ad-category
- **Classification.** The app classifies each **offer and market** separately. For example, a course *about* real estate investing is not automatically a housing ad, while an ad offering a property is. Anything ambiguous is set to `REVIEW_REQUIRED`, which blocks launch until a human decides.

## 8. Recent changes this build already handles

- **v24:**
  - `is_adset_budget_sharing_enabled` is required for ad-set budgets (sent as `false`).
  - Legacy ASC/AAC campaigns are blocked. This app only creates manual campaigns.
- **2026-01-12:** 7d_view and 28d_view are gone. We use each ad set's unified attribution setting and display it.
- **v26:**
  - `targeting_automation.advantage_audience` must be explicit for special-category ad sets.
  - `pretty`, `debug` and `If-None-Match` are ignored, and root `?ids=` requests error. Neither is used here.
- **v27:**
  - Device expansion is a new default. The strategist plan sets `targeting_automation.individual_setting.device=0` unless the owner opts in.
  - Lookalike `country` / `location_spec` are rejected. Lookalikes are not used.

## 9. Still unverified (check during the first live smoke test)

- The deauthorize callback payload format (the doc page returned 404).
- Whether `GET {business}/owned_ad_accounts` lists accounts in practice.
- The subscription permission for ad-account webhooks.
- The full list of preview `ad_format` values.
- Whether the `ads_api_access_tier` header values changed after the May 2026 rename.
- The definition of `video_thruplay_watched_actions`.
- The Meta Postman collection, which did not render during verification.
- Organic inventory (not verified against v27.0, not verified live; checked only against Meta's SDK field lists on 2026-12-13 and exercised only against the simulated adapter):
  - The fields and permissions of `GET {page}/published_posts` (the `attachments{media_type,target{id}}` expansion is not in the SDK's PagePost field list; the library's Page posts listing asks for it too).
- The library's Page posts listing (`published_posts`, then `ads_posts`; it replaced `promotable_posts`, which no longer exists. Not verified live; exercised only against an injected fake fetch and the simulated adapter):
  - The fields `ads_posts` and `published_posts` accept from `POST_FIELDS`, in particular `is_eligible_for_promotion`, `promotable_id`, `call_to_action` and the `attachments{media_type,target{id}}` expansion. A field `ads_posts` refuses (Meta's #100) ends that edge with "Posts made inside ads are not listed: Meta did not accept the request for them." and the published posts kept; a field `published_posts` refuses fails the import with Meta's error, never silently.
  - That `ads_posts` pages with cursors (`paging.cursors.after`), as the listing assumes, and that `include_inline_create=true` adds the posts created inside ads.
  - That Meta accepts `exclude_dynamic_ads=true` on `ads_posts` and leaves out the posts catalog (dynamic) ads generate.
  - Meta's note that `published_posts` returns about 600 ranked posts a year: older or lower-ranked published posts may not be listed.
  - Which error class Meta gives a connection without `pages_manage_ads` / `ads_management` on `ads_posts`. Only a permission error (codes 10, 200, 294, 299, 3) is read as "not allowed", and a code 100 (class `invalid`) as "not accepted"; if Meta answers with another code, the import fails with that error instead of ending with a plain reason.
  - The shape of `boost_eligibility_info` on Instagram media (assumed `{eligible_to_boost, boost_ineligible_reason}`).
  - The insights metric names: Page posts `post_impressions_unique`, `post_video_views`, `post_reactions_by_type_total`, `post_clicks`; Instagram media `reach`, `views`, `total_interactions`, `saved`, `shares`. Also that they need `read_insights` and `instagram_manage_insights`: both names are kept in one place, `NUMBERS_PERMISSION` in `src/library/organic.ts`, and asked for by the OAuth scope set `organic` (`SCOPE_SETS.organic` in `src/server/meta-oauth.ts`).
  - That `published_posts` and `{ig-user}/media` list newest first. A regular refresh within 7 days of a complete pass stops only at a page whose every dated post is older than 90 days, so one pinned or back-dated post (or a different order) costs about one extra page read rather than hiding recent posts; the weekly complete pass reads every page whatever the order.
  - With `META_LOGIN_CONFIG_ID` set (Facebook Login for Business), the OAuth dialog sends the configuration and no `scope`: the owner must add `read_insights` and `instagram_manage_insights` to that Meta login configuration. The "Allow organic numbers" reconnect link cannot add them.
- Account activity log (Part 3, not verified live; checked only against Meta's SDK and docs on 2026-12-13 and exercised only against the simulated twin). See "Account activity log" above, whose UNVERIFIED list (with what goes wrong if each assumption is false) is the full one. **Check it once live, read-only, before the owner switches it on:**
  - The `after` cursor and paging on `act_x/activities` (the docs say the edge has no parameters).
  - The time range and look-back: one week by default per the docs; whether `since`, `until` or `time_range` work (never sent).
  - Any rate limit of the edge, and the permission it needs (`ads_read` assumed).
  - That `application_id` names the app that made the write; the shape of `extra_data` and the units of budget values in it; which run-status entries mean paused or resumed.
  - Newest-first order; whether one change is logged as two entries; whether a creation also logs budget, status or schedule entries; whether Meta's own systems write entries; how late an entry appears and the format of its time.
  - That every older listing returns a cursor on a page that has more: each now fails loudly with a paging fault if it pages without one.
- The Instagram media owner field (`owner{id}` on the single media read at 10 PM): whether Meta returns it with the Page's token, and in which form (an id as a string, assumed; a number is read as its digits). If the form differs, every post would be refused at 10 PM as owned by another account; if Meta never returns it, the post is judged from the stored record as before.
- Instagram post reuse (task J2, not verified live; exercised only against the simulated adapter). **Check it live with one owned account before an owner ticks "Instagram posts" for a real account:**
  - The creative body `{ object_id: <page>, instagram_user_id, source_instagram_media_id, call_to_action }` on `act_x/adcreatives`, and that reading the creative back returns `source_instagram_media_id`.
  - That the Instagram account must be the one linked to the Page named in `object_id` (the app refuses any other before sending).
  - That a media whose `boost_eligibility_info` says not eligible is refused by Meta, and with which error (the app never sends one).
  - Which product types can be reused (the app refuses stories and anything not an image, video/reel or carousel).
  - Ownership at 10 PM: the single read of the media just before launch (`getInstagramMedia`) now also asks Meta for the media's owner (`owner{id}`, `IG_MEDIA_SINGLE_FIELDS` in `src/meta/graph-adapter.ts`) and returns it as `metaOwnerId`, null when Meta does not return it. **UNVERIFIED:** that Meta returns `owner` on this read with the Page's token. When Meta does return it, the 10 PM run and the noon check compare it with the Instagram account the post was planned under and refuse a post whose Meta-reported owner differs (`igOwnerMismatch` in `src/reuse/instagram.ts`); when Meta returns none, the post is judged from the app's stored record of the media (`organic_posts.owner_meta_id`), taken from the account listing it was imported from.


## Scheduling

Native ad set start and end times, review timing, parent campaigns and pauses by people: see [scheduling.md](scheduling.md#meta-capability-matrix-scheduling).
