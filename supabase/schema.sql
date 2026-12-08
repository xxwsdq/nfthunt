create extension if not exists pgcrypto;

create table if not exists public.nft_profiles (
  telegram_id bigint primary key,
  username text,
  first_name text,
  last_name text,
  language_code text,
  russian_confirmed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.nft_items (
  id uuid primary key default gen_random_uuid(),
  telegram_id bigint not null references public.nft_profiles(telegram_id) on delete cascade,
  collection text not null,
  model text not null,
  price_gram numeric(12,4) not null check (price_gram > 0 and price_gram <= 20),
  gift_url text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.nft_lots (
  id uuid primary key default gen_random_uuid(),
  nft_item_id uuid not null unique references public.nft_items(id) on delete cascade,
  owner_telegram_id bigint not null,
  reserved_by bigint,
  reserved_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists nft_items_filter_idx on public.nft_items(active, price_gram, collection, model);
create index if not exists nft_lots_reserved_idx on public.nft_lots(reserved_by, expires_at);

alter table public.nft_profiles enable row level security;
alter table public.nft_items enable row level security;
alter table public.nft_lots enable row level security;
-- Все операции идут через Edge Function с service role. Прямой доступ из браузера закрыт.
revoke all on public.nft_profiles, public.nft_items, public.nft_lots from anon, authenticated;

drop function if exists public.reserve_nft_lot(uuid,bigint,integer);
create or replace function public.reserve_nft_lot(p_item_id uuid, p_user_id bigint, p_minutes integer)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_item public.nft_items; v_lot public.nft_lots;
begin
  if p_minutes not between 1 and 180 then raise exception 'Invalid lease duration'; end if;
  select * into v_item from public.nft_items where id=p_item_id and active=true;
  if not found then raise exception 'NFT not found'; end if;
  if v_item.telegram_id=p_user_id then raise exception 'Cannot reserve your own NFT'; end if;
  insert into public.nft_lots(nft_item_id,owner_telegram_id,reserved_by,reserved_at,expires_at)
  values(p_item_id,v_item.telegram_id,p_user_id,now(),now()+make_interval(mins=>p_minutes))
  on conflict(nft_item_id) do update set reserved_by=excluded.reserved_by,reserved_at=now(),expires_at=excluded.expires_at
  where public.nft_lots.reserved_by is null or public.nft_lots.expires_at < now()
  returning * into v_lot;
  if not found then raise exception 'Lot is already reserved'; end if;
  return jsonb_build_object('id',v_lot.id,'expires_at',v_lot.expires_at);
end; $$;

create or replace function public.release_nft_lot(p_item_id uuid, p_user_id bigint)
returns boolean language plpgsql security definer set search_path=public as $$
declare n integer;
begin
 update public.nft_lots set reserved_by=null,reserved_at=null,expires_at=null
 where nft_item_id=p_item_id and reserved_by=p_user_id;
 get diagnostics n=row_count;
 if n=0 then raise exception 'Lot not found or not yours'; end if;
 return true;
end; $$;

revoke all on function public.reserve_nft_lot(uuid,bigint,integer) from public, anon, authenticated;
revoke all on function public.release_nft_lot(uuid,bigint) from public, anon, authenticated;
grant execute on function public.reserve_nft_lot(uuid,bigint,integer) to service_role;
grant execute on function public.release_nft_lot(uuid,bigint) to service_role;
