-- Guests join through the web server only, which rate-limits joins per
-- network. Run after the web app that calls join_event with the server key
-- (web/src/app/e/[code]/actions.ts) is deployed; before that, the live site's
-- joins would fail. Depends on 20261210000000_background_processing_rate_limits.

revoke execute on function public.join_event(text, text, boolean) from public, anon, authenticated;
grant execute on function public.join_event(text, text, boolean) to service_role;
