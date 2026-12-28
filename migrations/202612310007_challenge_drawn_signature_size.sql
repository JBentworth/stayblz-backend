-- Challenge drawn signatures from an iPhone Retina canvas exceed the original 64 KB cap.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202612310007_challenge_drawn_signature_size.down.sql

begin;

do $$
declare
  rec record;
begin
  for rec in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'challenge_signatures'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%signature_data%'
  loop
    execute format('alter table public.challenge_signatures drop constraint %I', rec.conname);
  end loop;
end $$;

alter table public.challenge_signatures
  add constraint challenge_signatures_signature_data_check
  check (char_length(signature_data) between 1 and 1500000);

notify pgrst, 'reload schema';
commit;
