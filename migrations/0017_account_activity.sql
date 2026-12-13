-- Meta's account activity log (Part 3, decisions D9 to D12): read only, stored per brand and ad account, each entry
-- matched (or not) to one of Ads Pilot's own receipts. Additive and safe to run again. Installing this reads nothing from
-- Meta. Who made an edit is never stored: no actor id, actor name, object name or application name column exists.

-- One row per log entry. Meta gives no entry id: `entry_key` is a hash of the fields that define an entry, so reading the
-- same page twice stores nothing twice. `event_type` is untrusted text, length-bounded. `old_value` and `new_value` are kept
-- only for budget, status and schedule entries, normalised (minor units as digits, a status word, an ISO time); never a name.
-- Entries on campaigns Ads Pilot does not manage are counted by the read and never stored here. An entry on an object the
-- mirror does not know yet is stored as `unknown_object`, without values, and looked at again on the next read.
-- `matched_write` names the own write an entry was matched to (each matches one entry at most, across reads).
create table if not exists meta_activity (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  entry_key text not null,
  event_at timestamptz not null,
  event_type text not null check (length(event_type) <= 80),
  kind text not null check (kind in ('budget', 'status', 'schedule', 'created', 'other')),
  object_meta_id text,
  object_level text check (object_level in ('campaign', 'adset', 'ad', 'other')),
  -- the entry's application id equals this app's id: a second signal only, it decides nothing (its meaning is UNVERIFIED)
  application_match boolean,
  old_value text check (length(old_value) <= 200),
  new_value text check (length(new_value) <= 200),
  match_state text not null check (match_state in ('ours', 'unmatched', 'unknown_object')),
  matched_proposal_id uuid references proposals(id) on delete set null,
  matched_write text check (length(matched_write) <= 200),
  -- set by the daily cycle when the entry has held something
  applied_at timestamptz,
  first_seen_at timestamptz not null,
  unique (brand_id, ad_account_meta_id, entry_key)
);
create index if not exists meta_activity_object on meta_activity (brand_id, object_meta_id, event_at);

-- Per account: whether Meta serves the log (and why not, in plain words, never Meta's own text) and how far it is covered.
-- `gaps` holds the spans of failed, throttled or partial reads, and of more than 7 days between good reads.
create table if not exists meta_activity_state (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  capability text not null default 'on' check (capability in ('on', 'not_available')),
  reason text check (length(reason) <= 200),
  covered_from timestamptz,
  covered_until timestamptz,
  gaps jsonb not null default '[]',
  last_attempt_at timestamptz,
  last_good_at timestamptz,
  primary key (brand_id, ad_account_meta_id)
);

-- When a proposal was sent to Meta (app clock). Set at write time by the write paths in a later change; until then it is
-- null and the activity log uses `executed_at`.
alter table proposals add column if not exists dispatched_at timestamptz;

-- How an increase's review checked for edits made outside Ads Pilot (written by the daily cycle).
alter table increase_records add column if not exists edits_checked text check (edits_checked in ('activity', 'snapshots'));

do $$
declare t text;
begin
  foreach t in array array['meta_activity', 'meta_activity_state']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists brand_isolation on %I', t);
    execute format($p$create policy brand_isolation on %I using (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      ) with check (
        current_setting('app.system', true) = 'on'
        or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
      )$p$, t);
    if exists (select 1 from pg_roles where rolname = 'mab_app') then
      execute format('grant select, insert, update, delete on %I to mab_app', t);
    end if;
  end loop;
end $$;
