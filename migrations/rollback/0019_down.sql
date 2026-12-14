-- Rollback of 0019: removes sales attribution (the per-brand switch, the Pancake POS connections and their order ledger,
-- matches, sync intervals, diagnostics, cost inputs, the Meta-side creative and audience history, the tag audit, the simulated
-- shop's storage and its call log) and the column library_creatives.url_tags.
-- Imported orders are preserved: if pos_orders holds any row, the rollback stops and changes nothing (keep migration 0019).
-- To stop the feature without losing orders, switch the brand off instead.
-- Order: roll back newest first: this file first, then 0017_down.sql (0018 belongs to another branch).
begin;
-- See every brand's rows: under forced row-level security a role without BYPASSRLS would otherwise count no order at all.
select set_config('app.system', 'on', true);
do $$
declare held boolean := false;
begin
  if to_regclass('public.pos_orders') is not null then
    -- no order can be committed between this check and the drops below
    execute 'lock table pos_orders in access exclusive mode';
    execute 'select exists (select 1 from pos_orders)' into held;
    if held then
      raise exception 'Imported orders exist; this rollback would delete them. Keep migration 0019.';
    end if;
  end if;
end $$;
alter table library_creatives drop column if exists url_tags;
drop table if exists pos_calls;
drop table if exists pos_sim_state;
drop table if exists attr_tag_audit;
drop table if exists attr_adset_audience_history;
drop table if exists attr_ad_creative_history;
drop table if exists pos_cost_inputs;
drop table if exists pos_diagnostic_runs;
drop table if exists pos_order_refresh;
drop table if exists pos_sync_intervals;
drop table if exists pos_order_xref;
drop table if exists pos_order_matches;
drop table if exists pos_order_evidence;
drop table if exists pos_order_links;
drop table if exists pos_order_adjustments;
drop table if exists pos_order_status_events;
drop table if exists pos_orders;
drop table if exists pos_routes;
drop table if exists pos_brand_rules;
drop table if exists pos_shop_accounts;
drop table if exists pos_connections;
drop table if exists attribution_settings;
delete from schema_migrations where name = '0019_sales_attribution.sql';
commit;
