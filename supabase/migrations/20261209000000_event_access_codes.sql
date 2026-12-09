-- Guest access links (PRD 5.3): one unguessable code per event, shared as a
-- link and QR code (https://<site>/e/<code>). Depends on 20261208010000_events.
--
-- Deviation from PRD 7 ("store only a hash of event access tokens"): the code
-- is stored as-is so the organizer can show the same QR again at any time.
-- It is readable only by the event's owner (events RLS); a leaked code is
-- handled by rotate_event_access_code(), which makes the old link stop working.

-- A v4 UUID's 122 random bits as 22 URL-safe characters (base64url).
create function public.new_event_access_code()
returns text
language sql
volatile
set search_path = ''
as $$
  select translate(
    rtrim(encode(uuid_send(gen_random_uuid()), 'base64'), '='),
    '+/', '-_');
$$;

revoke execute on function public.new_event_access_code() from public, anon, authenticated;

-- Existing events get a code each (the volatile default runs per row).
alter table public.events
  add column access_code text not null default public.new_event_access_code(),
  add column access_code_rotated_at timestamptz,
  add constraint events_access_code_key unique (access_code);

-- ---------------------------------------------------------------------------
-- Organizer: replace the code. The old link and QR stop working at once.

create function public.rotate_event_access_code(p_event_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_code text;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;

  update public.events
     set access_code = public.new_event_access_code(),
         access_code_rotated_at = now()
   where id = p_event_id
     and owner_user_id = v_uid
     and status <> 'deleted'
  returning access_code into v_code;

  if v_code is null then
    raise exception 'EVENT_NOT_FOUND';
  end if;
  return v_code;
end;
$$;

revoke execute on function public.rotate_event_access_code(uuid) from public, anon;
grant execute on function public.rotate_event_access_code(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Guest landing page: what a valid link may reveal (PRD 5.4) and nothing
-- else; no owner, price or gallery. Returns no row for an unknown or replaced
-- code, an event that isn't live yet (draft / awaiting payment), an archived
-- or deleted event, or a Free event past its deletion date.

create function public.get_guest_event(p_code text)
returns table (
  name text,
  event_type text,
  description text,
  location_text text,
  timezone text,
  starts_local timestamp,
  ends_local timestamp,
  status text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    e.name, e.event_type, e.description, e.location_text, e.timezone,
    e.starts_at at time zone e.timezone,
    e.ends_at at time zone e.timezone,
    e.status
  from public.events e
  where e.access_code = p_code
    and e.status in ('scheduled', 'open', 'paused', 'closed')
    and (e.scheduled_deletion_at is null or e.scheduled_deletion_at > now());
$$;

revoke execute on function public.get_guest_event(text) from public;
grant execute on function public.get_guest_event(text) to anon, authenticated;
