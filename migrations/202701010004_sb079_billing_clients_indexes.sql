-- LOCAL until applied by hand. Apply after 202701010002_repro_boarding_stays.sql.
-- SB-079: additive read indexes for the Barn Office Clients list and client detail.
-- GET /api/workspace/billing/clients reads billing_invoices by stable_id where status = 'open'.
-- GET /api/workspace/billing/clients/:id reads billing_horse_owners by client_id and stable_id,
-- billing_charges by stable_id, client_id, and status = 'unbilled', and billing_stable_invoices
-- reads billing_invoices by stable_id and client_id ordered by created_at desc.
-- decorateClients matches accounts through billing_user_contacts_json on lower(email).
-- The API returns the same answers before this file is applied. Deploy does not apply it.
-- Not CONCURRENTLY: the file runs inside one transaction, like the other index migrations.
-- Safe to re-run. Removes no data.

begin;

create index if not exists billing_invoices_stable_open
  on public.billing_invoices (stable_id)
  where status = 'open';

create index if not exists billing_invoices_stable_client_created
  on public.billing_invoices (stable_id, client_id, created_at desc);

create index if not exists billing_horse_owners_client_stable
  on public.billing_horse_owners (client_id, stable_id);

create index if not exists billing_charges_stable_client_status
  on public.billing_charges (stable_id, client_id, status);

create index if not exists accounts_lower_email
  on public.accounts (lower(email));

commit;
