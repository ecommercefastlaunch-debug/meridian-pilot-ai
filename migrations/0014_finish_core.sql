-- Finish core: per-account limits on the standing authorization, and the fixes later tasks add below.
-- Additive and safe to run again. Installing this grants nothing: a null amount means no new exposure.

-- The per-test daily amount and the amount kept unassigned each day belong to one ad account's standing
-- authorization (they used to live on the brand, so saving one account changed another's). Null means the owner
-- has not confirmed it for this account: no new test (test amount) or no increase, promotion or resume (reserve).
alter table cycle_authorizations add column if not exists test_daily_minor bigint check (test_daily_minor is null or test_daily_minor > 0);
alter table cycle_authorizations add column if not exists reserve_minor bigint check (reserve_minor is null or reserve_minor >= 0);

-- backfill
-- Copy the brand's old values only where they can belong to one account: the brand's single active authorization,
-- in the settings' currency, not yet filled. Every other authorization stays null until the owner confirms it.
update cycle_authorizations ca
  set test_daily_minor = case when s.test_daily_minor > 0 then s.test_daily_minor end,
    reserve_minor = case when s.reserve_minor >= 0 then s.reserve_minor end
  from autopilot_settings s
  where s.brand_id = ca.brand_id and ca.revoked_at is null and (ca.expires_at is null or ca.expires_at > now())
    and ca.currency = s.currency and ca.test_daily_minor is null
    and (select count(*) from cycle_authorizations o where o.brand_id = ca.brand_id and o.revoked_at is null and (o.expires_at is null or o.expires_at > now())) = 1;
