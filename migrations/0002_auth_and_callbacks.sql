-- Login throttling and Meta data-deletion callbacks.

create table login_attempts (
  id bigserial primary key,
  email_hash text not null,
  ip_hash text,
  succeeded boolean not null,
  created_at timestamptz not null default now()
);
create index on login_attempts (email_hash, created_at desc);

-- Meta "Data Deletion Request" callback: Meta shows the user a status URL with this code.
create table data_deletion_requests (
  confirmation_code text primary key,
  meta_user_id text not null,
  connections_purged int not null default 0,
  status text not null default 'received' check (status in ('received','completed')),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on login_attempts, data_deletion_requests to mab_app';
    execute 'grant usage, select on all sequences in schema public to mab_app';
  end if;
end $$;
