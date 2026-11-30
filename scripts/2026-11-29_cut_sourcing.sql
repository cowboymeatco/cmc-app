-- Cut sourcing for /demand: where each retail cut comes from, how much carcass
-- it takes, and whether boxed product or a whole animal is the cheaper way to
-- get it.
--
-- Charlie's asks (2026-11-29):
--   • The full chain, carcass > primal > subprimal/roast > retail cut, for beef,
--     pork and lamb.
--   • Yields pulled from our own old data, adjustable by carcass size.
--   • "Maybe break even from boxed vs animal too."
--
-- Six tables and one function:
--
--   cut_sources          which primal and subprimal each retail PLU is cut
--                        from. One row per PLU. Edit a row here to re-file a
--                        PLU; a PLU with no row shows as "not mapped".
--   cut_source_yields    pounds of each subprimal's retail cuts per hanging
--                        pound, measured on our own clean cutting sessions,
--                        overall and by carcass size band. Written ONLY by
--                        refresh_cut_source_yields(); never edited by hand.
--   cut_source_settings  the numbers a person sets: animal cost (beef per
--                        hanging lb, hogs and lambs per head),
--                        planning hang weight, boxed price quotes, boxed yield
--                        (retail lb per boxed lb), and any yield override.
--                        The page writes these through /api/demand/sourcing.
--
--   cut_source_yield_basis  per species, the clean-session sample behind the
--                        yields (sessions, hanging lb, cut-out %, average
--                        carcass). Written by the refresh.
--   cut_source_pkg_weights  average weight of one package of each PLU, to
--                        turn a by-the-piece order line into pounds. Written
--                        by the refresh.
--   beef_choice_days     the USDA Choice cutout on each day we harvested our
--                        own beef ("Follow that day", Charlie 2026-11-30).
--                        Written by /api/cron/beef-choice each evening and by
--                        the page's "Fetch" button. Beef cost = the HCW-
--                        weighted average of the last 30 days' rows, less the
--                        Choice discount (starts at 0), unless a cost per
--                        hanging lb is typed in.
--
--   refresh_cut_source_yields()  recomputes cut_source_yields from the scanner.
--                        Run once below; the page's "Recompute" button runs it
--                        again later.
--
-- A clean session (the only kind a yield is taken from): one species, nothing
-- but carcasses in (no raw, received or repacked boxes), at least 7 days old
-- so it isn't still on the bench, and a believable cut-out (beef 45-70% of
-- hanging, hog 40-80%, lamb 45-80%). On the Nov 29 data that keeps beef
-- 134 of 216 sessions, hog 92 of 178, lamb 23 of 31. Own and custom sessions
-- both count: a custom beef cuts like ours.
--
-- Size bands, on the session's average hot carcass weight:
--   Beef  S < 650   M 650-800   L > 800
--   Hog   S < 180   M 180-220   L > 220
--   Lamb  S < 60    M 60-80     L > 80
--
-- Known soft spots, said on the page too: cured hog items (ham, bacon) are
-- packed days after the cut, so their session yield reads low; lamb rests on
-- about two dozen sessions. Boxed yields are starting guesses, not our data —
-- edit them on the page once a boxed run has been weighed.
--
-- All six tables: RLS on, no policies, the same shape as the other service-
-- role tables. The browser never reads them; /api/demand does.
--
-- Additive only. Touches no existing table. (The one optional fix at the
-- bottom is commented out; run it only if you want it.)

create table if not exists public.cut_sources (
  plu_number  text primary key,
  species     text not null check (species in ('Beef', 'Hog', 'Lamb')),
  primal      text not null,
  subprimal   text not null,
  updated_by  text,
  updated_at  timestamptz not null default now()
);
create index if not exists cut_sources_species_sub on public.cut_sources (species, subprimal);

create table if not exists public.cut_source_yields (
  species       text not null,
  subprimal     text not null,
  -- 'all' = every clean session; 'S' / 'M' / 'L' = that size band only.
  band          text not null check (band in ('all', 'S', 'M', 'L')),
  -- Median, over the clean sessions that cut this subprimal at all, of
  -- retail lb packed / hanging lb in. The planning figure: what a carcass
  -- gives when you cut it for this.
  pct_when_cut  numeric not null,
  -- Retail lb packed / hanging lb in, pooled over EVERY clean session of the
  -- species (zeros included). What an average carcass actually turned into.
  -- 'all' rows only.
  pct_pooled    numeric,
  sessions      integer not null,
  computed_at   timestamptz not null default now(),
  primary key (species, subprimal, band)
);

-- Per species, the clean-session sample the yields rest on.
create table if not exists public.cut_source_yield_basis (
  species        text primary key,
  sessions       integer not null,
  hang_lbs       numeric not null,
  cutout_pct     numeric not null,   -- all retail lb / all hanging lb, clean sessions
  avg_carcass_lbs numeric,           -- average hot carcass weight on those sessions
  computed_at    timestamptz not null default now()
);

create table if not exists public.cut_source_settings (
  species     text not null check (species in ('Beef', 'Hog', 'Lamb')),
  -- '' for a species-wide number (animal cost, hang weight).
  subprimal   text not null default '',
  field       text not null check (field in (
                'animal_cost_per_hang_lb',  -- species-wide: what a hanging lb costs us, all in
                'animal_cost_per_head',     -- species-wide: what one animal costs us; ÷ planning carcass weight
                'choice_discount_per_lb',   -- Beef only: $ per hanging lb we pay under the USDA Choice cutout
                'hang_weight_lbs',          -- species-wide: planning carcass weight; picks the size band
                'boxed_price_per_lb',       -- per subprimal: a boxed quote, $ per boxed lb delivered
                'boxed_yield',              -- per subprimal: retail lb per boxed lb after our trim
                'yield_pct_override'        -- per subprimal: replaces the measured % of hanging
              )),
  value       numeric not null check (value >= 0),
  updated_by  text,
  updated_at  timestamptz not null default now(),
  primary key (species, subprimal, field)
);

-- Average weight of one package of each PLU, last 365 days of scans.
create table if not exists public.cut_source_pkg_weights (
  plu_number  text primary key,
  avg_lbs     numeric not null,
  packages    integer not null,
  computed_at timestamptz not null default now()
);

-- The Choice cutout ($/cwt, boxed beef 600-900 lb, USDA AMS report 2453) on
-- each day we harvested our own beef. One row per harvest day; head and
-- hanging weight are read from harvest_log when the cost is worked out, so a
-- carcass weighed late still counts. A weekend harvest takes the last report
-- before it.
create table if not exists public.beef_choice_days (
  harvest_date date primary key,
  report_date  date not null,
  choice_cwt   numeric(8,2) not null check (choice_cwt > 0),
  fetched_at   timestamptz not null default now()
);

alter table public.cut_sources            enable row level security;
alter table public.cut_source_yields      enable row level security;
alter table public.cut_source_yield_basis enable row level security;
alter table public.cut_source_settings    enable row level security;
alter table public.cut_source_pkg_weights enable row level security;
alter table public.beef_choice_days       enable row level security;

-- ── The PLU map, as proposed Nov 29 ─────────────────────────────────────────
insert into public.cut_sources (plu_number, species, primal, subprimal, updated_by) 
select v.plu, v.sp, v.primal, v.sub, 'seed 2026-11-29' from (values
  ('Beef', '116', 'Rib', 'Rib (bone-in / ribeye roll)'),
  ('Beef', '115', 'Rib', 'Rib (bone-in / ribeye roll)'),
  ('Beef', '136', 'Rib', 'Rib (bone-in / ribeye roll)'),
  ('Beef', '121', 'Rib', 'Rib (bone-in / ribeye roll)'),
  ('Beef', '153', 'Rib', 'Rib (bone-in / ribeye roll)'),
  ('Beef', '159', 'Rib', 'Rib (bone-in / ribeye roll)'),
  ('Beef', '119', 'Loin', 'Short loin / strip loin'),
  ('Beef', '138', 'Loin', 'Short loin / strip loin'),
  ('Beef', '114', 'Loin', 'Short loin / strip loin'),
  ('Beef', '162', 'Loin', 'Short loin / strip loin'),
  ('Beef', '150', 'Loin', 'Tenderloin'),
  ('Beef', '120', 'Loin', 'Tenderloin'),
  ('Beef', '118', 'Sirloin', 'Top sirloin butt'),
  ('Beef', '108', 'Sirloin', 'Top sirloin butt'),
  ('Beef', '140', 'Sirloin', 'Top sirloin butt'),
  ('Beef', '124', 'Sirloin', 'Bottom sirloin (tri-tip / ball tip)'),
  ('Beef', '125', 'Sirloin', 'Bottom sirloin (tri-tip / ball tip)'),
  ('Beef', '182', 'Sirloin', 'Bottom sirloin (tri-tip / ball tip)'),
  ('Beef', '139', 'Sirloin', 'Bottom sirloin (tri-tip / ball tip)'),
  ('Beef', '117', 'Round', 'Top round'),
  ('Beef', '105', 'Round', 'Top round'),
  ('Beef', '111', 'Round', 'Top round'),
  ('Beef', '147', 'Round', 'Top round'),
  ('Beef', '106', 'Round', 'Bottom round (flat + eye)'),
  ('Beef', '184', 'Round', 'Bottom round (flat + eye)'),
  ('Beef', '4', 'Round', 'Bottom round (flat + eye)'),
  ('Beef', '122', 'Round', 'Bottom round (flat + eye)'),
  ('Beef', '109', 'Round', 'Knuckle (sirloin tip)'),
  ('Beef', '199', 'Round', 'Knuckle (sirloin tip)'),
  ('Beef', '102', 'Chuck', 'Chuck roll'),
  ('Beef', '110', 'Chuck', 'Chuck roll'),
  ('Beef', '166', 'Chuck', 'Chuck roll'),
  ('Beef', '101', 'Chuck', 'Shoulder clod'),
  ('Beef', '137', 'Chuck', 'Shoulder clod'),
  ('Beef', '103', 'Chuck', 'Shoulder clod'),
  ('Beef', '104', 'Chuck', 'Short ribs (chuck/plate)'),
  ('Beef', '163', 'Chuck', 'Short ribs (chuck/plate)'),
  ('Beef', '126', 'Brisket', 'Brisket'),
  ('Beef', '157', 'Brisket', 'Brisket'),
  ('Beef', '177', 'Brisket', 'Brisket'),
  ('Beef', '127', 'Plate & flank', 'Skirt'),
  ('Beef', '113', 'Plate & flank', 'Flank'),
  ('Beef', '155', 'Plate & flank', 'Plate / beef bacon'),
  ('Beef', '178', 'Plate & flank', 'Plate / beef bacon'),
  ('Beef', '154', 'Plate & flank', 'Plate / beef bacon'),
  ('Beef', '198', 'Shank', 'Shank'),
  ('Beef', '186', 'Shank', 'Shank'),
  ('Beef', '161', 'Shank', 'Bones'),
  ('Beef', '187', 'Shank', 'Bones'),
  ('Beef', '128', 'Shank', 'Bones'),
  ('Beef', '100', 'Trim', 'Grind & trim'),
  ('Beef', '170', 'Trim', 'Grind & trim'),
  ('Beef', '171', 'Trim', 'Grind & trim'),
  ('Beef', '172', 'Trim', 'Grind & trim'),
  ('Beef', '195', 'Trim', 'Grind & trim'),
  ('Beef', '168', 'Trim', 'Grind & trim'),
  ('Beef', '135', 'Trim', 'Grind & trim'),
  ('Beef', '151', 'Trim', 'Grind & trim'),
  ('Beef', '129', 'Trim', 'Stew meat'),
  ('Beef', '152', 'Trim', 'Fat'),
  ('Beef', '130', 'Offal', 'Offal'),
  ('Beef', '131', 'Offal', 'Offal'),
  ('Beef', '132', 'Offal', 'Offal'),
  ('Beef', '133', 'Offal', 'Offal'),
  ('Beef', '142', 'Offal', 'Offal'),
  ('Hog', '1101', 'Loin', 'Loin'),
  ('Hog', '3', 'Loin', 'Loin'),
  ('Hog', '1110', 'Loin', 'Loin'),
  ('Hog', '1116', 'Loin', 'Loin'),
  ('Hog', '1111', 'Loin', 'Tenderloin'),
  ('Hog', '1112', 'Loin', 'Back ribs'),
  ('Hog', '1104', 'Loin', 'Loin'),
  ('Hog', '1117', 'Ham', 'Ham (cured)'),
  ('Hog', '1118', 'Ham', 'Ham (cured)'),
  ('Hog', '1119', 'Ham', 'Hocks'),
  ('Hog', '1106', 'Ham', 'Ham (fresh)'),
  ('Hog', '1107', 'Ham', 'Ham (fresh)'),
  ('Hog', '1109', 'Shoulder', 'Shoulder (butt + picnic)'),
  ('Hog', '1108', 'Shoulder', 'Shoulder (butt + picnic)'),
  ('Hog', '1115', 'Shoulder', 'Shoulder (butt + picnic)'),
  ('Hog', '1120', 'Shoulder', 'Shoulder (butt + picnic)'),
  ('Hog', '1122', 'Shoulder', 'Shoulder (butt + picnic)'),
  ('Hog', '1200', 'Belly', 'Belly'),
  ('Hog', '1130', 'Belly', 'Belly'),
  ('Hog', '1114', 'Belly', 'Belly'),
  ('Hog', '1105', 'Belly', 'Belly'),
  ('Hog', '1102', 'Belly', 'Spare ribs'),
  ('Hog', '1123', 'Trim', 'Sausage & trim'),
  ('Hog', '1126', 'Trim', 'Sausage & trim'),
  ('Hog', '1124', 'Trim', 'Sausage & trim'),
  ('Hog', '1113', 'Trim', 'Sausage & trim'),
  ('Hog', '1100', 'Trim', 'Sausage & trim'),
  ('Hog', '1103', 'Trim', 'Sausage & trim'),
  ('Hog', '1132', 'Trim', 'Fat'),
  ('Hog', '1128', 'Offal', 'Offal'),
  ('Hog', '1129', 'Offal', 'Offal'),
  ('Lamb', '2106', 'Leg', 'Leg'),
  ('Lamb', '2107', 'Leg', 'Leg'),
  ('Lamb', '2100', 'Loin', 'Loin'),
  ('Lamb', '2102', 'Rack', 'Rack'),
  ('Lamb', '2114', 'Rack', 'Rack'),
  ('Lamb', '2104', 'Shoulder', 'Shoulder'),
  ('Lamb', '2105', 'Shoulder', 'Shoulder'),
  ('Lamb', '2109', 'Shoulder', 'Neck'),
  ('Lamb', '2103', 'Breast & shank', 'Riblets (breast)'),
  ('Lamb', '2113', 'Breast & shank', 'Shank'),
  ('Lamb', '2110', 'Trim', 'Grind & trim'),
  ('Lamb', '2108', 'Trim', 'Grind & trim'),
  ('Lamb', '2111', 'Trim', 'Grind & trim'),
  ('Lamb', '9004', 'Trim', 'Grind & trim'),
  ('Lamb', '2119', 'Trim', 'Bones'),
  ('Lamb', '2115', 'Offal', 'Offal'),
  ('Lamb', '2116', 'Offal', 'Offal')
) as v(sp, plu, primal, sub)
on conflict (plu_number) do nothing;

-- ── Boxed yield starting guesses (retail lb per boxed lb) ───────────────────
-- Industry rule-of-thumb trim losses, NOT measured here. Fat has none: we
-- don't buy fat boxed.
insert into public.cut_source_settings (species, subprimal, field, value, updated_by)
select v.sp, v.sub, v.field, v.val, 'seed 2026-11-29 (industry guess)' from (values
  ('Beef', 'Bones', 'boxed_yield', 1.0),
  ('Beef', 'Bottom round (flat + eye)', 'boxed_yield', 0.9),
  ('Beef', 'Bottom sirloin (tri-tip / ball tip)', 'boxed_yield', 0.85),
  ('Beef', 'Brisket', 'boxed_yield', 0.9),
  ('Beef', 'Chuck roll', 'boxed_yield', 0.85),
  ('Beef', 'Flank', 'boxed_yield', 0.95),
  ('Beef', 'Grind & trim', 'boxed_yield', 0.98),
  ('Beef', 'Knuckle (sirloin tip)', 'boxed_yield', 0.88),
  ('Beef', 'Offal', 'boxed_yield', 1.0),
  ('Beef', 'Plate / beef bacon', 'boxed_yield', 0.85),
  ('Beef', 'Rib (bone-in / ribeye roll)', 'boxed_yield', 0.85),
  ('Beef', 'Shank', 'boxed_yield', 0.95),
  ('Beef', 'Short loin / strip loin', 'boxed_yield', 0.85),
  ('Beef', 'Short ribs (chuck/plate)', 'boxed_yield', 0.95),
  ('Beef', 'Shoulder clod', 'boxed_yield', 0.85),
  ('Beef', 'Skirt', 'boxed_yield', 0.9),
  ('Beef', 'Stew meat', 'boxed_yield', 0.9),
  ('Beef', 'Tenderloin', 'boxed_yield', 0.65),
  ('Beef', 'Top round', 'boxed_yield', 0.9),
  ('Beef', 'Top sirloin butt', 'boxed_yield', 0.85),
  ('Hog', 'Back ribs', 'boxed_yield', 1.0),
  ('Hog', 'Belly', 'boxed_yield', 0.9),
  ('Hog', 'Ham (cured)', 'boxed_yield', 0.95),
  ('Hog', 'Ham (fresh)', 'boxed_yield', 0.9),
  ('Hog', 'Hocks', 'boxed_yield', 1.0),
  ('Hog', 'Loin', 'boxed_yield', 0.92),
  ('Hog', 'Offal', 'boxed_yield', 1.0),
  ('Hog', 'Sausage & trim', 'boxed_yield', 0.98),
  ('Hog', 'Shoulder (butt + picnic)', 'boxed_yield', 0.92),
  ('Hog', 'Spare ribs', 'boxed_yield', 0.95),
  ('Hog', 'Tenderloin', 'boxed_yield', 0.95),
  ('Lamb', 'Bones', 'boxed_yield', 1.0),
  ('Lamb', 'Grind & trim', 'boxed_yield', 0.98),
  ('Lamb', 'Leg', 'boxed_yield', 0.85),
  ('Lamb', 'Loin', 'boxed_yield', 0.85),
  ('Lamb', 'Neck', 'boxed_yield', 0.95),
  ('Lamb', 'Offal', 'boxed_yield', 1.0),
  ('Lamb', 'Rack', 'boxed_yield', 0.8),
  ('Lamb', 'Riblets (breast)', 'boxed_yield', 0.95),
  ('Lamb', 'Shank', 'boxed_yield', 1.0),
  ('Lamb', 'Shoulder', 'boxed_yield', 0.85)
) as v(sp, sub, field, val)
on conflict (species, subprimal, field) do nothing;

-- ── Animal cost per head, hogs and lambs (Charlie, 2026-11-29) ──────────────
-- "Right now hogs are 200 and lambs are 400" — per head. The page spreads it
-- over the planning carcass weight. Editable on the page.
insert into public.cut_source_settings (species, subprimal, field, value, updated_by)
values ('Hog',  '', 'animal_cost_per_head', 200, 'seed 2026-11-29 (Charlie)'),
       ('Lamb', '', 'animal_cost_per_head', 400, 'seed 2026-11-29 (Charlie)')
on conflict (species, subprimal, field) do nothing;

-- ── The refresh ─────────────────────────────────────────────────────────────
create or replace function public.refresh_cut_source_yields()
returns integer
language plpgsql
set search_path = public
as $$
declare
  settled date := (now() at time zone 'America/Denver')::date - 7;
  n integer;
begin
  drop table if exists _clean;
  drop table if exists _sub;
  create temporary table _clean on commit drop as
  with inp as (
    select pi.customer_name, pi.session_date, pi.input_type, pi.weight_lbs,
           h.species as sp, h.id as hid, h.hot_carcass_weight_lbs as hcw
    from processing_inputs pi
    left join harvest_log h on h.id = pi.linked_harvest_id
    where pi.session_date < settled
  ), sess as (
    select customer_name, session_date,
           max(sp) as sp,
           count(distinct nullif(sp, '')) as nsp,
           sum(weight_lbs) filter (where input_type = 'carcass') as hang,
           count(*) filter (where input_type <> 'carcass') as other,
           avg(hcw) as avg_hcw
    from inp group by 1, 2
  ), packed as (
    select b.customer_name, b.pack_date, sum(s.weight_lbs) as lbs
    from boxes b join box_scans s on s.box_id = b.id
    group by 1, 2
  )
  select sess.customer_name, sess.session_date, sess.sp, sess.hang, sess.avg_hcw, packed.lbs as packed_lbs,
         case
           when sess.avg_hcw is null then null
           when sess.sp = 'Beef' then case when sess.avg_hcw < 650 then 'S' when sess.avg_hcw <= 800 then 'M' else 'L' end
           when sess.sp = 'Hog'  then case when sess.avg_hcw < 180 then 'S' when sess.avg_hcw <= 220 then 'M' else 'L' end
           else                       case when sess.avg_hcw < 60  then 'S' when sess.avg_hcw <= 80  then 'M' else 'L' end
         end as band
  from sess
  join packed on packed.customer_name = sess.customer_name and packed.pack_date = sess.session_date
  where sess.nsp = 1 and sess.other = 0 and sess.hang > 0
    and sess.sp in ('Beef', 'Hog', 'Lamb')
    and packed.lbs / sess.hang between
          case sess.sp when 'Hog' then 0.40 else 0.45 end
      and case sess.sp when 'Beef' then 0.70 else 0.80 end;

  create temporary table _sub on commit drop as
  select c.customer_name, c.session_date, c.sp, c.hang, c.band, m.subprimal, sum(s.weight_lbs) as lbs
  from _clean c
  join boxes b on b.customer_name = c.customer_name and b.pack_date = c.session_date
  join box_scans s on s.box_id = b.id
  join cut_sources m on m.species = c.sp and m.plu_number = s.plu_number
  group by 1, 2, 3, 4, 5, 6;

  delete from cut_source_yields;
  delete from cut_source_yield_basis;

  insert into cut_source_yield_basis (species, sessions, hang_lbs, cutout_pct, avg_carcass_lbs)
  select sp, count(*), sum(hang), 100 * sum(packed_lbs) / sum(hang), avg(avg_hcw)
  from _clean group by sp;

  insert into cut_source_yields (species, subprimal, band, pct_when_cut, pct_pooled, sessions)
  select x.sp, x.subprimal, 'all',
         100 * percentile_cont(0.5) within group (order by x.lbs / x.hang),
         100 * sum(x.lbs) / (select sum(hang) from _clean c where c.sp = x.sp),
         count(*)
  from _sub x group by x.sp, x.subprimal;

  insert into cut_source_yields (species, subprimal, band, pct_when_cut, pct_pooled, sessions)
  select x.sp, x.subprimal, x.band,
         100 * percentile_cont(0.5) within group (order by x.lbs / x.hang),
         null,
         count(*)
  from _sub x where x.band is not null group by x.sp, x.subprimal, x.band;

  delete from cut_source_pkg_weights;
  insert into cut_source_pkg_weights (plu_number, avg_lbs, packages)
  select s.plu_number, sum(s.weight_lbs) / sum(greatest(coalesce(s.quantity, 1), 1)), sum(greatest(coalesce(s.quantity, 1), 1))
  from box_scans s
  where s.plu_number is not null and s.weight_lbs > 0 and s.created_at > now() - interval '365 days'
  group by s.plu_number;

  select count(*) into n from cut_source_yields;
  return n;
end;
$$;

-- Supabase grants new functions to anon and authenticated by default. This
-- one rewrites three tables, so only the server may call it.
revoke all on function public.refresh_cut_source_yields() from public, anon, authenticated;
grant execute on function public.refresh_cut_source_yields() to service_role;

select public.refresh_cut_source_yields();

-- ── Optional, separate fix (not part of the above) ──────────────────────────
-- plu_cut_links files the PORK "shank" cut under PLU 2113, which is LAMB
-- SHANK. Look before you run it:
--   select * from public.plu_cut_links where plu_number = '2113';
-- and if the pork row is there and wrong:
--   delete from public.plu_cut_links where plu_number = '2113' and lower(species) in ('pork', 'hog');
