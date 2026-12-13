-- Candidate key and calendar (finish-sourcing-calendar). Additive and safe to run again; later Track A tasks append below.

-- One immutable candidate key (decisions 1 and 2). A Drive candidate keeps the copy variant its key names
-- (drive:<video>:<variant>:<offer>), so the version of the creative it was planned on can be derived: the video's
-- content hash plus that variant.
alter table discovery_candidates add column if not exists variant_id uuid;

-- backfill
-- Only where the key names a variant of the same video that still exists; text comparison, so a key in any other
-- shape is left alone (the next candidate refresh fills it).
update discovery_candidates c set variant_id = va.id
  from variants va
  where c.variant_id is null and c.source = 'drive'
    and va.id::text = split_part(c.key, ':', 3) and va.video_id::text = split_part(c.key, ':', 2);

-- A stored plan action names the exact candidate it was planned on: its key (discovery_candidates.key), the source type
-- ('drive' or 'post'), the source id (the video or the Page post) and the version of the creative it was planned on.
-- Null on every action stored before this change: such an action is resolved only through a unique verified match.
alter table plan_actions add column if not exists candidate_key text;
alter table plan_actions add column if not exists source_type text;
alter table plan_actions add column if not exists source_ref text;
alter table plan_actions add column if not exists asset_version text;
