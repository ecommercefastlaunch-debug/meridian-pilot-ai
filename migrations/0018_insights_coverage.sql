-- One shared record of which daily Insights results are complete (Meta sync brief, steps 1 to 3). The dashboard import
-- (src/domain/sync.ts) and the Creative Library import (src/library/sync.ts) both write insights_daily; until now each
-- tracked its own progress and could download the same ad-level days twice. Additive and safe to run again. Installing
-- this reads nothing from Meta and deletes nothing.

-- One row per brand, ad account, level, report and account-local date.
--   report   what was asked of Meta, as text: kind | field set | breakdowns | reporting basis | attribution | currency
--            (src/domain/coverage.ts builds it; a different field set or attribution is a different report).
--   status   'complete' once a whole result for the day was stored (row_count 0 = Meta confirmed no activity);
--            'pending' while it has only ever been claimed.
--   claim_id the fetch that holds the day right now, until claimed_until (a crashed fetch's claim simply expires).
--            A complete day can be claimed again: the refresh re-reads recent days because purchases arrive late.
--   requested_at  when the stored result was asked of Meta. A result asked earlier never replaces a later one.
create table if not exists insights_coverage (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  level text not null check (level in ('account', 'campaign', 'adset', 'ad')),
  report text not null check (length(report) <= 120),
  date date not null,
  status text not null default 'pending' check (status in ('pending', 'complete')),
  claim_id uuid,
  claimed_until timestamptz,
  requested_at timestamptz,
  row_count int,
  primary key (brand_id, ad_account_meta_id, level, report, date)
);
create index if not exists insights_coverage_claim on insights_coverage (claim_id) where claim_id is not null;

-- Asynchronous report runs that were submitted to Meta and not yet read to the end. A fetch that is interrupted (worker
-- restart, time budget) finds its run here and keeps polling it instead of submitting the same report again.
-- Only Meta's report id is stored: no token, no paging URL.
create table if not exists insights_report_runs (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  level text not null check (level in ('account', 'campaign', 'adset', 'ad')),
  report text not null check (length(report) <= 120),
  since date not null,
  until date not null,
  report_run_id text not null check (length(report_run_id) <= 100),
  requested_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  finished_at timestamptz
);
create index if not exists insights_report_runs_scope on insights_report_runs (brand_id, ad_account_meta_id, level, report, since, until) where status = 'pending';

-- What the last read of each report looked like, so the next one can pick a plain GET for small results and an
-- asynchronous report for large ones from what was observed, not guessed.
create table if not exists insights_report_stats (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  level text not null check (level in ('account', 'campaign', 'adset', 'ad')),
  report text not null check (length(report) <= 120),
  rows_per_day numeric not null default 0,
  last_mode text check (last_mode in ('sync', 'async')),
  last_ms int,
  updated_at timestamptz not null default now(),
  primary key (brand_id, ad_account_meta_id, level, report)
);

-- The older-history import of the dashboard now runs as its own low-priority job with its own attempt and error record.
alter table sync_state drop constraint if exists sync_state_kind_check;
alter table sync_state add constraint sync_state_kind_check check (kind in
  ('structure','insights','insights_window','insights_history','assets',
   'library_creatives','library_ads','library_images','library_videos','library_posts','library_history'));

-- Reuse what existing installs already hold, without trusting it blindly. A stored day counts as complete for a level only
-- when rows exist for that day at that level AND they were last downloaded at least 7 days after the day itself, i.e. after
-- late purchases had arrived (the regular refresh re-reads the last 7 days). Days with no stored rows are left out: the
-- oldest stored date cannot prove there are no holes, so those days are read once more by the low-priority history import
-- (a day with truly no activity is then recorded as complete with 0 rows). Recent days are re-read by the refresh anyway.
-- The stored results are behind row level security; this transaction reads them as the system, as the app's own jobs do.
select set_config('app.system', 'on', true);
insert into insights_coverage (brand_id, ad_account_meta_id, level, report, date, status, requested_at, row_count)
select d.brand_id, d.ad_account_meta_id, d.level, 'daily|full|-|impression|unified|' || d.currency, d.date, 'complete', max(d.fetched_at), count(*)::int
from insights_daily d
where d.attribution_setting = 'account_default'
group by d.brand_id, d.ad_account_meta_id, d.level, d.currency, d.date
having (max(d.fetched_at) at time zone coalesce(
    (select ma.timezone_name from meta_assets ma where ma.kind = 'ad_account' and ma.meta_id = d.ad_account_meta_id and ma.timezone_name is not null limit 1), 'UTC'))::date
  >= d.date + 7
on conflict do nothing;

do $$
declare t text;
begin
  foreach t in array array['insights_coverage', 'insights_report_runs', 'insights_report_stats']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists brand_isolation on %I', t);
    execute format($p$create policy brand_isolation on %I using (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      ) with check (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      )$p$, t);
    if exists (select 1 from pg_roles where rolname = 'mab_app') then
      execute format('grant select, insert, update, delete on %I to mab_app', t);
    end if;
  end loop;
end $$;
