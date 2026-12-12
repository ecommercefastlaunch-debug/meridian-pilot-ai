-- Daily cycle: refresh, morning summary, plan, publish, cutoff and learning, with owner review of each plan.
-- Installing this enables nothing: cycle_settings.enabled defaults to false and no row exists until a brand opts in.
-- The cutover block at the end switches off the old Autopilot paths (delegated routines, autopilot-mode policies,
-- running autopilot). It is written to be safe to run again.

create table if not exists cycle_settings (
  brand_id uuid primary key references brands(id) on delete cascade,
  enabled boolean not null default false,
  enabled_at timestamptz,
  enabled_by uuid references users(id) on delete set null,
  paused_reason text,
  review_hours int not null default 2 check (review_hours >= 2),
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists cycle_authorizations (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  actions text[] not null default '{}',
  -- null means only campaigns Autopilot manages
  campaign_ids text[],
  daily_budget_minor bigint,
  currency text,
  stop_cpp_minor bigint,
  stop_cpp_days int,
  stop_roas_bp int,
  expires_at timestamptz,
  revoked_at timestamptz,
  policy_version_id uuid references policy_versions(id) on delete set null,
  approved_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index if not exists cycle_authorizations_one_active
  on cycle_authorizations (brand_id, ad_account_meta_id) where revoked_at is null;

create table if not exists cycle_runs (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  routine text not null,
  slot timestamptz not null,
  caller text,
  status text not null default 'running' check (status in ('running', 'partial', 'done', 'refused', 'failed')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  unique (brand_id, routine, slot)
);

create table if not exists daily_plans (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  cycle_date date not null,
  version int not null default 1,
  status text not null default 'draft' check (status in ('draft', 'published', 'review_closed', 'executing', 'done', 'expired', 'superseded', 'no_authority')),
  summary text,
  projected_spend_minor bigint,
  currency text,
  published_at timestamptz,
  review_closes_at timestamptz,
  policy_version_id uuid references policy_versions(id) on delete set null,
  authorization_id uuid references cycle_authorizations(id) on delete set null,
  submitted_by text,
  parent_id uuid references daily_plans(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (brand_id, ad_account_meta_id, cycle_date, version)
);
create index if not exists daily_plans_brand_date on daily_plans (brand_id, cycle_date, status);

create table if not exists plan_actions (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references daily_plans(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  move_id text,
  kind text not null,
  level text,
  meta_id text,
  campaign_meta_id text,
  adset_meta_id text,
  asset_id uuid references library_assets(id) on delete set null,
  post_id text,
  previous jsonb,
  proposed jsonb,
  start_at timestamptz,
  spend_impact_minor bigint not null default 0,
  funded_by uuid[] not null default '{}',
  priority int not null default 0,
  reason text,
  evidence jsonb,
  preconditions jsonb,
  provenance jsonb,
  requested_at timestamptz,
  expires_at timestamptz,
  review_status text not null default 'pending' check (review_status in ('pending', 'approved', 'disapproved', 'invalidated')),
  invalid_reason text,
  material_edit boolean not null default false,
  carried_from uuid,
  exec_status text not null default 'not_dispatched' check (exec_status in ('not_dispatched', 'deferred', 'skipped', 'dispatched', 'executed', 'failed', 'ambiguous', 'cancelled', 'expired')),
  skip_reason text,
  proposal_id uuid references proposals(id) on delete set null,
  idempotency_key text unique,
  receipt jsonb,
  -- when the cutoff claimed it (app clock): a row still dispatched long after this was interrupted
  dispatched_at timestamptz,
  created_at timestamptz not null default now()
);
alter table plan_actions add column if not exists dispatched_at timestamptz;
create index if not exists plan_actions_plan on plan_actions (plan_id, priority);
create index if not exists plan_actions_brand on plan_actions (brand_id, exec_status);

-- append-only: who chose what on which plan version
create table if not exists plan_review_events (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  plan_id uuid not null references daily_plans(id) on delete cascade,
  -- null means every action in the plan
  action_id uuid references plan_actions(id) on delete cascade,
  plan_version int not null,
  user_id uuid references users(id) on delete set null,
  choice text not null,
  via text not null check (via in ('app', 'chat')),
  at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists plan_review_events_plan on plan_review_events (plan_id, at);
create or replace function plan_review_events_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'plan_review_events is append-only';
end $$;
drop trigger if exists plan_review_events_no_change on plan_review_events;
-- only direct changes are refused: a cascade from deleting a brand, plan or action (or the user id set to null when a
-- user is deleted) runs inside the foreign key's own trigger, at depth 1 or more, and goes through
create trigger plan_review_events_no_change before update or delete on plan_review_events
  for each row when (pg_trigger_depth() < 1) execute function plan_review_events_immutable();

create table if not exists cycle_summaries (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  kind text not null check (kind in ('morning', 'daily', 'evening')),
  cycle_date date not null,
  body jsonb not null default '{}',
  created_at timestamptz not null default now(),
  unique (brand_id, kind, cycle_date)
);

create table if not exists research_runs (
  brand_id uuid not null references brands(id) on delete cascade,
  manila_date date not null,
  mode text not null check (mode in ('bootstrap', 'daily')),
  target int not null default 0,
  queued int not null default 0,
  completed int not null default 0,
  skipped int not null default 0,
  report jsonb,
  created_at timestamptz not null default now(),
  primary key (brand_id, manila_date, mode)
);

create table if not exists research_skips (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  youtube_id text not null,
  reason text not null,
  at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists research_skips_brand on research_skips (brand_id, at);
create unique index if not exists research_skips_once on research_skips (brand_id, youtube_id);

-- global (not per brand): versions of the skill files the cycle uses
create table if not exists skill_versions (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  version_label text not null,
  -- path -> file text
  files jsonb not null default '{}',
  sha256 text not null,
  status text not null default 'proposed' check (status in ('proposed', 'promoted', 'rolled_back', 'rejected', 'superseded')),
  parent_id uuid references skill_versions(id) on delete set null,
  gate jsonb,
  proposed_by text,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists skill_versions_one_promoted on skill_versions (name) where status = 'promoted';

alter table study_videos add column if not exists source text default 'owner';
alter table study_videos add column if not exists topic text;

do $$
declare t text;
begin
  foreach t in array array['cycle_settings', 'cycle_authorizations', 'cycle_runs', 'daily_plans', 'plan_actions', 'plan_review_events',
    'cycle_summaries', 'research_runs', 'research_skips']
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
  end loop;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    foreach t in array array['cycle_settings', 'cycle_authorizations', 'cycle_runs', 'daily_plans', 'plan_actions', 'cycle_summaries',
      'research_runs', 'research_skips', 'skill_versions']
    loop
      execute format('grant select, insert, update, delete on %I to mab_app', t);
    end loop;
    execute 'grant select, insert on plan_review_events to mab_app';
  end if;
end $$;

-- cutover
-- Switch off the old Autopilot paths. Safe to run again.
update assistant_routines set status = 'stopped', status_reason = 'Replaced by the daily cycle', stopped_by = 'migration 0013', updated_at = now()
  where status <> 'stopped';

-- every brand whose current brand-scope policy is autopilot gets a new version in approval mode
with cur as (
  select pv.*
  from policies p join policy_versions pv on pv.id = p.current_version_id
  where p.scope = 'brand' and pv.mode = 'autopilot'
), ins as (
  insert into policy_versions (policy_id, brand_id, version, mode, autopilot_actions, outcome_metric, target_cost_minor, target_roas_bp, currency,
    daily_envelope_minor, lifetime_envelope_minor, max_increase_minor, max_increase_pct_bp, experiment_allocation_minor, reserve_minor,
    cooldown_hours, min_spend_minor, min_conversions, attribution_maturity_hours, max_data_age_minutes, allowed_offer_ids, allowed_page_ids,
    allowed_ig_ids, allowed_destinations, expires_at, notes, created_by)
  select c.policy_id, c.brand_id, (select max(x.version) + 1 from policy_versions x where x.policy_id = c.policy_id), 'approval', c.autopilot_actions,
    c.outcome_metric, c.target_cost_minor, c.target_roas_bp, c.currency, c.daily_envelope_minor, c.lifetime_envelope_minor, c.max_increase_minor,
    c.max_increase_pct_bp, c.experiment_allocation_minor, c.reserve_minor, c.cooldown_hours, c.min_spend_minor, c.min_conversions,
    c.attribution_maturity_hours, c.max_data_age_minutes, c.allowed_offer_ids, c.allowed_page_ids, c.allowed_ig_ids, c.allowed_destinations,
    c.expires_at, 'Lowered by migration 0013: the daily cycle now runs changes', c.created_by
  from cur c
  returning id, policy_id
)
update policies set current_version_id = ins.id from ins where policies.id = ins.policy_id;

update autopilot_settings set status = 'paused' where status = 'running';
