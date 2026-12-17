-- Removes recorded outside payments and their reminder claims.
-- Does not delete horses, races, deadlines, or other payment rows.
begin;

drop table if exists public.nomination_installment_reminder_prefs;
drop table if exists public.nomination_installment_reminders;
drop table if exists public.nomination_manual_payments;

commit;
