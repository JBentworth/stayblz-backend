-- Undoes 202612120004_billing_dispute_transfers.sql (apply 202612140004_billing_dispute_retries.down.sql first if that
-- one was applied). Apply it only with approval, and only after the server no longer uses a processor that moves
-- dispute money (BILLING_PROVIDER is not stripe) and the API that calls these functions is no longer deployed.
-- It drops the dispute-move record: a stable's processor account and the books then have to be matched by hand for
-- any dispute still open. Disputes, the books and the events stay.

begin;

drop function if exists public.billing_dispute_transfer_claim(text, boolean, integer);
drop function if exists public.billing_dispute_transfer_finish(uuid, boolean, text, text, bigint);
drop function if exists public.billing_dispute_transfer_finish(uuid, boolean, text, text);
drop function if exists public.billing_dispute_transfer_next(uuid, text, boolean);
drop function if exists public.billing_dispute_transfer_gap(uuid);
drop table if exists public.billing_dispute_transfers;
drop index if exists public.billing_ledger_dispute;

notify pgrst, 'reload schema';
commit;
