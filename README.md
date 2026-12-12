# Ads Autopilot

A multi-brand Meta Ads dashboard and AI media buyer for RD Morales. It reads every connected ad account, shows spend and business results per brand, runs pre-registered creative tests, and lets agents propose changes that a deterministic executor applies only inside limits the owner set.

Autopilot runs as a **daily cycle**: Duet (a Claude scheduled agent) calls the app at fixed Manila times, makes one plan per account at noon, the owner reviews it from 8 PM, and only the 10 PM run changes ads, inside a standing authorization. Setup: [docs/daily-cycle.md](docs/daily-cycle.md).

**Status (2026-12-10):** built and tested locally against the simulated Meta adapter. **Not deployed. No call has been made to the real Meta API yet.** The steps to go live are in [docs/owner-checklist.md](docs/owner-checklist.md).

## Run the demo locally (no Meta account, no spend)

Needs Node 22+, Postgres 15+ and ffmpeg.

```bash
createdb meta_ads_autopilot
npm ci
npx tsx scripts/migrate.ts --reset
npm run demo:workflow
npm run dev
```

Open http://localhost:3200 and sign in as `owner@demo.local`, `operator@demo.local`, `approver@demo.local` or `viewer@demo.local`. The demo password is `DEMO_PASSWORD` in `src/demo/seed.ts`; it only exists in demo databases.

`npm run demo:workflow` plays the acceptance scenario end to end: two videos are processed, copy is screened, a PHP 1,000/day hook test is created paused and activated after approval, payment tracking breaks, evidence is marked incomplete, scaling is blocked, the backlog arrives, the rule decides once at the end date, and managed delivery is paused in an emergency. It then sets up the **AI Side Hustle Masterclass (DEMO)** brand: three hooks arrive in the simulated Drive inbox, Claude's roles (simulated fixtures) place two in the first approved slot (two may run at once) and the third waits for capacity, ready for an approver on the Schedule screen. Every Meta call goes to the simulated adapter, and every screen shows a striped **DEMO DATA** band.

Run the worker in a second terminal so queued jobs execute: `npm run worker`. Nothing runs on a timer; the daily cycle drives scheduling.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Next.js on port 3200 |
| `npm run worker` | Job worker: Meta calls, ffmpeg, queued jobs (no scheduler) |
| `npm run db:migrate` | Apply new migrations |
| `npm run db:reset` | Drop and recreate the schema, then seed demo users and brands |
| `npm run demo:workflow` | Full no-spend scenario on an empty demo database |
| `npm test` | Unit and integration tests (needs database `meta_ads_autopilot_test`) |
| `npm run test:e2e` | Browser tests (creates `meta_ads_autopilot_e2e`, writes screenshots to `docs/screenshots`) |
| `npm run smoke:meta` | Read-only checks against a real Meta connection (GET only, prints counts) |
| `npm run typecheck` | TypeScript |

## Layout

| Path | Contents |
|---|---|
| `src/app` | Pages, server actions and API routes (OAuth, webhooks, cron, CRM import, storage) |
| `src/ui` | Shared components and data loaders |
| `src/server` | Sessions, roles, Meta OAuth, inbound webhooks |
| `src/domain` | Policy, budget envelopes, guards, executor, launches, experiments, measurement, CRM, emergency controls |
| `src/meta` | Graph client, real adapter, demo adapter, rate-limit lanes, pinned API version |
| `src/agents` | Strategist, copywriter, policy reviewer, experiment analyst, media buyer |
| `src/jobs`, `src/worker` | Postgres job queue, handlers, worker process (no timer) |
| `src/cycle`, `src/mcp` | The daily cycle (clock, plans, review, cutoff, learning) and the chat connector with its cycle tools |
| `src/media` | Upload validation, ffprobe/ffmpeg, thumbnails, transcripts, tagging |
| `migrations` | SQL schema, including row-level security per brand |
| `tests`, `e2e` | Vitest suites and Playwright browser tests |
| `docs` | Operator guide, deployment, Meta capabilities, owner checklist, screenshots |

## Documents

- [Operator guide](docs/operator-guide.md): roles, modes, limits, decisions, emergency controls, CRM import
- [Deployment](docs/deployment.md): Vercel, the Mac worker, Postgres, storage, Meta app setup, monitoring, backup, rotation, rollback, costs
- [Meta capabilities](docs/meta-capabilities.md): API version, permissions, App Review, rate limits, with sources
- [Owner checklist](docs/owner-checklist.md): what only the owner can do before going live
- [First run](docs/first-run.md): three Drive videos to scheduled tests, on staging then production
- [Daily cycle](docs/daily-cycle.md): Duet routines, review, the 10 PM run, enabling, emergency stop, rollback
- [Claude and the chat connector](docs/claude-and-mcp.md): Console keys, roles, cost controls, MCP setup
- [Google Drive inbox](docs/google-drive.md): service account, sharing, how files are handled
- [Scheduled tests](docs/scheduling.md): templates, approvals, states, time zones, maximum cost, Meta scheduling matrix, rules
