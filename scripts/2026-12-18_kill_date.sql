-- ─────────────────────────────────────────────────────────────────────────────
-- Projected kill date per booking, phase 1 (staff only).
--
-- Charlie, 2026-12-18: "1b 2a 3a", "On 2 we need to go to biggest constraint so
-- could be freezer could be smokehouse", "Keep the slot", "Build phase one".
-- Plan: kill-date/plan.md in the project folder. Model: lib/killDate.ts.
--
-- 1. capacity_settings: the limits the date rule checks. All nullable with no
--    default: a blank column means "use the app's default" (lib/killDate.ts
--    KILL_DATE_DEFAULTS), so nothing changes for the existing settings row.
-- 2. harvest_appointments: where the nightly run saves each booking's projected
--    kill day, so a later phase can see when a date moved. The staff pages work
--    the dates out live and do not read these.
-- 3. harvest_log.cut_at already exists (never filled). The app now stamps it
--    when the scanner pulls a carcass off the rail. No schema change for that.
--
-- Additive only. Rollback: the drop statements at the bottom (commented out).
-- With the columns gone the settings form says "not set up", the pages fall
-- back to defaults, and the nightly run reports the missing columns.
-- ─────────────────────────────────────────────────────────────────────────────

begin;

alter table public.capacity_settings
  add column if not exists beef_head_per_kill_day  integer,
  add column if not exists small_head_per_kill_day integer,
  add column if not exists beef_kill_weekdays      integer[],
  add column if not exists small_kill_weekdays     integer[],
  add column if not exists cut_weekdays            integer[],
  add column if not exists hang_days               jsonb,
  add column if not exists cut_hcw_lbs_per_week    numeric,
  add column if not exists packed_to_hcw           numeric,
  add column if not exists avg_box_lbs             numeric,
  add column if not exists truck_runs_per_week     numeric,
  add column if not exists boxes_per_pallet        integer,
  add column if not exists pallets_per_truck       integer,
  add column if not exists loadout_racks           integer,
  add column if not exists boxes_per_rack          integer,
  add column if not exists local_turns_per_week    numeric,
  add column if not exists retail_racks            integer,
  add column if not exists va_pack_lbs_per_week    numeric,
  add column if not exists va_share                numeric,
  add column if not exists va_max_days             integer;

alter table public.harvest_appointments
  add column if not exists projected_kill_date date,
  add column if not exists projected_cut_date  date,
  add column if not exists projected_held_by   text,
  add column if not exists projected_card_in   boolean,
  add column if not exists projected_at        timestamptz;

commit;

-- Rollback:
-- begin;
-- alter table public.harvest_appointments
--   drop column if exists projected_kill_date, drop column if exists projected_cut_date,
--   drop column if exists projected_held_by,   drop column if exists projected_card_in,
--   drop column if exists projected_at;
-- alter table public.capacity_settings
--   drop column if exists beef_head_per_kill_day, drop column if exists small_head_per_kill_day,
--   drop column if exists beef_kill_weekdays,     drop column if exists small_kill_weekdays,
--   drop column if exists cut_weekdays,           drop column if exists hang_days,
--   drop column if exists cut_hcw_lbs_per_week,   drop column if exists packed_to_hcw,
--   drop column if exists avg_box_lbs,            drop column if exists truck_runs_per_week,
--   drop column if exists boxes_per_pallet,       drop column if exists pallets_per_truck,
--   drop column if exists loadout_racks,          drop column if exists boxes_per_rack,
--   drop column if exists local_turns_per_week,   drop column if exists retail_racks,
--   drop column if exists va_pack_lbs_per_week,   drop column if exists va_share,
--   drop column if exists va_max_days;
-- commit;
