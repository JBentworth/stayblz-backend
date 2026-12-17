-- Records that the stable's owner or manager accepted bank-link consent. Additive. Not applied by this file.
begin;

alter table public.bank_items
  add column if not exists consent_accepted_at timestamptz,
  add column if not exists consent_accepted_by uuid;

notify pgrst, 'reload schema';
commit;
