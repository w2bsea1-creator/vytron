-- Vytron — GitHub Actions engine schema
--
-- The Vercel dashboard and the GitHub Actions runner both talk to this database
-- with the service-role key, so every table is locked down with RLS and no
-- policies: anon/authenticated clients get nothing, service_role bypasses RLS.

create extension if not exists pgcrypto;

/* --------------------------------------------------------------------- jobs */

create table if not exists public.vytron_jobs (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  url          text not null,
  kind         text not null default 'auto',      -- auto | media | torrent | direct
  status       text not null default 'queued',    -- queued | downloading | complete | error | canceled
  stage        text,                              -- metadata | download | mux | upload
  title        text,
  extractor    text,
  duration     integer,
  thumbnail    text,
  options      jsonb not null default '{}'::jsonb,
  progress     jsonb not null default '{}'::jsonb,
  error        text,
  log_tail     jsonb not null default '[]'::jsonb,
  file         jsonb,                             -- { name, size, path }
  storage_path text,
  run_id       bigint,
  runner       text,                              -- github run url, for debugging
  started_at   timestamptz,
  finished_at  timestamptz
);

create index if not exists vytron_jobs_created_idx on public.vytron_jobs (created_at desc);
create index if not exists vytron_jobs_status_idx  on public.vytron_jobs (status, created_at);

/* -------------------------------------------------------------------- files */

create table if not exists public.vytron_files (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  modified   timestamptz not null default now(),
  job_id     uuid references public.vytron_jobs (id) on delete set null,
  name       text not null,
  path       text not null unique,                -- storage object path
  size       bigint not null default 0,
  mime       text
);

create index if not exists vytron_files_modified_idx on public.vytron_files (modified desc);

/* ----------------------------------------------------------------- settings */

create table if not exists public.vytron_settings (
  id          integer primary key default 1 check (id = 1),
  concurrency integer not null default 2,
  connections integer not null default 16,
  rate_limit  integer not null default 0,
  updated_at  timestamptz not null default now()
);

insert into public.vytron_settings (id) values (1) on conflict (id) do nothing;

/* ------------------------------------------------------------- updated_at */

create or replace function public.vytron_touch()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists vytron_jobs_touch on public.vytron_jobs;
create trigger vytron_jobs_touch
  before update on public.vytron_jobs
  for each row execute function public.vytron_touch();

/* -------------------------------------------------------------------- rls */

alter table public.vytron_jobs     enable row level security;
alter table public.vytron_files    enable row level security;
alter table public.vytron_settings enable row level security;

/* ---------------------------------------------------------------- storage */

insert into storage.buckets (id, name, public, file_size_limit)
values ('vytron', 'vytron', false, 1073741824)
on conflict (id) do nothing;

-- Optional: cookiejar used by the runner for sites that demand a login
-- (YouTube answers datacenter IPs with "Sign in to confirm you're not a bot").
alter table public.vytron_settings add column if not exists cookies text;
alter table public.vytron_settings add column if not exists cookies_updated_at timestamptz;
