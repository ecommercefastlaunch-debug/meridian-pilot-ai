-- Rollback of 0015: removes the candidate key, source, version and calendar from the stored plan actions and the variant
-- from the candidates, and the audience and funnel from the tests. Plan actions keep their move id, asset and post, which the previous build reads.
-- Order: roll back newest first: 0016_down.sql first, then this file, then 0014_down.sql. Run it once: it cannot be run
-- again (its check reads the columns it removes); to repeat it, apply 0015 again first.
-- History is preserved: while any plan action carries a candidate key or a stored calendar (end, most it can spend, next
-- check or hypothesis), or any test runs to an audience other than broad, the rollback stops and changes nothing (keep
-- migration 0015).
begin;
do $$
begin
  if exists (select 1 from plan_actions where candidate_key is not null or end_at is not null or max_commitment_minor is not null
      or next_check_at is not null or hypothesis is not null or (audience_ref is not null and audience_ref <> 'broad'))
    or exists (select 1 from discovery_tests where audience_ref <> 'broad') then
    raise exception 'Plan actions carry a candidate key or a stored calendar, or a test runs to an approved audience; this rollback would lose them. Keep migration 0015.';
  end if;
end $$;
alter table plan_actions drop column if exists candidate_key;
alter table plan_actions drop column if exists source_type;
alter table plan_actions drop column if exists source_ref;
alter table plan_actions drop column if exists asset_version;
alter table plan_actions drop column if exists end_at;
alter table plan_actions drop column if exists max_commitment_minor;
alter table plan_actions drop column if exists next_check_at;
alter table plan_actions drop column if exists hypothesis;
alter table plan_actions drop column if exists audience_ref;
alter table discovery_candidates drop column if exists variant_id;
alter table discovery_tests drop column if exists audience_ref;
alter table discovery_tests drop column if exists funnel;
delete from schema_migrations where name = '0015_candidate_calendar.sql';
commit;
