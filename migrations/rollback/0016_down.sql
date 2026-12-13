-- Rollback of 0016: removes the organic inventory (sources, posts and their numbers). The library rows a Facebook post
-- created or refreshed stay: the promotable listing owns them too.
begin;
alter table discovery_candidates drop column if exists organic;
drop table if exists organic_numbers;
drop table if exists organic_posts;
drop table if exists organic_sources;
delete from schema_migrations where name = '0016_organic_inventory.sql';
commit;
