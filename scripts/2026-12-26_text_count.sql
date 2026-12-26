-- Counting how kill dates get asked for (Charlie, 2026-12-26: "Yes, count first").
-- Thirty days of counting before any AI is built. Plan:
-- /mnt/project-files/text-booking/plan.md, step 1.
--
-- NOT YET APPLIED. Run it on Charlie's go and BEFORE the app that uses it is
-- merged: a new booking carries came_in_by and is refused without the column.
--
--   harvest_appointments.came_in_by   how the booking reached us, tapped at booking
--   sms_log.asked_for_date            did this incoming text ask for a kill date
--                                     (null = nobody has said yet)
-- Both start empty. No existing row is changed.
alter table public.harvest_appointments
  add column if not exists came_in_by text
  constraint harvest_appointments_came_in_by_chk
  check (came_in_by in ('phone', 'text', 'walk_in', 'online', 'own'));

alter table public.sms_log
  add column if not exists asked_for_date boolean;

comment on column public.harvest_appointments.came_in_by is
  'How the booking reached us: phone, text, walk_in, online, or own (our own animals). Null on bookings made before this was asked.';
comment on column public.sms_log.asked_for_date is
  'Incoming texts: true if it asked for a kill date, false if not, null until the desk says.';

-- Rollback (take the app back first):
--   alter table public.harvest_appointments drop column if exists came_in_by;
--   alter table public.sms_log drop column if exists asked_for_date;
