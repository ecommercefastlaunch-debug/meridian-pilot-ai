-- Rollback for 0003_claude_drive_scheduling.sql. NOT applied automatically (the migration runner only
-- reads migrations/*.sql). Run by hand with psql, inside a transaction, after:
--   1. every scheduled test that exists on Meta was cancelled from the dashboard (or paused in Ads Manager),
--   2. a backup / point-in-time restore point was taken,
--   3. the web app and worker were rolled back to a build without 0003.
-- It refuses to run while any schedule item still has an ad set on Meta in an active state.
begin;

do $$
begin
  if exists (select 1 from schedule_items where adset_meta_id is not null and status in ('queued','meta_scheduled','eligible','delivering','held')) then
    raise exception 'Scheduled tests still exist on Meta. Cancel them in the dashboard (or pause in Ads Manager and mark them cancelled) before rolling back.';
  end if;
end $$;

-- proposals created by the scheduler use actions the old constraint does not allow
delete from proposals where action in ('schedule_delivery','cancel_schedule');
alter table proposals drop constraint if exists proposals_action_check;
alter table proposals add constraint proposals_action_check check (action in
  ('create_paused','activate','pause','resume','change_budget','launch_test','request_review','emergency_pause'));
alter table proposals drop column if exists schedule_item_id, drop column if exists schedule_version;
alter table launches drop column if exists parent_campaign_meta_id, drop column if exists schedule_item_id;
drop index if exists budget_reservations_item_version;
alter table budget_reservations drop column if exists window_start, drop column if exists window_end,
  drop column if exists schedule_item_id, drop column if exists schedule_version;
alter table variants drop column if exists evidence, drop column if exists hook_tag, drop column if exists agent_run_id, drop column if exists superseded_by;
-- videos imported from Drive stay as ordinary uploaded videos
alter table videos drop column if exists source, drop column if exists drive_file_version_id, drop column if exists source_group_id,
  drop column if exists frame_keys, drop column if exists cues, drop column if exists analysis;

drop table if exists demo_drive_changes, demo_drive_state, sim_clock,
  mcp_tokens, mcp_auth_codes, mcp_clients,
  offer_costs, creative_briefs, research_refs, rule_evaluations, rules,
  schedule_events, schedule_items, schedule_batches, standing_authorizations,
  drive_uploads, drive_file_versions, drive_files, drive_notifications, drive_channels, drive_cursors, drive_mappings,
  launch_templates, google_connections,
  agent_handoffs, agent_events, agent_runs, agent_limits, claude_status cascade;

delete from schema_migrations where name = '0003_claude_drive_scheduling.sql';
commit;
