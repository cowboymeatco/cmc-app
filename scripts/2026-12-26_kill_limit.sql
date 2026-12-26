-- Weekly kill limit in animal units, and the days open for kills.
--
-- Charlie, 2026-12-26: "15 units a week, and if we underperform then we roll
-- back. If we are ahead we roll forward. Still on Thursday for harvest but
-- expand into Friday if we need to", then "Yes, build it".
-- 1 beef = 3 hogs = 6 lambs (goats were already 6). Rules: lib/killWeek.ts.
--
-- capacity_settings only, one row (id = 1). No booking is touched.
--   weekly_unit_limit   new: units a week open to new bookings
--   open_kill_days      new: extra days opened by hand, {"2027-01-22": 5}
--                       = that Friday is open and adds 5 units to its week
--   beef_kill_weekdays, small_kill_weekdays
--                       already there, empty: Thursday for every animal
--   lambs_per_beef      5 -> 6
--
-- Row before (2026-12-26): lambs_per_beef 5, beef_kill_weekdays null,
-- small_kill_weekdays null, updated_at 2026-10-27 17:50:04.668+00.

alter table public.capacity_settings
  add column if not exists weekly_unit_limit numeric,
  add column if not exists open_kill_days    jsonb not null default '{}'::jsonb;

comment on column public.capacity_settings.weekly_unit_limit is
  'Animal units a week open to new bookings (1 beef = hogs_per_beef hogs = lambs_per_beef lambs).';
comment on column public.capacity_settings.open_kill_days is
  'Extra kill days opened by hand: date -> units that day adds to its week.';

update public.capacity_settings
   set weekly_unit_limit   = 15,
       lambs_per_beef      = 6,
       beef_kill_weekdays  = '{4}',
       small_kill_weekdays = '{4}'
 where id = 1;

-- Rollback:
--   update public.capacity_settings
--      set lambs_per_beef = 5, beef_kill_weekdays = null, small_kill_weekdays = null
--    where id = 1;
--   alter table public.capacity_settings
--     drop column if exists weekly_unit_limit, drop column if exists open_kill_days;
-- (Take the app and portal back first: both read these columns once merged.)
