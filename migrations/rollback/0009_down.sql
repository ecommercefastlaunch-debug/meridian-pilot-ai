alter table google_connections drop column if exists upload_folders;
-- Reverse 0009_local_launch. Folder batches and their items are removed first because the
-- restored NOT NULL constraints cannot hold them.
delete from schedule_items where batch_id in (select id from schedule_batches where kind = 'folder');
delete from schedule_batches where kind = 'folder';
delete from drive_uploads where mapping_id is null;
drop table if exists launch_sources;

alter table drive_uploads drop column if exists launch_batch_id;
alter table drive_uploads drop column if exists folder_id;
alter table drive_uploads drop column if exists connection_id;
alter table drive_uploads alter column mapping_id set not null;

alter table schedule_items drop column if exists result;
alter table schedule_items drop column if exists cover_ms;
alter table schedule_items drop constraint if exists schedule_items_cover_kind_check;
alter table schedule_items drop column if exists cover_kind;
alter table schedule_items drop column if exists cover_key;
alter table schedule_items alter column template_id set not null;

alter table schedule_batches drop constraint if exists schedule_batches_folder_template;
alter table schedule_batches drop constraint if exists schedule_batches_source_check;
alter table schedule_batches add constraint schedule_batches_source_check check (source in ('dashboard', 'drive', 'mcp', 'agent'));
alter table schedule_batches drop column if exists offer_id;
alter table schedule_batches drop column if exists launch_id;
alter table schedule_batches drop column if exists proposal_id;
alter table schedule_batches drop column if exists scan;
alter table schedule_batches drop column if exists name;
alter table schedule_batches alter column template_version set not null;
alter table schedule_batches alter column template_id set not null;
alter table schedule_batches drop constraint if exists schedule_batches_kind_check;
alter table schedule_batches drop column if exists kind;

delete from launch_templates where kind = 'batch';
alter table launch_templates drop column if exists existing_adset_meta_id;
alter table launch_templates drop column if exists end_at;
alter table launch_templates drop column if exists start_at;
alter table launch_templates drop column if exists lifetime_budget_minor;
alter table launch_templates drop constraint if exists launch_templates_budget_basis_check;
alter table launch_templates drop column if exists budget_basis;
alter table launch_templates drop constraint if exists launch_templates_kind_check;
alter table launch_templates drop column if exists kind;

drop index if exists videos_drive_revision;
alter table videos drop column if exists drive_path;
alter table videos drop column if exists drive_revision;
alter table videos drop column if exists drive_file_id;
alter table videos drop column if exists cover_candidates;
alter table videos drop constraint if exists videos_media_kind_check;
alter table videos drop column if exists media_kind;
