-- Every call made to Meta, so our own hourly budgets can be enforced before Meta has to throttle us.
-- Holds the method and URL path only: never a query string, token, appsecret_proof or response body.
create table meta_calls (
  id bigserial primary key,
  lane text not null,
  connection_id uuid references meta_connections(id) on delete cascade,
  at timestamptz not null default now(),
  method text not null check (method in ('GET','POST')),
  path text not null check (position('?' in path) = 0 and position('access_token' in path) = 0),
  http_status int,
  error_code int,
  error_class text
);
create index meta_calls_lane_at on meta_calls (lane, at desc);
create index meta_calls_connection_at on meta_calls (connection_id, at desc);
create index meta_calls_at on meta_calls (at desc);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, delete on meta_calls to mab_app';
    execute 'grant usage, select on sequence meta_calls_id_seq to mab_app';
  end if;
end $$;
