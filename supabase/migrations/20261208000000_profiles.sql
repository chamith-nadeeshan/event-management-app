-- Organizer profiles (PRD 10: users.display_name + user_profiles).
-- One row per auth user, created by a trigger at sign-up from the display_name
-- the web and mobile sign-up forms send as user metadata.

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null
    check (char_length(btrim(display_name)) between 1 and 80),
  locale text,
  preferred_timezone text,           -- IANA name, e.g. 'Europe/London'
  country_code char(2),              -- ISO 3166-1 alpha-2
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.profiles is
  'Organizer profile; one row per auth.users row, created by on_auth_user_created.';

-- Row level security: a user can read and edit only their own profile.
-- There is no insert or delete policy: rows are created by the trigger below
-- and removed by the cascade when the auth user is deleted.
alter table public.profiles enable row level security;

create policy "Users can read their own profile"
  on public.profiles for select
  to authenticated
  using ((select auth.uid()) = id);

create policy "Users can update their own profile"
  on public.profiles for update
  to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- Only these columns are client-editable; id and timestamps are not.
revoke insert, update, delete on public.profiles from anon, authenticated;
grant update (display_name, locale, preferred_timezone, country_code)
  on public.profiles to authenticated;

-- Keep updated_at current.
create function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

-- Create the profile when an auth user is created. security definer because
-- the signing-up user has no insert grant on profiles. The name is sanitised
-- so a bad metadata value can never make sign-up itself fail.
create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    coalesce(
      nullif(left(btrim(new.raw_user_meta_data ->> 'display_name'), 80), ''),
      nullif(left(split_part(coalesce(new.email, ''), '@', 1), 80), ''),
      'Organizer'
    )
  );
  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Backfill users who signed up before this migration.
insert into public.profiles (id, display_name)
select
  u.id,
  coalesce(
    nullif(left(btrim(u.raw_user_meta_data ->> 'display_name'), 80), ''),
    nullif(left(split_part(coalesce(u.email, ''), '@', 1), 80), ''),
    'Organizer'
  )
from auth.users u
on conflict (id) do nothing;
