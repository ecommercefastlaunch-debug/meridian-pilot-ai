-- One resumable "New campaign" draft per person and brand. A draft never reaches Meta: submitting it
-- runs the existing launch planner (paused creation, readback, approval before activation).
create table campaign_drafts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  created_by uuid not null references users(id) on delete cascade,
  step int not null default 1 check (step between 1 and 3),
  data jsonb not null default '{}',
  launch_id uuid references launches(id) on delete set null,
  status text not null default 'open' check (status in ('open','submitted','discarded')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index campaign_drafts_open on campaign_drafts (brand_id, created_by, updated_at desc) where status = 'open';

alter table campaign_drafts enable row level security;
alter table campaign_drafts force row level security;
create policy brand_isolation on campaign_drafts using (
    current_setting('app.system', true) = 'on'
    or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
  ) with check (
    current_setting('app.system', true) = 'on'
    or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
  );

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on campaign_drafts to mab_app';
  end if;
end $$;
