-- Sales attribution (design docs/superpowers/specs/2026-12-14-sales-attribution-design.md, section 6): Pancake POS orders
-- followed until they are collected, canceled or returned, and matched to at most one Meta ad from evidence on the order.
-- Read-only towards Meta and the shop. Additive and safe to run again. Installing this reads nothing from anywhere and
-- switches nothing on: no row in attribution_settings means the feature is off for that brand.
-- 0018 is left to another branch (R6); the migrator applies files in name order and tolerates the gap.
-- Every table carries brand_id, row-level security forced and the brand_isolation policy (block at the end).
-- Money: bigint minor units with an ISO currency beside it. Ids from Pancake and Meta: text.
-- Never stored, in any table: a customer's name, phone, email, address, customer id, conversation id, staff names,
-- notes, item text, the landing URL, fbclid itself, or the raw payload.

-- The per-brand switch. No row: off.
create table if not exists attribution_settings (
  brand_id uuid primary key references brands(id) on delete cascade,
  enabled boolean not null default false,
  enabled_at timestamptz,
  enabled_by uuid references users(id) on delete set null,
  -- which source counts sales and profit (section 9); changed only by the owner's own control (R8)
  purchase_authority text not null default 'crm' check (purchase_authority in ('crm', 'pos')),
  -- the new-launch tag helper (section 8.5); no screen sets it in this build
  tag_helper boolean not null default false,
  -- null: derived (section 10.6)
  maturity_days int check (maturity_days is null or maturity_days > 0),
  updated_at timestamptz not null default now()
);

-- One shop connected to one brand. The API key lives only here, encrypted (encryptSecret); the webhook secret is stored
-- as its SHA-256, and encrypted in pending_secret_* only until an owner has seen it once.
create table if not exists pos_connections (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  provider text not null default 'pancake' check (provider in ('pancake')),
  adapter text not null check (adapter in ('pancake', 'sim')),
  environment text not null check (environment in ('demo', 'preview', 'production')),
  shop_external_id text not null check (length(shop_external_id) <= 64),
  shop_label text check (length(shop_label) <= 200),
  key_ciphertext text,
  key_version int,
  key_saved_at timestamptz,
  hook_id text not null unique,
  hook_secret_sha256 text,
  pending_secret_ciphertext text,
  pending_secret_key_version int,
  status text not null default 'pending' check (status in ('pending', 'checking', 'active', 'needs_attention', 'paused', 'disconnected')),
  -- our own short code, never the provider's text
  status_code text check (status_code in ('key_refused', 'ip_not_allowed', 'permission_missing', 'locked', 'ids_not_as_documented', 'contract_violation', 'unreachable')),
  shop_currency_raw text check (length(shop_currency_raw) <= 16),
  backfill_cutoff_at timestamptz,
  watermark_at timestamptz,
  last_hint_at timestamptz,
  last_reconciled_at timestamptz,
  last_applied_at timestamptz,
  -- claimed by a running reconcile, so two at once cannot run for one shop
  reconcile_started_at timestamptz,
  hints_without_id int not null default 0,
  hints_wrong_shop int not null default 0,
  money_confirmed_at timestamptz,
  money_confirmed_by uuid references users(id) on delete set null,
  -- what the diagnostic verified: which id is the key, time form, window unit, fields the list returns
  contract jsonb not null default '{}',
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);
-- a shop is connected once (any brand, any tenant); reconnecting reuses the row
create unique index if not exists pos_connections_shop on pos_connections (provider, environment, shop_external_id) where status <> 'disconnected';
create index if not exists pos_connections_brand on pos_connections (brand_id);

-- Which ad accounts may earn credit from this shop.
create table if not exists pos_shop_accounts (
  connection_id uuid not null references pos_connections(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  primary key (connection_id, ad_account_meta_id)
);

-- Only for a shop that sells for more than one brand.
create table if not exists pos_brand_rules (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  connection_id uuid not null references pos_connections(id) on delete cascade,
  match_field text not null check (match_field in ('page_id', 'tag')),
  match_value text not null check (length(match_value) <= 200),
  target_brand_id uuid not null references brands(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (connection_id, match_field, match_value)
);

-- One row per route per connection, versioned.
create table if not exists pos_routes (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  connection_id uuid not null references pos_connections(id) on delete cascade,
  route_key text not null check (route_key in ('form', 'chat', 'manual', 'marketplace', 'unknown')),
  state text not null check (state in ('disabled', 'provisional', 'verified')),
  ad_fields text[] not null default '{}',
  config_version int not null default 1,
  verified_by uuid references users(id) on delete set null,
  verified_at timestamptz,
  superseded_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists pos_routes_current on pos_routes (connection_id, route_key) where superseded_at is null;

-- One current row per order. The connection fixes tenant, brand, provider and shop: order 42 in two shops is two rows.
create table if not exists pos_orders (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  connection_id uuid not null references pos_connections(id) on delete cascade,
  order_external_id text not null check (length(order_external_id) <= 64),
  display_ref text check (length(display_ref) <= 64),
  system_ref text check (length(system_ref) <= 64),
  order_kind text not null default 'unknown' check (order_kind in ('sale', 'return', 'exchange', 'replacement', 'unknown')),
  status_code int,
  stage text not null default 'unknown' check (stage in ('placed', 'confirmed', 'shipped', 'delivered', 'collected', 'returning', 'partial_return', 'returned', 'canceled', 'removed', 'unknown')),
  brand_state text not null default 'ok' check (brand_state in ('ok', 'needs_brand')),
  removed boolean not null default false,
  placed_at timestamptz,
  source_updated_at timestamptz,
  time_state text not null default 'ok' check (time_state in ('ok', 'unparsed')),
  confirmed_at timestamptz,
  confirmed_at_basis text check (confirmed_at_basis in ('provider', 'observed')),
  shipped_at timestamptz,
  shipped_at_basis text check (shipped_at_basis in ('provider', 'observed')),
  delivered_at timestamptz,
  delivered_at_basis text check (delivered_at_basis in ('provider', 'observed')),
  collected_at timestamptz,
  collected_at_basis text check (collected_at_basis in ('provider', 'observed')),
  canceled_at timestamptz,
  canceled_at_basis text check (canceled_at_basis in ('provider', 'observed')),
  returned_at timestamptz,
  returned_at_basis text check (returned_at_basis in ('provider', 'observed')),
  currency text check (length(currency) <= 8),
  currency_raw text check (length(currency_raw) <= 16),
  money_state text not null default 'ok' check (money_state in ('ok', 'unknown_currency', 'bad_amount', 'unconfirmed')),
  merchandise_minor bigint,
  discount_minor bigint,
  shipping_charged_minor bigint,
  total_minor bigint,
  cod_due_minor bigint,
  prepaid_minor bigint,
  collected_minor bigint,
  refunded_minor bigint,
  courier_fee_minor bigint,
  retained_minor bigint,
  payment_kind text not null default 'unknown' check (payment_kind in ('cod', 'prepaid', 'mixed', 'unknown')),
  collection_basis text not null default 'none' check (collection_basis in ('status', 'remittance', 'none')),
  -- the provider's integers and its currency code, nothing else
  raw_amounts jsonb not null default '{}',
  normalizer_version int,
  -- evidence, as received (the first value; every value seen is in pos_order_evidence)
  route_key text not null default 'unknown' check (route_key in ('form', 'chat', 'manual', 'marketplace', 'unknown')),
  ev_ad_id text check (length(ev_ad_id) <= 200),
  ev_utm_source text check (length(ev_utm_source) <= 200),
  ev_utm_medium text check (length(ev_utm_medium) <= 200),
  ev_utm_campaign text check (length(ev_utm_campaign) <= 200),
  ev_utm_term text check (length(ev_utm_term) <= 200),
  ev_utm_content text check (length(ev_utm_content) <= 200),
  ev_post_id text check (length(ev_post_id) <= 200),
  ev_page_id text check (length(ev_page_id) <= 200),
  ev_has_conversation boolean not null default false,
  ev_has_fbclid boolean not null default false,
  ev_link_host text check (length(ev_link_host) <= 253),
  ev_source_label text check (length(ev_source_label) <= 200),
  ev_tags text[] check (cardinality(ev_tags) <= 50),
  payload_sha256 text,
  fields_seen text[],
  first_seen_at timestamptz not null default now(),
  applied_at timestamptz,
  applied_from text check (applied_from in ('list', 'detail')),
  unique (connection_id, order_external_id)
);
create index if not exists pos_orders_placed on pos_orders (brand_id, placed_at);
create index if not exists pos_orders_updated on pos_orders (connection_id, source_updated_at);
create index if not exists pos_orders_stage on pos_orders (brand_id, stage);
create index if not exists pos_orders_ad on pos_orders (ev_ad_id) where ev_ad_id is not null;

-- Status history. Key `st:<code>:<provider time>` from the order's history, else `obs:<code>:<source_updated_at>`.
create table if not exists pos_order_status_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references pos_orders(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  status_code int,
  stage text not null,
  occurred_at timestamptz,
  basis text not null check (basis in ('provider', 'observed')),
  event_key text not null,
  unique (order_id, event_key)
);

-- Signed money movements (a collection is positive, a refund negative). A refund never creates an order row.
create table if not exists pos_order_adjustments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references pos_orders(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  kind text not null check (kind in ('collection', 'refund', 'partial_refund', 'return_value', 'courier_fee', 'shipping_deduction', 'correction')),
  amount_minor bigint not null,
  currency text not null,
  occurred_at timestamptz,
  basis text not null check (basis in ('provider', 'observed')),
  event_key text not null,
  unique (order_id, event_key)
);

-- Return, exchange and replacement orders and the order they point to (related_order_id is null until that one is seen).
create table if not exists pos_order_links (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references pos_orders(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  related_order_id uuid references pos_orders(id) on delete cascade,
  related_external_id text not null check (length(related_external_id) <= 64),
  kind text not null check (kind in ('return_of', 'exchange_of', 'replacement_of')),
  unique (order_id, kind, related_external_id)
);
create index if not exists pos_order_links_related on pos_order_links (related_external_id);

-- Append-only evidence: never erased because a later, thinner payload omitted a field.
create table if not exists pos_order_evidence (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references pos_orders(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  field text not null check (length(field) <= 40),
  value text not null check (length(value) <= 200),
  source text not null check (source in ('list', 'detail')),
  seen_at timestamptz not null default now(),
  unique (order_id, field, value)
);

-- Append-only match attempts; one current row per order at most (one credit per order).
create table if not exists pos_order_matches (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references pos_orders(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  is_current boolean not null default true,
  level text not null check (level in ('ad', 'adset', 'campaign', 'post', 'non_meta', 'none')),
  state text not null check (state in ('matched', 'partial_level', 'post_only', 'non_meta', 'unattributed', 'unknown_ad', 'conflict', 'not_a_purchase', 'route_disabled', 'needs_brand')),
  reason text check (length(reason) <= 80),
  ad_account_meta_id text,
  campaign_meta_id text,
  adset_meta_id text,
  ad_meta_id text,
  post_id text,
  creative_meta_id text,
  asset_id uuid,
  audience_key text,
  resolved_basis text check (resolved_basis in ('history', 'unchanged_since', 'not_recorded')),
  method text check (method in ('native_ad_id', 'utm_content', 'both_agree', 'owner_correction')),
  rule_version int not null,
  route_config_version int,
  provisional boolean not null default false,
  decided_at timestamptz not null default now(),
  decided_by text not null default 'system'
);
create unique index if not exists pos_order_matches_current on pos_order_matches (order_id) where is_current;
create index if not exists pos_order_matches_ad on pos_order_matches (brand_id, ad_meta_id) where is_current;

-- The crosswalk: the same sale reported by another source.
create table if not exists pos_order_xref (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references pos_orders(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  source text not null check (source in ('crm', 'webcake', 'meta')),
  external_id text not null check (length(external_id) <= 200),
  unique (brand_id, source, external_id)
);

-- The interval ledger of what has been read.
create table if not exists pos_sync_intervals (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  connection_id uuid not null references pos_connections(id) on delete cascade,
  kind text not null check (kind in ('sample', 'backfill', 'incremental', 'count_check')),
  basis text not null check (basis in ('inserted_at', 'updated_at')),
  range_start timestamptz not null,
  range_end timestamptz not null,
  state text not null default 'pending' check (state in ('pending', 'running', 'done', 'failed', 'contract_violation')),
  next_page int not null default 1,
  total_pages int,
  total_entries int,
  orders_applied int not null default 0,
  attempts int not null default 0,
  error_code text check (length(error_code) <= 80),
  started_at timestamptz,
  finished_at timestamptz,
  unique (connection_id, kind, range_start, range_end)
);

-- The dirty set: a row is dirty while applied_seq < requested_seq.
create table if not exists pos_order_refresh (
  connection_id uuid not null references pos_connections(id) on delete cascade,
  order_external_id text not null check (length(order_external_id) <= 64),
  brand_id uuid not null references brands(id) on delete cascade,
  requested_seq bigint not null default 0,
  applied_seq bigint not null default 0,
  requested_at timestamptz not null default now(),
  reason text not null check (reason in ('hint', 'partial', 'ambiguous', 'unresolved', 'late_refund')),
  primary key (connection_id, order_external_id)
);

-- The 30-order report (counts, and per order only: display reference, route, stage, classes).
create table if not exists pos_diagnostic_runs (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references pos_connections(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  kind text not null check (kind in ('auto', 'manual', 'fixture')),
  state text not null default 'running' check (length(state) <= 40),
  sample_size int,
  report jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists pos_diagnostic_runs_connection on pos_diagnostic_runs (connection_id, created_at);

-- Versioned cost inputs per connection; contribution is shown only for dates with a verified row.
create table if not exists pos_cost_inputs (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  connection_id uuid not null references pos_connections(id) on delete cascade,
  effective_date date not null,
  currency text not null,
  cogs_basis text not null check (cogs_basis in ('per_order', 'percent')),
  cogs_value bigint not null,
  outbound_shipping_minor bigint,
  failed_delivery_minor bigint,
  return_cost_minor bigint,
  payment_fee_bp int,
  other_variable_minor bigint,
  verified_by uuid references users(id) on delete set null,
  verified_at timestamptz,
  superseded_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists pos_cost_inputs_connection on pos_cost_inputs (connection_id, effective_date);

-- Which creative an ad showed, and when. One open row per ad.
create table if not exists attr_ad_creative_history (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  ad_meta_id text not null,
  creative_meta_id text,
  asset_id uuid,
  object_story_id text,
  valid_from timestamptz not null,
  valid_from_basis text not null check (valid_from_basis in ('unchanged_since', 'first_seen')),
  valid_to timestamptz,
  recorded_at timestamptz not null default now()
);
create index if not exists attr_ad_creative_history_lookup on attr_ad_creative_history (ad_account_meta_id, ad_meta_id, valid_from);
create unique index if not exists attr_ad_creative_history_open on attr_ad_creative_history (ad_account_meta_id, ad_meta_id) where valid_to is null;

-- Which audience an ad set targeted, and when. One open row per ad set. No audience or interest names.
create table if not exists attr_adset_audience_history (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  adset_meta_id text not null,
  audience_key text not null,
  audience_kind text not null check (audience_kind in ('broad', 'interest', 'lookalike', 'custom', 'retargeting', 'mixed', 'unknown')),
  summary jsonb not null default '{}',
  valid_from timestamptz not null,
  valid_from_basis text not null check (valid_from_basis in ('unchanged_since', 'first_seen')),
  valid_to timestamptz,
  recorded_at timestamptz not null default now()
);
create index if not exists attr_adset_audience_history_lookup on attr_adset_audience_history (ad_account_meta_id, adset_meta_id, valid_from);
create unique index if not exists attr_adset_audience_history_open on attr_adset_audience_history (ad_account_meta_id, adset_meta_id) where valid_to is null;

-- How each ad's link is tagged (read only; Ads Pilot never fixes these).
create table if not exists attr_tag_audit (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  ad_meta_id text not null,
  creative_meta_id text,
  uses_existing_post boolean not null default false,
  tag_state text not null check (tag_state in ('ok', 'partial', 'hardcoded', 'stale', 'collision', 'missing', 'unverifiable')),
  has_ad_macro boolean not null default false,
  has_adset_macro boolean not null default false,
  has_campaign_macro boolean not null default false,
  checked_at timestamptz not null,
  unique (brand_id, ad_account_meta_id, ad_meta_id)
);

-- The simulated shop's storage (demo and tests only; never live data).
create table if not exists pos_sim_state (
  brand_id uuid not null references brands(id) on delete cascade,
  connection_id uuid not null references pos_connections(id) on delete cascade,
  kind text not null,
  key text not null,
  data jsonb not null,
  primary key (connection_id, kind, key)
);

-- One row per provider read: the endpoint template and the status only (never a query string, so never a key).
create table if not exists pos_calls (
  id bigserial primary key,
  brand_id uuid not null references brands(id) on delete cascade,
  connection_id uuid references pos_connections(id) on delete cascade,
  at timestamptz not null default now(),
  endpoint text not null check (position('?' in endpoint) = 0),
  http_status int
);
create index if not exists pos_calls_connection on pos_calls (connection_id, at);

-- The tags Meta returns on a creative (read by the tag audit; written by the library sync).
alter table library_creatives add column if not exists url_tags text;

do $$
declare t text;
begin
  foreach t in array array['attribution_settings', 'pos_connections', 'pos_shop_accounts', 'pos_brand_rules', 'pos_routes', 'pos_orders',
    'pos_order_status_events', 'pos_order_adjustments', 'pos_order_links', 'pos_order_evidence', 'pos_order_matches', 'pos_order_xref',
    'pos_sync_intervals', 'pos_order_refresh', 'pos_diagnostic_runs', 'pos_cost_inputs', 'attr_ad_creative_history',
    'attr_adset_audience_history', 'attr_tag_audit', 'pos_sim_state', 'pos_calls']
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
    execute 'grant usage, select on sequence pos_calls_id_seq to mab_app';
  end if;
end $$;
