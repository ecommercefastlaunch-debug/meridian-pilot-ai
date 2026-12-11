-- Launch from folder: Drive files (links, Drive-for-desktop folders, uploads) become reviewed drafts,
-- grouped as ads in one ad set, approved once, then published to Meta with read-back.
-- It reuses the existing batch, approval and launch tables; nothing here creates a second scheduler.

-- media rows: images too, cover frame candidates, and the Drive file + revision they came from
alter table videos add column if not exists media_kind text not null default 'video';
alter table videos drop constraint if exists videos_media_kind_check;
alter table videos add constraint videos_media_kind_check check (media_kind in ('video', 'image'));
alter table videos add column if not exists cover_candidates jsonb not null default '[]';
alter table videos add column if not exists drive_file_id text;
alter table videos add column if not exists drive_revision text;
alter table videos add column if not exists drive_path text;
-- one row per Drive file revision: a repeated link or a rescan never imports the same bytes twice
create unique index if not exists videos_drive_revision on videos (brand_id, drive_file_id, drive_revision) where drive_file_id is not null;

-- a folder batch's settings are saved as its own launch template (kind 'batch'), so every check,
-- version rule and screen that reads templates works for it unchanged
alter table launch_templates add column if not exists kind text not null default 'recurring';
alter table launch_templates drop constraint if exists launch_templates_kind_check;
alter table launch_templates add constraint launch_templates_kind_check check (kind in ('recurring', 'batch'));
alter table launch_templates add column if not exists budget_basis text not null default 'daily';
alter table launch_templates drop constraint if exists launch_templates_budget_basis_check;
alter table launch_templates add constraint launch_templates_budget_basis_check check (budget_basis in ('daily', 'lifetime'));
alter table launch_templates add column if not exists lifetime_budget_minor bigint;
alter table launch_templates add column if not exists start_at timestamptz;
alter table launch_templates add column if not exists end_at timestamptz;
alter table launch_templates add column if not exists existing_adset_meta_id text;

-- batches: slot batches (recurring tests) or folder batches (one ad set, N ads)
alter table schedule_batches add column if not exists kind text not null default 'slots';
alter table schedule_batches drop constraint if exists schedule_batches_kind_check;
alter table schedule_batches add constraint schedule_batches_kind_check check (kind in ('slots', 'folder'));
alter table schedule_batches alter column template_id drop not null;
alter table schedule_batches alter column template_version drop not null;
alter table schedule_batches add column if not exists name text;
alter table schedule_batches add column if not exists scan jsonb not null default '{}';
alter table schedule_batches add column if not exists proposal_id uuid references proposals(id);
alter table schedule_batches add column if not exists launch_id uuid references launches(id);
alter table schedule_batches add column if not exists offer_id uuid references offers(id);
alter table schedule_batches drop constraint if exists schedule_batches_source_check;
alter table schedule_batches add constraint schedule_batches_source_check check (source in ('dashboard', 'drive', 'mcp', 'agent', 'folder'));
alter table schedule_batches drop constraint if exists schedule_batches_folder_template;
alter table schedule_batches add constraint schedule_batches_folder_template check (kind = 'folder' or template_id is not null);

alter table schedule_items alter column template_id drop not null;
alter table schedule_items add column if not exists cover_key text;
alter table schedule_items add column if not exists cover_kind text;
alter table schedule_items drop constraint if exists schedule_items_cover_kind_check;
alter table schedule_items add constraint schedule_items_cover_kind_check check (cover_kind is null or cover_kind in ('auto', 'frame', 'upload', 'image'));
alter table schedule_items add column if not exists cover_ms integer;
alter table schedule_items add column if not exists result jsonb;

-- where a folder batch's files came from; "remember" makes a source rescanned for new drafts only
create table if not exists launch_sources (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  batch_id uuid references schedule_batches(id) on delete set null,
  kind text not null check (kind in ('drive_link', 'local_path', 'upload')),
  input text not null,
  drive_item_id text,
  label text,
  remember boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'scanning', 'done', 'failed', 'stopped')),
  detail text,
  last_scanned_at timestamptz,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);
create index if not exists launch_sources_batch on launch_sources (batch_id);
create index if not exists launch_sources_remembered on launch_sources (brand_id) where remember;

-- uploads made from Launch from folder go to the Ads Pilot Drive folder, not to an inbox mapping
alter table drive_uploads alter column mapping_id drop not null;
alter table drive_uploads add column if not exists connection_id uuid references google_connections(id) on delete cascade;
alter table drive_uploads add column if not exists folder_id text;
alter table drive_uploads add column if not exists launch_batch_id uuid references schedule_batches(id) on delete set null;

do $$
begin
  execute 'alter table launch_sources enable row level security';
  execute 'alter table launch_sources force row level security';
  execute $p$create policy brand_isolation on launch_sources using (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    ) with check (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    )$p$;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on launch_sources to mab_app';
  end if;
end $$;

-- where uploads from Launch from folder land: <Ads Pilot root>/Uploads/<Brand>/<date>, cached per connection
alter table google_connections add column if not exists upload_folders jsonb not null default '{}';
