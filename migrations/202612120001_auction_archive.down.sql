-- Removes the auction catalog archive. Does not delete files already stored in the private buckets
-- beyond the bucket rows themselves, and does not delete racing horses, stallions, or owner horses.
begin;

do $$ begin
  if to_regclass('storage.objects') is not null then
    drop policy if exists auction_archive_superadmin_read on storage.objects;
  end if;
end $$;

drop function if exists public.auction_is_superadmin();

do $$ begin
  if to_regclass('storage.buckets') is not null then
    delete from storage.buckets where id in ('auction-catalogs', 'auction-photos');
  end if;
end $$;

drop trigger if exists auction_hips_breed on public.auction_hips;
drop trigger if exists auction_sales_breed on public.auction_sales;
drop function if exists public.auction_hip_breed_check();
drop function if exists public.auction_sale_breed_check();

drop table if exists public.hip_matches;
drop table if exists public.sales_history;
drop table if exists public.auction_media_links;
drop table if exists public.auction_hips;
drop table if exists public.auction_sales;
drop table if exists public.auction_houses;

notify pgrst, 'reload schema';
commit;
