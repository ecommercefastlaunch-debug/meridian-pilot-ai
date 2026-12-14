-- Meta's account activity log (Part 3, decisions D9 to D12): read only, stored per brand and ad account, each entry
-- matched (or not) to one row of the journal of Ads Pilot's own writes (also created here). Additive and safe to run again. Installing this reads nothing from
-- Meta. Who made an edit is never stored: no actor id, actor name, object name or application name column exists.
-- Retention: journal and activity rows are small; pruning them is not done in this part.

-- One row per log entry. Meta gives no entry id: `entry_key` is a hash of the fields that define an entry, so reading the
-- same page twice stores nothing twice. `event_type` is untrusted text, length-bounded. `old_value` and `new_value` are kept
-- only for budget, status and schedule entries, normalised (minor units as digits, a status word, an ISO time); never a name.
-- Entries on campaigns Ads Pilot does not manage are counted by the read and never stored here. An entry on an object the
-- mirror does not know yet is stored as `unknown_object`, without values, and looked at again on the next read.
-- `matched_journal_id` names the journal row (one of Ads Pilot's own writes) an entry was matched to; each row matches one
-- entry at most. `reported_uncomparable`: Meta reported a value that could not be normalised (kept for re-matching).
-- `before_journal`: older than the start of the journal for the account, so whose change it was cannot be told.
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
  match_state text not null check (match_state in ('ours', 'unmatched', 'unknown_object', 'before_journal')),
  matched_journal_id uuid,
  reported_uncomparable boolean not null default false,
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

-- The journal of Ads Pilot's own writes: one row per write call any adapter is asked to make (src/meta/journal.ts), stamped
-- on the application clock just before the call, its outcome set after. Written on its own transaction, so a caller's
-- rollback never removes one. No token, request body, name, caption, error text or person is stored.
create table if not exists meta_write_journal (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  method text not null check (length(method) <= 40),
  object_meta_id text check (length(object_meta_id) <= 100),
  object_level text not null check (object_level in ('campaign', 'adset', 'ad', 'creative', 'image', 'video', 'audience', 'other')),
  parent_meta_id text check (length(parent_meta_id) <= 100),
  kind text not null check (kind in ('created', 'budget', 'status', 'schedule', 'other')),
  new_value text check (length(new_value) <= 40),
  sent_at timestamptz not null,
  outcome text not null check (outcome in ('accepted', 'refused', 'unknown')),
  settled_at timestamptz
);
create index if not exists meta_write_journal_object on meta_write_journal (brand_id, ad_account_meta_id, object_meta_id, sent_at);
-- the journal's own lookups by object alone (placing a write, and the owner of an object found by its client reference)
create index if not exists meta_write_journal_object_only on meta_write_journal (object_meta_id, sent_at);
-- the owner lookup on the mirror by object id alone (its unique index leads with the ad account)
create index if not exists meta_objects_meta_id on meta_objects (meta_id);
-- the activity entry's match points at a journal row; created after the journal (re-runs keep the existing constraint)
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'meta_activity_matched_journal_fk') then
    alter table meta_activity add constraint meta_activity_matched_journal_fk foreign key (matched_journal_id) references meta_write_journal(id) on delete set null;
  end if;
end $$;

-- When journaling began for each account: the first journaled write or the first read of the log, whichever came first.
-- Activity entries older than this are `before_journal`.
create table if not exists meta_journal_start (
  brand_id uuid not null references brands(id) on delete cascade,
  ad_account_meta_id text not null,
  started_at timestamptz not null,
  primary key (brand_id, ad_account_meta_id)
);

-- How an increase's review checked for edits made outside Ads Pilot (written by the daily cycle).
alter table increase_records add column if not exists edits_checked text check (edits_checked in ('activity', 'snapshots'));

-- The owner's switch, per brand: whether the daily cycle acts on the log (holds, overrides, coverage). Off by default for every
-- brand, existing rows included (no backfill turns it on): while off the log is still read and stored, nothing acts on it,
-- and every review is checked by snapshots. `use_activity_log_since`: when it was last switched on (application clock);
-- entries older than this never place a hold.
alter table autopilot_settings add column if not exists use_activity_log boolean not null default false;
alter table autopilot_settings add column if not exists use_activity_log_since timestamptz;
-- An entry whose time Meta reported in a form that did not parse: stored (dated at the read) and never acted on.
alter table meta_activity add column if not exists time_unparsed boolean not null default false;

do $$
declare t text;
begin
  foreach t in array array['meta_activity', 'meta_activity_state', 'meta_write_journal', 'meta_journal_start']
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
