-- Rollback for 0007_google_signin_heartbeat.sql. NOT applied automatically. Run by hand with psql
-- after the web app and worker were rolled back. Google sign-ins made through it stop working
-- (their rows stay, without the account id); heartbeats are lost.
begin;
drop table if exists worker_heartbeats;
drop index if exists google_connections_account;
alter table google_connections drop column if exists google_sub, drop column if exists root_folder_id,
  drop column if exists last_checked_at, drop column if exists updated_at;
alter table oauth_states drop column if exists provider;
commit;
