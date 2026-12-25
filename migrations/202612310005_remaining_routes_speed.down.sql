begin;

drop index if exists public.marketplace_files_listing;
drop index if exists public.owner_horse_images_horse;
drop index if exists public.user_billing_consents_user_accepted;
drop index if exists public.billing_methods_account_status;
drop index if exists public.billing_invoices_account_status;
drop index if exists public.member_messages_sender_attachment;
drop index if exists public.personal_messages_sender_attachment;
drop index if exists public.chat_folders_user_position;
drop index if exists public.horse_nominations_horse;
drop index if exists public.nomination_race_events_race_status;
drop index if exists public.stallion_files_stallion_kind;
drop index if exists public.stallion_views_stallion_day;
drop index if exists public.stallion_saves_stallion;
drop index if exists public.stallions_published_breed_region;
drop index if exists public.racing_horses_sire_key;
drop index if exists public.racing_workouts_published_date;
drop index if exists public.racing_runners_race_active;
drop index if exists public.racing_races_status_type;
drop index if exists public.racing_races_day_status;
drop index if exists public.racing_days_public_date;

commit;
