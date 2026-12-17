-- Optional contact columns on auction houses. The API also keeps a verified fallback, so
-- these columns are not required for the sale pages to show a website or a phone. Not applied here.
begin;

alter table public.auction_houses
  add column if not exists phone text,
  add column if not exists email text,
  add column if not exists fax text,
  add column if not exists address text,
  add column if not exists mailing_address text,
  add column if not exists consignment_url text,
  add column if not exists contact_notes text;

notify pgrst, 'reload schema';
commit;
