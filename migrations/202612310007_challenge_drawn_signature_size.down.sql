-- Restores the original 64 KB drawn-signature cap from 202612300004.
-- Fails if any stored signature is already longer than 65536 characters.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

alter table public.challenge_signatures
  drop constraint if exists challenge_signatures_signature_data_check;

alter table public.challenge_signatures
  add constraint challenge_signatures_signature_data_check
  check (char_length(signature_data) between 1 and 65536);

notify pgrst, 'reload schema';
commit;
