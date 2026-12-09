-- Explicit table privileges for the Data API roles.
--
-- Newer Supabase projects no longer grant SELECT on new public tables to
-- anon/authenticated by default, so the earlier migrations' RLS policies were
-- never reached ("permission denied for table ..."). RLS still decides which
-- rows each role sees; these grants only let the policies apply.
-- Writes stay revoked: events are created through public.create_event().

grant usage on schema public to anon, authenticated;

-- Package catalog: readable before sign-in (policy: active rows only).
grant select on public.plans, public.plan_addons to anon, authenticated;

-- Owner-only rows (policies: id = auth.uid() / owner_user_id = auth.uid()).
grant select on public.profiles to authenticated;
grant select on public.events to authenticated;
