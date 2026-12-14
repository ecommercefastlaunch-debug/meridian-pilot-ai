-- Finish core: per-account limits on the standing authorization, and the fixes later tasks add below.
-- Additive and safe to run again. Installing this grants nothing: a null amount means no new exposure.

-- The per-test daily amount and the amount kept unassigned each day belong to one ad account's standing
-- authorization (they used to live on the brand, so saving one account changed another's). Null means the owner
-- has not confirmed it for this account: no new test (test amount) or no increase, promotion or resume (reserve).
alter table cycle_authorizations add column if not exists test_daily_minor bigint check (test_daily_minor is null or test_daily_minor > 0);
alter table cycle_authorizations add column if not exists reserve_minor bigint check (reserve_minor is null or reserve_minor >= 0);

-- backfill
-- Copy the brand's old values only where they can belong to one account: the brand's single active authorization,
-- in the settings' currency, not yet filled. Every other authorization stays null until the owner confirms it.
update cycle_authorizations ca
  set test_daily_minor = case when s.test_daily_minor > 0 then s.test_daily_minor end,
    reserve_minor = case when s.reserve_minor >= 0 then s.reserve_minor end
  from autopilot_settings s
  where s.brand_id = ca.brand_id and ca.revoked_at is null and (ca.expires_at is null or ca.expires_at > now())
    and ca.currency = s.currency and ca.test_daily_minor is null
    and (select count(*) from cycle_authorizations o where o.brand_id = ca.brand_id and o.revoked_at is null and (o.expires_at is null or o.expires_at > now())) = 1;

-- Test lifecycle (decision 3): a launched test is followed from its verified schedule item. 'scheduled' means created
-- on Meta with its start still ahead; 'unknown' means part of it may be on Meta (an ambiguous write or a lost readback).
-- Both keep their test slot until a verified result frees it.
alter table discovery_tests drop constraint if exists discovery_tests_state_check;
alter table discovery_tests add constraint discovery_tests_state_check check (state in ('queued', 'launching', 'scheduled', 'unknown', 'testing', 'awaiting_attribution',
  'ready_to_scale', 'inconclusive', 'stopped', 'scaling', 'failed', 'cancelled'));
-- the schedule item the test's Meta ids and delivery dates were read from
alter table discovery_tests add column if not exists schedule_item_id uuid references schedule_items(id) on delete set null;

-- The increase record (decision 5): one typed row per confirmed budget increase, tied to the executed proposal, its
-- plan action and its test. Previous and new budget in minor units, the effective time from the receipt, the account's
-- time zone, the frozen baseline (the last 3 complete, matured, covered account-local days before the increase) and the
-- review window that will be compared with it. At most one unresolved increase per budget owner.
create table if not exists increase_records (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  budget_owner_meta_id text not null,
  proposal_id uuid not null unique references proposals(id),
  plan_action_id uuid references plan_actions(id) on delete set null,
  test_id uuid references discovery_tests(id) on delete set null,
  kind text not null check (kind in ('promotion', 'increase')),
  previous_budget_minor bigint not null,
  new_budget_minor bigint not null,
  currency text not null,
  effective_at timestamptz not null,
  account_timezone text not null,
  offer_id uuid references offers(id) on delete set null,
  economics_version int,
  attribution_basis text,
  creative_ref text,
  audience_ref text,
  baseline_from date,
  baseline_to date,
  baseline_days int,
  baseline_spend_minor bigint,
  baseline_purchases int,
  baseline_value_minor bigint,
  review_from date not null,
  review_to date not null,
  review_due_at timestamptz not null,
  horizon_ends_at timestamptz not null,
  status text not null default 'unresolved' check (status in ('unresolved', 'passed', 'held', 'reversed', 'expired')),
  status_reason text,
  assessment jsonb,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  check (new_budget_minor > previous_budget_minor and previous_budget_minor > 0)
);
create unique index if not exists increase_records_one_unresolved on increase_records (brand_id, budget_owner_meta_id) where status = 'unresolved';
create index if not exists increase_records_owner on increase_records (brand_id, budget_owner_meta_id, effective_at desc);

do $$
begin
  alter table increase_records enable row level security;
  alter table increase_records force row level security;
  drop policy if exists brand_isolation on increase_records;
  create policy brand_isolation on increase_records using (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    ) with check (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    );
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    grant select, insert, update, delete on increase_records to mab_app;
  end if;
end $$;

-- revalidation (decision 7): when the cutoff last re-derived this plan from current evidence after review closed. Until
-- it has, no spend-adding action of the plan is sent; null on every existing plan.
alter table daily_plans add column if not exists revalidated_at timestamptz;
