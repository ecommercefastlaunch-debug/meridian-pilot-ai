-- Existing-post reuse and audience tests, on the same batch / item / proposal / launch tables as
-- Launch from folder. A 'reuse' batch runs an existing Page post (or creative) as new ads; its
-- audiences (one ad set each) are proposed, reviewed and approved together with the rest.

alter table schedule_batches drop constraint if exists schedule_batches_kind_check;
alter table schedule_batches add constraint schedule_batches_kind_check check (kind in ('slots', 'folder', 'reuse'));
alter table schedule_batches drop constraint if exists schedule_batches_folder_template;
alter table schedule_batches add constraint schedule_batches_folder_template check (kind in ('folder', 'reuse') or template_id is not null);
alter table schedule_batches add column if not exists source_asset_id uuid references library_assets(id) on delete set null;
alter table schedule_batches add column if not exists purpose text check (purpose is null or purpose in ('reuse_post', 'audience_test'));
alter table schedule_batches add column if not exists plan_id uuid;

-- an item may point at an existing post or creative instead of a new file
alter table schedule_items alter column video_id drop not null;
alter table schedule_items add column if not exists source_post_id text;
alter table schedule_items add column if not exists source_creative_id text;
alter table schedule_items add column if not exists eligibility jsonb;
alter table schedule_items drop constraint if exists schedule_items_media_source;
alter table schedule_items add constraint schedule_items_media_source check (video_id is not null or source_post_id is not null or source_creative_id is not null);

-- one row per proposed ad set in a batch
create table if not exists launch_audiences (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  batch_id uuid not null references schedule_batches(id) on delete cascade,
  key text not null,
  strategy text not null check (strategy in ('broad', 'interest', 'lookalike', 'retargeting')),
  funnel text not null default 'prospecting' check (funnel in ('prospecting', 'retargeting')),
  included boolean not null default true,
  name text not null,
  -- targeting the ad set will get; targeting_before is the batch's base targeting it changes
  targeting jsonb not null,
  targeting_before jsonb not null default '{}',
  -- what each id is and where it was verified (Targeting Search result, audience read from the account)
  resolved jsonb not null default '[]',
  unresolved jsonb not null default '[]',
  -- audiences that must exist first (lookalike or website audience to create); created only after approval
  requires jsonb not null default '[]',
  estimate jsonb,
  reasoning text not null,
  expansion text not null default 'none' check (expansion in ('none', 'advantage_audience', 'advantage_detailed_targeting', 'advantage_lookalike')),
  budget_minor bigint,
  status text not null default 'proposed' check (status in ('proposed', 'creating_audiences', 'waiting_audience', 'ready', 'created', 'failed', 'removed')),
  status_reason text,
  adset_meta_id text,
  effective_targeting jsonb,
  readback jsonb,
  created_by text not null,
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (batch_id, key)
);
create index if not exists launch_audiences_brand on launch_audiences (brand_id, created_at desc);
do $$
begin
  execute 'alter table launch_audiences enable row level security';
  execute 'alter table launch_audiences force row level security';
  execute 'drop policy if exists brand_isolation on launch_audiences';
  execute $p$create policy brand_isolation on launch_audiences using (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    ) with check (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    )$p$;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on launch_audiences to mab_app';
  end if;
end $$;

-- audiences Ads Pilot created on Meta (after approval), so a retry never creates a second one
create table if not exists created_audiences (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  client_ref text not null unique,
  kind text not null check (kind in ('lookalike', 'website', 'engagement')),
  spec jsonb not null,
  meta_id text,
  status text not null default 'creating' check (status in ('creating', 'populating', 'ready', 'too_small', 'failed')),
  status_detail text,
  proposal_id uuid references proposals(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
do $$
begin
  execute 'alter table created_audiences enable row level security';
  execute 'alter table created_audiences force row level security';
  execute 'drop policy if exists brand_isolation on created_audiences';
  execute $p$create policy brand_isolation on created_audiences using (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    ) with check (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    )$p$;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on created_audiences to mab_app';
  end if;
end $$;

-- media buyer plans: the validated output of the media-buyer skill, versioned, with its evidence
create table if not exists media_plans (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  batch_id uuid references schedule_batches(id) on delete set null,
  skill_version text not null,
  skill_sha256 text not null,
  source text not null check (source in ('model', 'rules')),
  plan jsonb not null,
  validation jsonb not null default '[]',
  approval_state text not null default 'draft' check (approval_state in ('draft', 'awaiting_approval', 'approved', 'superseded', 'rejected')),
  created_at timestamptz not null default now()
);
create index if not exists media_plans_brand on media_plans (brand_id, created_at desc);
do $$
begin
  execute 'alter table media_plans enable row level security';
  execute 'alter table media_plans force row level security';
  execute 'drop policy if exists brand_isolation on media_plans';
  execute $p$create policy brand_isolation on media_plans using (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    ) with check (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    )$p$;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on media_plans to mab_app';
  end if;
end $$;

-- what a brand has learned from finished tests, versioned (aggregates only, never customer data)
create table if not exists media_learnings (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  version int not null,
  batch_id uuid references schedule_batches(id) on delete set null,
  finding text not null,
  evidence jsonb not null,
  skill_version text not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  unique (brand_id, version)
);
do $$
begin
  execute 'alter table media_learnings enable row level security';
  execute 'alter table media_learnings force row level security';
  execute 'drop policy if exists brand_isolation on media_learnings';
  execute $p$create policy brand_isolation on media_learnings using (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    ) with check (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    )$p$;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on media_learnings to mab_app';
  end if;
end $$;

-- an audience test row is one ad (the post) in that audience's own ad set
alter table schedule_items add column if not exists audience_row_id uuid references launch_audiences(id) on delete set null;

-- which settings Meta treats as strict controls and which as suggestions it may go beyond
alter table launch_audiences add column if not exists controls jsonb not null default '{}';
-- the test's goal, from the review panel (optional); used to size the test, never to raise spend
alter table schedule_batches add column if not exists target_cpa_minor bigint check (target_cpa_minor is null or target_cpa_minor > 0);
alter table schedule_batches add column if not exists target_roas numeric(8,2) check (target_roas is null or target_roas > 0);
