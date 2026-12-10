-- 0003: Claude agent runtime, Google Drive inbox, launch templates and paid-delivery scheduling,
-- rules, research board, cost inputs, MCP connector auth and a simulated clock for demos.
-- Additive only: no existing column is dropped or retyped. Rollback steps: docs/deployment.md.

-- ---------------------------------------------------------------- Claude agent runtime
create table claude_status (
  environment text primary key,             -- demo | preview | production
  model_id text not null,
  ok boolean not null,
  detail text not null,
  request_id text,
  verified_at timestamptz not null default now()
);

create table agent_limits (
  brand_id uuid primary key references brands(id) on delete cascade,
  monthly_cost_ceiling_micros bigint not null default 25000000,  -- USD 25 per brand per month
  run_token_ceiling int not null default 200000,                 -- input + output tokens per run
  max_turns int not null default 8,
  timeout_ms int not null default 180000,
  max_retries int not null default 2,
  updated_by uuid references users(id),
  updated_at timestamptz not null default now()
);

create table agent_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  role text not null check (role in ('creative_analyst','campaign_strategist','policy_reviewer','media_buyer')),
  legacy_role text,
  status text not null default 'queued' check (status in ('queued','working','awaiting_approval','failed','completed','cancelled')),
  trigger_source text not null check (trigger_source in ('dashboard','scheduler','mcp','drive','system')),
  actor text not null,                          -- user:<id> | system:<job> | mcp:<client>/<user>
  workspace text,                               -- Anthropic workspace label (never the key)
  provider text not null check (provider in ('anthropic','fixture')),
  model_id text not null,
  prompt_version text not null,
  subject_type text,
  subject_id text,
  batch_id uuid,
  parent_run_id uuid references agent_runs(id) on delete set null,
  job_id uuid,
  input_summary jsonb not null default '{}',
  output jsonb,
  explanation text,
  outcome text,
  error text,
  turns int not null default 0,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  cost_estimate_micros bigint not null default 0,
  cancel_requested boolean not null default false,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index on agent_runs (brand_id, created_at desc);
create index on agent_runs (batch_id);

create table agent_events (
  id bigserial primary key,
  run_id uuid not null references agent_runs(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  kind text not null check (kind in ('status','model_call','tool_call','tool_result','handoff','output','error')),
  tool_name text,
  request_id text,
  summary text not null,
  data jsonb not null default '{}',             -- redacted
  usage jsonb,
  created_at timestamptz not null default now()
);
create index on agent_events (brand_id, id);
create index on agent_events (run_id, id);

create table agent_handoffs (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  from_run_id uuid not null references agent_runs(id) on delete cascade,
  to_role text not null,
  to_run_id uuid references agent_runs(id) on delete set null,
  payload jsonb not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- videos: cues, frames, source
alter table videos add column if not exists source text not null default 'upload';
alter table videos add column if not exists drive_file_version_id uuid;
alter table videos add column if not exists source_group_id uuid;       -- original footage group
alter table videos add column if not exists frame_keys jsonb not null default '[]';  -- [{t_ms,key}]
alter table videos add column if not exists cues jsonb not null default '{}';        -- scene cuts, silences, loudness
alter table videos add column if not exists analysis jsonb;                          -- Creative Analyst output
alter table variants add column if not exists evidence jsonb not null default '[]'; -- [{t_ms, note}]
alter table variants add column if not exists hook_tag text;
alter table variants add column if not exists agent_run_id uuid;
alter table variants add column if not exists superseded_by uuid references variants(id);

-- ---------------------------------------------------------------- Google Drive inbox
create table google_connections (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  kind text not null check (kind in ('service_account','oauth_user','fixture')),
  environment text not null check (environment in ('demo','preview','production')),
  identity_email text not null,
  credential_ciphertext text,                  -- service-account key or refresh token, encrypted
  credential_key_version int,
  scopes text[] not null default '{}',
  status text not null default 'active' check (status in ('active','revoked','error')),
  status_detail text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table launch_templates (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  offer_id uuid not null references offers(id) on delete cascade,
  name text not null,
  version int not null default 1,
  status text not null default 'active' check (status in ('active','retired')),
  objective text not null,
  optimization_goal text not null,
  custom_event_type text not null,
  conversion_event text not null,
  ad_account_meta_id text not null,
  page_meta_id text not null,
  ig_meta_id text,
  dataset_meta_id text,
  destination_url text not null,
  parent_campaign_meta_id text,                -- optional existing ABO campaign to hold test ad sets
  placements jsonb not null default '"advantage"',
  countries text[] not null default '{}',
  age_min int not null default 18,
  age_max int not null default 65,
  naming_pattern text not null default '{offer} · {hook} · {date}',
  test_daily_budget_minor bigint not null,
  currency text not null,
  timezone text not null,                      -- IANA, account-local
  slot_rules jsonb not null default '[]',      -- [{weekday:0-6, time:"HH:MM"}] account-local
  duration_hours int not null default 72,
  review_lead_hours int not null default 24,
  max_simultaneous_tests int not null default 2,
  missed_slot_behavior text not null default 'hold' check (missed_slot_behavior in ('hold','deliver_within_window')),
  expires_at timestamptz,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table drive_mappings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  offer_id uuid not null references offers(id) on delete cascade,
  connection_id uuid not null references google_connections(id) on delete cascade,
  template_id uuid not null references launch_templates(id),
  drive_id text,                               -- Shared Drive id; null for a folder in My Drive
  folder_id text not null,
  folder_path text[] not null default '{}',    -- breadcrumb names
  folder_ancestors text[] not null default '{}', -- ancestor folder ids, for overlap checks
  status text not null default 'verifying' check (status in ('verifying','active','access_problem','disabled')),
  access_check jsonb not null default '{}',
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);
create unique index drive_mappings_folder on drive_mappings (tenant_id, folder_id) where status <> 'disabled';

create table drive_cursors (
  connection_id uuid not null references google_connections(id) on delete cascade,
  drive_key text not null,                     -- Shared Drive id, or 'user' for My Drive
  page_token text not null,
  updated_at timestamptz not null default now(),
  primary key (connection_id, drive_key)
);

create table drive_channels (
  id uuid primary key,                         -- channel id sent to Google
  connection_id uuid not null references google_connections(id) on delete cascade,
  drive_key text not null,
  resource_id text,
  token_hash text not null,
  expires_at timestamptz not null,
  status text not null default 'active' check (status in ('active','stopped','expired')),
  created_at timestamptz not null default now()
);

create table drive_notifications (
  channel_id uuid not null,
  message_number bigint not null,
  resource_state text not null,
  received_at timestamptz not null default now(),
  primary key (channel_id, message_number)
);

create table drive_files (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  mapping_id uuid not null references drive_mappings(id) on delete cascade,
  drive_file_id text not null,
  name text not null,
  mime_type text not null,
  size_bytes bigint,
  content_hash text,                           -- Drive md5Checksum (content only; renames keep it)
  created_by_email_hash text,
  status text not null default 'discovered' check (status in ('discovered','incomplete','unsupported','importing','imported','removed','access_lost','failed')),
  status_detail text,
  current_version_id uuid,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (brand_id, drive_file_id)
);

create table drive_file_versions (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  drive_file_row_id uuid not null references drive_files(id) on delete cascade,
  content_hash text not null,
  size_bytes bigint,
  video_id uuid references videos(id) on delete set null,
  status text not null default 'pending' check (status in ('pending','importing','imported','failed','superseded','blocked')),
  status_detail text,
  created_at timestamptz not null default now(),
  unique (drive_file_row_id, content_hash)
);

create table drive_uploads (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  mapping_id uuid not null references drive_mappings(id) on delete cascade,
  user_id uuid not null references users(id),
  filename text not null,
  mime text not null,
  size_bytes bigint not null,
  session_ciphertext text,                     -- resumable session URI, encrypted; never sent to the browser
  session_key_version int,
  bytes_confirmed bigint not null default 0,
  status text not null default 'created' check (status in ('created','uploading','complete','failed','cancelled')),
  error text,
  attempts int not null default 0,
  drive_file_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- standing authorizations, schedules
create table standing_authorizations (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  template_id uuid not null references launch_templates(id) on delete cascade,
  template_version int not null,
  max_daily_minor bigint not null,
  max_items_per_week int not null,
  currency text not null,
  expires_at timestamptz not null,
  created_by uuid not null references users(id),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table schedule_batches (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  template_id uuid not null references launch_templates(id),
  template_version int not null,
  status text not null default 'preparing' check (status in ('preparing','awaiting_approval','approved','scheduling','scheduled','partially_failed','cancelled','completed','failed')),
  source text not null check (source in ('dashboard','drive','mcp','agent')),
  requested_by text not null,
  request_text text,
  version int not null default 1,
  idempotency_key text not null unique,
  approval_note text,
  approved_by uuid references users(id),
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table schedule_items (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references schedule_batches(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  template_id uuid not null references launch_templates(id),
  video_id uuid not null references videos(id),
  variant_id uuid references variants(id),
  drive_file_version_id uuid references drive_file_versions(id),
  role text not null default 'challenger' check (role in ('control','challenger')),
  version int not null default 1,
  status text not null default 'draft' check (status in (
    'draft','awaiting_capacity','review_pending','queued','paused_draft_verified','meta_scheduled','eligible',
    'delivering','completed','missed','held','cancelled','failed','excluded')),
  status_reason text,
  slot_start timestamptz,
  slot_end timestamptz,
  timezone text not null,
  daily_budget_minor bigint not null,
  currency text not null,
  max_commitment_minor bigint not null,
  launch_id uuid references launches(id),
  proposal_id uuid references proposals(id),
  campaign_meta_id text,
  adset_meta_id text,
  ad_meta_id text,
  meta_review text,
  first_delivery_at timestamptz,
  delivery_evidence jsonb,
  insights_fetched_at timestamptz,
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on schedule_items (brand_id, slot_start);
create unique index schedule_items_batch_video on schedule_items (batch_id, video_id);

create table schedule_events (
  id bigserial primary key,
  item_id uuid not null references schedule_items(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  from_status text,
  to_status text not null,
  version int not null,
  reason text not null,
  evidence jsonb not null default '{}',
  actor text not null,
  created_at timestamptz not null default now()
);

-- reservations can be bounded in time so non-overlapping schedules do not block each other
alter table budget_reservations add column if not exists window_start timestamptz;
alter table budget_reservations add column if not exists window_end timestamptz;
alter table budget_reservations add column if not exists schedule_item_id uuid;
alter table budget_reservations add column if not exists schedule_version int;
create unique index if not exists budget_reservations_item_version on budget_reservations (schedule_item_id, schedule_version) where schedule_item_id is not null;

alter table proposals drop constraint if exists proposals_action_check;
alter table proposals add constraint proposals_action_check check (action in
  ('create_paused','activate','pause','resume','change_budget','launch_test','request_review','emergency_pause','schedule_delivery','cancel_schedule'));
alter table proposals add column if not exists schedule_item_id uuid;
alter table proposals add column if not exists schedule_version int;
alter table launches add column if not exists parent_campaign_meta_id text;
alter table launches add column if not exists schedule_item_id uuid;

-- ---------------------------------------------------------------- rules (AND/OR) with dry runs
create table rules (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  name text not null,
  version int not null default 1,
  enabled boolean not null default false,
  scope jsonb not null default '{}',           -- {ad_account_ids:[], level:'adset'}
  condition jsonb not null,                    -- {op:'and'|'or', items:[{metric, cmp, value, window_days}|group]}
  action jsonb not null,                       -- {type:'increase_budget'|'decrease_budget'|'pause'|'stop', pct?}
  priority int not null default 100,
  cooldown_hours int not null default 24,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table rule_evaluations (
  id bigserial primary key,
  rule_id uuid not null references rules(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  rule_version int not null,
  dry_run boolean not null,
  as_of date not null,
  object_meta_id text not null,
  matched boolean not null,
  applied boolean not null default false,
  skipped_reason text,
  old_value text,
  proposed_value text,
  proposal_id uuid references proposals(id) on delete set null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- research board, briefs, cost inputs
create table research_refs (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  url text not null,
  library_id text,
  advertiser text,
  seen_on date,
  tags text[] not null default '{}',
  hook_note text not null default '',
  offer_note text not null default '',
  observation text not null default '',
  experiment_id uuid references experiments(id) on delete set null,
  hypothesis text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table creative_briefs (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  agent_run_id uuid references agent_runs(id) on delete set null,
  source_video_id uuid references videos(id) on delete set null,
  control_variant_id uuid references variants(id) on delete set null,
  title text not null,
  opening_line text not null,
  variable_to_change text not null,
  body text not null,
  evidence jsonb not null default '[]',
  created_at timestamptz not null default now()
);

create table offer_costs (
  offer_id uuid primary key references offers(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  currency text not null,
  payment_fee_bp int,                          -- percentage fee in basis points
  payment_fee_fixed_minor bigint,
  variable_cost_minor bigint,                  -- per sale / enrollment
  margin_bp int,                               -- ecommerce gross margin, when known
  updated_by uuid references users(id),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- MCP connector (OAuth 2.1 + PKCE)
create table mcp_clients (
  client_id text primary key,
  client_name text not null,
  redirect_uris text[] not null,
  created_at timestamptz not null default now()
);

create table mcp_auth_codes (
  code_hash text primary key,
  client_id text not null references mcp_clients(client_id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete cascade,
  brand_ids uuid[] not null,
  scopes text[] not null,
  code_challenge text not null,
  redirect_uri text not null,
  resource text,
  expires_at timestamptz not null,
  used_at timestamptz
);

create table mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  access_hash text not null unique,
  refresh_hash text unique,
  client_id text not null references mcp_clients(client_id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete cascade,
  brand_ids uuid[] not null,
  scopes text[] not null,
  expires_at timestamptz not null,
  refresh_expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- simulation (demo only)
create table sim_clock (
  id int primary key default 1 check (id = 1),
  offset_ms bigint not null default 0
);
create table demo_drive_state (
  file_id text primary key,
  parent_id text,
  drive_id text,
  name text not null,
  mime_type text not null,
  storage_key text,
  size_bytes bigint,
  md5 text,
  owner_email text not null,
  trashed boolean not null default false,
  visible_to text[] not null default '{}',     -- identities that can see the file
  is_folder boolean not null default false,
  updated_at timestamptz not null default now()
);
create table demo_drive_changes (
  seq bigserial primary key,
  file_id text not null,
  removed boolean not null default false,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- brand isolation for the new tables
do $$
declare t record;
begin
  for t in
    select c.table_name from information_schema.columns c
    join information_schema.tables tb on tb.table_name = c.table_name and tb.table_schema = c.table_schema
    where c.table_schema = 'public' and c.column_name = 'brand_id' and tb.table_type = 'BASE TABLE'
      and c.table_name in ('agent_limits','agent_runs','agent_events','agent_handoffs','launch_templates','drive_mappings','drive_files',
        'drive_file_versions','drive_uploads','standing_authorizations','schedule_batches','schedule_items','schedule_events',
        'rules','rule_evaluations','research_refs','creative_briefs','offer_costs')
  loop
    execute format('alter table %I enable row level security', t.table_name);
    execute format('alter table %I force row level security', t.table_name);
    execute format($p$create policy brand_isolation on %I using (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      ) with check (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      )$p$, t.table_name);
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on all tables in schema public to mab_app';
    execute 'grant usage, select on all sequences in schema public to mab_app';
    execute 'revoke update, delete on audit_log from mab_app';
  end if;
end $$;
