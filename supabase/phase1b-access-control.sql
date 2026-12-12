-- QueueFlow phase 1b: access control. Run once in the Supabase SQL editor,
-- ONLY when you deploy the matching app version (older versions stop syncing).
create extension if not exists pgcrypto;
alter table qf_lanes add column if not exists admin_hash text;

-- Remove every old (open) policy, then lock both tables down.
do $$ declare r record; begin
  for r in select policyname, tablename from pg_policies
           where schemaname = 'public' and tablename in ('qf_lanes', 'qf_requests') loop
    execute format('drop policy %I on %I', r.policyname, r.tablename);
  end loop;
end $$;
alter table qf_lanes enable row level security;
alter table qf_requests enable row level security;
revoke all on qf_requests from anon;
revoke insert, update, delete on qf_lanes from anon;
create policy "lanes public read" on qf_lanes for select to anon using (true); -- public state only

create or replace function qf_is_admin(p_lane_id text, p_token text) returns boolean
language sql security definer set search_path = public, extensions as $$
  select exists (select 1 from qf_lanes where lane_id = p_lane_id
                 and admin_hash = encode(digest(p_token, 'sha256'), 'hex'));
$$;

-- The first publish claims the lane; later publishes need the same secret token.
create or replace function qf_publish_state(p_lane_id text, p_token text, p_state jsonb) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  if length(coalesce(p_token, '')) < 16 then raise exception 'bad_token'; end if;
  if not exists (select 1 from qf_lanes where lane_id = p_lane_id) then
    insert into qf_lanes (lane_id, state, updated_at, admin_hash)
    values (p_lane_id, p_state, now(), encode(digest(p_token, 'sha256'), 'hex'));
  elsif qf_is_admin(p_lane_id, p_token) then
    update qf_lanes set state = p_state, updated_at = now() where lane_id = p_lane_id;
  else
    raise exception 'not_allowed';
  end if;
end $$;

create or replace function qf_request_ticket(p_req_id text, p_lane_id text, p_client_id text, p_guest text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if length(p_guest) > 600 or not exists (select 1 from qf_lanes where lane_id = p_lane_id) then return; end if;
  insert into qf_requests (req_id, lane_id, req_type, client_id, guest_name, processed)
  values (p_req_id, p_lane_id, 'REQUEST_TICKET', p_client_id, p_guest, false) on conflict (req_id) do nothing;
end $$;

create or replace function qf_leave_queue(p_lane_id text, p_client_id text, p_req_id text) returns void
language sql security definer set search_path = public as $$
  insert into qf_requests (req_id, lane_id, req_type, client_id, processed)
  values (p_req_id, p_lane_id, 'LEAVE_QUEUE', p_client_id, false) on conflict (req_id) do nothing;
$$;

-- null = no such request, '' = waiting to be assigned, otherwise the ticket
create or replace function qf_get_ticket(p_req_id text) returns text
language sql security definer set search_path = public as $$
  select coalesce(ticket, '') from qf_requests where req_id = p_req_id;
$$;

create or replace function qf_fetch_requests(p_lane_id text, p_token text) returns setof qf_requests
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not qf_is_admin(p_lane_id, p_token) then raise exception 'not_allowed'; end if;
  return query select * from qf_requests where lane_id = p_lane_id and processed = false order by created_at;
end $$;

create or replace function qf_mark_request(p_lane_id text, p_token text, p_req_id text, p_ticket text) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not qf_is_admin(p_lane_id, p_token) then raise exception 'not_allowed'; end if;
  update qf_requests set processed = true, ticket = p_ticket where req_id = p_req_id and lane_id = p_lane_id;
end $$;

grant execute on function qf_publish_state, qf_request_ticket, qf_leave_queue, qf_get_ticket,
  qf_fetch_requests, qf_mark_request to anon;
revoke execute on function qf_is_admin from anon;
