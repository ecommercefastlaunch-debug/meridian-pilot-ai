# Experiment planning

- **One variable.** Same post or creative, objective, optimisation event, placements, schedule and
  budget per ad set. Only the audience changes. One ad set per audience, in one campaign without
  campaign budget (each ad set owns its budget, so delivery is not shifted between audiences).
- **Equal budgets by default.** Show currency, who owns the budget (the ad set), allocation mode
  (equal) and maximum exposure = per-ad-set daily budget x ad sets x days.
- **Enough budget to learn.** Rough floor per ad set: daily budget >= 2 x target cost per result,
  and the window long enough for about 20 results per ad set (or 50 for Meta's learning phase).
  If it cannot, flag `insufficient_budget` and say what would be enough. Do not cut ad sets to fit
  without saying so.
- **Duration.** At least 7 days for a fair read; never stop on the first day. Results are judged
  only after the attribution window has matured (7-day click + 1-day view by default).
- **Meta A/B tests.** Use Meta's split-test tooling when the account and objective support it. When
  it is not used, results are observational: ad sets compete in the same auction and audiences can
  overlap, so call the winner "better in this run", not proven.
- **Decision rules, written before launch.** Primary metric (cost per purchase or ROAS for sales,
  cost per lead for leads), minimum results, minimum matured days, and what happens to the loser
  (pause) and the winner (keep; scale only within the brand's approved limits, with approval).
