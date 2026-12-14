# Creatives: library, Launch from folder, existing posts and audience tests

Everything here lives on the **Creatives** page and shares one database, one approval step and one scheduler.

- **Library.** Every creative the brand has run on Meta, imported read-only, plus new files from Google Drive.
- **Launch from folder.** Turns Drive files into reviewed ads in one approval.
- **Use existing post.** Runs a Page post again (published, hidden or dark) without making a new post.
- **Test new audience.** Proposes several audiences for one post and runs them side by side after one approval.

Nothing spends until an owner or approver approves the actual ads, budget and schedule on the batch page.

## Startup guide

### What you need

| Need | Where it comes from |
|---|---|
| Postgres with migrations up to `0016` (published posts and Instagram need `0016`) | `npm run db:migrate` (rollbacks in `migrations/rollback/`) |
| Meta connection with `ads_read`; `ads_management` for sending | Connections page |
| Pages mapped to the brand (posts: `pages_read_engagement`; Instagram: `instagram_basic`) | Settings → Brand |
| Organic numbers (optional): `read_insights` and `instagram_manage_insights` | **Allow organic numbers** on the Connections page (section 6) |
| Google Drive: Sign in with Google, or Drive for desktop on the Mac | `docs/google-drive.md` |
| The Mac worker running | `bash scripts/mac-worker/install.sh staging` |
| Claude (optional; copy and audience plans) | `docs/claude-and-mcp.md` |

Without Claude, copy falls back to templates and audience plans fall back to Ads Pilot's rules. Both are labelled that way on screen.

Optional settings for the worker (`.env`):

- `APP_DATA_DIR`: where partial downloads and staged copies go. Defaults to `~/Library/Application Support/Ads Pilot/<env>`. Never inside Google Drive.
- `DRIVE_DESKTOP_ROOTS`: the folders that Drive for desktop syncs, separated by colons. Defaults to `~/Library/CloudStorage:/Volumes/GoogleDrive`.

### Try it with no accounts (demo, simulated Meta, no spend)

Run these one after another:

```bash
npm run db:reset
```

```bash
npm run demo:library
```

```bash
npm run demo:launch
```

```bash
npm run dev
```

Sign in as `owner@demo.local` with the demo password from `src/demo/seed.ts`, then choose **RD Masterclass (DEMO)**. `demo:library` imports the simulated ad account and adds the fixture used below:

- a dark post, a hidden post, an ineligible post and a deleted post
- the account's audiences: visitors, registrants, video viewers, a customer list, a lookalike and a seed that is too small

With no Mac worker running, queued jobs wait and a banner says so. To run them by hand, use `npx tsx e2e/run-jobs.ts <job kind…>`. That helper only ever talks to the simulated Meta in a demo database.

## Walkthrough

### 1. The library

**Creatives → Library** lists one row per unique video, image or post, with spend and weighted ratios for the chosen dates.

- "Refresh from Meta" imports history read-only: archived, paused and deleted ads where Meta still returns them, unused media and Page posts.
- Page posts come from two Meta lists, read one after the other: the Page's published posts (`published_posts`), then the posts made for ads, which are never published on the Page (`ads_posts`, dark posts and posts created inside ads). Meta lists the posts made for ads only to a connection allowed to manage campaigns (`pages_manage_ads` and `ads_management`). On a read-only connection, if Meta answers with a permission error (expected, not yet checked live), the published posts are still imported, the import still completes, and the Page posts row in the import details reads "Posts made inside ads are not listed: Meta needs campaign management allowed for that." If Meta instead refuses the request for the posts made for ads as invalid (its error #100, for example a field it does not accept there), the import completes the same way and the row reads "Posts made inside ads are not listed: Meta did not accept the request for them." Either counts among the sources that "need attention", not as a failed import. Any other answer to the posts made for ads (for example a limit or an outage) is an error of the import, as before. A post on both lists is one row.
- Open any row to see its ads, its copy versions and where it ran.

### 2. Launch from folder

1. Go to **Creatives → Launch from folder**.
2. Paste Drive links or Drive for desktop folders, or upload files (they go to your Drive first). Tick **Remember this folder** to watch it. A watched folder only ever makes drafts.
3. The batch page lists what was found and what was skipped, with the reason for each skip. Each row shows a preview, AI copy, the button and the cover. You can edit a row, pick another frame, upload a cover, or leave the row out.
4. Fill in the settings for the whole batch: account, Page, approved landing page, audience, budget and dates. Times show in the account's time zone, with Manila time beside them.
5. Click **Approve and schedule N ads**, once.
6. The worker creates everything paused, reads it back from Meta, and only then schedules it. Each row then shows its result and an Ads Manager link.
7. Any edit after approval cancels the approval.

### 3. Use an existing post

Open a post (or a creative built on a post) in the library. The detail panel shows **Run this post again**. Pick the offer, then choose **Use existing post**.

On the batch page:

- **The existing post**: whether it is published, hidden or dark, its text, button and link, and how many earlier ads used it.
- **Eligibility**, checked against your settings and then live with Meta. It covers the Page, the ad account, whether the post was deleted or can't be promoted, unsupported media, and whether the link matches the landing page. Each reason is shown.
- If the post links somewhere else, it is not changed. The page says to make a new variation from the original file instead.
- An existing creative that already shows this post in the account is reused. Otherwise a creative is made from the same post id (`object_story_id`). Ads Pilot never makes a new post.

![Audience test review](screenshots/audience-test-review.png)

### 4. Test new audience

From the same panel, choose **Test new audience**. Save the settings. Ads Pilot then proposes audiences from two sources: the ad account's own audiences and Meta Targeting Search.

| Strategy | What it uses | When it is left out |
|---|---|---|
| Broad | Location and minimum age; Advantage+ audience on (disclosed) | Never |
| Interests | Up to 5 interest ids returned by Targeting Search and validated | No valid interest found |
| Lookalike | A lookalike Meta says is ready, or a new 1% from a converter seed of at least 100 people | No ready lookalike or usable seed; special ad category |
| Retargeting | Website visitors and video viewers (7, 14 or 30 days) | No such audience or pixel; left out of the test by default |

Every card shows:

- the targeting before and after
- what is strict, what is a suggestion, and what Meta may expand
- Meta's estimate, only when Meta gives one
- the daily spend
- the reasoning behind the proposal

You can untick a card, rename it, change its budget, or remove targeting that was found. **Propose again** starts fresh.

The plan is checked on the server before it is shown. Interest ids must come from Meta. Customer lists are never used without approval. Sensitive interests are refused, and windows other than 7, 14 or 30 days are refused. The server recomputes the budget.

Under each test, **Evidence** shows the skill version and checksum, what was not proposed and why, and the server's checks.

What stays the same across a test:

- Only the audience changes. Each ad set owns an equal daily budget.
- Prospecting audiences exclude people who already converted.
- Retargeting is read on its own.

One approval covers the whole test. After it, these steps run in order:

1. Make any new audience.
2. Wait until Meta has filled it. A new lookalike can take hours, and the test never starts late.
3. Create everything paused.
4. Read it back, including the targeting Meta applied.
5. Schedule.

A retry first checks what already exists on Meta, so nothing is created twice.

### 5. Watch the results

The campaign page has an **Audience test** table, grouped by post and by test. Each row shows:

- strategy
- status
- spend
- impressions
- link CTR
- link CPC
- results
- cost per result
- ROAS
- a suggested decision

The results column follows the test's own conversion event, such as purchases or registrations.

- Totals are weighted and never mix currencies.
- You can switch the attribution setting and the dates.
- Each row opens to show the targeting Meta applied.
- The table shows when the data was last synced, and that the latest days can still change.
- A winner is named only after 7 days, with at least 5 results in each ad set and a cost per result at least 20% lower than the next one.
- A "Pause candidate" is a suggestion only. Pausing goes through **Needs review** and waits for approval.

**Save what this test showed as a learning** stores a versioned finding for the brand (learning 1, 2, …). Its evidence is aggregated ad set numbers only. Later proposals for the brand pass the recent learnings to the media-buyer skill.

![Audience test comparison](screenshots/audience-test-comparison.png)

### 6. Published posts and Instagram

The daily cycle can test a creative that already exists as a post: a published Facebook post, a dark post an
earlier ad used, or an Instagram post. This section says what is imported, what each note means, how posts
are ranked and what is refused. Which sources the cycle may test is chosen in Setup, **Limits**, **Creatives
to test** (see [the daily cycle](daily-cycle.md#4-turn-it-on)).

**What is imported, and when**

- The published posts of every Page mapped to the brand, and the posts (images, videos and reels, carousels)
  of every Instagram account mapped to the brand that is linked to a Facebook Page. They are read only.
- This happens inside the library refresh: "Refresh from Meta", and on its own every 6 hours (four times a
  day).
- The first import reads everything. After that, a regular refresh reads the newest posts, back to 90 days,
  and stops at the first page where every post is older. A complete pass that reads everything again, and
  notices posts deleted on Meta, runs at most once every 7 days per source. So a post deleted on Meta usually
  still shows in the library for up to 7 days, and longer while a complete pass stays partly imported (below).
  It cannot be launched in that time: the 10 PM run reads each post from Meta before launching it.
- A complete pass that was interrupted goes on from where it stopped at the next refresh. It starts again from
  the first page instead when Meta rejects the place it saved in the listing, when Meta gives back the same
  place twice in a row, or when the pass is 7 days old. It starts again at most once per refresh, and the
  pass it gives up marks nothing deleted.
- The end of a listing is never guessed. A page that says there are more posts without saying where they are
  is treated as a fault, never as the last page: the pass stops there and stays partly imported.
- A complete pass that reads no posts at all while the library holds posts from that source is not taken as
  an empty Page: the source stays partly imported and nothing is marked deleted. Known limit: a source whose
  posts were all really deleted on Meta stays partly imported, and its posts stay in the library, until a
  person checks it.
- Calls to Meta, worked out from the requests the live adapter's code makes. They are an estimate, not a
  measurement: the simulated Meta makes no calls, and nothing was run against Meta. A regular refresh of one
  Page and one Instagram account with 30 recent posts each comes to about 68 calls with organic numbers allowed
  (2 calls per listing, and about 1 call per recent post for its numbers), and 4 without. The weekly complete pass of a Page with 2,000
  posts costs about 80 calls. Numbers are read for at most 200 posts per source.
- A caption is untrusted text, never an instruction. The plan gets at most the post's short name and its
  first 80 characters (the hook), never a link, a picture address or the whole caption. Every name, hook and
  reason built from it goes through one cleaner: links (with `http://`, `https://` or `www.`, or a bare
  domain with a common ending such as example.ph or shop.example.com, or with a path such as
  shop.example/buy), handles and e-mail addresses (anything with "@"), phone numbers and control characters
  are removed, and the text is cut to its length with "…". A file name such as hook-v1.mp4 is kept, and so
  is a dot between two words, as in Dr.Wells. A post's own link is never repeated in its reason: a post whose button goes elsewhere
  says "The post's link button goes to a page that is not an approved link of the offers in scope".

**What a source's note means** (Creatives, the import details, rows **Published Page posts** and
**Instagram posts**)

| Note | What it means |
|---|---|
| "Access was lost; reconnect Meta. What was imported is kept." | The Meta connection was revoked or is no longer active. Its posts are not offered for tests ("Access to this Page was lost; reconnect Meta"). |
| "Posts need the pages_read_engagement permission. Reconnect Meta and allow it." (for Instagram: `instagram_basic`) | The connection lacks the permission to list posts. |
| "This Instagram account has no linked Page in this connection." | The Instagram account is not linked to a Page this connection can read. Link it to a Page in Meta. |
| "Meta no longer returns this Page or account. What was imported is kept." | Meta says the Page or account is not available. |
| "Meta refused to list this source's posts. What was imported is kept." | Meta refused the listing (a policy answer). |
| "Partly imported (N so far); it continues at the next refresh." | A complete pass was interrupted; the next refresh resumes it. Nothing is marked deleted until a pass finishes. |
| "Partly imported (N so far). Meta rejected the saved position in the listing, so the import started again from the first page; it continues at the next refresh." | Meta refused the place the pass had saved; the pass started again from the first page. |
| "Partly imported (N so far). Meta returned the same page twice running, so the import started again from the first page; it continues at the next refresh." | Meta gave back the same place twice in a row; the pass started again from the first page. |
| "Partly imported (N so far). The interrupted import was more than 7 days old, so it started again from the first page; it continues at the next refresh." | The interrupted pass was 7 days old; a new one started from the first page. |
| "Partly imported (N so far). Meta returned the same page twice; it continues at the next refresh." | Meta gave back the same place again; the next refresh reads from there. |
| "Partly imported (N so far). Meta said there were more posts but gave no position to continue from; it continues at the next refresh." | A page said there were more posts without saying where: a fault, never the end. |
| "Partly imported (N so far). Meta listed no posts although this source holds some; nothing was marked deleted, and it reads again at the next refresh." | The pass read nothing while the library holds posts from this source; nothing is marked deleted. |
| "Organic numbers need the read_insights permission" (for Instagram: `instagram_manage_insights`) | The posts are imported, but without reach, clicks or other numbers. |

A missing or lost source is never shown as an empty library, and a number that was not fetched is shown as
missing, never as zero.

**Organic numbers are asked for only on purpose**

Reach, clicks and the other organic numbers need two extra read permissions, `read_insights` (Page posts)
and `instagram_manage_insights` (Instagram). They are asked for only when the owner reconnects on purpose
with the **Allow organic numbers** link on the Connections page, never on a normal sign-in. When the app uses
a Meta login configuration (`META_LOGIN_CONFIG_ID`), the owner must add both permissions to that
configuration in Meta: the link cannot add them.

**How organic numbers rank a post**

- A post is compared only with the brand's other posts of the same platform (Facebook with Facebook,
  Instagram with Instagram), the same format (video, image, carousel) and the same age band: up to 7 days,
  8 to 30 days, 31 to 90 days, and over 90 days.
- It is compared on rates per person reached: clicks, saves plus shares, and engagements. Raw totals never
  count, so a post seen by many people does not win on size alone.
- A post needs a reach of at least 500, and at least 3 comparable posts that also reach 500. Otherwise it has
  no ranking yet ("No organic numbers yet", "Reach under 500" or "Fewer than 3 comparable posts").
- The ranking is worth up to 30 rank points. The card says how it did, for example "Organic: ahead of 100% of
  3 videos from the last 30 days (reach 4,200, 3.1% clicked)".
- Paid results stay separate and are counted as before.
- Organic numbers only ever earn a test, at the normal test amount. They never set a budget, and no
  increase, promotion or pause ever reads them.

**The exploration slot**

One test slot in three goes to a published post with no ranking yet (new, or without enough numbers), newest
published first; with fewer than three open slots, none is kept for it. A slot one route cannot fill goes to
the other. Dark posts (ad-only, listed only among the posts made for ads), and Drive videos always compete on the
ranked route.

**Instagram posts**

- Off by default. Only the owner can switch them on: Setup, **Limits**, tick **Instagram posts (reused as
  they are)**.
- "Reused as they are" means the ad is built from the Instagram post's own media id, with the Instagram
  account it belongs to. The post is never downloaded and uploaded again, and never turned into a Facebook
  post id.
- An Instagram post is refused, with the reason on its candidate, when:
  - "This Instagram post belongs to <account>, which is not the Instagram account mapped to this brand";
  - "This Instagram post belongs to <account>, which is not linked to the Page this ad runs under";
  - "Access to this Instagram account was lost; reconnect Meta";
  - "Meta no longer returns this Instagram post";
  - "Instagram stories can't be reused as ads here" (stories, and anything that is not an image, video, reel
    or carousel);
  - "Meta says this Instagram post can't be promoted: <Meta's reason>";
  - "Meta has not confirmed this Instagram post can be promoted";
  - "The offer has no approved landing page for the ad's button";
  - "The offer's pixel is not mapped to this brand";
  - "No offer in scope uses this Instagram account";
  - "More than one offer uses this Instagram account, so Ads Pilot cannot tell which one this post is for";
  - "This Instagram post's account is no longer granted to this brand";
  - "This Instagram post has no stored record with its account; the next refresh reads it again";
  - and "Instagram posts are switched off in Setup" when the box is not ticked.
- Which offer an Instagram post is for is decided by its account alone: a post is offered only when exactly
  one offer in scope uses that Instagram account, and then ANY post of that account can be offered for that
  offer. The ad's button is always "Learn more" and sends people to that offer's approved landing page. The
  launch's reason names both: "It is for <offer>; its button sends people to <landing page's host>.". Read the post's name on the card before 10 PM: if it is not a post for that offer,
  disapprove it.
- At 10 PM the post is read from Meta once more before anything is made. That read also asks Meta who owns the
  media: when Meta names an owner other than the Instagram account the post was planned under, the post is
  refused (the noon check does the same). When Meta names none, whether the Instagram account is the brand's is
  judged from Ads Pilot's stored record of the post (UNVERIFIED: that Meta returns the owner on that read). If
  Meta refuses that read, the launch is skipped with "The Instagram post could not be checked with Meta, so it
  was not sent. The next plan can offer it again.".
- Instagram posts have no picture on the review card yet, so the post's name is the only way to recognise it
  there.
- **Before ticking it for a real account**, the Instagram creative must be checked once, live, with an
  account the owner owns (see "Needs a live, read-only check" below). It has never been sent to Meta.

### 7. Next to test

**Creatives** opens with **Next to test**: what the noon plan would try next, and why. It is read only:
nothing on it ranks, approves, launches or reserves money. The rows are the plan's own answer, in this order:
tonight's planned launches ("Tonight 10:30 PM"), then the candidates the plan would offer next ("Next plan",
or "Waiting for a free slot"), then those testing, blocked and retired. Each row shows its picture, its name,
its source ("Drive video", "Facebook post" or "Instagram post"), its organic signal for a post, and its status:

- "Eligible", "Testing", or "Testing: a second audience can be tried".
- "Blocked: <reason>", for example "Blocked: This Instagram post's account is no longer granted to this
  brand".
- "Retired, not retried automatically": a test that was judged and paused. Its creative is not tested again on
  its own.
- A new or unmeasured post says "New or unmeasured post: tried in a reserved slot".

When no new test can start, the section says why once: "No new test can start right now: <reason>". An
account without testing set up says "Testing is not set up for: <accounts>". "Review candidate" opens the
details in place.

**Pictures.** An Instagram picture is Meta's own address, shown only when it is https on Meta's picture hosts
(`fbcdn.net`, `cdninstagram.com`). It is loaded by the owner's browser only, with no referrer: Ads Pilot never
fetches, proxies or stores it, and never hands it to Duet, a connector or the chat. Meta's picture addresses
expire. When a picture cannot be loaded, the image is removed on its error and the box reads "No preview",
with no broken-image icon (the same on the Autopilot action card).

## The media-buyer skill

- Skill: `skills/media-buyer/SKILL.md`, with references in `skills/media-buyer/references/`.
- Claude Code: `.claude/skills/media-buyer` links to the same files.
- The app loads the same files through `src/audience/skill.ts` (version from the front matter, SHA-256 of all files). Every plan in `media_plans` records both.
- Plan schema and server validation: `src/audience/plan.ts`. The model never gets a Meta token or a write tool. Its output is only a plan, which the server validates before anyone sees it.
- Evaluation fixture: `skills/media-buyer/evals/cases.json`, run by `tests/20-post-reuse-audiences.test.ts`. It covers all four strategies, missing seeds, invented interests, expansion, insufficient budget, special categories, a 45-day window and a wrong account.

## Safety

- No spend without an owner or approver approving the actual ads, budget and schedule. The brand's budget limits are checked at approval and again when sending.
- Any edit after approval cancels the approval, and the queued send does nothing.
- Never: a new post made in place of an existing one, a creative already delivering on Meta replaced, a late start, or a longer end date.
- Customer data never goes to Claude. Proposals see audience names, sizes and statuses only, and learnings keep aggregates only.
- Tokens, signed URLs and lead details are never logged.

## Verified here, and what needs live access

- **Verified with simulated Meta and the test suite:** everything above. Sections 1 to 5: 228 unit and integration tests, plus 15 browser tests including the full audience-test path, and the production build. Section 6 (published posts and Instagram): `tests/51` to `tests/55`, counted in [the daily cycle, section 8](daily-cycle.md#8-what-was-checked-here-and-what-depends-on-you). Nothing in section 6 was checked against a real Meta account.
- **Needs a live, read-only check before first use:**
  - The library's Page posts listing on RD's Page: `published_posts` (needs `pages_read_engagement` and Page access through the business), then `ads_posts` with `include_inline_create=true` and `exclude_dynamic_ads=true` (Meta's reference: `pages_manage_ads`, `pages_show_list`, `ads_management` and the ADVERTISE task on the Page, so a read-only connection should get the first reason above instead). It replaced `promotable_posts`, which Meta deprecated in Graph API v3.3 and no longer has (Meta answered `(#100) Tried accessing nonexisting field (promotable_posts)` on staging). Not verified live: the fields both edges accept (in particular `is_eligible_for_promotion`, `promotable_id`, `call_to_action` and the `attachments{media_type,target{id}}` expansion), that `ads_posts` pages with cursors, that Meta accepts `exclude_dynamic_ads=true` on `ads_posts`, which error Meta gives a connection without campaign management on `ads_posts` (a permission error reads as the first reason above, Meta's #100 as the second; any other error fails the posts import), and Meta's note that `published_posts` returns about 600 ranked posts a year.
  - Targeting Search and `adinterestvalid`.
  - Delivery estimates.
  - Reading custom audiences.
  - The three reads added for section 6: a Page's published posts (`published_posts`), an Instagram account's media and one media (`{ig-user}/media`, `{ig-media}`), and the organic numbers (`insights`). Also: every metric name and the permission it needs (`docs/meta-capabilities.md`, section 9), the shape of Meta's "can be promoted" answer on Instagram media (`boost_eligibility_info`), and that both listings come newest first (a regular refresh relies on it to stop at 90 days).
  - Whether Instagram picture addresses load in the owner's browser with no referrer, and how long one lasts before Meta expires it (section 7).
  - The Instagram creative: the body Ads Pilot sends to build an ad from an Instagram post's media id. It has never been sent to Meta. Check it once with an account the owner owns, before **Instagram posts** is ticked for a real account.
- **Needs RD's go-ahead and `ads_management`:**
  - Creating lookalike and website audiences. The ad account may first need Meta's custom audience terms accepted, and only RD can accept them.
  - Sending any batch. Nothing has been sent to a real account.
