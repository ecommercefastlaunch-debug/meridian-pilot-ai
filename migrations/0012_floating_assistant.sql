-- Floating Ads Pilot assistant: account binding for chat actions, "stop looking for new tests",
-- and recurring work RD delegates in chat. Nothing here starts a job or changes spend: routines
-- exist only after the owner confirms one in the chat, and discovery stays as it was.

-- each action keeps the ad account it was asked for, even if the page's account changes before Confirm
alter table chat_actions add column if not exists ad_account_meta_id text;

-- "Stop looking for new tests": no new launches and no queued replacements; running tests and ads continue
alter table autopilot_settings add column if not exists discovery_stopped boolean not null default false;
alter table autopilot_settings add column if not exists discovery_stopped_reason text;

create table if not exists assistant_routines (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  -- find_test: each run starts (or queues) one new test inside the agreed testing budget
  kind text not null check (kind in ('find_test')),
  local_time text not null check (local_time ~ '^\d{2}:\d{2}$'),
  timezone text not null,
  status text not null default 'active' check (status in ('active', 'stopped')),
  status_reason text,
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_result jsonb,
  chat_action_id uuid references chat_actions(id) on delete set null,
  created_by uuid references users(id) on delete set null,
  confirmed_by uuid references users(id) on delete set null,
  stopped_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists assistant_routines_due on assistant_routines (status, next_run_at);
create index if not exists assistant_routines_brand on assistant_routines (brand_id, status);

do $$
begin
  execute 'alter table assistant_routines enable row level security';
  execute 'alter table assistant_routines force row level security';
  execute 'drop policy if exists brand_isolation on assistant_routines';
  execute $p$create policy brand_isolation on assistant_routines using (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    ) with check (
      current_setting('app.system', true) = 'on'
      or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
    )$p$;
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on assistant_routines to mab_app';
  end if;
end $$;
