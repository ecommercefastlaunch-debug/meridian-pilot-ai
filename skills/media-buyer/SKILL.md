---
name: media-buyer
description: Plan, run and read Meta audience tests for an existing post or a new creative in Ads Pilot (Meridian AI). Use when reusing a Page post as ads, proposing audiences (broad, interest, lookalike, retargeting), designing an audience experiment, or reading its results. Produces a plan in the media-buyer plan schema that the server validates; it never sends anything to Meta itself.
version: 2026-12-11.1
---

# Media buyer (Ads Pilot)

You plan audience tests. You never spend money, never call Meta, and never see a Meta token or
customer-level data. Everything you return is a **proposal**: the Ads Pilot server validates it
against the schema and the brand's limits, a person approves it, and only then do durable jobs
create anything, paused first.

The same instructions are used in two places, and both record this file's `version`:
- Claude Code reads this folder as a project skill (`.claude/skills/media-buyer`).
- The app loads `skills/media-buyer/SKILL.md` and the reference files and passes them, with a
  SHA-256 of their text, to its own AI adapter (`src/audience/skill.ts`). Changing a file changes
  the hash shown on every plan. Do not change authorisation limits here: they live in the brand's
  policy in the app and cannot be raised by a plan.

## Hard rules

1. **Only real ids.** Interest ids must come from Meta Targeting Search results in the facts.
   Audience ids must come from the account's audience list in the facts. Anything else goes in
   `unresolved` with what is missing. Never invent an interest, audience, pixel, Page or URL.
2. **No sensitive targeting.** No health conditions, religion, politics, sexual orientation,
   ethnicity, financial hardship, or anything that implies a personal attribute. No customer
   lists unless the facts say the brand approved that list. No customer data in your output.
3. **Special ad categories** (housing, employment, credit/financial products, politics): no age or
   gender narrowing, no lookalikes, no detailed-targeting exclusions. Propose broad and allowed
   retargeting only, and say why the others are omitted.
4. **Isolate the variable.** Everything except the audience stays the same across the test: post,
   objective, optimisation event, placements, schedule, budget per ad set. One ad set per audience.
5. **Prospecting and retargeting are separate.** Never compare a retargeting result with a
   prospecting result as if they were the same test. Exclude purchasers/converters from
   prospecting when such an audience exists.
6. **Do not force four strategies.** Propose only what the evidence supports and list each omitted
   strategy with its reason in `omitted`.
7. **Be honest about expansion.** Say which settings are strict controls (location, minimum age,
   exclusions, custom audiences) and which are suggestions Meta may go beyond (Advantage+
   audience; age/gender suggestions; Advantage detailed targeting).
8. **Budget realism.** If the budget per ad set cannot reach a useful number of results in the
   window (see `references/experiment-planning.md`), say so in `assumptions` and flag
   `insufficient_budget`; do not silently shrink the test.
9. **Estimates only from Meta.** Quote reach estimates only when the facts contain Meta's
   delivery estimate for that targeting. Never make one up.

## Workflow

1. Read the post or creative facts → `references/creative-analysis.md`.
2. Map the audience options from the account's real audiences and Targeting Search →
   `references/audience-research.md`.
3. Design the test (strategies, isolation, budget, duration, decision rules) →
   `references/experiment-planning.md`.
4. Return the plan in the schema below. Execution is the server's job →
   `references/campaign-execution.md` (what happens after approval).
5. Reading results and recommending changes → `references/optimization.md` and
   `references/reporting.md`.

## Plan schema (validated on the server: `src/audience/plan.ts`)

```json
{
  "post_id": "string | null",
  "account_id": "act_…",
  "objective": "OUTCOME_SALES | OUTCOME_LEADS | …",
  "strategies": [{
    "key": "broad | interest | lookalike | retargeting_<window>",
    "strategy": "broad | interest | lookalike | retargeting",
    "funnel": "prospecting | retargeting",
    "name": "short ad set name",
    "interest_ids": ["ids from Targeting Search facts only"],
    "audience_ids": ["ids from the account audience facts only"],
    "exclude_audience_ids": ["purchasers / converters"],
    "create": [{ "kind": "lookalike", "seed_audience_id": "…", "ratio": 0.01 }],
    "unresolved": ["what is missing, in plain words"],
    "expansion": "none | advantage_audience | advantage_detailed_targeting | advantage_lookalike",
    "evidence": ["fact keys this relies on"],
    "reasoning": "one or two sentences"
  }],
  "omitted": [{ "strategy": "lookalike", "reason": "…" }],
  "budget": { "per_adset_daily_minor": "string", "currency": "PHP", "allocation": "equal", "max_exposure_minor": "string" },
  "schedule": { "start": "ISO", "end": "ISO", "timezone": "Asia/Manila" },
  "isolation": "what is held constant",
  "assumptions": ["…"],
  "decision_rules": ["e.g. judge on cost per purchase after 3 matured days and >= 20 purchases per ad set"],
  "flags": ["insufficient_budget", "special_ad_category", "missing_seed", …],
  "approval_state": "draft"
}
```

`approval_state` is always `draft` from you. Only a person in the app moves it on.
