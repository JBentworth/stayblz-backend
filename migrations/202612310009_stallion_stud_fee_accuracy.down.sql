-- Restore unclaimed stallion fees saved by 202612310009_stallion_stud_fee_accuracy.sql.
begin;

update public.stallions s
   set fee_cents = b.fee_cents,
       season_year = b.season_year,
       updated_at = now()
  from public.stallion_fee_accuracy_backup b
 where s.id = b.stallion_id
   and s.claimed = false;

drop table if exists public.stallion_fee_accuracy_backup;

commit;
