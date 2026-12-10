-- Meta Ads Autopilot: initial schema.
-- Conventions
--   * Money is stored as integer minor units (bigint) next to an ISO-4217 currency code.
--   * Dates that drive pacing are account-local dates (date), never UTC days.
--   * Every brand-scoped table carries brand_id and is protected by row-level security (see bottom).
--   * audit_log is append-only (trigger rejects UPDATE/DELETE).

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- tenancy & auth
create table tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  email text not null unique,
  name text not null,
  password_hash text not null,
  is_tenant_admin boolean not null default false,
  created_at timestamptz not null default now(),
  disabled_at timestamptz
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create table brands (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  slug text not null,
  is_demo boolean not null default false,
  status text not null default 'draft' check (status in ('draft','active','archived')),
  language text not null default 'en' check (language in ('en','taglish')),
  outcome_preset text check (outcome_preset in ('ecommerce','leadgen','paid_training')),
  primary_event text,            -- e.g. 'purchase', 'lead', 'paid_enrollment'
  secondary_events text[] not null default '{}', -- e.g. '{registration}'
  insights_retention_days int not null default 760,
  video_retention_days int not null default 365,
  crm_retention_days int not null default 400,
  comment_access_enabled boolean not null default false,
  organic_posting_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  unique (tenant_id, slug)
);

create table brand_memberships (
  brand_id uuid not null references brands(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('owner','operator','approver','viewer')),
  created_at timestamptz not null default now(),
  primary key (brand_id, user_id)
);

-- ---------------------------------------------------------------- Meta connections & assets
create table meta_connections (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  environment text not null check (environment in ('demo','preview','production')),
  adapter text not null check (adapter in ('demo','graph')),
  meta_user_id text,
  meta_user_name text,
  token_ciphertext text,           -- AES-256-GCM, never logged
  token_key_version int,
  token_type text check (token_type in ('user','system_user')),
  scopes text[] not null default '{}',
  declined_scopes text[] not null default '{}',
  access_tier text,                -- from X-Ad-Account-Usage ads_api_access_tier when seen
  expires_at timestamptz,
  data_access_expires_at timestamptz,
  status text not null default 'active' check (status in ('active','expired','revoked','disconnected','error')),
  status_detail text,
  last_checked_at timestamptz,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  disconnected_at timestamptz
);

create table oauth_states (
  state_hash text primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  environment text not null,
  requested_scopes text[] not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz
);

create table meta_assets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  connection_id uuid not null references meta_connections(id) on delete cascade,
  kind text not null check (kind in ('business','ad_account','page','ig_account','dataset','lead_form')),
  meta_id text not null,
  name text not null,
  business_meta_id text,
  parent_meta_id text,
  relationship text check (relationship in ('owned','client','shared','personal')),
  currency text,
  timezone_name text,
  account_status int,
  disable_reason int,
  tasks text[] not null default '{}',
  can_advertise boolean,
  details jsonb not null default '{}',
  discovered_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (connection_id, kind, meta_id)
);
create index on meta_assets (tenant_id, kind);

-- explicit brand mapping of discovered assets
create table asset_grants (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  asset_id uuid not null references meta_assets(id) on delete cascade,
  kind text not null,
  meta_id text not null,
  is_default boolean not null default false,
  verification_status text not null default 'unverified' check (verification_status in ('unverified','verified','failed')),
  verification_detail text,
  verified_at timestamptz,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (brand_id, asset_id)
);
-- an ad account may be mapped to exactly one brand
create unique index asset_grants_one_brand_per_ad_account on asset_grants (meta_id) where kind = 'ad_account';

-- ---------------------------------------------------------------- offers & claims
create table offers (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  name text not null,
  description text not null default '',
  offer_type text not null check (offer_type in ('product','lead_magnet','course','service','event')),
  markets text[] not null default '{}',               -- ISO country codes
  approved_urls text[] not null default '{}',
  language text not null default 'en' check (language in ('en','taglish')),
  price_minor bigint,
  currency text,
  approved_claims jsonb not null default '[]',        -- [{id, text, evidence_ids:[...]}]
  forbidden_phrases text[] not null default '{}',
  special_ad_category text not null default 'NONE' check (special_ad_category in ('NONE','HOUSING','EMPLOYMENT','FINANCIAL_PRODUCTS_SERVICES','ISSUES_ELECTIONS_POLITICS','REVIEW_REQUIRED')),
  category_rationale text not null default '',
  default_page_meta_id text,
  default_ig_meta_id text,
  conversion_event text,
  dataset_meta_id text,
  lead_form_meta_id text,
  folder_slug text,                                    -- "drop videos into an offer folder"
  created_at timestamptz not null default now(),
  archived_at timestamptz
);

create table evidence (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  offer_id uuid references offers(id) on delete cascade,
  kind text not null check (kind in ('testimonial','result','discount','deadline','certification','document','other')),
  title text not null,
  body text not null default '',
  storage_key text,
  valid_until timestamptz,
  approved_by uuid references users(id),
  approved_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- policies (versioned, immutable versions)
create table portfolio_limits (
  tenant_id uuid not null references tenants(id) on delete cascade,
  currency text not null,
  daily_limit_minor bigint not null check (daily_limit_minor >= 0),
  updated_by uuid references users(id),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, currency)
);

create table policies (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  scope text not null check (scope in ('brand','account','campaign')),
  ad_account_meta_id text,
  campaign_meta_id text,
  current_version_id uuid,
  created_at timestamptz not null default now()
);
create unique index policies_scope_unique on policies (brand_id, scope, coalesce(ad_account_meta_id,''), coalesce(campaign_meta_id,''));

create table policy_versions (
  id uuid primary key default gen_random_uuid(),
  policy_id uuid not null references policies(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  version int not null,
  mode text not null default 'observe' check (mode in ('observe','approval','autopilot')),
  autopilot_actions text[] not null default '{}',     -- subset of action kinds allowed unattended
  outcome_metric text,                                 -- e.g. 'cost_per_paid_enrollment'
  target_cost_minor bigint,
  target_roas_bp int,                                  -- ROAS in basis points (25000 = 2.5x)
  currency text,
  daily_envelope_minor bigint,                         -- null => no spend authority
  lifetime_envelope_minor bigint,
  max_increase_minor bigint,                           -- absolute per-change cap
  max_increase_pct_bp int,                             -- percentage per-change cap in basis points
  experiment_allocation_minor bigint,
  reserve_minor bigint not null default 0,
  cooldown_hours int not null default 24,
  min_spend_minor bigint,
  min_conversions int,
  attribution_maturity_hours int not null default 72,
  max_data_age_minutes int not null default 180,
  allowed_offer_ids uuid[] not null default '{}',
  allowed_page_ids text[] not null default '{}',
  allowed_ig_ids text[] not null default '{}',
  allowed_destinations text[] not null default '{}',
  expires_at timestamptz,
  notes text not null default '',
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (policy_id, version)
);
alter table policies add constraint policies_current_version_fk foreign key (current_version_id) references policy_versions(id);

-- ---------------------------------------------------------------- Meta objects mirror
create table meta_objects (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  level text not null check (level in ('campaign','adset','ad','creative')),
  meta_id text not null,
  parent_meta_id text,
  campaign_meta_id text,
  name text not null,
  objective text,
  status text,                     -- configured status: ACTIVE / PAUSED / ARCHIVED / DELETED
  effective_status text,
  daily_budget_minor bigint,
  lifetime_budget_minor bigint,
  budget_remaining_minor bigint,
  spend_cap_minor bigint,
  is_budget_owner boolean not null default false,  -- CBO campaign or ABO ad set
  bid_strategy text,
  optimization_goal text,
  conversion_event text,
  special_ad_categories text[] not null default '{}',
  placements jsonb not null default '{}',
  start_time timestamptz,
  end_time timestamptz,
  review_feedback jsonb,
  issues_info jsonb,
  page_meta_id text,
  link_url text,
  management text not null default 'monitor_only' check (management in ('monitor_only','managed')),
  managed_by_policy_id uuid references policies(id),
  pause_reason text check (pause_reason in ('human','rejected','restricted','emergency','agent','policy')),
  manual_override_until timestamptz,
  manual_override_note text,
  local_version int not null default 1,        -- bumps whenever the observed or written state changes
  state_hash text,                             -- hash of the fields we compare to detect edits
  meta_updated_time timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (ad_account_meta_id, level, meta_id)
);
create index on meta_objects (brand_id, level);
create index on meta_objects (campaign_meta_id);

-- a single brand policy may own a budget-carrying object
create table budget_owners (
  meta_object_id uuid primary key references meta_objects(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  policy_id uuid not null references policies(id) on delete cascade,
  claimed_by uuid references users(id),
  claimed_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- creative pipeline
create table videos (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  offer_id uuid references offers(id) on delete set null,
  storage_key text not null,
  original_filename text not null,
  content_hash text,                -- sha256 of bytes, filled by worker
  declared_size_bytes bigint not null,
  size_bytes bigint,
  mime text not null,
  duration_ms int,
  width int,
  height int,
  status text not null default 'awaiting_upload' check (status in ('awaiting_upload','uploaded','processing','ready','failed','duplicate')),
  failure_reason text,
  duplicate_of uuid references videos(id),
  thumbnail_key text,
  transcript jsonb,                 -- {segments:[{start_ms,end_ms,text}], language}
  opening_line text,
  on_screen_text text,
  first3s_description text,
  tags jsonb not null default '{}', -- {audience_hypothesis, angle, proof, objection, offer, cta}
  angle text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create unique index videos_brand_hash on videos (brand_id, content_hash) where content_hash is not null and status <> 'duplicate';

create table meta_video_uploads (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  video_id uuid not null references videos(id) on delete cascade,
  ad_account_meta_id text not null,
  meta_video_id text,
  status text not null default 'pending' check (status in ('pending','uploading','processing','ready','error')),
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (video_id, ad_account_meta_id)
);

create table variants (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  video_id uuid not null references videos(id) on delete cascade,
  offer_id uuid not null references offers(id) on delete cascade,
  label text not null,
  primary_text text not null,
  headline text not null,
  description text not null default '',
  cta_type text not null,
  language text not null,
  claim_ids text[] not null default '{}',
  internal_screening text not null default 'pending' check (internal_screening in ('pending','passed','needs_review','failed')),
  screening jsonb not null default '{}',
  meta_review text not null default 'not_submitted' check (meta_review in ('not_submitted','pending','approved','rejected','with_issues')),
  meta_review_detail jsonb,
  created_by text not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- experiments & learning
create table experiments (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  offer_id uuid references offers(id),
  name text not null,
  hypothesis text not null,
  primary_variable text not null,
  success_metric text not null,
  control_variant_id uuid references variants(id),
  variant_ids uuid[] not null default '{}',
  budget_minor bigint not null,
  currency text not null,
  duration_days int not null,
  min_spend_minor bigint not null,
  min_conversions int not null,
  stop_rule text not null,
  method text not null check (method in ('native_split','directional')),
  allocation_bias_note text not null default '',
  status text not null default 'draft' check (status in ('draft','launching','running','evaluating','completed','stopped')),
  outcome text check (outcome in ('winner','inconclusive','no_difference','evidence_incomplete')),
  winner_variant_id uuid references variants(id),
  winner_selected_at timestamptz,
  analysis jsonb,
  started_at timestamptz,
  ends_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now()
);

create table findings (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  experiment_id uuid references experiments(id) on delete set null,
  statement text not null,
  kind text not null check (kind in ('evidence','hypothesis')),
  supporting_ad_ids text[] not null default '{}',
  sample_sizes jsonb not null default '{}',
  uncertainty text not null,
  counterexamples jsonb not null default '[]',
  comparable_context jsonb not null default '{}',
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table creative_feedback (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  video_id uuid references videos(id) on delete cascade,
  ad_meta_id text,
  source text not null check (source in ('team','comments_aggregate')),
  tags text[] not null default '{}',
  note text not null,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- launches (saga with persisted steps)
create table launches (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  experiment_id uuid references experiments(id),
  offer_id uuid not null references offers(id),
  ad_account_meta_id text,
  page_meta_id text,
  ig_meta_id text,
  dataset_meta_id text,
  conversion_event text,
  destination_url text,
  daily_budget_minor bigint,
  currency text,
  plan jsonb not null default '{}',
  variant_ids uuid[] not null default '{}',
  status text not null default 'draft' check (status in ('draft','needs_input','checking','ready','creating','created_paused','activating','active','failed','blocked')),
  missing_input text,
  check_results jsonb not null default '[]',
  idempotency_key text not null unique,
  proposal_id uuid,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table launch_steps (
  id uuid primary key default gen_random_uuid(),
  launch_id uuid not null references launches(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  step_key text not null,          -- e.g. 'campaign', 'adset', 'video:<variant>', 'creative:<variant>', 'ad:<variant>'
  status text not null default 'pending' check (status in ('pending','in_flight','done','failed','ambiguous')),
  meta_id text,
  client_ref text not null,        -- deterministic name tag used to reconcile after a timeout
  attempts int not null default 0,
  error text,
  updated_at timestamptz not null default now(),
  unique (launch_id, step_key)
);

-- ---------------------------------------------------------------- proposals, approvals, budget reservations
create table proposals (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  action text not null check (action in ('create_paused','activate','pause','resume','change_budget','launch_test','request_review','emergency_pause')),
  target_level text,
  target_meta_id text,
  launch_id uuid references launches(id),
  params jsonb not null default '{}',
  rationale text not null,
  evidence jsonb not null default '{}',
  data_window jsonb not null default '{}',
  spend_at_risk_minor bigint not null default 0,
  currency text,
  rule_ref text not null,
  next_review_at timestamptz,
  proposed_by text not null,
  version int not null default 1,
  input_hash text not null,
  policy_version_id uuid references policy_versions(id),
  object_version int,
  status text not null default 'pending' check (status in ('pending','approved','rejected','expired','executing','executed','blocked','failed','ambiguous','superseded','cancelled')),
  status_reason text,
  idempotency_key text not null unique,
  result jsonb,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  executed_at timestamptz
);
create index on proposals (brand_id, status, created_at desc);

create table approvals (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  proposal_id uuid not null references proposals(id) on delete cascade,
  proposal_version int not null,
  input_hash text not null,
  decision text not null check (decision in ('approve','reject')),
  decided_by uuid not null references users(id),
  note text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table budget_reservations (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete cascade,
  proposal_id uuid not null unique references proposals(id) on delete cascade,
  ad_account_meta_id text not null,
  budget_owner_meta_id text,
  currency text not null,
  daily_delta_minor bigint not null,
  account_date date not null,
  status text not null default 'held' check (status in ('held','committed','released')),
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
create index on budget_reservations (tenant_id, currency, status);

create table fx_rates (
  rate_date date not null,
  from_currency text not null,
  to_currency text not null,
  rate_micros bigint not null check (rate_micros > 0),
  source text not null,
  entered_by uuid references users(id),
  created_at timestamptz not null default now(),
  primary key (rate_date, from_currency, to_currency)
);

-- ---------------------------------------------------------------- reporting
create table insights_daily (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  level text not null check (level in ('account','campaign','adset','ad')),
  object_meta_id text not null,
  date date not null,               -- account-local date
  attribution_setting text not null default 'account_default',
  currency text not null,
  spend_minor bigint,
  impressions bigint,
  reach bigint,                     -- daily reach; never summed across days (see insights_window)
  outbound_clicks bigint,
  link_clicks bigint,
  landing_page_views bigint,
  video_3s_plays bigint,
  video_thruplays bigint,
  video_p25 bigint, video_p50 bigint, video_p75 bigint, video_p95 bigint, video_p100 bigint,
  actions jsonb not null default '{}',        -- action_type -> count
  action_values jsonb not null default '{}',  -- action_type -> value in minor units
  unavailable text[] not null default '{}',   -- metrics Meta did not return or suppressed
  fetched_at timestamptz not null default now(),
  primary key (ad_account_meta_id, level, object_meta_id, date, attribution_setting)
);
create index on insights_daily (brand_id, date);

-- deduplicated reach / frequency for an exact window and level, fetched from Meta (never derived by summing)
create table insights_window (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  level text not null,
  object_meta_id text not null,
  since date not null,
  until date not null,
  reach bigint,
  frequency_milli bigint,
  fetched_at timestamptz not null default now(),
  primary key (ad_account_meta_id, level, object_meta_id, since, until)
);

create table crm_events (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  source text not null,
  external_id text not null,
  event_type text not null check (event_type in ('registration','paid_enrollment','purchase','qualified_lead','refund')),
  occurred_at timestamptz not null,
  value_minor bigint,
  currency text,
  campaign_meta_id text,
  adset_meta_id text,
  ad_meta_id text,
  match_method text check (match_method in ('ad_id','utm','none')),
  customer_key_hash text,          -- salted hash only; no raw PII
  imported_at timestamptz not null default now(),
  unique (brand_id, source, external_id, event_type)
);

create table tracking_health (
  brand_id uuid not null references brands(id) on delete cascade,
  signal text not null,            -- 'pixel:purchase', 'crm:paid_enrollment', ...
  status text not null check (status in ('healthy','degraded','down','unknown')),
  detail text not null default '',
  last_event_at timestamptz,
  checked_at timestamptz not null default now(),
  primary key (brand_id, signal)
);

create table sync_state (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  kind text not null check (kind in ('structure','insights','insights_window','assets')),
  last_success_at timestamptz,
  last_attempt_at timestamptz,
  last_error text,
  cursor jsonb,
  primary key (brand_id, ad_account_meta_id, kind)
);

-- ---------------------------------------------------------------- jobs & API scheduling
create table jobs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references tenants(id) on delete cascade,
  brand_id uuid references brands(id) on delete cascade,
  kind text not null,
  lane text not null,                -- throttling domain, e.g. 'meta:act_123', 'media', 'agent'
  payload jsonb not null default '{}',
  idempotency_key text not null unique,
  status text not null default 'queued' check (status in ('queued','running','succeeded','failed','cancelled','blocked')),
  is_write boolean not null default false,
  priority int not null default 100,  -- lower runs first
  run_after timestamptz not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 5,
  locked_by text,
  locked_until timestamptz,
  last_error text,
  error_class text,
  result jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index jobs_due on jobs (status, run_after, priority) where status = 'queued';
create index on jobs (brand_id, status);

create table lane_state (
  lane text primary key,
  suspended_until timestamptz,
  suspend_reason text,
  last_usage jsonb,
  headroom_pct int,
  access_tier text,
  last_request_id text,
  last_error_code int,
  last_error_subcode int,
  updated_at timestamptz not null default now()
);

create table webhook_deliveries (
  delivery_key text primary key,
  received_at timestamptz not null default now(),
  object_type text,
  processed_at timestamptz
);

-- ---------------------------------------------------------------- control & observability
create table automation_controls (
  brand_id uuid primary key references brands(id) on delete cascade,
  automation_stopped boolean not null default false,
  stopped_by uuid references users(id),
  stopped_at timestamptz,
  reason text
);

create table emergency_runs (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  requested_by uuid not null references users(id),
  status text not null default 'running' check (status in ('running','confirmed','partial','failed')),
  results jsonb not null default '[]',   -- [{meta_id, level, requested, confirmed_status, error, ads_manager_url}]
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create table alerts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  severity text not null check (severity in ('critical','warning','info')),
  kind text not null,
  title text not null,
  body text not null,
  ad_account_meta_id text,
  target_meta_id text,
  link text,
  evidence jsonb not null default '{}',
  suggested_action text,
  dedupe_key text not null,
  status text not null default 'open' check (status in ('open','acknowledged','resolved')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index alerts_open_dedupe on alerts (brand_id, dedupe_key) where status <> 'resolved';

create table audit_log (
  id bigserial primary key,
  tenant_id uuid,
  brand_id uuid,
  actor text not null,              -- 'user:<id>', 'agent:<role>', 'system:<component>'
  action text not null,
  target text,
  proposal_id uuid,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index on audit_log (brand_id, created_at desc);

create or replace function audit_log_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'audit_log is append-only';
end $$;
create trigger audit_log_no_update before update or delete on audit_log
  for each row execute function audit_log_immutable();

-- deterministic simulator storage for the demo adapter (never used for live data)
create table demo_meta_state (
  account_meta_id text not null,
  kind text not null,
  meta_id text not null,
  data jsonb not null,
  primary key (account_meta_id, kind, meta_id)
);

-- ---------------------------------------------------------------- row-level security for brand isolation
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'mab_app') then
    create role mab_app nologin;
  end if;
exception when insufficient_privilege then
  raise notice 'could not create role mab_app; brand RLS will rely on the application scope only';
end $$;

do $$
declare t record;
begin
  for t in
    select c.table_name from information_schema.columns c
    join information_schema.tables tb on tb.table_name = c.table_name and tb.table_schema = c.table_schema
    where c.table_schema = 'public' and c.column_name = 'brand_id' and tb.table_type = 'BASE TABLE'
      and c.table_name not in ('audit_log','jobs')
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
  -- brands table itself is keyed by id
  alter table brands enable row level security;
  alter table brands force row level security;
  create policy brand_isolation on brands using (
    current_setting('app.system', true) = 'on'
    or id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
  ) with check (
    current_setting('app.system', true) = 'on'
    or id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
  );
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant usage on schema public to mab_app';
    execute 'grant select, insert, update, delete on all tables in schema public to mab_app';
    execute 'grant usage, select on all sequences in schema public to mab_app';
    execute 'revoke update, delete on audit_log from mab_app';
  end if;
end $$;
