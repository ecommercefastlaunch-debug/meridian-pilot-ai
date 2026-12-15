# Deployment

Nothing here has been deployed yet. The worker runs only on the owner's Mac. Vercel and the real Meta API are untested until the owner steps in [owner-checklist.md](owner-checklist.md) are done.

## Where things run now

| Piece | Staging | Production (later) |
|---|---|---|
| Web app | Vercel project `meta-ads-autopilot-staging` (Hobby, region `sin1`), deploys from `main`; https://meta-ads-autopilot-staging.vercel.app | Separate Vercel project `meta-ads-autopilot` on Pro |
| Database | Neon (free, Singapore), created through the Vercel Marketplace; `DATABASE_URL` pooled on Vercel, `DATABASE_URL_UNPOOLED` for the worker | Its own Neon database |
| Storage | Neon storage (S3-compatible), private bucket `mab-staging-media`, CORS for the staging domain | Its own bucket |
| Worker | The Mac mini, as a launchd service: `bash scripts/mac-worker/install.sh staging` | Same script with `production` |
| Scheduler | None on a timer. The daily cycle's refresh runs the scheduler; there is no Vercel cron and the worker runs no scheduler | Same |

The Mac mini worker keeps working with the laptop closed, but it stops if the Mac mini sleeps, restarts without signing in, or loses internet. The service starts at sign-in, restarts if it crashes and keeps the Mac awake while it runs. Set the Mac mini to sign in automatically and to start after a power failure (System Settings → Energy). Log: `~/Library/Logs/meta-ads-autopilot-worker-staging.log`. Update it after each merge by running the same command again.

The worker checks in every 30 seconds. The dashboard shows "Mac online" in the Account menu and on **Connections → Mac worker**; when the Mac has not checked in for 2 minutes every brand page shows a banner with how many tasks are waiting. Its health check (`/healthz`) answers on 127.0.0.1 only.

Settings live in the Vercel project (not marked sensitive, so the Mac mini can pull them). The install script copies them to `~/.config/meta-ads-autopilot/staging.env` with owner-only permissions.

## Pieces

| Piece | Runs on | Does |
|---|---|---|
| Web app | Vercel (Next.js) | Pages, sign-in, OAuth, webhooks, CRM import, signed upload URLs. Reads stored snapshots; never waits on Meta to render. |
| Cron | None | `/api/cron/tick` answers 410: scheduling moved to the daily cycle. |
| Worker | The owner's Mac (launchd service, ffmpeg installed there) | Claims jobs from Postgres: Meta reads and writes, video processing, agents, retention. Health check on `/healthz`. |
| Database | Managed Postgres 15+ (Neon, Supabase) | All data, the job queue, audit log. Brand isolation with row-level security. |
| Storage | S3-compatible private bucket (Cloudflare R2 recommended) | Videos and thumbnails, uploaded directly from the browser with signed URLs. |

Run **two separate environments**: `preview` and `production`, each with its own database, bucket, Meta app, encryption keys and secrets. The app refuses to use a Meta connection created in the other environment, and demo connections never run in production.

## 1. Database

1. Create the database and copy its connection string (use the pooled URL on Vercel, direct URL on the worker).
2. Apply the schema: `DATABASE_URL=... npm run db:migrate`.
3. Row-level security uses a role called `mab_app`. The migration creates it. The database user the app connects as must be a member of it:

   ```sql
   grant mab_app to <app_db_user> with set true;
   ```

   Check it with `select pg_has_role(current_user, 'mab_app', 'SET');`, which must return `t`. On Postgres 16 and later, a membership without `SET` makes every signed-in page fail with "permission denied to set role mab_app"; run the grant again with `with set true` to fix it. Without this grant the app still filters by brand in every query, but the database-level guard is off.
4. Never run `db:reset`, `db:seed` or `demo:workflow` against preview or production.

## 2. Storage

Create a private bucket with no public access. Allow CORS `PUT` and `GET` from the app's domain. Set `STORAGE_DRIVER=s3`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. The local driver is refused on deployed servers.

## 3. Secrets

Generate each one separately per environment and store it only in Vercel and the worker's env file:

```bash
openssl rand -hex 32     # SESSION_SECRET, CRM_WEBHOOK_SECRET, CUSTOMER_HASH_SALT, META_WEBHOOK_VERIFY_TOKEN
openssl rand -base64 32  # TOKEN_ENCRYPTION_KEYS value, as 1:<base64>
```

Preview and production refuse to start without `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEYS`, `CUSTOMER_HASH_SALT`, `META_APP_ID` and `META_APP_SECRET`. `CRON_SECRET` is no longer used (the cron route answers 410); an old value in Vercel can be removed. The full list with comments is in `.env.example`. The web app and the worker need the same values.

## 4. Vercel (web app)

1. Import the repository. Framework: Next.js. Node 22.
2. Set every variable from `.env.example` for the matching environment, including `APP_ENV` (`preview` or `production`) and `APP_URL` (the public URL, no trailing slash).
3. `vercel.json` registers no cron. Scheduling moved to the daily cycle.
4. After deploying, open `/api/healthz`.

## 5. Mac worker

1. On the Mac, run `bash scripts/mac-worker/install.sh <staging|production>`. It pulls the Vercel variables and sets `WORKER_CONCURRENCY`.
2. Run exactly one worker per environment. A second worker can reclaim a job the first is still running once it passes its 15-minute lease: a read would run twice, and a write would become `blocked` while it is still being sent.

## 6. Meta app

Create one Meta app per environment (Business type). In the App Dashboard:

| Setting | Value |
|---|---|
| Facebook Login for Business → Valid OAuth redirect URI | `{APP_URL}/api/meta/oauth/callback` |
| Deauthorize callback URL | `{APP_URL}/api/meta/deauthorize` |
| Data deletion request URL | `{APP_URL}/api/meta/data-deletion` |
| Webhooks → Ad Account object, callback | `{APP_URL}/api/meta/webhooks`, verify token `META_WEBHOOK_VERIFY_TOKEN` |
| Privacy policy URL | Required before Live mode |

- **Permissions.** Read connection: `ads_read`, `pages_show_list`, `pages_read_engagement`, `instagram_basic` and `business_management`. Meta shows the last one as "Manage your business"; it is asked for so Brand setup can group ad accounts, Pages and pixels by Business Manager, and the app only reads with it. Without it, discovery skips business portfolios and lists the ad accounts and Pages the person is assigned to. Managing ads adds `ads_management` and `pages_manage_ads`. Lead retrieval adds `leads_retrieval`. With Facebook Login for Business, the login configuration (`META_LOGIN_CONFIG_ID`) decides what Meta asks for, so it must list the same permissions.
- **Your own ad accounts only:** Standard Access in Development mode is enough, as long as everyone who connects has a role on the app.
- **Client-owned ad accounts:** need Advanced Access for each permission (App Review), Business Verification and Live mode. Create a Facebook Login for Business configuration and set its id as `META_LOGIN_CONFIG_ID`.
- Details and sources: [meta-capabilities.md](meta-capabilities.md).

### First live check (read-only)

1. Sign in on preview, open **Connections**, connect with read access.
2. Run `npm run smoke:meta` locally with the preview `DATABASE_URL` and keys. It makes GET requests only and prints counts.
3. Map one ad account to a brand. Leave the brand in **Observe**. Watch one day of syncs before allowing any writes.

## 7. Release 0003: Claude, Drive inbox and scheduling

Additive migration `0003_claude_drive_scheduling.sql`: new tables only, new nullable or defaulted columns on `videos`, `variants`, `budget_reservations`, `proposals` and `launches`, and two new allowed proposal actions. Existing data and screens are unchanged.

Order:

1. Take a restore point (point-in-time recovery or `pg_dump`).
2. `DATABASE_URL=... npm run db:migrate`.
3. Deploy the worker, then the web app. Both need the same new variables (table below).
4. Run `npm run setup:claude` for that environment.
5. On staging, run `npm run staging:verify -- --confirm` ([first-run.md](first-run.md)).

The worker does all the work (Drive changes, imports, Claude runs, Meta writes, monitoring), so nothing depends on a laptop or a browser tab staying open. Vercel only serves pages, OAuth, the MCP endpoint and webhooks, and enqueues jobs.

**Rollback of 0003:** roll back the web app and worker first (previous deployment). The older code ignores the new tables, so usually that is all you need. To remove the schema too, cancel every scheduled test still on Meta, take a restore point, then run `migrations/rollback/0003_down.sql` by hand with `psql`. It refuses while scheduled ad sets are still active on Meta.

### Variables and secrets

Same names in Vercel and the worker's env file; different values per environment. Never commit them.

| Name | Needed | Notes |
|---|---|---|
| `APP_ENV`, `APP_URL` | always | `preview` or `production`; public https URL without trailing slash |
| `DATABASE_URL` | always | pooled URL on Vercel, direct on the worker |
| `SESSION_SECRET`, `CRM_WEBHOOK_SECRET`, `CUSTOMER_HASH_SALT`, `META_WEBHOOK_VERIFY_TOKEN` | always | `openssl rand -hex 32` each |
| `TOKEN_ENCRYPTION_KEYS`, `TOKEN_ENCRYPTION_ACTIVE_VERSION` | always | also encrypts the Google key and Drive upload sessions |
| `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID` | always | one Meta app per environment |
| `STORAGE_DRIVER=s3`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | always | private bucket |
| `ANTHROPIC_API_KEY` | for Claude | one key per environment, from that environment's Console workspace |
| `AGENT_MODEL` | for Claude | `claude-opus-5-5` |
| `ANTHROPIC_WORKSPACE_LABEL` | optional | shown on runs |
| `DRIVE_WEBHOOK_URL` | optional | `{APP_URL}/api/drive/notifications`; without it, polling every 5 minutes |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | only for the OAuth option | the service account key is pasted in the dashboard instead |
| `ALLOW_ACTIVATION` | **never on staging** | staging stops at verified paused drafts unless this is `1` |
| `TRANSCRIBE_PROVIDER`, `OPENAI_API_KEY` | optional | `openai` for Whisper transcripts |

Live spend is never enabled by installing: a new brand starts in Observe, staging cannot activate, and production needs your approval (or a standing authorization you create) for every test.

## Release 0014 to 0017: the daily cycle records and screens

Four migrations, applied in this order: `0014_finish_core.sql`, `0015_candidate_calendar.sql`,
`0016_organic_inventory.sql`, `0017_account_activity.sql`. `npm run db:migrate` applies whichever are missing,
in order. Part 3 adds migration 0017 (the account activity log, the journal of Ads Pilot's own writes, and the
owner's switch "Use Meta's activity log to notice changes made outside Ads Pilot", off for every brand); its
decision records, the owner's numbers and the screens need no migration.

1. Take a restore point (point-in-time recovery or `pg_dump`).
2. `DATABASE_URL=... npm run db:migrate`.
3. Deploy the web app and the Mac worker together, from the same commit: promote the deployment in Vercel and
   run `bash scripts/mac-worker/install.sh <environment>` on the Mac right after. Both send changes to Meta
   through the journal of Ads Pilot's own changes and read the new tables, so the two must not run different
   builds. Without 0017, pauses still go through, but every other write to Meta is refused with "the
   own-writes journal is not installed: apply migration 0017".

**Rollback:** roll back the web app and the worker together first (the previous deployment and the previous
commit). To remove the schema too, run the rollbacks newest first: `migrations/rollback/0017_down.sql`, then
`0016_down.sql`, then `0015_down.sql`, then `0014_down.sql`. Each refuses, and changes nothing, while history it
would remove exists: `0017` any activity-log entry that has been dealt with (acted on or set aside) or any
increase record that says how its edits were checked (every review judged on its figures records this), `0016`
Instagram tests, `0015` plan actions with a candidate key or calendar, and `0014` any increase record or any test
that is scheduled or unknown. Once the system has been used, none of the four rollbacks runs: rolling back means
the previous build with the schema left in place. Each file runs once: `0014_down.sql` cannot run twice
(its first step reads columns it removes, so a second run stops with an error and changes nothing). Details: [daily cycle, section 7](daily-cycle.md#7-rollback).

0017 gained columns during development. It has only run on disposable test databases, but `db:migrate` goes by
file name, so a database that ran an earlier 0017 would not get them. Before deploying anywhere it may have run,
check that this returns one row:
`select column_name from information_schema.columns where table_name = 'autopilot_settings' and column_name = 'use_activity_log'`.

## Release 0019: sales attribution

One migration, `0019_sales_attribution.sql` (0018 is left to another branch; the migrator applies files in name
order and tolerates the gap). It adds the per-brand switch (off for every brand), the Pancake POS connections and
their order ledger, matches, sync intervals, diagnostics, cost inputs, the creative and audience history, the tag
audit, the simulated shop's storage, the POS call log, and the column `library_creatives.url_tags`. Nothing changes
for a brand until an owner connects a shop and switches it on. Details: [sales-attribution.md](sales-attribution.md).

1. Take a restore point (point-in-time recovery or `pg_dump`).
2. `DATABASE_URL=... npm run db:migrate`. 0019 was changed in place during development: apply it only to a database
   that has never run an earlier 0019 (only disposable test databases have).
3. Deploy the web app and the Mac worker together, from the same commit (promote in Vercel, then
   `bash scripts/mac-worker/install.sh <environment>`).
4. Vercel Deployment Protection must not cover `/api/pos/pancake/<hook id>`, or POS's webhooks get a login page.

**The Mac worker now enqueues one thing.** Once at start, and once each time it regains the database after losing it,
it queues the current six-hour slot's `pos_reconcile` for every active shop of an enabled brand whose orders
watermark (how far its orders have been read) is more than six hours old or was never set. It is a
one-off on an event, not a timer, and it does nothing for a brand that is switched off. Everything else still comes
from the refresh Duet calls, webhooks, "Sync now" and the connect step.

No new environment variable. The Pancake key is pasted on the Connections page and stored encrypted with
`TOKEN_ENCRYPTION_KEYS`; it is never an environment variable. `POS_LIVE_ADAPTER=forbidden` is set by the tests only.

**Rollback:** roll back the web app and the worker together. To remove the schema, run
`migrations/rollback/0019_down.sql` before `0017_down.sql`. It refuses, and changes nothing, while any imported order
exists; then switch the brand off instead (jobs stop before any call, the webhook answers 404).

## Monitoring

- **Health:** `/api/healthz` (web, checks the database) and the worker's `/healthz` (database plus a loop heartbeat, and the commit it runs as `version`; `install.sh` waits for the old worker to exit and only reports success when the new commit answers). Point an uptime monitor at both.
- **Logs:** JSON lines on stdout in both services. Tokens, signed URLs, emails, phones and raw lead details are redacted before logging.
- **In the app:** each brand shows stale-data and disconnected banners, tracking health and open alerts. Failed jobs and refused changes appear in **Decisions** and **History**.
- **Expired leases:** the worker reclaims jobs left `running` past their 15-minute lease (for example after it was restarted mid-job) at start-up and then about once a minute: reads are queued again, writes become `blocked` and are never sent again. It enqueues nothing new.
- **A reclaimed write blocks that brand's spending changes.** While a write job is `blocked` with an unknown outcome, every later change that adds spend for that brand (a launch, an activation, a resume, a budget change, a scheduled delivery) is refused with "An earlier write has an unknown outcome; resolve the operator task first". Pauses and budget decreases still run. Nothing reconciles the job and no screen clears it today, and nothing alerts the owner yet (the worker only logs "reaped expired jobs"). An operator resolves it by hand: check in Ads Manager what that write did, correct the object in the app if needed, then mark the job finished in the database (for example `update jobs set status = 'failed', last_error = 'resolved by hand: <what you found>' where id = '<job id>' and status = 'blocked'`). To find them: `select id, kind, brand_id, finished_at from jobs where status = 'blocked' and error_class = 'ambiguous'`.
- Do not run the install script while a launch or the 10 PM run is in progress: restarting the worker in the middle of a write leaves that write `blocked` as above.
- Watch for: jobs stuck in `queued` (worker down), repeated `throttled` lanes (Meta rate limits), `evidence_incomplete` decisions (tracking).

## Backup and restore

- Turn on the provider's daily backups and point-in-time recovery (Neon and Supabase both offer it). Keep 7 days at least.
- Back up the bucket with versioning or a scheduled copy.
- Keep `TOKEN_ENCRYPTION_KEYS` in a password manager. A database restore without the keys leaves every Meta connection unreadable, and everyone must reconnect.
- Practise a restore into a new database once before going live.

## Rotation and revocation

- **Token encryption key:** add `2:<new key>` to `TOKEN_ENCRYPTION_KEYS`, set `TOKEN_ENCRYPTION_ACTIVE_VERSION=2`, deploy. New and refreshed tokens use version 2; old ones still decrypt with version 1. Remove version 1 only after every connection has reconnected.
- **Session secret:** rotating it signs everyone out and invalidates outstanding upload URLs.
- **Meta app secret:** rotate in the App Dashboard, update both services, deploy.
- **Revoking access:** **Disconnect** in the app revokes the token and purges that connection's data. Removing the app in Facebook settings does the same through the deauthorize callback. To stop everything at once: **Pause managed delivery** on each brand, then disconnect.

## Rollback

- **Web:** promote the previous deployment in Vercel (Instant Rollback).
- **Worker:** check out the previous commit on the Mac and run the install script again.
- **Database:** migrations only add; a rolled-back build runs against the newer schema. If a migration must be undone, restore from point-in-time recovery into a new database and switch `DATABASE_URL`.
- Rolling back code never turns paused ads back on.

## Costs (estimates, December 2026 list prices; check before relying on them)

| Item | Likely cost |
|---|---|
| Vercel Pro | about USD 20/month per member |
| Postgres (Neon or Supabase starter paid tier) | about USD 19–25/month |
| Cloudflare R2 | storage about USD 0.015/GB-month, no egress fees |
| Anthropic API | by tokens used: a few calls per new video and per batch, one review per brand per day; capped per brand on the Agents screen (default USD 25/month) and by the Console workspace limit |
| Google Drive API | free |
| OpenAI Whisper (only with `TRANSCRIBE_PROVIDER=openai`) | per audio minute |
| Meta Marketing API | free |

Demo fixtures cost nothing. Ad spend is separate and controlled by the envelopes.

## Known gaps

- Insights are synced at account and object level. Breakdowns (age, placement and so on) are checked for compatibility but not synced on a schedule yet.
- Organic posting and comment replies are not built; the flags exist and default to off.
- A read job that crashes the worker process is reclaimed when its lease expires and run again, about every 15 minutes, with no limit on attempts, until someone notices (the reclaim does not count `max_attempts`).
- Nothing has run against the real Meta API, Google Drive API or the Claude API with a production key; the staging verification script is the first live check of each.
- The chat connector has been tested with the protocol's JSON-RPC messages and the OAuth flow in automated tests, not yet from Claude itself. The first live check above is the way to find differences between the documentation and real responses.

## CI

`.github/workflows/ci.yml` runs on every push to `main` and on pull requests. The unit and integration tests run in
5 parallel jobs, each with its own Postgres; `scripts/ci-shard.mjs` splits the test files between them by the seconds
each file took on GitHub (`tests/ci-timings.json`, longest first, each into the job with the least time so far). A new
test file not in that table gets the median and is always run; the `typecheck` job checks that every test file is in
exactly one job. The build and the browser tests run in their own job at the same time. The job named `test` passes
only when all of them did. To rebalance after the suite changes, save a CI run's log and run
`node scripts/ci-shard.mjs --from-log <file>`.
