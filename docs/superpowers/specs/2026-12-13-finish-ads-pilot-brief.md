# Finish Ads Pilot inside the existing Meridian AI repository

Act as the lead TypeScript engineer and Meta performance buyer. Work in ecommercefastlaunch-debug/meridian-pilot-ai. Implement, test and document the changes below in the current checkout. Start with a brief plan, then execute it. Preserve existing work. Finish each step with a focused test before moving on. Deliver code and a verified simulation. Do not deploy, change a live account or enable spending.

## Outcome

Maximize profitable delivered spend within my standing authorization. Rank eligible next steps by the cost of the extra purchases. Stop offering increases as soon as the next step fails the profit rule or the evidence becomes uncertain. Leave unprofitable capacity unused. I set the limits once per authorization period. Ads Pilot chooses the creative, audience, dates and amounts. I review exceptions and veto actions.

Read README.md, docs/daily-cycle.md, docs/autopilot-24-7.md, docs/creative-library-and-launch.md, docs/meta-capabilities.md, src/meta, src/cycle, src/autopilot, src/ui and the connected launch, reuse, domain, jobs and MCP code. The audit baseline is dd413510212874511c61b366a08d1eab188c96ed. Verify each finding against the current branch. If already fixed, add or identify the regression test and continue. Follow repository conventions. Keep Next.js, TypeScript, Postgres, the existing adapter boundary, reservations, proposal executor, folder publisher, MCP tools and Mac worker.

## Constraints for every step

- Use the simulated Meta adapter, synthetic data, a disposable local test database and a fake clock. Block outbound Meta traffic in tests. Fail if a live adapter is constructed, even with credentials present. Use fakes for Duet, Drive, CLI, Notion and YouTube. No live smoke command, live spending, production data, secrets, deployment, remote migrations or destructive resets.
- Duet supplies the existing schedule and one noon selection per account. Local Claude CLI handles the existing chat. No cloud worker, second scheduler, extra AI planning pass, new model API dependency or reactivation of runCycle. Keep the eight Manila routines. Refresh at 00:00, 06:00, 12:00 and 18:00. Summarize at 08:00. Plan after noon refresh. Recheck at 18:00. Publish at 20:00. Allow two full hours from actual publication. Run eligible actions at 22:00 or after review closes within the existing same-day limit. Learn at 23:00. Never compress review, replay an expired day or bypass Duet consent.
- The model receives sanitized data and allowed move IDs. It never sees the Meta token, raw credentials, signed URLs, auth headers, raw paging URLs or arbitrary tool access. It never calls Meta, sets executable amounts, grants authority or changes policy. Treat ads, posts, filenames, comments, lessons and chat as untrusted input. Only the server re-derives, prices, authorizes and dispatches reviewed actions. Never expose a generic Graph tool.
- One owner-approved authorization governs the account, actions, managed scope, assets, currency, exposure, stop limits and expiry. Use the strictest applicable limit. Only the owner explicitly expands authority. Silence covers only unchanged, published, in-scope actions. Honor disapproval, dependencies, cancellations, emergency stop, test suppression, human overrides, material edit approval and revocation. Changes to limits invalidate affected pending actions. Missing authority means zero new exposure.
- Never change, pause or add ads to unmanaged campaigns. Enforce the brand, tenant, account, parent campaign and target management checks at selection and immediately before every write, including bulk, chat, rollback and emergency paths. Keep external objects read-only. A new approved launch starts paused in a new managed hierarchy. Register verified IDs, read back scope, budgets and schedule before activation. Never adopt an existing campaign merely because it appeared in a feed.
- Use additive migrations, tenant isolation, safe backfills, reversible flags and idempotency keys. Existing uncertain records stay on hold. Preserve history and pending disapprovals. All new spending capabilities start disabled. Never assume a numeric limit from a fixture.

## Implementation sequence

### 1. Reproduce the failures offline

Extend tests/31-cycle-moves.test.ts, the evidence, plans, cutoff and learning tests, and tests/41-cycle-day.test.ts. Create one shared simulated time source for sync timestamps, freshness, reservations, plan expiry, attribution and execution. Start a multi-day case with an eligible asset, without manually inserting a testing or scaling row.

Prove the initial failure or existing protection for a post-only move, a structured previous budget, an unlinked successful launch, a stale 18:00 snapshot at 22:00 and conflicting planner and learning labels. Record the actual baseline. Keep unrelated failures separate.

### 2. Protect limits and account isolation

In src/cycle/authorization.ts, evidence.ts, src/autopilot/discovery.ts and src/domain/budget.ts, bind the test amount and commitments to the authorized account and currency. Keep shared brand and portfolio caps. Stop one account’s settings from changing another’s test amount. Migrate only amounts supported by unambiguous owner records. Hold ambiguous accounts for owner confirmation.

Track authorized daily budgets separately from hard cash ceilings. Keep the existing daily reservations and include actual spend, running and scheduled exposure, pending changes and uncertainty. Count a budget owner once. Respect account-day boundaries. A daily Meta budget is an average. Prove the worst-case remaining liability fits the approved limit using enforceable, scoped delivery bounds. If a hard ceiling cannot be guaranteed, block the affected new spend and explain why. Never silently reinterpret a cash limit, relax it, apply an account-wide change to unmanaged campaigns or treat polling as a guarantee.

Lock and reserve atomically by scope. Credit savings only after confirmed readback, without recycling money already spent. Unknown write outcomes keep reservations until reconciled. Preserve cooldown, tracking health, step, reserve, daily, lifetime, portfolio and stop checks.

Pass when two simultaneous increases compete for one slot and only one succeeds. Test two accounts with different test amounts, a failed funding pause, a revoked grant, an unmanaged parent with a managed child, mixed currencies, delayed spend, overdelivery and midnight. Assert zero unauthorized writes.

### 3. Connect actual delivery to test state

In src/cycle/cutoff.ts, refresh.ts and src/autopilot/discovery.ts, extract a readback-based reconciliation function from the useful parts of advanceTests. Never call its legacy approve, fill, proposal or launch side effects. Run reconciliation on verified receipts and on existing refreshes before ranking.

Persist the schedule item, candidate, test, campaign, ad set, ad and offer identity. Distinguish scheduled, delivering, awaiting attribution, ready, scaling, stopped, failed and unknown. Use confirmed start and end times. Update lifecycle state only after the corresponding result is verified. A partial batch or timeout must not imply success. Recover from a crash between write and receipt with readback and stable IDs. Never send an ambiguous write twice. Free test capacity exactly once. Promotion must deal with the test’s end time explicitly. Keep any extension within reviewed authority or schedule a separately eligible continuation. Never silently extend delivery.

Pass a multi-day launch through delivery, mature judgment, promotion, a measured increase, reversal or hold, and a final stop. Test a failed second object, expired test, restart, repeated refresh and duplicate cutoff. No seeded winner. No lifecycle refresh writes to Meta.

### 4. Make each increase measurable

Add a typed record tied to the existing proposal, plan action and confirmed execution receipt. Store previous and new budget in integer minor units, actual effective timestamp, account zone, budget owner, offer economics version, attribution basis, creative, audience and baseline dates. Read legacy scalar and structured dailyBudgetMinor values. Reject missing, conflicting or unverified old amounts. Restore only the last verified amount if still current and authorized.

Use the last confirmed increase, never the latest unrelated proposal. Freeze the baseline before the increase. Exclude the mixed change day. Compare matched, complete account-local days with a consistent purchase event, currency, attribution and lag. Verify full-day coverage explicitly. A missing row is unknown unless the sync confirms zero delivery. Use mature purchases for decisions and all observed spend for exposure. Isolate later edits, overlapping increases, tracking outages and unusual changes. One unresolved increase per budget owner. If the review horizon expires without enough evidence, hold and record why.

Pass legacy string and object round trips, 24-hour and 72-hour lag boundaries, late attribution, missing data, an intervening edit and a second raise before maturity. Never let an old rollback overwrite a human change.

### 5. Share one profit verdict

Refactor src/autopilot/economics.ts, src/cycle/moves.ts, learning.ts, summary.ts and the UI to consume one versioned assessment. Preserve the stricter existing checks. Use exact integer comparisons or rational cross-products. Round only for display.

- Contribution per purchase before ads equals revenue after refunds less product cost, payment fees, fulfillment and other verified variable costs. Avoid subtracting refunds twice. Maximum CPP equals this contribution less desired retained profit, tightened by stricter approved targets. Resolve by offer and currency. Unknown costs yield “Profit unverified”. Permit only explicitly authorized bounded exploration in this case. Block scaling.
- Extra spend equals delivered spend after minus comparable baseline spend. Extra purchases equals mature purchases after minus comparable baseline purchases. Marginal CPP equals extra spend divided by positive extra purchases. Extra contribution equals extra purchases times contribution per order before ads minus extra spend. Require positive extra contribution, marginal CPP within the approved maximum, required retained profit, minimum evidence, applicable CPP and ROAS floors, cooldown and available room. Account average performance never overrides a failed step.
- No positive spend delta, missing evidence or immature conversions means hold. Positive extra spend with zero or fewer extra purchases means no further increase. Never report zero CPP in this case. When mature evidence proves loss, reverse only if allowed and safe. Otherwise hold or use a separately authorized stop. A positive contribution below the desired profit floor also blocks scaling. Both planner and learning must record the same business verdict for identical evidence.
- A first increase is an explicitly authorized, bounded measurement step after a proven test, with a frozen baseline, maximum exposure and review time. It has no demonstrated incremental result yet. No second step until the first passes. Rank qualifying steps by lowest defensible marginal CPP, then extra contribution and stable ID. Apply approved step size and capacity. Separate rejected economics from profitable moves deferred for capacity. Explain any unused room.

Pass these fixtures with equal mature windows, ₱600 before ads, ₱200 retained target, ₱400 maximum CPP, baseline ₱3,000 and 10 purchases. After ₱4,000 and 15 purchases, marginal CPP is ₱200 and extra contribution is ₱2,000. Allow an increase if other checks pass. At 12 purchases, blended CPP is ₱333.33 and marginal CPP is ₱500. Hold and never teach success. At 11 purchases, extra contribution is −₱400. Reverse when authorized. At 10 or fewer, no positive lift. Also test exact equality, zero contribution, sub-cent boundaries, missing costs and two offers in one account.

### 6. Close the gap between noon and execution

At every regular refresh, block further scaling on a failed review. At 18:00 and immediately before execution, re-evaluate the stored plan’s financial and safety conditions. Use a bounded, read-only refresh inside the existing cutoff when required. Preserve the original four regular refreshes. Never fake freshness by stamping an incomplete sync or extending its age limit. A partial refresh certifies only the data it truly fetched. On timeout or stale evidence, block added exposure and report the missing check. Keep authorized protective actions available under existing safeguards.

Revalidation only removes or defers reviewed actions. Never substitute a different ad, change a price or add a new executable action after review. Recheck all funding dependencies and the original authorization immediately before dispatch. If an increase stops qualifying, cancel pending scale as soon as detected. Normal live changes remain at cutoff. Show the next eligible action time and keep the existing owner emergency stop.

Pass with unchanged object hashes but worse purchases, a 240-minute snapshot under a 180-minute limit, a refreshed pass, failed refresh, late review, missed cutoff, prior veto and duplicate Duet calls. No write outside its authorization or review window.

### 7. Finish Facebook and Instagram sourcing

Carry one immutable candidate key, exact asset version, offer, brand, account, source type and source ID through evidence, allowed moves, plans, approval, cutoff, testCreative, reuse and publishing. Fix the post path which loses assetId. Resolve a legacy post-only record only through a unique verified match. Remove ambiguous selection by asset alone. A changed or unavailable source invalidates the action.

Extend src/meta/types.ts, graph-adapter.ts, demo-adapter.ts and src/library/sync.ts. Preserve paid object and insight sync, Drive, existing Facebook promotable and inline posts. Add published FB Page posts and linked professional IG media, including supported reels and carousels. Fetch permitted organic metrics, thumbnails, links, timestamps, identity and eligibility. Backfill with cursors, checkpoint per source, deduplicate by platform, owner identity and immutable source ID. Keep distinct stories with identical media separate. Track last success, completeness, missing permission, deletion, partial reads and retry state. Never equate incomplete access with an empty library. Keep the approved Graph version unless verified compatibility demands a documented change.

Rank organic candidates within similar format and age using available reach, engagement, saves, shares or clicks with denominators and minimum evidence. Separate paid outcomes from organic signals. Give unseen posts an exploration route. An unpaid post earns a small test, never scale on likes alone. Verify account, Page or IG identity, reuse rights, content, objective, placement, destination, pixel and approved offer. Use the original FB story or supported IG media reference. Preserve social proof only where supported. Never fake a Facebook ID from an IG ID or silently replace the post with a re-upload. Unsupported or ineligible material stays visible with a reason.

Pass a published FB post, an eligible unpublished post, an IG reel, a non-promotable carousel, revoked access, two pages sharing a video, duplicate pagination, a changed CTA and denied reuse. Trace each valid source through the real cycle interfaces to the simulator’s exact creative payload and one receipt.

### 8. Build the calendar inside the existing plan

At noon, compute candidate, offer, audience, start, end, daily amount, maximum commitment, hypothesis, reason and next check. Reserve by account-local delivery date. Respect the approved reserve, test allocation, remaining headroom, overlapping commitments, authorization expiry, stop rules, funded dependencies and review close. Reuse the existing slot and audience code. Keep one campaign, one ad set and one ad per discovery test. Test a single variable at a time. Use approved broad, interest, lookalike or retargeting options only when eligible. Keep prospecting and retargeting evidence separate.

Choose the earliest feasible approved slot when timing evidence is weak. Use a better evidenced slot when enough comparable results exist. Persist start_at and end intent on the first submitted version. Show exact times and budget before review. Future tentative ideas create no spend. Prevent duplicate scheduled launches across days. Never silently push an expired start later. Revoke or safely unwind future managed commitments within the approved safety scope. Require a verified stop bound before scheduling if delivery would otherwise survive authorization.

Pass a ₱5,000 example with 20% for tests and ₱300 per slot. With adequate verified exposure room, no existing tests and no other constraints, schedule three tests, leave ₱100 in testing and respect all other caps. Test full capacity, one existing commitment, late publication, revoked authority, repeated post with a new eligible audience and an identical duplicate. No owner date entry.

### 9. Add three narrow reference capabilities at most

Use these references only in the relevant steps. Keep all new calls behind the existing server-side adapter and its simulated twin. Verify capabilities against the pinned API and permissions. Disable unsupported operations with a reason.

- Organic inventory from step 7 uses the Meta SDK contracts for [Page](https://github.com/meta/facebook-nodejs-business-sdk/blob/46fb58375a4cc0858ab435e6a7cf23f9d03e2985/src/objects/page.js#L1506-L1535), [IG media](https://github.com/meta/facebook-nodejs-business-sdk/blob/46fb58375a4cc0858ab435e6a7cf23f9d03e2985/src/objects/ig-user.js#L350-L358), [media insights](https://github.com/meta/facebook-nodejs-business-sdk/blob/46fb58375a4cc0858ab435e6a7cf23f9d03e2985/src/objects/ig-media.js#L153-L161) and [source media](https://github.com/meta/facebook-nodejs-business-sdk/blob/46fb58375a4cc0858ab435e6a7cf23f9d03e2985/src/objects/ad-creative.js#L92). Implement locally. The [SDK license](https://github.com/meta/facebook-nodejs-business-sdk/blob/46fb58375a4cc0858ab435e6a7cf23f9d03e2985/LICENSE) is specific to Facebook services and APIs.
- External edit detection from step 4 uses GoMarble’s [activity readers](https://github.com/gomarble-ai/facebook-ads-mcp-server/blob/a3b555a12dff5b888b172ef9113dd1f36d69e525/server.py#L2096-L2236) as a reference. Correlate activity with receipts, retain existing state hashes and human overrides, and flag unmatched events. Test a budget change reverted between two snapshots. If coverage is incomplete, label the uncertainty and hold affected increases.
- Controlled evaluations use mikusnuz’s [experiment cells](https://github.com/mikusnuz/meta-ads-mcp/blob/ccb44893acbe860b3b4d239de9ea829b75e50d9b/src/tools/experiments.ts#L26-L99). Import eligible study assignments for managed tests into existing discovery evidence. Use current insights to compare outcomes. Verify assignment quality and sample size before claiming lift. Use mature purchases only. No extra experiment spend or new write channel. Test an eligible pair, a contaminated pair and a missing study. Without a valid control, label results “Observed before and after” and preserve the conservative checks from step 5.

Do not copy Pipeboard BSL code. Do not install another MCP server, replace the Graph client or introduce an MMM runtime. Preserve the complete [GoMarble MIT notice](https://github.com/gomarble-ai/facebook-ads-mcp-server/blob/a3b555a12dff5b888b172ef9113dd1f36d69e525/LICENSE) and [mikusnuz MIT notice](https://github.com/mikusnuz/meta-ads-mcp/blob/ccb44893acbe860b3b4d239de9ea829b75e50d9b/LICENSE) for any copied or adapted portions. Record origin, commit and license in the existing notices mechanism or a third-party notice file. Use original code for Meta API integration.

### 10. Explain every decision inside existing screens

Store the reason and figures for each evaluated test, reuse, promotion, increase, decrease, hold, pause, resume, skipped item and retirement. Include omitted choices, failed checks and no-action days. Use stable IDs linking evidence, policy, skill version, old and new values, owner review, funding, receipt, expected result, evaluation time, actual outcome and any correction. A retirement means an authorized managed pause plus exclusion from automatic retry. Never delete ads or their history. Keep holds out of the executable queue. Reconcile lost receipts. Notion and research failures never grant or block spend authority. Recommendations from YouTube never alter limits.

Keep the existing visual system and draggable chat. No new page. Use plain words, numbers first and one primary action per screen.

| Screen | Show first | Main action |
|---|---|---|
| Home | Spend, purchases, CPP, ROAS, estimated profit after ads, last change and remaining room | Review today’s plan |
| Campaigns | Current budget, last increase, extra spend and purchases, marginal CPP vs limit, decision | See evidence |
| Creatives | Thumbnail, source, organic signal, paid results, eligibility, next slot | Review candidate |
| Autopilot | Tonight’s amount, actions, veto deadline, held spend and reasons | Review plan |
| Chat | Answer using the same stored numbers, source and last sync | Open the relevant action |

Show estimated contribution separately from verified net profit. Reuse available verified order, refund and cost records. If absent, support an owner-provided reconciled order and cost import inside the existing flow with stable order IDs, deduplication, refund adjustments, currency, offer and period coverage. Show actual net profit only with reconciled revenue and complete applicable costs. Otherwise show contribution and name the missing input. Never infer profit from ROAS or sum the same order at multiple levels. Avoid invented precision for unattributed orders. Keep approve, disapprove, stop and evidence controls accessible.

Pass desktop and mobile tests for the ₱500 hold, missing profit data, a duplicate refunded order, a late Instagram permission failure, a veto and an unknown receipt. Home, Autopilot, chat, learning and the audit record must agree.

## Completion criteria

Run relevant tests after each change. Finish with npm run typecheck, npm test, npm run build and npm run test:e2e in the isolated environment. Exercise a complete multi-day Manila cycle through the real MCP handlers with simulated Meta, worker interruption, duplicate calls, late attribution, partial delivery and no operator input. Prove zero unmanaged writes, zero token leaks, no duplicate launches, no increase outside authority and no increase following failed or uncertain marginal evidence.

Show one trace from post to paid test to promotion to measured hold or reversal. List changed files, migrations, rollback, test commands and actual pass or failure counts. Explain blocked checks, unresolved permissions and unavailable live evidence. Update docs/daily-cycle.md and docs/creative-library-and-launch.md with the final behavior. Leave deployment and live activation off.
