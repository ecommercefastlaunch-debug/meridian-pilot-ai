# Deployment

Nothing here has been deployed yet. The worker image was built and started locally with Docker. Vercel, Railway and the real Meta API are untested until the owner steps in [owner-checklist.md](owner-checklist.md) are done.

## Where things run now

| Piece | Staging | Production (later) |
|---|---|---|
| Web app | Vercel project `meta-ads-autopilot-staging` (Hobby, region `sin1`), deploys from `main`; https://meta-ads-autopilot-staging.vercel.app | Separate Vercel project `meta-ads-autopilot` on Pro |
| Database | Neon (free, Singapore), created through the Vercel Marketplace; `DATABASE_URL` pooled on Vercel, `DATABASE_URL_UNPOOLED` for the worker | Its own Neon database |
| Storage | Neon storage (S3-compatible), private bucket `mab-staging-media`, CORS for the staging domain | Its own bucket |
| Worker | The Mac mini, as a launchd service: `bash scripts/mac-worker/install.sh staging` | Same script with `production` |
| Scheduler | The worker runs it every minute (`WORKER_RUN_TICK=1`); the Vercel cron is a once-a-day backup because Hobby allows nothing more frequent | Same |

The Mac mini worker keeps working with the laptop closed, but it stops if the Mac mini sleeps, restarts without signing in, or loses internet. The service starts at sign-in, restarts if it crashes and keeps the Mac awake while it runs. Set the Mac mini to sign in automatically and to start after a power failure (System Settings → Energy). Log: `~/Library/Logs/meta-ads-autopilot-worker-staging.log`. Update it after each merge by running the same command again. Railway (below) remains an option if you want the worker off your own hardware.

The worker checks in every 30 seconds. The dashboard shows "Mac online" in the Account menu and on **Connections → Mac worker**; when the Mac has not checked in for 2 minutes every brand page shows a banner with how many tasks are waiting. Its health check (`/healthz`) answers on 127.0.0.1 only; the container image sets `WORKER_HEALTH_HOST=0.0.0.0` for platforms that probe from outside.

Settings live in the Vercel project (not marked sensitive, so the Mac mini can pull them). The install script copies them to `~/.config/meta-ads-autopilot/staging.env` with owner-only permissions.

## Pieces

| Piece | Runs on | Does |
|---|---|---|
| Web app | Vercel (Next.js) | Pages, sign-in, OAuth, webhooks, CRM import, signed upload URLs. Reads stored snapshots; never waits on Meta to render. |
| Cron | Vercel Cron, every 5 minutes | `GET /api/cron/tick` with `Authorization: Bearer $CRON_SECRET`. Only enqueues jobs. |
| Worker | Railway (`Dockerfile.worker`, ffmpeg included) | Claims jobs from Postgres: Meta reads and writes, video processing, agents, retention. Health check on `/healthz`. |
| Database | Managed Postgres 15+ (Neon, Supabase, Railway Postgres) | All data, the job queue, audit log. Brand isolation with row-level security. |
| Storage | S3-compatible private bucket (Cloudflare R2 recommended) | Videos and thumbnails, uploaded directly from the browser with signed URLs. |

Run **two separate environments**: `preview` and `production`, each with its own database, bucket, Meta app, encryption keys and secrets. The app refuses to use a Meta connection created in the other environment, and demo connections never run in production.

## 1. Database

1. Create the database and copy its connection string (use the pooled URL on Vercel, direct URL on Railway).
2. Apply the schema: `DATABASE_URL=... npm run db:migrate`. Railway also runs this before each worker deploy (`railway.json`).
3. Row-level security uses a role called `mab_app`. The migration creates it. The database user the app connects as must be a member of it:

   ```sql
   grant mab_app to <app_db_user> with set true;
   ```

   Check it with `select pg_has_role(current_user, 'mab_app', 'SET');`, which must return `t`. On Postgres 16 and later, a membership without `SET` makes every signed-in page fail with "permission denied to set role mab_app"; run the grant again with `with set true` to fix it. Without this grant the app still filters by brand in every query, but the database-level guard is off.
4. Never run `db:reset`, `db:seed` or `demo:workflow` against preview or production.

## 2. Storage

Create a private bucket with no public access. Allow CORS `PUT` and `GET` from the app's domain. Set `STORAGE_DRIVER=s3`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. The local driver is refused on deployed servers.

## 3. Secrets

Generate each one separately per environment and store it only in Vercel and Railway settings:

```bash
openssl rand -hex 32     # SESSION_SECRET, CRON_SECRET, CRM_WEBHOOK_SECRET, CUSTOMER_HASH_SALT, META_WEBHOOK_VERIFY_TOKEN
openssl rand -base64 32  # TOKEN_ENCRYPTION_KEYS value, as 1:<base64>
```

Preview and production refuse to start without `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEYS`, `CRON_SECRET`, `CUSTOMER_HASH_SALT`, `META_APP_ID` and `META_APP_SECRET`. The full list with comments is in `.env.example`. The web app and the worker need the same values.

## 4. Vercel (web app)

1. Import the repository. Framework: Next.js. Node 22.
2. Set every variable from `.env.example` for the matching environment, including `APP_ENV` (`preview` or `production`) and `APP_URL` (the public URL, no trailing slash).
3. `vercel.json` registers the 5-minute cron. Vercel sends `CRON_SECRET` automatically when that variable is set. On the Hobby plan crons run at most once a day; there, set `WORKER_RUN_TICK=1` on the worker instead.
4. After deploying, open `/api/healthz`.

## 5. Railway (worker)

1. New service from the repository; Railway reads `railway.json` and builds `Dockerfile.worker`.
2. Set the same variables as Vercel, plus `WORKER_CONCURRENCY` (4 is fine to start).
3. Run exactly one worker per environment to start. More replicas are safe (jobs are claimed with leases and idempotency keys) but not needed.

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
2. `DATABASE_URL=... npm run db:migrate` (Railway also runs it before the worker deploy).
3. Deploy the worker, then the web app. Both need the same new variables (table below).
4. Run `npm run setup:claude` for that environment.
5. On staging, run `npm run staging:verify -- --confirm` ([first-run.md](first-run.md)).

The worker does all the work (Drive changes, imports, Claude runs, Meta writes, monitoring), so nothing depends on a laptop or a browser tab staying open. Vercel only serves pages, OAuth, the MCP endpoint and webhooks, and enqueues jobs.

**Rollback of 0003:** roll back the web app and worker first (previous deployment). The older code ignores the new tables, so usually that is all you need. To remove the schema too, cancel every scheduled test still on Meta, take a restore point, then run `migrations/rollback/0003_down.sql` by hand with `psql`. It refuses while scheduled ad sets are still active on Meta.

### Variables and secrets

Same names in Vercel and Railway; different values per environment. Never commit them.

| Name | Needed | Notes |
|---|---|---|
| `APP_ENV`, `APP_URL` | always | `preview` or `production`; public https URL without trailing slash |
| `DATABASE_URL` | always | pooled URL on Vercel, direct on Railway |
| `SESSION_SECRET`, `CRON_SECRET`, `CRM_WEBHOOK_SECRET`, `CUSTOMER_HASH_SALT`, `META_WEBHOOK_VERIFY_TOKEN` | always | `openssl rand -hex 32` each |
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

## Monitoring

- **Health:** `/api/healthz` (web, checks the database) and the worker's `/healthz` (database plus a loop heartbeat). Point an uptime monitor at both.
- **Logs:** JSON lines on stdout in both services. Tokens, signed URLs, emails, phones and raw lead details are redacted before logging.
- **In the app:** each brand shows stale-data and disconnected banners, tracking health and open alerts. Failed jobs and refused changes appear in **Decisions** and **History**.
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
- **Worker:** redeploy the previous Railway deployment.
- **Database:** migrations only add; a rolled-back build runs against the newer schema. If a migration must be undone, restore from point-in-time recovery into a new database and switch `DATABASE_URL`.
- Rolling back code never turns paused ads back on.

## Costs (estimates, December 2026 list prices; check before relying on them)

| Item | Likely cost |
|---|---|
| Vercel Pro (needed for 5-minute cron) | about USD 20/month per member |
| Railway worker (small, always on) | about USD 5–20/month by usage |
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
- Nothing has run against the real Meta API, Google Drive API or the Claude API with a production key; the staging verification script is the first live check of each.
- The chat connector has been tested with the protocol's JSON-RPC messages and the OAuth flow in automated tests, not yet from Claude itself. The first live check above is the way to find differences between the documentation and real responses.
