-- Organic inventory (brief step 7, decision 4): a brand's published Page posts and Instagram media, read only.
-- Additive and safe to run again. Installing this reads nothing from Meta and grants nothing.

-- One row per Page or Instagram account the brand reads. Access, numbers access and completeness are states of their
-- own: missing permission, revoked or unlinked access and a partial read are never shown as an empty library.
-- `cursor` and `checkpoint` let a backfill resume where it stopped; `retry_count` and `next_retry_at` hold the retry state.
create table if not exists organic_sources (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  platform text not null check (platform in ('facebook', 'instagram')),
  owner_meta_id text not null,
  -- the Page whose token reads the source; null for an Instagram account no Page is linked to (access 'not_linked')
  page_meta_id text,
  connection_id uuid references meta_connections(id) on delete set null,
  -- 'unavailable': Meta no longer returns the Page or account; 'refused': Meta refused the read on policy grounds
  access text not null default 'ok' check (access in ('ok', 'missing_permission', 'revoked', 'not_linked', 'unavailable', 'refused')),
  missing_permission text,
  numbers_access text not null default 'unknown' check (numbers_access in ('unknown', 'ok', 'missing_permission')),
  numbers_missing_permission text,
  completeness text not null default 'never' check (completeness in ('never', 'partial', 'complete')),
  cursor text,
  checkpoint jsonb not null default '{}',
  last_attempt_at timestamptz,
  -- the end of the last successful pass of either kind, and of each kind: a COMPLETE pass reads every page and sweeps
  -- deletions (at most weekly); an INCREMENTAL pass reads the newest pages back to 90 days and never sweeps
  last_success_at timestamptz,
  last_complete_at timestamptz,
  last_incremental_at timestamptz,
  last_error text,
  retry_count int not null default 0,
  next_retry_at timestamptz,
  unique (brand_id, platform, owner_meta_id)
);

-- One row per story: platform, owner and Meta's immutable source id. Two stories that show the same media are two
-- rows (they share a fingerprint, never a row). Captions and links are untrusted text, stored as data.
-- A Facebook post points at the story's library row; an Instagram media has none.
create table if not exists organic_posts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  source_row_id uuid not null references organic_sources(id) on delete cascade,
  platform text not null check (platform in ('facebook', 'instagram')),
  owner_meta_id text not null,
  source_id text not null,
  format text not null check (format in ('image', 'video', 'carousel', 'other')),
  product_type text,
  caption text,
  permalink text,
  thumbnail_url text,
  media_ref text,
  children jsonb not null default '[]',
  published_at timestamptz,
  source_updated_at timestamptz,
  is_published boolean,
  cta_type text,
  cta_link text,
  eligible boolean,
  ineligible_reason text,
  fingerprint text not null,
  asset_id uuid references library_assets(id) on delete set null,
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null,
  deleted_at timestamptz,
  unique (brand_id, platform, owner_meta_id, source_id)
);
create index if not exists organic_posts_source_seen on organic_posts (source_row_id, last_seen_at);
create index if not exists organic_posts_brand_published on organic_posts (brand_id, published_at desc);
create index if not exists organic_posts_fingerprint on organic_posts (brand_id, fingerprint);

-- A post's latest organic numbers as Meta returned them. Counts are integers; null means Meta gave none (never 0) and
-- its name is in `unavailable`. `reach` is the denominator.
create table if not exists organic_numbers (
  post_id uuid primary key references organic_posts(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  reach bigint,
  views bigint,
  engagements bigint,
  saves bigint,
  shares bigint,
  clicks bigint,
  unavailable text[] not null default '{}',
  fetched_at timestamptz not null
);

do $$
declare t text;
begin
  foreach t in array array['organic_sources', 'organic_posts', 'organic_numbers']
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

-- A launch candidate's organic standing (task J1): its own numbers and where it stands among comparable posts, or why it
-- goes to the exploration route. Null for Drive creatives and for rows stored before it. Organic signal earns a test,
-- never a budget.
alter table discovery_candidates add column if not exists organic jsonb;

-- Instagram reuse (task J2): an Instagram post can be tested as an ad from its own media id. A new creative source that
-- starts switched off: the default stays {drive,posts}, and only the owner adds 'instagram' in Setup.
alter table autopilot_settings drop constraint if exists autopilot_settings_creative_sources_check;
alter table autopilot_settings add constraint autopilot_settings_creative_sources_check check (creative_sources <@ array['drive', 'posts', 'instagram']::text[]);
alter table discovery_candidates drop constraint if exists discovery_candidates_source_check;
alter table discovery_candidates add constraint discovery_candidates_source_check check (source in ('drive', 'post', 'instagram'));
alter table discovery_tests drop constraint if exists discovery_tests_source_check;
alter table discovery_tests add constraint discovery_tests_source_check check (source in ('drive', 'post', 'instagram'));
-- a launch row that reuses an Instagram media: the media id itself (never a Facebook id derived from it)
alter table schedule_items add column if not exists source_ig_media_id text;
alter table schedule_items drop constraint if exists schedule_items_media_source;
alter table schedule_items add constraint schedule_items_media_source check (video_id is not null or source_post_id is not null or source_creative_id is not null or source_ig_media_id is not null);
