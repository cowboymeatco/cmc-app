-- ─────────────────────────────────────────────────────────────────────────────
-- Lockdown 0b: the tables the customer portal, the public cut form and the
-- scale kiosk read and write with the public (anon) key or a customer login.
--
-- NOT YET APPLIED. Run on Charlie's go, after 0a, and only after these
-- cmc-platform (portal / cut form) changes are live, or the portal breaks:
--   1. The booking calendar's "how full is each day" read
--      (harvest_appointments?select=harvest_date,species,head_count&harvest_date=...)
--      switches to rpc/portal_booked_counts(p_from, p_to), created below.
--      After this file a customer only sees their own bookings.
--   2. The server-side read of a submitted card with the public key
--      (cutting_instructions?select=data&id=eq.<id>, about 5 a day) switches
--      to rpc/cutting_instruction_by_id(p_id), created below, or to cmc-platform's
--      own service role key.
--   3. Portal "session by name" reads (processing_sessions?customer_name=..&session_date=..)
--      only return sessions linked to one of the customer's bookings. Sessions
--      with no linked_appointment_id stop showing. Check the portal page that uses it.
--
-- Rule after this file, for a signed-in portal customer: a row is visible if it
-- belongs to one of "my bookings" (portal_appointment_ids() below: bookings
-- where I am the producer, a listed customer, or the owner of a cut sheet linked
-- to it). Staff logins (customers.is_staff) see everything, as now.
-- The public key keeps only: the cut form (drafts, card insert, flavors,
-- upsells, active products), active PLUs and push requests for the scale
-- kiosk, open days and capacity settings for the booking page.
--
-- Left as is, flagged for Charlie (needs a cut form change to tighten):
--   cutting_instruction_drafts lets the public key read every draft. Its
--   update and delete need the read policy, so it can't simply be dropped.
--   The fix is to move the form's save/update/delete to RPCs keyed by draft id.
-- ─────────────────────────────────────────────────────────────────────────────

begin;

-- ── Helpers ─────────────────────────────────────────────────────────────────

create or replace function public.portal_appointment_ids()
returns setof text
language sql
stable
security definer
set search_path = public
as $$
  with me as (select public.current_customer_id() as cid)
  select a.id
  from public.harvest_appointments a, me
  where me.cid is not null
    and (
      a.producer_id = me.cid
      or (jsonb_typeof(a.customers) = 'array'
          and a.customers @> jsonb_build_array(jsonb_build_object('customer_id', me.cid::text)))
      or (jsonb_typeof(a.customers) = 'array' and exists (
            select 1
            from jsonb_array_elements(a.customers) c
            join public.cutting_instructions ci on ci.id = c->>'linked_cutting_instruction_id'
            where ci.customer_id = me.cid
               or ci.id in (select l.cutting_instruction_id::text
                            from public.cutting_instruction_contact_links l
                            where l.customer_id = me.cid)))
    )
$$;
revoke all on function public.portal_appointment_ids() from public, anon;
grant execute on function public.portal_appointment_ids() to authenticated;
comment on function public.portal_appointment_ids() is
  'Booking ids the signed-in portal customer may see. Used by RLS policies on portal-facing tables.';

-- Day totals for the booking calendar, without exposing who booked.
create or replace function public.portal_booked_counts(p_from date, p_to date)
returns table (harvest_date date, species text, head_count bigint)
language sql
stable
security definer
set search_path = public
as $$
  select a.harvest_date, a.species, sum(coalesce(a.head_count, 0))::bigint
  from public.harvest_appointments a
  where a.harvest_date between p_from and least(p_to, p_from + 400)
    and coalesce(a.status, '') not in ('cancelled', 'canceled')
  group by a.harvest_date, a.species
$$;
revoke all on function public.portal_booked_counts(date, date) from public;
grant execute on function public.portal_booked_counts(date, date) to anon, authenticated;

-- One submitted card by its id (the id is a random UUID the form just created).
create or replace function public.cutting_instruction_by_id(p_id text)
returns table (id text, species text, data jsonb)
language sql
stable
security definer
set search_path = public
as $$
  select ci.id, ci.species, ci.data from public.cutting_instructions ci where ci.id = p_id
$$;
revoke all on function public.cutting_instruction_by_id(text) from public;
grant execute on function public.cutting_instruction_by_id(text) to anon, authenticated;

-- ── Bookings ────────────────────────────────────────────────────────────────

drop policy if exists "public read write" on public.harvest_appointments;
revoke all on public.harvest_appointments from anon;
revoke insert, delete, truncate on public.harvest_appointments from authenticated;
create policy portal_read_own on public.harvest_appointments for select to authenticated
  using (public.is_staff() or id in (select public.portal_appointment_ids()));
create policy portal_update_own on public.harvest_appointments for update to authenticated
  using (public.is_staff() or id in (select public.portal_appointment_ids()))
  with check (public.is_staff() or id in (select public.portal_appointment_ids()));
-- No insert or delete for portal logins: bookings are created through cmc-app
-- (/book → /api/appointments, service role).

-- ── Records that hang off a booking ─────────────────────────────────────────

do $$
declare
  spec text[];
  specs text[][] := array[
    array['animal_receiving_log', 'appointment_id'],
    array['harvest_log',          'appointment_id'],
    array['cut_schedule_items',   'appointment_id'],
    array['animal_photos',        'appointment_id'],
    array['processing_sessions',  'linked_appointment_id'],
    array['processing_inputs',    'linked_appointment_id']
  ];
  pol record;
begin
  foreach spec slice 1 in array specs loop
    for pol in select policyname from pg_policies where schemaname = 'public' and tablename = spec[1] loop
      execute format('drop policy %I on public.%I', pol.policyname, spec[1]);
    end loop;
    execute format('alter table public.%I enable row level security', spec[1]);
    execute format('revoke all on public.%I from anon, authenticated', spec[1]);
    execute format('grant select on public.%I to authenticated', spec[1]);
    execute format(
      'create policy portal_read_own on public.%I for select to authenticated using (public.is_staff() or %I in (select public.portal_appointment_ids()))',
      spec[1], spec[2]);
  end loop;
end $$;

-- ── Cut sheets ──────────────────────────────────────────────────────────────

alter table public.cutting_instructions enable row level security;
revoke all on public.cutting_instructions from anon, authenticated;
grant insert on public.cutting_instructions to anon;
grant select, insert, update on public.cutting_instructions to authenticated;
-- The public cut form submits a card without a login.
create policy cut_form_submit on public.cutting_instructions for insert to anon
  with check (true);
create policy portal_insert on public.cutting_instructions for insert to authenticated
  with check (true);
create policy portal_read_own on public.cutting_instructions for select to authenticated
  using (
    public.is_staff()
    or customer_id = public.current_customer_id()
    or id in (select l.cutting_instruction_id::text from public.cutting_instruction_contact_links l
              where l.customer_id = public.current_customer_id())
  );
create policy portal_update_own on public.cutting_instructions for update to authenticated
  using (public.is_staff() or customer_id = public.current_customer_id())
  with check (public.is_staff() or customer_id = public.current_customer_id());

-- ── Portal shop orders ──────────────────────────────────────────────────────
-- orders / order_items / order_events already have owner policies (Aug 2026).
revoke all on public.orders, public.order_items, public.order_events from anon;

alter table public.retail_orders enable row level security;
alter table public.retail_order_items enable row level security;
revoke all on public.retail_orders, public.retail_order_items from anon, authenticated;
grant select, insert on public.retail_orders, public.retail_order_items to authenticated;
create policy portal_own on public.retail_orders for all to authenticated
  using (public.is_staff() or portal_order_id in (select o.id from public.orders o where o.customer_id = public.current_customer_id()))
  with check (public.is_staff() or portal_order_id in (select o.id from public.orders o where o.customer_id = public.current_customer_id()));
create policy portal_own on public.retail_order_items for all to authenticated
  using (public.is_staff() or order_id in (select r.id from public.retail_orders r))
  with check (public.is_staff() or order_id in (select r.id from public.retail_orders r));

-- ── Catalog and calendar (public read only) ─────────────────────────────────

alter table public.plu_items enable row level security;
revoke all on public.plu_items from anon, authenticated;
grant select on public.plu_items to anon, authenticated;
create policy public_read_active on public.plu_items for select to anon, authenticated
  using (coalesce(active, true));
alter view public.wizard_upsells_live set (security_invoker = true);

revoke insert, update, delete, truncate on public.products, public.wizard_flavors, public.wizard_upsells from anon, authenticated;

drop policy if exists "allow all" on public.capacity_settings;
revoke all on public.capacity_settings from anon, authenticated;
grant select on public.capacity_settings to anon, authenticated;
create policy public_read on public.capacity_settings for select to anon, authenticated using (true);

alter table public.schedule_blocked_dates enable row level security;
revoke all on public.schedule_blocked_dates from anon, authenticated;
grant select on public.schedule_blocked_dates to anon, authenticated;
create policy public_read on public.schedule_blocked_dates for select to anon, authenticated using (true);

-- Not seen from outside in the logs; cmc-app reads it with the service role.
drop policy if exists customer_name_aliases_read on public.customer_name_aliases;
revoke all on public.customer_name_aliases from anon, authenticated;

-- ── Scale kiosk (shop PC, scripts/kiosk/push.mjs) ───────────────────────────
-- Polls pending push requests and marks them done. It never creates or deletes
-- them (cmc-app does, with the service role). Next step: give the kiosk its own
-- key so this can close entirely.
drop policy if exists "ops full access" on public.scale_push_requests;
revoke all on public.scale_push_requests from anon, authenticated;
grant select, update on public.scale_push_requests to anon;
create policy kiosk_poll on public.scale_push_requests for select to anon using (true);
create policy kiosk_mark on public.scale_push_requests for update to anon using (true) with check (true);

-- ── New tables stop getting public grants by default ────────────────────────
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke execute on functions from anon, authenticated;

commit;
