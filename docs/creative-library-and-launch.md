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
| Postgres with migrations up to `0010` | `npm run db:migrate` (rollbacks in `migrations/rollback/`) |
| Meta connection with `ads_read`; `ads_management` for sending | Connections page |
| Pages mapped to the brand (posts: `pages_read_engagement`) | Settings → Brand |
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

- **Verified with simulated Meta and the test suite:** everything above. That is 228 unit and integration tests, plus 15 browser tests including the full audience-test path, and the production build.
- **Needs a live, read-only check before first use:**
  - `promotable_posts` with `is_eligible_for_promotion` on RD's Page, which needs `pages_read_engagement` and Page access through the business.
  - Targeting Search and `adinterestvalid`.
  - Delivery estimates.
  - Reading custom audiences.
- **Needs RD's go-ahead and `ads_management`:**
  - Creating lookalike and website audiences. The ad account may first need Meta's custom audience terms accepted, and only RD can accept them.
  - Sending any batch. Nothing has been sent to a real account.
