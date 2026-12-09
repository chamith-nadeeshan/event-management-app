-- Packages, add-ons and events (PRD 5.2, 7, 10; retention from the PRD addendum).
--
-- Prices are the PRD's launch hypotheses, stored here so they can change
-- without an app release. Amounts are integer minor units (cents).
-- Payments are not built yet: create_event only accepts free packages.

-- ---------------------------------------------------------------------------
-- Catalogue

create table public.plans (
  code text primary key,
  name text not null,
  description text not null default '',
  price_minor integer not null check (price_minor >= 0),
  currency char(3) not null default 'USD',
  guest_limit integer not null check (guest_limit > 0),
  photos_per_guest integer not null check (photos_per_guest > 0),
  retention_days integer check (retention_days > 0), -- null = kept until the owner deletes
  allows_addons boolean not null default true,
  sort_order integer not null default 0,
  is_active boolean not null default true
);

create table public.plan_addons (
  code text primary key,
  name text not null,
  description text not null default '',
  price_minor integer not null check (price_minor >= 0),
  currency char(3) not null default 'USD',
  extra_guests integer not null default 0 check (extra_guests >= 0),
  extra_photos integer not null default 0 check (extra_photos >= 0),
  extra_premium_designs integer not null default 0 check (extra_premium_designs >= 0),
  max_quantity integer not null default 10 check (max_quantity > 0),
  sort_order integer not null default 0,
  is_active boolean not null default true
);

insert into public.plans
  (code, name, description, price_minor, guest_limit, photos_per_guest,
   retention_days, allows_addons, sort_order)
values
  ('free', 'Free', 'Try it out with a small group.', 0, 5, 5, 7, false, 0),
  ('starter', 'Starter', 'Basic templates, digital PDF and ZIP download.', 999, 50, 10, null, true, 1),
  ('premium', 'Premium', 'All templates, editable album, digital and print export.', 1999, 150, 20, null, true, 2),
  ('luxury', 'Luxury', 'Everything in Premium plus advanced customisation.', 3999, 500, 30, null, true, 3);

insert into public.plan_addons
  (code, name, description, price_minor, extra_guests, extra_photos,
   extra_premium_designs, sort_order)
values
  ('guests_50', '+50 guests', 'Raise the guest limit by 50.', 500, 50, 0, 0, 0),
  ('photos_500', '+500 photos', 'Raise the event photo allowance by 500.', 300, 0, 500, 0, 1),
  ('premium_design', 'Extra premium design', 'One additional premium album template.', 500, 0, 0, 1, 2);

-- Anyone may read the active catalogue (it is shown before sign-in on web).
alter table public.plans enable row level security;
alter table public.plan_addons enable row level security;

create policy "Active plans are public"
  on public.plans for select to anon, authenticated using (is_active);
create policy "Active add-ons are public"
  on public.plan_addons for select to anon, authenticated using (is_active);

revoke insert, update, delete on public.plans, public.plan_addons from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Events

create table public.events (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  event_type text not null check (event_type in (
    'wedding', 'birthday', 'anniversary', 'graduation', 'corporate',
    'family_gathering', 'other')),
  description text check (char_length(description) <= 1000),
  location_text text check (char_length(location_text) <= 200),
  starts_at timestamptz not null,               -- UTC
  ends_at timestamptz not null,                 -- UTC
  timezone text not null,                       -- IANA name, used for display
  status text not null check (status in (
    'draft', 'awaiting_payment', 'scheduled', 'open', 'paused', 'closed',
    'archived', 'deleted')),
  plan_code text not null references public.plans (code),
  total_minor integer not null check (total_minor >= 0), -- price at creation
  currency char(3) not null,
  retention_days integer,                       -- snapshot of the plan rule
  scheduled_deletion_at timestamptz,            -- ends_at + retention_days
  retention_notice_acknowledged_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at)
);

create index events_owner_user_id_idx on public.events (owner_user_id, starts_at desc);

create trigger events_set_updated_at
  before update on public.events
  for each row execute function public.set_updated_at();

-- Owners read their own events. Writes go through create_event only, so the
-- package, price and status are always set by the server.
alter table public.events enable row level security;

create policy "Owners can read their events"
  on public.events for select to authenticated
  using ((select auth.uid()) = owner_user_id);

revoke insert, update, delete on public.events from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Functions

-- IANA timezone names the server accepts, for the app's timezone picker.
create function public.list_timezones()
returns setof text
language sql
stable
set search_path = ''
as $$
  select name
  from pg_catalog.pg_timezone_names
  where name ~ '^(Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific)/'
     or name = 'UTC'
  order by name;
$$;

revoke execute on function public.list_timezones() from public;
grant execute on function public.list_timezones() to anon, authenticated;

-- Creates an event for the signed-in user. Start and end are wall-clock times
-- in p_timezone; the server converts them to UTC. Errors are raised with a
-- stable code as the message (see the app's EventsRepository).
create function public.create_event(
  p_name text,
  p_event_type text,
  p_starts_local timestamp,
  p_ends_local timestamp,
  p_timezone text,
  p_plan_code text,
  p_location text default null,
  p_description text default null,
  p_retention_acknowledged boolean default false
)
returns public.events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_plan public.plans;
  v_starts timestamptz;
  v_ends timestamptz;
  v_event public.events;
begin
  if v_user is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;

  if char_length(btrim(coalesce(p_name, ''))) not between 1 and 120 then
    raise exception 'INVALID_NAME';
  end if;

  if p_event_type is null or p_event_type not in (
    'wedding', 'birthday', 'anniversary', 'graduation', 'corporate',
    'family_gathering', 'other') then
    raise exception 'INVALID_EVENT_TYPE';
  end if;

  if char_length(coalesce(p_location, '')) > 200
     or char_length(coalesce(p_description, '')) > 1000 then
    raise exception 'TEXT_TOO_LONG';
  end if;

  if not exists (select 1 from public.list_timezones() as tz where tz = p_timezone) then
    raise exception 'INVALID_TIMEZONE';
  end if;

  v_starts := p_starts_local at time zone p_timezone;
  v_ends := p_ends_local at time zone p_timezone;
  if v_ends <= v_starts then
    raise exception 'END_BEFORE_START';
  end if;
  if v_ends <= now() then
    raise exception 'EVENT_IN_PAST';
  end if;

  select * into v_plan
  from public.plans
  where code = p_plan_code and is_active;
  if not found then
    raise exception 'PLAN_NOT_FOUND';
  end if;

  -- Checkout is not built yet (PRD 5.9: paid entitlements only after a
  -- confirmed payment). Remove this when payments exist.
  if v_plan.price_minor > 0 then
    raise exception 'PAYMENT_NOT_AVAILABLE';
  end if;

  if v_plan.retention_days is not null and not coalesce(p_retention_acknowledged, false) then
    raise exception 'RETENTION_NOT_ACKNOWLEDGED';
  end if;

  insert into public.events (
    owner_user_id, name, event_type, description, location_text,
    starts_at, ends_at, timezone, status, plan_code, total_minor, currency,
    retention_days, scheduled_deletion_at, retention_notice_acknowledged_at
  )
  values (
    v_user,
    btrim(p_name),
    p_event_type,
    nullif(btrim(p_description), ''),
    nullif(btrim(p_location), ''),
    v_starts,
    v_ends,
    p_timezone,
    case when v_starts > now() then 'scheduled' else 'open' end,
    v_plan.code,
    v_plan.price_minor,
    v_plan.currency,
    v_plan.retention_days,
    case when v_plan.retention_days is not null
      then v_ends + make_interval(days => v_plan.retention_days) end,
    case when v_plan.retention_days is not null then now() end
  )
  returning * into v_event;

  return v_event;
end;
$$;

revoke execute on function public.create_event(
  text, text, timestamp, timestamp, text, text, text, text, boolean) from public, anon;
grant execute on function public.create_event(
  text, text, timestamp, timestamp, text, text, text, text, boolean) to authenticated;

-- The caller's events with start/end as wall-clock times in each event's own
-- timezone (PRD 5.2). Runs as the caller, so RLS applies.
create function public.list_my_events()
returns table (
  id uuid,
  name text,
  event_type text,
  status text,
  plan_code text,
  timezone text,
  starts_local timestamp,
  ends_local timestamp,
  scheduled_deletion_local timestamp,
  total_minor integer,
  currency char(3)
)
language sql
stable
set search_path = ''
as $$
  select
    e.id, e.name, e.event_type, e.status, e.plan_code, e.timezone,
    e.starts_at at time zone e.timezone,
    e.ends_at at time zone e.timezone,
    e.scheduled_deletion_at at time zone e.timezone,
    e.total_minor, e.currency
  from public.events e
  where e.owner_user_id = (select auth.uid())
    and e.status <> 'deleted'
  order by e.starts_at desc;
$$;

revoke execute on function public.list_my_events() from public, anon;
grant execute on function public.list_my_events() to authenticated;
