-- QueueFlow phase 1. Run once in the Supabase SQL editor.

-- Faster admin/customer lookups
create index if not exists qf_requests_lane_pending_idx on qf_requests (lane_id, processed, created_at);

-- Data retention: guest names/phones in qf_requests should not live forever.
create or replace function qf_purge_old_data() returns void language sql as $$
  delete from qf_requests where created_at < now() - interval '1 day';
  delete from qf_lanes    where updated_at < now() - interval '2 days';
$$;

-- Schedule it daily if the pg_cron extension is enabled:
-- select cron.schedule('qf-purge', '0 3 * * *', 'select qf_purge_old_data()');

-- NOT done yet (phase 1b): enabling RLS with admin-token RPC functions so that only the lane
-- owner can write qf_lanes and read qf_requests. Until then, treat lane codes as semi-public.
