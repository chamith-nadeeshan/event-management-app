-- Organizer gallery (PRD 5.6, 8 "gallery browsing, delete"). Depends on
-- 20261209030000_storage_retention.
--
-- The app calls the web API (web/src/app/api/events/[id]/photos) with the
-- organizer's Supabase access token; the API calls these functions as that
-- user, so auth.uid() is the organizer, then signs short-lived R2 URLs for
-- the keys returned. R2 credentials never leave the web server.

-- Ready photos of one of the caller's events, newest first, optionally for
-- one guest. Keyset pagination: pass the last row's completed_at and id.
create function public.list_event_media(
  p_event_id uuid,
  p_guest_id uuid default null,
  p_before_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 60
)
returns table (
  id uuid,
  guest_id uuid,
  guest_name text,
  completed_at timestamptz,
  width integer,
  height integer,
  mime_type text,
  stored_bytes bigint,
  original_key text,
  thumbnail_key text,
  optimized_key text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;
  if not exists (
    select 1 from public.events e
     where e.id = p_event_id and e.owner_user_id = (select auth.uid()) and e.status <> 'deleted'
  ) then
    raise exception 'EVENT_NOT_FOUND';
  end if;

  return query
    select m.id, m.guest_id, g.display_name, m.completed_at, m.width, m.height,
           m.mime_type, coalesce(m.stored_bytes, m.byte_size),
           m.original_key, m.thumbnail_key, m.optimized_key
      from public.media_assets m
      left join public.event_guests g on g.id = m.guest_id
     where m.event_id = p_event_id
       and m.status = 'ready'
       and (p_guest_id is null or m.guest_id = p_guest_id)
       and (p_before_at is null
            or (m.completed_at, m.id) < (p_before_at, coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
     order by m.completed_at desc, m.id desc
     limit greatest(1, least(p_limit, 200));
end;
$$;

-- Deletes one photo of the caller's event and returns its object keys; the
-- API then deletes the objects in R2. The guest's slot is freed.
create function public.delete_event_media(p_media_id uuid)
returns table (original_key text, thumbnail_key text, optimized_key text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;

  return query
    delete from public.media_assets m
     using public.events e
     where m.id = p_media_id
       and e.id = m.event_id
       and e.owner_user_id = (select auth.uid())
       and m.status = 'ready'
    returning m.original_key, m.thumbnail_key, m.optimized_key;
  if not found then
    raise exception 'PHOTO_NOT_FOUND';
  end if;
end;
$$;

create index media_assets_gallery_idx
  on public.media_assets (event_id, completed_at desc, id desc)
  where status = 'ready';

revoke execute on function public.list_event_media(uuid, uuid, timestamptz, uuid, integer) from public, anon;
grant execute on function public.list_event_media(uuid, uuid, timestamptz, uuid, integer) to authenticated;
revoke execute on function public.delete_event_media(uuid) from public, anon;
grant execute on function public.delete_event_media(uuid) to authenticated;
