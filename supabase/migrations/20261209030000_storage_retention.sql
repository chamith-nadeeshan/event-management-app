-- Storage savings and Free-plan media deletion. Depends on 20261209020000_media_assets.
--
-- 1. Duplicate photos: each ready photo stores the SHA-256 of its stored
--    original; the same photo can't be stored twice in one event.
-- 2. stored_bytes: size after lossless slimming (byte_size is what the guest
--    uploaded).
-- 3. Free-plan deletion (PRD addendum: "permanently deleted 7 days after the
--    event ends"). A scheduled job (web/src/app/api/cron/retention) claims
--    events past scheduled_deletion_at, deletes everything under
--    events/<id>/ in R2, then calls finish_event_media_deletion. Paid events
--    have no scheduled_deletion_at and are never claimed. Each step re-checks
--    the deadline (PRD: "re-check current entitlement immediately before
--    deleting"), so an upgrade that clears it stops the deletion.
-- 4. Abandoned uploads: reservations that expired over an hour ago are handed
--    to the same job, which deletes any bytes that reached R2.

alter table public.media_assets
  add column checksum text,
  add column stored_bytes bigint;

create unique index media_assets_event_checksum_key
  on public.media_assets (event_id, checksum)
  where status = 'ready';

alter table public.events
  add column deletion_started_at timestamptz,
  add column media_deleted_at timestamptz;

-- ---------------------------------------------------------------------------
-- mark_media_ready now records the checksum and stored size, refuses
-- duplicates and refuses events already past their deletion date (an upload
-- reserved before the deadline must not land after the clean-up).

drop function public.mark_media_ready(uuid, integer, integer);

create function public.mark_media_ready(
  p_media_id uuid,
  p_width integer,
  p_height integer,
  p_checksum text,
  p_stored_bytes bigint
)
returns table (thumbnail_key text, optimized_key text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_checksum !~ '^[0-9a-f]{64}$' or p_stored_bytes is null or p_stored_bytes < 1 then
    raise exception 'INVALID_ARGUMENT';
  end if;

  if exists (
    select 1 from public.media_assets m
      join public.events e on e.id = m.event_id
     where m.id = p_media_id
       and (e.media_deleted_at is not null
            or e.deletion_started_at is not null
            or (e.scheduled_deletion_at is not null and e.scheduled_deletion_at <= now()))
  ) then
    raise exception 'EVENT_UNAVAILABLE';
  end if;

  begin
    return query
      update public.media_assets m
         set status = 'ready',
             width = p_width,
             height = p_height,
             checksum = p_checksum,
             stored_bytes = p_stored_bytes,
             thumbnail_key = public.media_key(m.event_id, m.id, 'thumbnails', 'webp'),
             optimized_key = public.media_key(m.event_id, m.id, 'optimized', 'webp'),
             reserved_until = null,
             completed_at = now()
       where m.id = p_media_id
         and m.status = 'pending'
      returning m.thumbnail_key, m.optimized_key;
  exception when unique_violation then
    raise exception 'DUPLICATE_PHOTO';
  end;
  if not found then
    raise exception 'UPLOAD_EXPIRED';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Retention job.

-- Free events past their deadline whose media hasn't been deleted. Marks
-- them as started (new uploads are refused from here) and skips rows another
-- run holds.
create function public.claim_expired_events(p_limit integer default 20)
returns table (event_id uuid)
language sql
volatile
security definer
set search_path = ''
as $$
  update public.events e
     set deletion_started_at = now()
   where e.id in (
     select x.id from public.events x
      where x.retention_days is not null
        and x.scheduled_deletion_at is not null
        and x.scheduled_deletion_at <= now()
        and x.media_deleted_at is null
        -- a run that crashed mid-way is retried after an hour
        and (x.deletion_started_at is null or x.deletion_started_at < now() - interval '1 hour')
      order by x.scheduled_deletion_at
      limit greatest(1, least(p_limit, 100))
      for update skip locked)
  returning e.id;
$$;

-- After the job deleted events/<id>/ in R2: drop the media rows and record
-- the deletion. The event itself stays (archived) so the organizer can see
-- what happened; its guest link stops working.
create function public.finish_event_media_deletion(p_event_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform 1 from public.events e
   where e.id = p_event_id
     and e.deletion_started_at is not null
     and e.scheduled_deletion_at is not null
     and e.scheduled_deletion_at <= now()
     and e.media_deleted_at is null
     for update;
  if not found then
    raise exception 'NOT_DUE';
  end if;

  delete from public.media_assets where event_id = p_event_id;
  update public.events
     set media_deleted_at = now(),
         status = case when status = 'deleted' then status else 'archived' end
   where id = p_event_id;
end;
$$;

-- Reservations that expired more than an hour ago. The job deletes their
-- objects (if the bytes ever arrived) and then marks them failed.
create function public.list_abandoned_uploads(p_limit integer default 200)
returns table (media_id uuid, original_key text)
language sql
stable
security definer
set search_path = ''
as $$
  select m.id, m.original_key
    from public.media_assets m
   where m.status = 'pending'
     and m.reserved_until < now() - interval '1 hour'
   order by m.reserved_until
   limit greatest(1, least(p_limit, 1000));
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.mark_media_ready(uuid, integer, integer, text, bigint)',
    'public.claim_expired_events(integer)',
    'public.finish_event_media_deletion(uuid)',
    'public.list_abandoned_uploads(integer)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

-- New uploads also stop once deletion has started.
create or replace function public.resolve_guest(p_code text, p_token text)
returns table (guest_id uuid, event_id uuid, event_status text, scheduled_deletion_at timestamptz,
               photos_per_guest integer)
language sql
stable
security definer
set search_path = ''
as $$
  select g.id, e.id, e.status,
         case when e.deletion_started_at is not null or e.media_deleted_at is not null
              then '-infinity'::timestamptz else e.scheduled_deletion_at end,
         p.photos_per_guest
    from public.event_guests g
    join public.events e on e.id = g.event_id
    join public.plans p on p.code = e.plan_code
   where e.access_code = p_code
     and g.session_token_hash = public.hash_guest_token(p_token)
     and g.status = 'active';
$$;
