-- ─────────────────────────────────────────────────────────────────────────────
-- Time clock: crew fix their own missed punches at the kiosk, flagged for review.
--
-- Charlie, 2026-12-18 ("1a 2a 3a"): a worker who missed a punch (in, out,
-- lunch start or end) enters the time themselves at the kiosk. It counts right
-- away and lands on a "Needs review" list on Timesheets.
--
-- Every kiosk fix writes a tk_shift_history row like a manager's fix does, with
-- source = 'kiosk'. reviewed_at stays null until a manager presses OK on it or
-- fixes that shift; review_note says which.
--
-- Additive only: existing rows become source 'manager', nothing else changes.
-- Rollback: drop the index, then the three columns (the app then shows the
-- review list as "not set up" and the kiosk fix screen refuses).
-- ─────────────────────────────────────────────────────────────────────────────

begin;

alter table public.tk_shift_history
  add column if not exists source      text not null default 'manager',
  add column if not exists reviewed_at timestamptz,
  add column if not exists review_note text;

alter table public.tk_shift_history drop constraint if exists tk_shift_history_source_check;
alter table public.tk_shift_history add constraint tk_shift_history_source_check check (source in ('manager', 'kiosk'));

create index if not exists tk_shift_history_kiosk_unreviewed
  on public.tk_shift_history (at) where source = 'kiosk' and reviewed_at is null;

commit;

-- Rollback:
--   drop index if exists public.tk_shift_history_kiosk_unreviewed;
--   alter table public.tk_shift_history drop constraint if exists tk_shift_history_source_check;
--   alter table public.tk_shift_history drop column if exists review_note, drop column if exists reviewed_at, drop column if exists source;
