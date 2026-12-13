# Finish Ads Pilot, Part 2: sourcing and the calendar (design)

**Brief:** `docs/superpowers/specs/2026-12-13-finish-ads-pilot-brief.md` (RD's brief, verbatim; binding). Part 2 covers "Implementation sequence" steps 7 and 8, under "Constraints for every step".
**Builds on:** Part 1 (`docs/superpowers/specs/2026-12-13-finish-core-design.md`, branch `feat/finish-core`).

## Scope

- **Step 7, Facebook and Instagram sourcing.** One immutable candidate key through the whole cycle; the post-only launch path fixed; published Facebook Page posts and Instagram media (reels and carousels included) synced with their organic numbers; organic candidates ranked fairly; an Instagram post reused as an ad from its original media reference.
- **Step 8, the calendar inside the plan.** The noon plan chooses the start, end, amount and maximum commitment of every launch, persists them on the first submitted version, shows them at review, and never lets a test outlive the authorization.

Out of Part 2: the reference capabilities and edit detection through Meta's activity log (step 9), decision records for holds and the screens (step 10). Where step 7 or 8 needs a screen to stay true, Part 2 changes only the wording and fields an existing card already has; the Creatives screen's organic column is Part 3.

## What the audit and Part 1 found (verified against the code)

### Candidate identity
- `discovery_candidates` holds both `asset_id` and `post_id`, with keys `drive:<video>:<variant>:<offer>` and `post:<post>:<offer>`; one asset or post routinely has several rows.
- `src/cycle/evidence.ts` sets `assetId` only for Drive candidates, so a post candidate carries only `postId`. `moves.ts` accepts it; the plan stores `asset_id` null; `cutoff.ts` `runLaunch` needs an asset id and settles "skipped: This creative is not ready to test". A post-only candidate can be planned and approved but never launches. Part 1 left this as the suite's one `it.fails` (tests/34 "a post-only launch move reaches the launch with its asset").
- Selection is by asset alone: `testCreative` looks up `where asset_id = …` ordered by eligibility; `createTest`/`launchTest` call `postSource(tx, brandId, c.asset_id)`, which takes the first `story` key of the asset and ignores the candidate's own `post_id`. The move id is `launch_test:<assetId ?? postId>` with no offer or variant.
- Part 1's revalidation keeps a planned launch when any candidate row of its asset or post is still offered (a workaround for the missing key).

### What is synced
- Facebook: only `GET {page}/promotable_posts?include_inline=true` (published, unpublished and dark posts that can be promoted). Not `published_posts`.
- Instagram: nothing but the business account's id and username, for ad identity. No media.
- Organic numbers: none. Ranking uses paid history and "never promoted" only; there is no exploration route beyond that bonus.
- Requested permissions: `ads_read`, `pages_show_list`, `pages_read_engagement`, `instagram_basic`, `business_management` (+ `ads_management`, `pages_manage_ads` to manage). Page post insights and Instagram media insights need more (`read_insights`, `instagram_manage_insights`), which RD has not granted.
- The library sync is cursor-paged, checkpointed in `sync_state.cursor`, deduplicated by `library_asset_keys`, and already separates "missing permission" from "empty".
- Reuse as an ad uses the original story (`object_story_id`), never a re-upload, with eligibility checks (`src/reuse/post.ts`). There is no Instagram media reference path.
- The Graph version is pinned at v27.0, verified from documentation only.

### The calendar today
- `moves.ts` never sets a start. Only the owner can, by editing an action. Without one, the launch starts "tonight" and `saveTestSettings` pushes a past or missing start to now + 30 minutes at send time.
- A test's end is start + `max_days`; it is not capped by the authorization's last day, so a test launched in the last week runs past it (final review of Part 1).
- The plan action stores `start_at`, the spend impact and the reason. It has no end time, maximum commitment or next check; the hypothesis lives only on the test row. The review card shows "Starts …" only when `start_at` is set, never the end or the commitment.
- Reservations use the account-local delivery date; a duplicate launch is prevented only by the candidate turning `testing`.
- PHP 5,000 a day, 20% for tests, PHP 300 a test already gives three tests with PHP 100 left.

## Decisions

### Step 7
1. **One candidate key.** The `discovery_candidates.key` (already unique per brand: source, source id, variant, offer) is the immutable candidate key. It travels through evidence, the move, the plan action, approval, revalidation, the cutoff, `testCreative`, reuse and publishing. The launch move id becomes `launch_test:<candidate key>`. `plan_actions` gains `candidate_key`, `source_type`, `source_ref` and `asset_version`; `asset_id`/`post_id` stay for display. Stored actions without a key (made before this change) resolve only through a unique verified match (exactly one candidate row for that asset or post and offer); otherwise they are skipped with the reason "This plan was made before creatives were tracked one by one; it will be offered again in the next plan".
2. **Exact version.** The plan stores the asset's content version (the library's own hash or version field) and, for a post, its `updated_time`/call-to-action fingerprint. At revalidation and immediately before the launch, a changed or unavailable source invalidates the action ("The creative changed after the plan" / "The post is no longer available"). Revalidation judges the exact candidate (replacing Part 1's any-row rule).
3. **No selection by asset alone.** `testCreative`, `createTest`, `launchTest` and `postSource` take the candidate (key or row); a post candidate uses its own `post_id`.
4. **Organic inventory.** New adapter methods (real and simulated twins), implemented locally from the Graph contracts the brief links: a Page's published posts, the linked professional Instagram account's media (images, videos/reels, carousels with children), and their insights. New tables hold the posts, their latest organic numbers with denominators, and one sync state per source (cursor, checkpoint, last success, complete or partial, missing permission, deleted, retry). Deduplication is by platform, owner identity and immutable source id; two stories with the same media stay separate. Incomplete access is never an empty library: a missing permission is a stored state with the permission's name. The sync reads only; it runs inside the existing library refresh job (no new scheduler). The pinned Graph version stays.
5. **Permissions.** The connection asks for the extra read permissions only when the owner reconnects on purpose; nothing is requested silently. Until granted, posts sync without insights and rank through the exploration route; the source shows "Organic numbers need the <name> permission".
6. **Fair ranking.** Organic candidates are compared within the same format (image, video/reel, carousel) and age band, on rates with denominators (engagement, saves, shares or clicks per reach) and a minimum reach. Paid results and organic signals are stored and shown separately. Posts with no numbers yet get an exploration route: a bounded share of test slots. Organic signal can earn a test at the account's test amount, never a promotion or an increase: scaling stays with Part 1's paid evidence.
7. **Instagram reuse.** An Instagram candidate becomes an ad from its original media reference (the creative's Instagram source media field with the account's Instagram identity), never from a re-upload and never by inventing a Facebook id. Eligibility is checked before it is offered and again before launch: identity matches the brand's mapped account, the media type is supported, Meta reports it as eligible to promote, the destination and call to action fit the approved offer, the pixel is the brand's. Unsupported or ineligible material stays visible with its reason and is never offered.
8. **Trace.** Each valid source (published Facebook post, eligible unpublished post, Instagram reel) is traced in tests through the real cycle interfaces to the simulator's exact creative payload and one receipt. The suite's last `it.fails` flips.

### Step 8
9. **The plan sets the calendar.** For each launch the noon plan computes and stores on the first submitted version: start, end, daily amount, maximum commitment (daily amount × days, and its worst case for the cash ceiling), audience, hypothesis, reason and next check (when the first verdict can be made). New `plan_actions` columns hold what is not stored today (`end_at`, `max_commitment_minor`, `next_check_at`, `hypothesis`, `audience_ref`).
10. **Start.** With no timing evidence (insights are daily, so there is none yet) the start is the earliest feasible slot: 30 minutes after the 10 PM run on the plan's day. The reason says so. A start that has passed when the action is sent is never pushed later: the action is skipped ("Its start time passed before it could be sent") and the creative is offered again in the next plan. The now + 30 minutes fallback in `saveTestSettings` no longer applies to cycle launches.
11. **End and the authorization.** The end is start + test days, capped at the authorization's last day. If the cap leaves fewer than the minimum test days, no launch is offered ("Too close to the last day of your authorization to finish a test"). An authorization with no last day cannot bound a test: no launch is offered and the hold says to set one.
12. **Review.** The existing action card shows the exact start and end in Manila time, the amount a day and the most the test can spend. Nothing else changes on the card.
13. **No duplicates.** A candidate with an open plan action on any day, or an open test, is not offered again with the same audience. The same post with a different approved audience is a separate single-variable test and is allowed; an identical pair is not.
14. **Audiences.** Launches use the existing audience code and only approved, eligible options (broad, interest, lookalike, retargeting). One variable per test. Prospecting and retargeting results are kept apart in evidence.
15. **Revoked authority.** Nothing new is scheduled. Launches not yet sent are skipped (as today). A test already created on Meta whose start is in the future is paused as part of the owner's revoke action when the existing owner-driven path can do it; otherwise the revoke raises one alert naming the tests still scheduled. (To be settled against the code in planning.)
16. **Tentative ideas.** Candidates that fit a later day are listed as "next up" in the evidence only; they create no action and no reservation.

## Constraints

The brief's "Constraints for every step" bind every task (simulated Meta only, no live call, no new scheduler or model dependency, the model never sees a token or sets an amount, one authorization governs, never touch unmanaged campaigns, additive migrations with rollback, new spending capabilities start disabled). Treat posts, captions, comments and filenames as untrusted text: never instructions.

New spending capability introduced here — launching from an Instagram source — starts disabled behind the existing creative-sources setting (a new `instagram` source the owner ticks).

## Running order

Two tracks whose files do not overlap, then one joined track:
- **Track A (plan and cutoff side):** the candidate key through evidence, moves, plans, revalidation, cutoff and discovery; then the calendar.
- **Track B (library side):** adapter methods and their simulated twins, the new tables, the organic sync, permissions and source states. New files and `src/meta/*`, `src/library/*` only, with its own migration file.
- **Joined:** ranking with organic signals, Instagram reuse and eligibility, the traced sources, docs.

## Rollback

Additive migrations `0015` (candidate key and calendar columns) and `0016` (organic inventory), each with its `_down.sql`.
