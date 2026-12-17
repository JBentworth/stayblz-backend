begin;

alter table public.auction_houses
  drop column if exists contact_notes,
  drop column if exists consignment_url,
  drop column if exists mailing_address,
  drop column if exists address,
  drop column if exists fax,
  drop column if exists email,
  drop column if exists phone;

notify pgrst, 'reload schema';
commit;
