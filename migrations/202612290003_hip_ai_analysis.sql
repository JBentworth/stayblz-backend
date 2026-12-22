-- Cached Gemini hip analysis. Additive. Not applied by deploy.
-- One row per cache key. A missing table is ignored and the live call still answers.
-- Safe to re-run.

begin;

create table if not exists public.hip_ai_analysis (
  cache_key text primary key check (char_length(cache_key) between 8 and 240),
  hip_id uuid,
  sale_id uuid,
  hip text check (hip is null or char_length(hip) <= 20),
  payload jsonb not null,
  model text check (model is null or char_length(model) <= 80),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists hip_ai_analysis_expires
  on public.hip_ai_analysis (expires_at);

create index if not exists hip_ai_analysis_hip
  on public.hip_ai_analysis (hip_id)
  where hip_id is not null;

alter table public.hip_ai_analysis enable row level security;
revoke all on public.hip_ai_analysis from public, anon, authenticated;
grant select, insert, update, delete on public.hip_ai_analysis to service_role;

notify pgrst, 'reload schema';
commit;
