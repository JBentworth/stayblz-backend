-- Google links and WebAuthn passkeys. Additive. Not applied by deploy.
-- A passkey row stores a public key only. Stayblz does not store a face image, a face template, or a fingerprint.
-- The API stays off until FEATURE_GOOGLE_SIGNIN or FEATURE_PASSKEYS is exactly on.
begin;

create table if not exists public.account_google_links (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  google_sub text not null unique check (char_length(google_sub) between 1 and 255),
  email text not null check (char_length(email) between 3 and 254),
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);

create index if not exists account_google_links_account on public.account_google_links (account_id);

create table if not exists public.account_passkeys (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  credential_id text not null unique check (char_length(credential_id) between 16 and 1024),
  public_key text not null check (char_length(public_key) between 16 and 4096),
  counter bigint not null default 0 check (counter >= 0),
  transports text[] not null default '{}',
  name text not null default '' check (char_length(name) <= 80),
  aaguid text not null default '' check (char_length(aaguid) <= 80),
  device_type text not null default '' check (char_length(device_type) <= 40),
  backed_up boolean not null default false,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create index if not exists account_passkeys_account on public.account_passkeys (account_id, created_at desc);

create table if not exists public.webauthn_challenges (
  id uuid primary key default gen_random_uuid(),
  account_id uuid references public.accounts(id) on delete cascade,
  kind text not null check (kind in ('register', 'login')),
  challenge text not null unique check (char_length(challenge) between 16 and 256),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists webauthn_challenges_expires on public.webauthn_challenges (expires_at);

alter table public.account_google_links enable row level security;
alter table public.account_passkeys enable row level security;
alter table public.webauthn_challenges enable row level security;
revoke all on public.account_google_links, public.account_passkeys, public.webauthn_challenges from public, anon, authenticated;
grant select, insert, update, delete on public.account_google_links, public.account_passkeys, public.webauthn_challenges to service_role;

notify pgrst, 'reload schema';
commit;
