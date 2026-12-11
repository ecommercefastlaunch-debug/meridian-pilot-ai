-- Unified Creatives library: every unique media asset across Meta history and new Drive creatives,
-- with the Meta creatives and ads that use it. Metrics come from insights_daily through library_ads,
-- which maps each ad to exactly one library row, so no ad is ever counted twice.

-- ads keep their creative and when they were made
alter table meta_objects add column if not exists creative_meta_id text;
alter table meta_objects add column if not exists meta_created_time timestamptz;
create index if not exists meta_objects_creative on meta_objects (ad_account_meta_id, creative_meta_id) where creative_meta_id is not null;

-- all-click count (link clicks are already stored), for the optional all-click CTR and CPC
alter table insights_daily add column if not exists clicks bigint;

create table library_assets (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  kind text not null check (kind in ('video','image','post','group','unknown')),  -- unknown: Meta no longer says what the ad showed
  source text not null check (source in ('meta','page_post','drive','upload')),
  name text not null,
  ad_account_meta_id text,                    -- where the Meta media lives; null for a local-only asset
  page_meta_id text,                          -- for Page posts
  video_id uuid references videos(id) on delete set null,   -- our own copy of the original, when we have one
  content_sha256 text,                        -- verified bytes (local original or downloaded copy)
  thumbnail_url text,                         -- Meta's URL; it expires, so a cached copy is kept
  thumbnail_key text,                         -- cached or generated thumbnail in storage
  thumbnail_kind text not null default 'none' check (thumbnail_kind in ('meta','cached','generated','local','none')),
  thumbnail_fetched_at timestamptz,
  width int,
  height int,
  duration_ms int,
  meta_created_at timestamptz,
  availability text not null default 'available' check (availability in ('available','thumbnail_only','unavailable')),
  availability_detail text,
  listed_at timestamptz,                      -- last time Meta's media library (or the local store) listed the file
  merged_into uuid references library_assets(id) on delete set null,
  details jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index library_assets_brand on library_assets (brand_id) where merged_into is null;
create unique index library_assets_video on library_assets (video_id) where video_id is not null and merged_into is null;
create index library_assets_sha on library_assets (brand_id, content_sha256) where content_sha256 is not null;

-- Meta identities of an asset: (account, kind, key). One asset can carry keys from several accounts
-- once identical bytes are verified, plus the Meta video id of anything Ads Pilot uploaded itself.
create table library_asset_keys (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,           -- the Page id for Page posts
  key_kind text not null check (key_kind in ('video','image','story','group','missing')),
  meta_key text not null,
  asset_id uuid not null references library_assets(id) on delete cascade,
  primary key (brand_id, ad_account_meta_id, key_kind, meta_key)
);
create index on library_asset_keys (asset_id);

create table library_creatives (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  creative_meta_id text not null,
  asset_id uuid references library_assets(id) on delete set null,
  name text,
  primary_text text,
  headline text,
  description text,
  cta_type text,
  link_url text,
  object_type text,
  object_story_id text,
  effective_object_story_id text,
  meta_video_id text,
  image_hash text,
  thumbnail_url text,
  is_multi_asset boolean not null default false,
  child_keys jsonb not null default '[]',     -- [{kind:'video'|'image', key}]
  status text,
  last_synced_at timestamptz not null default now(),
  primary key (ad_account_meta_id, creative_meta_id)
);
create index on library_creatives (brand_id, asset_id);

-- every ad (from the ads list, or seen only in insights) mapped to exactly one library row
create table library_ads (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  ad_meta_id text not null,
  asset_id uuid not null references library_assets(id) on delete cascade,
  creative_meta_id text,
  insights_only boolean not null default false,
  primary key (ad_account_meta_id, ad_meta_id)
);
create index on library_ads (brand_id, asset_id);

create table media_downloads (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  asset_id uuid not null references library_assets(id) on delete cascade,
  target text not null default 'cache' check (target in ('cache','drive_archive')),
  status text not null default 'queued' check (status in ('queued','downloading','paused','done','failed','unavailable')),
  quality text check (quality in ('original','rendition')),
  storage_key text,
  drive_file_id text,
  bytes_total bigint,
  bytes_done bigint not null default 0,
  mime text,
  width int,
  height int,
  duration_ms int,
  sha256 text,
  error text,
  attempts int not null default 0,
  requested_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (asset_id, target)
);
create index on media_downloads (brand_id, status);

-- the Drive folder where downloaded originals can be archived; it is never watched for new creatives
alter table google_connections add column if not exists archive_folder_id text;

-- Drive inbox folders include their subfolders (found at each full check); the archive folder never counts
alter table drive_mappings add column if not exists subfolder_ids text[] not null default '{}';

alter table sync_state drop constraint if exists sync_state_kind_check;
alter table sync_state add constraint sync_state_kind_check check (kind in
  ('structure','insights','insights_window','assets',
   'library_creatives','library_ads','library_images','library_videos','library_posts','library_history'));

do $$
declare t text;
begin
  foreach t in array array['library_assets','library_asset_keys','library_creatives','library_ads','media_downloads'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy brand_isolation on %I using (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      ) with check (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      )$p$, t);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on library_assets, library_asset_keys, library_creatives, library_ads, media_downloads to mab_app';
  end if;
end $$;
