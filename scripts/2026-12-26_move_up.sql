-- "Move up if possible" on a booking (Charlie, 2026-12-26: "when we are booking
-- I think we should add a move forward if possible option? We get asked this so
-- much."). One yes/no column, same shape as kill_only / outdoor_kill / rush.
-- Every existing booking starts unticked. Nothing else changes.
--
-- Applied 2026-12-26 on Charlie's "Yes, add the field".
alter table public.harvest_appointments
  add column if not exists move_up boolean not null default false;

comment on column public.harvest_appointments.move_up is
  'Customer asked to be moved to an earlier kill day if one opens. Set at booking (staff form or portal).';

-- Rollback (deploy the app without the checkbox first, or a booking save that
-- carries move_up will be refused):
--   alter table public.harvest_appointments drop column if exists move_up;
