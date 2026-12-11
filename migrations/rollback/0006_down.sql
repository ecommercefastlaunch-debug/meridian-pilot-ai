-- Rollback for 0006_meta_call_guard.sql. NOT applied automatically. Run by hand with psql after the
-- web app and worker were rolled back to a build without the Meta call budget. Only the call log is lost.
begin;
drop table if exists meta_calls;
commit;
