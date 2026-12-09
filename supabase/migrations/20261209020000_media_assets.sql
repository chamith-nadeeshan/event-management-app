-- Guest photo uploads (PRD 5.5, addendum 5). Depends on 20261209010000_event_guests.
--
-- Photo bytes live in a private Cloudflare R2 bucket; this table holds the
-- object keys and metadata. Flow, driven by the web server (web/src/app/e/[code]):
--   1. reserve_guest_upload   checks the guest session, event status, file type
--                             and size and the guest's allowance, then reserves a
--                             slot (status 'pending' for 15 minutes) and returns
--                             the R2 key the server signs an upload URL for.
--   2. the browser PUTs the file straight to R2.
--   3. get_pending_guest_upload  confirms the reservation is the guest's and
--                             still valid; the server then checks the object,
--                             makes the thumbnail and optimized copies, and calls
--   4. mark_media_ready / mark_media_failed.
--
-- Every function here takes a guest session token or sets storage keys, so
-- they are callable by service_role only (the web server's secret key), never
-- by browsers. Object keys are always derived here from the event and photo
-- ids, never accepted from a caller.
--
-- Allowance: a guest's ready photos plus unexpired reservations can't exceed
-- the package's photos_per_guest. The guest row is locked while checking, so
-- parallel requests can't overshoot it. The event total is bounded by
-- guest_limit x photos_per_guest, and storage by that x 20 MB.
-- An upload already reserved can finish after the event is paused or closed
-- (PRD 6.4 grace period); new reservations are refused.

create table public.media_assets (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events (id) on delete cascade,
  guest_id uuid references public.event_guests (id) on delete cascade, -- null: organizer upload (later)
  status text not null default 'pending' check (status in ('pending', 'ready', 'failed')),
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png')),
  byte_size bigint not null check (byte_size between 1 and 20971520),     -- 20 MB
  original_key text not null unique,
  thumbnail_key text,
  optimized_key text,
  width integer,
  height integer,
  reserved_until timestamptz,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index media_assets_event_id_idx on public.media_assets (event_id, created_at);
create index media_assets_guest_id_idx on public.media_assets (guest_id, status);

-- No API access yet: guests go through the functions below and the organizer
-- gallery (next feature) will add an owner policy.
alter table public.media_assets enable row level security;
revoke all on public.media_assets from anon, authenticated;

-- The active guest behind a code and one of the browser's tokens.
create function public.resolve_guest(p_code text, p_token text)
returns table (guest_id uuid, event_id uuid, event_status text, scheduled_deletion_at timestamptz,
               photos_per_guest integer)
language sql
stable
security definer
set search_path = ''
as $$
  select g.id, e.id, e.status, e.scheduled_deletion_at, p.photos_per_guest
    from public.event_guests g
    join public.events e on e.id = g.event_id
    join public.plans p on p.code = e.plan_code
   where e.access_code = p_code
     and g.session_token_hash = public.hash_guest_token(p_token)
     and g.status = 'active';
$$;

revoke execute on function public.resolve_guest(text, text) from public, anon, authenticated;

create function public.media_key(p_event_id uuid, p_media_id uuid, p_kind text, p_ext text)
returns text
language sql
immutable
set search_path = ''
as $$
  select format('events/%s/%s/%s.%s', p_event_id, p_kind, p_media_id, p_ext);
$$;

revoke execute on function public.media_key(uuid, uuid, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. Reserve. With p_retry_id, renews that pending reservation (a retry after
-- a failed transfer) instead of taking another slot.

create function public.reserve_guest_upload(
  p_code text,
  p_token text,
  p_mime_type text,
  p_byte_size bigint,
  p_retry_id uuid default null
)
returns table (media_id uuid, original_key text, remaining integer)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_guest record;
  v_used integer;
  v_id uuid;
  v_key text;
  v_ext text := case p_mime_type when 'image/jpeg' then 'jpg' when 'image/png' then 'png' end;
begin
  select * into v_guest from public.resolve_guest(p_code, p_token);
  if not found then
    raise exception 'GUEST_SESSION_INVALID';
  end if;
  -- Serialise this guest's reservations.
  perform 1 from public.event_guests g where g.id = v_guest.guest_id for update;

  if v_guest.event_status = 'paused' then
    raise exception 'EVENT_PAUSED';
  elsif v_guest.event_status = 'closed' then
    raise exception 'EVENT_CLOSED';
  elsif v_guest.event_status not in ('scheduled', 'open')
     or (v_guest.scheduled_deletion_at is not null and v_guest.scheduled_deletion_at <= now()) then
    raise exception 'EVENT_UNAVAILABLE';
  end if;

  if v_ext is null then
    raise exception 'UNSUPPORTED_TYPE';
  end if;
  if p_byte_size is null or p_byte_size < 1 then
    raise exception 'EMPTY_FILE';
  end if;
  if p_byte_size > 20971520 then
    raise exception 'FILE_TOO_LARGE';
  end if;

  if p_retry_id is not null then
    update public.media_assets m
       set mime_type = p_mime_type,
           byte_size = p_byte_size,
           original_key = public.media_key(m.event_id, m.id, 'originals', v_ext),
           reserved_until = now() + interval '15 minutes'
     where m.id = p_retry_id
       and m.guest_id = v_guest.guest_id
       and m.status = 'pending'
       and m.reserved_until > now()
    returning m.id, m.original_key into v_id, v_key;
  end if;

  if v_id is null then
    select count(*) into v_used
      from public.media_assets m
     where m.guest_id = v_guest.guest_id
       and (m.status = 'ready' or (m.status = 'pending' and m.reserved_until > now()));
    if v_used >= v_guest.photos_per_guest then
      raise exception 'ALLOWANCE_USED';
    end if;

    v_id := gen_random_uuid();
    v_key := public.media_key(v_guest.event_id, v_id, 'originals', v_ext);
    insert into public.media_assets
      (id, event_id, guest_id, mime_type, byte_size, original_key, reserved_until)
    values
      (v_id, v_guest.event_id, v_guest.guest_id, p_mime_type, p_byte_size, v_key,
       now() + interval '15 minutes');
  end if;

  select v_guest.photos_per_guest - count(*) into v_used
    from public.media_assets m
   where m.guest_id = v_guest.guest_id
     and (m.status = 'ready' or (m.status = 'pending' and m.reserved_until > now()));

  return query select v_id, v_key, v_used;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Before processing: the reservation must be this guest's, pending and
-- unexpired (an expired slot may already have been given to another upload).

create function public.get_pending_guest_upload(p_code text, p_token text, p_media_id uuid)
returns table (media_id uuid, event_id uuid, mime_type text, byte_size bigint, original_key text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_guest record;
begin
  select * into v_guest from public.resolve_guest(p_code, p_token);
  if not found then
    raise exception 'GUEST_SESSION_INVALID';
  end if;

  return query
    select m.id, m.event_id, m.mime_type, m.byte_size, m.original_key
      from public.media_assets m
     where m.id = p_media_id
       and m.guest_id = v_guest.guest_id
       and m.status = 'pending'
       and m.reserved_until > now();
  if not found then
    raise exception 'UPLOAD_EXPIRED';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Outcome. Derivative keys are fixed here: thumbnails/ and optimized/,
-- WebP, next to the original.

create function public.mark_media_ready(p_media_id uuid, p_width integer, p_height integer)
returns table (thumbnail_key text, optimized_key text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  return query
    update public.media_assets m
       set status = 'ready',
           width = p_width,
           height = p_height,
           thumbnail_key = public.media_key(m.event_id, m.id, 'thumbnails', 'webp'),
           optimized_key = public.media_key(m.event_id, m.id, 'optimized', 'webp'),
           reserved_until = null,
           completed_at = now()
     where m.id = p_media_id
       and m.status = 'pending'
    returning m.thumbnail_key, m.optimized_key;
  if not found then
    raise exception 'UPLOAD_EXPIRED';
  end if;
end;
$$;

-- Frees the slot; the server deletes whatever it stored.
create function public.mark_media_failed(p_media_id uuid)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update public.media_assets
     set status = 'failed', reserved_until = null, completed_at = now()
   where id = p_media_id and status = 'pending';
$$;

-- ---------------------------------------------------------------------------
-- The guest's own photos (PRD 5.5: "Guest may view their own uploaded
-- photos and see remaining allowance").

create function public.list_guest_media(p_code text, p_token text)
returns table (media_id uuid, thumbnail_key text, created_at timestamptz, remaining integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_guest record;
  v_remaining integer;
begin
  select * into v_guest from public.resolve_guest(p_code, p_token);
  if not found then
    raise exception 'GUEST_SESSION_INVALID';
  end if;

  select v_guest.photos_per_guest - count(*) into v_remaining
    from public.media_assets m
   where m.guest_id = v_guest.guest_id
     and (m.status = 'ready' or (m.status = 'pending' and m.reserved_until > now()));

  return query
    select m.id, m.thumbnail_key, m.completed_at, v_remaining
      from public.media_assets m
     where m.guest_id = v_guest.guest_id and m.status = 'ready'
     order by m.completed_at desc;
  -- No photos yet: still report the allowance.
  if not found then
    return query select null::uuid, null::text, null::timestamptz, v_remaining;
  end if;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.reserve_guest_upload(text, text, text, bigint, uuid)',
    'public.get_pending_guest_upload(text, text, uuid)',
    'public.mark_media_ready(uuid, integer, integer)',
    'public.mark_media_failed(uuid)',
    'public.list_guest_media(text, text)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Organizer: guests with their photo counts (replaces reading event_guests
-- directly in the app).

create function public.list_event_guests(p_event_id uuid)
returns table (id uuid, display_name text, joined_at timestamptz, photo_count integer)
language sql
stable
security definer
set search_path = ''
as $$
  select g.id, g.display_name, g.joined_at,
         (select count(*)::integer from public.media_assets m
           where m.guest_id = g.id and m.status = 'ready')
    from public.event_guests g
    join public.events e on e.id = g.event_id
   where g.event_id = p_event_id
     and g.status = 'active'
     and e.owner_user_id = (select auth.uid())
   order by g.joined_at;
$$;

revoke execute on function public.list_event_guests(uuid) from public, anon;
grant execute on function public.list_event_guests(uuid) to authenticated;
