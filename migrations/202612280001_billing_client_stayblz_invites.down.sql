-- Removes barn-client Stayblz invites. Apply only after the API that reads these objects is no longer deployed.
drop function if exists public.billing_user_contacts_json(text, text);
drop table if exists public.billing_client_invites;
drop index if exists public.billing_clients_linked_user;
alter table public.billing_clients drop column if exists linked_user_id;
