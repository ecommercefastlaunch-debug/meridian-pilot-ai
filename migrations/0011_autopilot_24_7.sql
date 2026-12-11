-- 24/7 AI media buyer: Autopilot settings, offer economics, discovery tests (1 campaign : 1 ad set :
-- 1 ad), decisions and their later outcomes, the Ask Ads Pilot chat, the Notion Brain outbox, video
-- study from links RD adds, and a durable leader lease so only one worker plans per brand.
-- Spend authority still comes only from policy_versions and budget_reservations; nothing here grants it.

-- a discovery test is a one-item launch batch
alter table schedule_batches drop constraint if exists schedule_batches_purpose_check;
alter table schedule_batches add constraint schedule_batches_purpose_check check (purpose is null or purpose in ('reuse_post', 'audience_test', 'discovery'));

create table if not exists autopilot_settings (
  brand_id uuid primary key references brands(id) on delete cascade,
  -- off: nothing automatic. running: acts within the policy. paused: no new actions, ads keep running.
  -- stopped: managed delivery was asked to pause.
  status text not null default 'off' check (status in ('off', 'running', 'paused', 'stopped')),
  -- what RD put in scope; nothing outside these ids is ever changed
  account_ids text[] not null default '{}',
  campaign_ids text[] not null default '{}',
  offer_ids uuid[] not null default '{}',
  creative_sources text[] not null default '{drive,posts}' check (creative_sources <@ array['drive', 'posts']::text[]),
  goal_event text not null default 'PURCHASE',
  currency text,
  -- total daily budget RD agreed for the managed campaigns (nominal: the sum of Meta daily budgets)
  daily_budget_minor bigint check (daily_budget_minor is null or daily_budget_minor > 0),
  -- share of it held back and never assigned
  reserve_minor bigint not null default 0 check (reserve_minor >= 0),
  -- discovery tests: per-test daily budget, the allocation they share, and each test's limits
  test_daily_minor bigint check (test_daily_minor is null or test_daily_minor > 0),
  test_allocation_minor bigint check (test_allocation_minor is null or test_allocation_minor >= 0),
  test_max_days int not null default 7 check (test_max_days between 1 and 60),
  test_max_spend_minor bigint check (test_max_spend_minor is null or test_max_spend_minor > 0),
  min_purchases int not null default 3 check (min_purchases >= 1),
  conversion_lag_hours int not null default 72 check (conversion_lag_hours between 0 and 720),
  review_horizon_days int not null default 7 check (review_horizon_days between 1 and 60),
  -- scaling: how much one step may add, and the pause between steps
  scale_step_pct int not null default 20 check (scale_step_pct between 1 and 100),
  scale_cooldown_hours int not null default 48 check (scale_cooldown_hours between 1 and 336),
  allow_reverse boolean not null default false,
  -- markets, start and stop condition RD gave
  markets text[] not null default '{}',
  start_at timestamptz,
  stop_at timestamptz,
  -- "stop testing until Monday 8:00": current tests paused, no replacements before this time
  suppress_tests_until timestamptz,
  suppress_reason text,
  policy_version_id uuid references policy_versions(id) on delete set null,
  started_by uuid references users(id) on delete set null,
  started_at timestamptz,
  last_plan_at timestamptz,
  next_review_at timestamptz,
  version int not null default 1,
  updated_by text,
  updated_at timestamptz not null default now()
);

-- per offer, versioned; one current row (superseded_at is null)
create table if not exists offer_economics (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  offer_id uuid not null references offers(id) on delete cascade,
  version int not null,
  currency text not null,
  market text,
  -- all per order, in minor units of currency; refunds as basis points of revenue
  revenue_minor bigint not null check (revenue_minor > 0),
  refund_bp int not null default 0 check (refund_bp between 0 and 10000),
  cogs_minor bigint not null default 0 check (cogs_minor >= 0),
  payment_fee_minor bigint not null default 0 check (payment_fee_minor >= 0),
  fulfillment_minor bigint not null default 0 check (fulfillment_minor >= 0),
  desired_contribution_minor bigint not null default 0 check (desired_contribution_minor >= 0),
  -- true when RD gave the per-order costs (any of them may be zero); false: only revenue and/or targets
  costs_known boolean not null default false,
  -- owner-approved targets when the costs above are not known (profitability then "unverified")
  target_cpp_minor bigint check (target_cpp_minor is null or target_cpp_minor > 0),
  target_roas numeric(8,2) check (target_roas is null or target_roas > 0),
  revenue_basis text not null default 'collected' check (revenue_basis in ('collected', 'meta_attributed')),
  source text not null default '',
  effective_date date not null default current_date,
  approved_by text,
  superseded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (offer_id, version)
);
create unique index if not exists offer_economics_current on offer_economics (offer_id) where superseded_at is null;

-- candidates for the next discovery test, ranked on every sync
create table if not exists discovery_candidates (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  -- dedupe key: creative version / post / test context
  key text not null,
  source text not null check (source in ('drive', 'post')),
  asset_id uuid references library_assets(id) on delete cascade,
  video_id uuid,
  post_id text,
  offer_id uuid references offers(id) on delete set null,
  ad_account_meta_id text,
  hook text,
  rank numeric not null default 0,
  reasons jsonb not null default '[]',
  status text not null default 'eligible' check (status in ('eligible', 'blocked', 'testing', 'tested', 'excluded')),
  blocked_reason text,
  updated_at timestamptz not null default now(),
  unique (brand_id, key)
);

create table if not exists discovery_tests (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  candidate_id uuid references discovery_candidates(id) on delete set null,
  offer_id uuid references offers(id) on delete set null,
  ad_account_meta_id text not null,
  currency text not null,
  source text not null check (source in ('drive', 'post')),
  source_ref text not null,
  hypothesis text not null,
  slot_reason text not null,
  daily_budget_minor bigint not null check (daily_budget_minor > 0),
  max_spend_minor bigint not null check (max_spend_minor > 0),
  max_days int not null,
  batch_id uuid references schedule_batches(id) on delete set null,
  proposal_id uuid,
  campaign_meta_id text,
  adset_meta_id text,
  ad_meta_id text,
  -- queued: waiting for a free slot. launching: being created on Meta. testing: delivering.
  -- awaiting_attribution: spend stopped or limit reached, conversions still maturing.
  state text not null default 'queued' check (state in ('queued', 'launching', 'testing', 'awaiting_attribution', 'ready_to_scale', 'inconclusive', 'stopped', 'scaling', 'failed', 'cancelled')),
  state_reason text,
  evidence jsonb not null default '{}',
  spend_minor bigint not null default 0,
  started_at timestamptz,
  paused_at timestamptz,
  next_review_at timestamptz,
  decided_at timestamptz,
  idempotency_key text not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (brand_id, idempotency_key)
);
create index if not exists discovery_tests_open on discovery_tests (brand_id, state) where state in ('queued', 'launching', 'testing', 'awaiting_attribution', 'scaling');

-- every decision the agent (or a chat command) made, with its later outcome
create table if not exists autopilot_decisions (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  key text not null,
  kind text not null check (kind in ('continue', 'pause', 'resume', 'reduce', 'increase', 'reverse', 'launch_test', 'stop_test', 'promote', 'hold', 'no_action', 'suppress_tests', 'resume_tests')),
  ad_account_meta_id text,
  campaign_meta_id text,
  adset_meta_id text,
  ad_meta_id text,
  post_id text,
  test_id uuid references discovery_tests(id) on delete set null,
  hypothesis text not null default '',
  rationale text not null,
  evidence jsonb not null default '{}',
  baseline jsonb,
  old_value jsonb,
  new_value jsonb,
  budget_change_minor bigint,
  currency text,
  expected text,
  uncertainty text,
  rule_ref text not null,
  policy_version text,
  lessons_used jsonb not null default '[]',
  source text not null default 'loop' check (source in ('loop', 'chat', 'manual')),
  status text not null default 'planned' check (status in ('planned', 'rejected', 'queued', 'executed', 'failed', 'held')),
  status_reason text,
  proposal_id uuid,
  job_id uuid,
  next_evaluation_at timestamptz,
  outcome jsonb,
  outcome_label text check (outcome_label is null or outcome_label in ('pending', 'supported', 'contradicted', 'inconclusive', 'observational')),
  evaluated_at timestamptz,
  created_at timestamptz not null default now(),
  unique (brand_id, key)
);
create index if not exists autopilot_decisions_recent on autopilot_decisions (brand_id, created_at desc);

-- Ask Ads Pilot
create table if not exists chat_threads (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  title text not null default 'Ask Ads Pilot',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists chat_threads_user on chat_threads (brand_id, user_id, updated_at desc);
create table if not exists chat_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references chat_threads(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  body text not null,
  -- the page selection the message referred to ("this ad")
  context jsonb not null default '{}',
  -- client-generated id: the same message sent twice is stored once
  client_id text,
  facts jsonb,
  created_at timestamptz not null default now(),
  unique (thread_id, client_id)
);
create table if not exists chat_actions (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  thread_id uuid not null references chat_threads(id) on delete cascade,
  message_id uuid references chat_messages(id) on delete set null,
  kind text not null,
  params jsonb not null,
  targets jsonb not null default '[]',
  money_effect jsonb not null default '{}',
  -- needs_confirmation: spending authority changes; the owner must click Confirm
  status text not null default 'planned' check (status in ('planned', 'needs_confirmation', 'needs_clarification', 'needs_review', 'queued', 'done', 'failed', 'refused', 'cancelled')),
  status_reason text,
  idempotency_key text not null,
  receipt jsonb not null default '{}',
  confirmed_by uuid references users(id) on delete set null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (brand_id, idempotency_key)
);

-- Notion Brain
create table if not exists notion_links (
  brand_id uuid primary key references brands(id) on delete cascade,
  parent_page_id text not null,
  databases jsonb not null default '{}',
  status text not null default 'setup' check (status in ('setup', 'connected', 'error')),
  last_error text,
  last_sync_at timestamptz,
  updated_at timestamptz not null default now()
);
create table if not exists notion_outbox (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  collection text not null check (collection in ('offer_economics', 'research', 'decisions', 'daily_summary')),
  -- stable key: the same entry is updated, never duplicated
  stable_key text not null,
  payload jsonb not null,
  notion_page_id text,
  status text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  attempts int not null default 0,
  last_error text,
  next_attempt_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (brand_id, collection, stable_key)
);
create index if not exists notion_outbox_due on notion_outbox (next_attempt_at) where status <> 'done';

-- video study: only videos RD adds
create table if not exists study_videos (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  youtube_id text not null,
  url text not null,
  title text,
  channel text,
  published_at date,
  duration_seconds int,
  added_by uuid references users(id) on delete set null,
  status text not null default 'queued' check (status in ('queued', 'reviewing', 'reviewed', 'skipped', 'failed')),
  skip_reason text,
  transcript_coverage numeric(5,2),
  frames_analyzed int not null default 0,
  near_duplicate_of uuid references study_videos(id) on delete set null,
  attempts int not null default 0,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (brand_id, youtube_id)
);
create table if not exists study_notes (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  video_id uuid not null references study_videos(id) on delete cascade,
  summary text not null,
  techniques jsonb not null default '[]',
  limitations jsonb not null default '[]',
  applicability text not null default '',
  model_run_id uuid,
  created_at timestamptz not null default now(),
  unique (video_id)
);
create table if not exists study_tactics (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  key text not null,
  topic text not null,
  claim text not null,
  conditions text not null default '',
  evidence_strength text not null default 'anecdotal' check (evidence_strength in ('anecdotal', 'demonstrated', 'repeated', 'local_result')),
  status text not null default 'hypothesis' check (status in ('hypothesis', 'testing', 'supported', 'contradicted', 'retired')),
  sources jsonb not null default '[]',
  conflicts jsonb not null default '[]',
  local_results jsonb not null default '[]',
  skill_version text,
  updated_at timestamptz not null default now(),
  unique (brand_id, key)
);
create table if not exists skill_proposals (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  skill text not null default 'media-buyer',
  base_version text not null,
  diff text not null,
  touches_authority boolean not null default false,
  checks jsonb not null default '{}',
  status text not null default 'proposed' check (status in ('proposed', 'auto_promoted', 'approved', 'rejected', 'rolled_back')),
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

-- one Autopilot planner per brand across workers and restarts
create table if not exists worker_leases (
  name text primary key,
  holder text not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['autopilot_settings', 'offer_economics', 'discovery_candidates', 'discovery_tests', 'autopilot_decisions',
    'chat_threads', 'chat_messages', 'chat_actions', 'notion_links', 'notion_outbox', 'study_videos', 'study_notes', 'study_tactics', 'skill_proposals']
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
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on worker_leases to mab_app';
  end if;
end $$;
