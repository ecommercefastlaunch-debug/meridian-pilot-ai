-- Rollback for 0004_campaign_drafts.sql. NOT applied automatically. Run by hand with psql after the
-- web app was rolled back to a build without the New campaign draft. Open drafts are lost; launches
-- that drafts already submitted are kept.
begin;
drop table if exists campaign_drafts;
delete from schema_migrations where name = '0004_campaign_drafts.sql';
commit;
