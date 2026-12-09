-- Guest joining (PRD 5.4, 6.2). Depends on 20261209000000_event_access_codes.
--
-- A guest opens the event link, enters a display name and accepts the photo
-- notice; join_event() checks the event and its guest limit and returns a
-- random session token. The web app keeps the token in an httpOnly cookie;
-- only its SHA-256 hash is stored (PRD 7). Guests have no Supabase account:
-- every guest action goes through these security definer functions, which
-- take the token and check it.
--
-- Rules (decided 2026-12-09):
--   - Guests can join while the event is scheduled or open (not only once it
--     starts); paused, closed, archived and past-deletion events refuse.
--   - The organizer is not a guest and doesn't use a guest slot.
--   - A display name is enough; no email.
--   - The guest limit counts active guest records, never scans or page views.
--     Removing a guest frees the slot.

create table public.event_guests (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events (id) on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 60),
  session_token_hash text not null unique,      -- hex SHA-256 of the cookie token
  status text not null default 'active' check (status in ('active', 'removed')),
  privacy_accepted_at timestamptz not null,
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  removed_at timestamptz
);

create index event_guests_event_id_idx on public.event_guests (event_id, joined_at);

-- Organizers read the guests of their own events. The token hash is never
-- readable through the API. All writes go through the functions below.
alter table public.event_guests enable row level security;

create policy "Owners can read their event guests"
  on public.event_guests for select to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = event_guests.event_id
      and e.owner_user_id = (select auth.uid())
  ));

revoke all on public.event_guests from anon, authenticated;
grant select (id, event_id, display_name, status, privacy_accepted_at, joined_at, last_seen_at)
  on public.event_guests to authenticated;

create function public.hash_guest_token(p_token text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
$$;

revoke execute on function public.hash_guest_token(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Join. Locks the event row, so concurrent joins for the same event run one
-- at a time and the guest limit can't be overshot.

create function public.join_event(
  p_code text,
  p_display_name text,
  p_privacy_accepted boolean
)
returns table (
  guest_id uuid,
  session_token text,
  display_name text,
  photos_per_guest integer
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_event record;
  v_name text := btrim(coalesce(p_display_name, ''));
  v_active integer;
  v_token text;
  v_guest_id uuid;
begin
  select e.id, e.status, e.scheduled_deletion_at, p.guest_limit, p.photos_per_guest
    into v_event
    from public.events e
    join public.plans p on p.code = e.plan_code
   where e.access_code = p_code
     for update of e;

  if not found
     or v_event.status not in ('scheduled', 'open', 'paused', 'closed')
     or (v_event.scheduled_deletion_at is not null and v_event.scheduled_deletion_at <= now()) then
    raise exception 'EVENT_UNAVAILABLE';
  end if;
  if v_event.status = 'paused' then
    raise exception 'EVENT_PAUSED';
  end if;
  if v_event.status = 'closed' then
    raise exception 'EVENT_CLOSED';
  end if;

  if char_length(v_name) not between 1 and 60 then
    raise exception 'INVALID_NAME';
  end if;
  if not coalesce(p_privacy_accepted, false) then
    raise exception 'PRIVACY_NOT_ACCEPTED';
  end if;

  select count(*) into v_active
    from public.event_guests g
   where g.event_id = v_event.id and g.status = 'active';
  if v_active >= v_event.guest_limit then
    raise exception 'EVENT_FULL';
  end if;

  -- Two v4 UUIDs: 244 random bits, as 43 URL-safe characters.
  v_token := translate(
    rtrim(encode(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()), 'base64'), '='),
    '+/', '-_');

  insert into public.event_guests (event_id, display_name, session_token_hash, privacy_accepted_at)
  values (v_event.id, v_name, public.hash_guest_token(v_token), now())
  returning id into v_guest_id;

  return query select v_guest_id, v_token, v_name, v_event.photos_per_guest;
end;
$$;

revoke execute on function public.join_event(text, text, boolean) from public;
grant execute on function public.join_event(text, text, boolean) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Returning guest. The browser sends every guest token it holds; this returns
-- the one belonging to the event behind p_code, so a session survives the
-- organizer replacing the link. Removed guests come back with
-- status 'removed' so the page can say so. Refreshes last_seen_at at most
-- every 5 minutes.

create function public.get_guest_session(p_code text, p_tokens text[])
returns table (
  guest_id uuid,
  display_name text,
  status text,
  photos_per_guest integer
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_guest record;
begin
  if p_tokens is null or cardinality(p_tokens) = 0 or cardinality(p_tokens) > 20 then
    return;
  end if;

  select g.id, g.display_name, g.status, g.last_seen_at, p.photos_per_guest
    into v_guest
    from public.event_guests g
    join public.events e on e.id = g.event_id
    join public.plans p on p.code = e.plan_code
   where e.access_code = p_code
     and g.session_token_hash in (
       select public.hash_guest_token(t) from unnest(p_tokens) as t)
   order by g.joined_at desc
   limit 1;

  if not found then
    return;
  end if;

  if v_guest.status = 'active' and v_guest.last_seen_at < now() - interval '5 minutes' then
    update public.event_guests set last_seen_at = now() where id = v_guest.id;
  end if;

  return query select v_guest.id, v_guest.display_name, v_guest.status, v_guest.photos_per_guest;
end;
$$;

revoke execute on function public.get_guest_session(text, text[]) from public;
grant execute on function public.get_guest_session(text, text[]) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Organizer removes a guest (e.g. someone who shouldn't have the link). Frees
-- their slot; their session stops working.

create function public.remove_event_guest(p_guest_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;

  update public.event_guests g
     set status = 'removed', removed_at = now()
    from public.events e
   where g.id = p_guest_id
     and e.id = g.event_id
     and e.owner_user_id = v_uid
     and g.status = 'active';

  if not found then
    raise exception 'GUEST_NOT_FOUND';
  end if;
end;
$$;

revoke execute on function public.remove_event_guest(uuid) from public, anon;
grant execute on function public.remove_event_guest(uuid) to authenticated;
