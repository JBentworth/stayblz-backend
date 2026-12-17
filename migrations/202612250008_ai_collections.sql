-- Collections notes, promises, follow-ups, and autopilot settings for one stable.
-- Not applied by deploy. A person applies it by hand after FEATURE_AI_COLLECTIONS is reviewed.
-- Does not change billing_invoices. Imported and held invoices are honored when those columns exist.

create table public.billing_collection_settings (
  stable_id uuid primary key,
  autopilot boolean not null default false,
  include_imported boolean not null default false,
  include_held boolean not null default false,
  cadence_days integer[] not null default array[-3, 0, 7, 14, 30],
  quiet_start_hour smallint not null default 20 check (quiet_start_hour between 0 and 23),
  quiet_end_hour smallint not null default 8 check (quiet_end_hour between 0 and 23),
  updated_at timestamptz not null default now()
);

create table public.billing_collection_events (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  client_id uuid,
  invoice_id uuid,
  kind text not null check (kind in ('sent', 'opened', 'promised', 'paid', 'note', 'task', 'digest', 'snapshot')),
  channel text,
  amount_cents bigint,
  promised_on date,
  body text not null default '' check (length(body) <= 2000),
  created_by uuid,
  created_at timestamptz not null default now()
);

create index billing_collection_events_stable on public.billing_collection_events (stable_id, created_at desc);
