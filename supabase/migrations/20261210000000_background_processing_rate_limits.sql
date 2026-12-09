-- Background photo processing and rate limiting. Depends on
-- 20261209040000_organizer_gallery. Additive: the site deployed before it
-- keeps working. Run 20261210010000_join_server_only.sql only after the web
-- app that calls join_event from the server is deployed.
--
-- Processing: completeUpload (web/src/app/e/[code]/upload-actions.ts) checks
-- the file arrived, claims the upload and answers at once; the thumbnails,
-- slimming and duplicate check run after the response. The claim is recorded
-- here, so a run that dies (timeout, crash, deploy) is retried: by the guest's
-- page when it notices, and by the daily job. Three attempts, then it fails.

alter table public.media_assets
  add column processing_started_at timestamptz,
  add column processing_attempts integer not null default 0,
  add column failure_reason text;

-- Claims a pending upload for processing: first claim, or a retry when the
-- last attempt started more than p_stale_seconds ago. Keeps the reservation
-- (and so the guest's allowance) for an hour. Returns nothing if someone else
-- is processing it, it's done, or it's out of attempts.
create function public.claim_media_processing(p_media_id uuid, p_stale_seconds integer default 120)
returns table (media_id uuid, mime_type text, byte_size bigint, original_key text, attempt integer)
language sql
volatile
security definer
set search_path = ''
as $$
  update public.media_assets m
     set processing_started_at = now(),
         processing_attempts = m.processing_attempts + 1,
         reserved_until = greatest(m.reserved_until, now() + interval '1 hour')
   where m.id = p_media_id
     and m.status = 'pending'
     and m.processing_attempts < 3
     and (m.processing_started_at is null
          or m.processing_started_at < now() - make_interval(secs => greatest(p_stale_seconds, 30)))
  returning m.id, m.mime_type, m.byte_size, m.original_key, m.processing_attempts;
$$;

-- An upload of the caller's guest session: where processing stands.
create function public.get_guest_upload_status(p_code text, p_token text, p_media_id uuid)
returns table (status text, failure_reason text, processing_started_at timestamptz, processing_attempts integer)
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
    select m.status, m.failure_reason, m.processing_started_at, m.processing_attempts
      from public.media_assets m
     where m.id = p_media_id and m.guest_id = v_guest.guest_id;
  if not found then
    raise exception 'UPLOAD_EXPIRED';
  end if;
end;
$$;

-- Replaces mark_media_failed(uuid): also records why (shown to the guest).
drop function public.mark_media_failed(uuid);
create function public.mark_media_failed(p_media_id uuid, p_reason text default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update public.media_assets
     set status = 'failed', reserved_until = null, completed_at = now(),
         failure_reason = left(p_reason, 64)
   where id = p_media_id and status = 'pending';
$$;

-- Uploads whose processing stalled (claimed, not finished, not being worked
-- on), for the daily job to retry.
create function public.list_stalled_processing(p_limit integer default 20)
returns table (media_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select m.id
    from public.media_assets m
   where m.status = 'pending'
     and m.processing_started_at < now() - interval '10 minutes'
   order by m.processing_started_at
   limit greatest(1, least(p_limit, 100));
$$;

-- Replaces list_abandoned_uploads: an upload that arrived (was claimed) is
-- retried, not deleted, until its attempts run out.
create or replace function public.list_abandoned_uploads(p_limit integer default 200)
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
     and (m.processing_started_at is null or m.processing_attempts >= 3)
   order by m.reserved_until
   limit greatest(1, least(p_limit, 1000));
$$;

-- ---------------------------------------------------------------------------
-- Rate limiting: fixed windows per bucket. Buckets are built by the web app
-- from hashed IP addresses (never raw IPs) and user ids.

create table public.rate_limits (
  bucket text not null,
  window_start timestamptz not null,
  hits integer not null default 1,
  primary key (bucket, window_start)
);
alter table public.rate_limits enable row level security;
revoke all on public.rate_limits from anon, authenticated;

-- Counts a hit; true while the bucket is within p_limit for the current
-- p_window_seconds window.
create function public.hit_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer)
returns boolean
language sql
volatile
security definer
set search_path = ''
as $$
  insert into public.rate_limits as r (bucket, window_start)
  values (
    left(p_bucket, 128),
    to_timestamp(floor(extract(epoch from now()) / greatest(p_window_seconds, 1)) * greatest(p_window_seconds, 1))
  )
  on conflict (bucket, window_start) do update set hits = r.hits + 1
  returning hits <= p_limit;
$$;

create function public.prune_rate_limits()
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  with gone as (
    delete from public.rate_limits where window_start < now() - interval '1 day' returning 1
  )
  select count(*)::integer from gone;
$$;

-- join_event becomes server-only in 20261210010000; let the server call it.
grant execute on function public.join_event(text, text, boolean) to service_role;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.claim_media_processing(uuid, integer)',
    'public.get_guest_upload_status(text, text, uuid)',
    'public.mark_media_failed(uuid, text)',
    'public.list_stalled_processing(integer)',
    'public.list_abandoned_uploads(integer)',
    'public.hit_rate_limit(text, integer, integer)',
    'public.prune_rate_limits()'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
grant select, insert, update, delete on public.rate_limits to service_role;
