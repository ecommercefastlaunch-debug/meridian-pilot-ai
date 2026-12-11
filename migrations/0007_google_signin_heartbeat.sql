-- Google sign-in (drive.file) for RD's own Drive, and a heartbeat so the dashboard can show whether
-- the Mac worker is online. No secrets are stored here in clear: the refresh token stays in
-- google_connections.credential_ciphertext (AES-256-GCM, TOKEN_ENCRYPTION_KEYS).

-- one-time sign-in links are shared by Meta and Google; each callback only accepts its own
alter table oauth_states add column provider text not null default 'meta' check (provider in ('meta','google'));

alter table google_connections
  add column google_sub text,                 -- Google's stable account id, to reconnect the same account
  add column root_folder_id text,             -- the "Ads Pilot" folder this app created in that Drive
  add column last_checked_at timestamptz,
  add column updated_at timestamptz not null default now();
create unique index google_connections_account on google_connections (tenant_id, environment, google_sub) where google_sub is not null;

-- one row per running worker process; the dashboard reads the newest for its environment
create table worker_heartbeats (
  worker_id text primary key,
  environment text not null check (environment in ('demo','preview','production')),
  host text not null,
  pid int not null,
  version text,
  started_at timestamptz not null,
  last_seen_at timestamptz not null default now()
);
create index worker_heartbeats_env_seen on worker_heartbeats (environment, last_seen_at desc);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on worker_heartbeats to mab_app';
  end if;
end $$;
