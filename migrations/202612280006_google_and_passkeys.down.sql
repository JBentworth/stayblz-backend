-- Drops Google links, passkeys, and WebAuthn challenges only.
-- Apply only after this API is no longer deployed, and only with approval.
-- It does not delete accounts, passwords, or sessions.

begin;

drop table if exists public.webauthn_challenges;
drop table if exists public.account_passkeys;
drop table if exists public.account_google_links;

notify pgrst, 'reload schema';
commit;
