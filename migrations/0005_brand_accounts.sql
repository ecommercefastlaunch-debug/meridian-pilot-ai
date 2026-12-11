-- A brand's named Meta setups ("Account 1", "Account 2", ...). Each holds exactly one Business Manager,
-- one ad account, one Facebook Page and at most one pixel. asset_grants stays the record that sync,
-- guards and launches read; saving an account keeps the brand's grants in step with its accounts.
create table brand_accounts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 60),
  -- the Business Manager the ad account was picked from; null when Meta does not say who owns it
  business_meta_id text,
  ad_account_meta_id text not null,
  page_meta_id text not null,
  dataset_meta_id text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index brand_accounts_name on brand_accounts (brand_id, lower(btrim(name)));
-- an ad account belongs to one account of one brand
create unique index brand_accounts_one_ad_account on brand_accounts (ad_account_meta_id);

alter table brand_accounts enable row level security;
alter table brand_accounts force row level security;
create policy brand_isolation on brand_accounts using (
    current_setting('app.system', true) = 'on'
    or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
  ) with check (
    current_setting('app.system', true) = 'on'
    or brand_id = any (string_to_array(nullif(current_setting('app.brand_ids', true), ''), ',')::uuid[])
  );

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mab_app') then
    execute 'grant select, insert, update, delete on brand_accounts to mab_app';
  end if;
end $$;

-- Carry existing setups over: one account per ad account a brand already has, named "Account 1", "Account 2"...
-- in the order they were added. The brand's earliest Page and pixel go with its first account; a brand
-- without a Page keeps its ad account as a grant and gets no account until an owner picks a Page.
with acct as (
  select ag.brand_id, ag.meta_id, ag.created_at,
         row_number() over (partition by ag.brand_id order by ag.created_at, ag.meta_id) as n,
         (select ma.business_meta_id from meta_assets ma where ma.id = ag.asset_id) as bm
  from asset_grants ag where ag.kind = 'ad_account'
), pg as (
  select distinct on (brand_id) brand_id, meta_id from asset_grants where kind = 'page' order by brand_id, created_at, meta_id
), px as (
  select distinct on (brand_id) brand_id, meta_id from asset_grants where kind = 'dataset' order by brand_id, created_at, meta_id
)
insert into brand_accounts (brand_id, name, business_meta_id, ad_account_meta_id, page_meta_id, dataset_meta_id, created_at)
select a.brand_id, 'Account ' || a.n, a.bm, a.meta_id, pg.meta_id, case when a.n = 1 then px.meta_id end, a.created_at
from acct a join pg on pg.brand_id = a.brand_id left join px on px.brand_id = a.brand_id;

-- Business Managers are now chosen per account, not granted to the brand on their own.
delete from asset_grants where kind = 'business';
