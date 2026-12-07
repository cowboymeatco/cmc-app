-- ─────────────────────────────────────────────────────────────────────────────
-- Share sign-up list: people waiting to buy a whole, half or quarter of one of
-- CMC's own animals (Charlie, 2026-12-07: "where should we build a place for
-- entering folks that want to purchase animal shares from us").
--
-- NOT YET APPLIED. Run on Charlie's go.
--
-- One list, three ways in:
--   desk     typed on the Shares tab of /orders (Mark Bakke's desk note)
--   website  the "Buy a share" form on cowboymeats.com, through
--            POST /api/shares/signup (server side, service role)
--   shop     a share bought in the portal shop (portal orders/order_items),
--            copied in by GET /api/shares, one row per share
--
-- No deposit: a row is a place in line (sign-up order = created_at). The
-- Shares tab suggests buyers for each open CMC booking in that order; the desk
-- confirms, which puts the buyer on the booking (harvest_appointments.customers)
-- as a customer-paid slot and marks the row assigned.
--
-- Locked like the invoice copy: RLS on, nothing granted to anon or
-- authenticated. Only the app's server routes (service role) read or write it,
-- so the website form can add a name but nobody can read the list from outside.
-- ─────────────────────────────────────────────────────────────────────────────

begin;

create table if not exists public.share_requests (
  id                    uuid primary key default gen_random_uuid(),
  created_at            timestamptz not null default now(),   -- place in line
  updated_at            timestamptz not null default now(),

  name                  text not null check (length(btrim(name)) > 0),
  phone                 text not null default '',
  email                 text not null default '',
  customer_id           uuid references public.customers(id) on delete set null,

  species               text not null check (species in ('Beef', 'Hog', 'Lamb')),
  -- Beef: Whole/Half/Quarter. Hog: Whole/Half. Lamb: Whole.
  portion               text not null check (portion in ('Whole', 'Half', 'Quarter')),
  -- Earliest harvest date they want. Null = as soon as possible.
  wanted_after          date,
  notes                 text not null default '',

  source                text not null default 'desk' check (source in ('desk', 'website', 'shop')),
  taken_by              text not null default '',

  status                text not null default 'waiting'
                          check (status in ('waiting', 'assigned', 'cancelled', 'done')),
  appointment_id        text references public.harvest_appointments(id) on delete set null,
  appointment_slot_id   text,           -- = the slot's id inside harvest_appointments.customers
  assigned_at           timestamptz,

  -- Shop shares: one row per share bought (a quantity of 2 makes seq 1 and 2).
  portal_order_id       uuid,
  portal_order_item_id  uuid,
  portal_seq            int,

  constraint share_requests_portion_fits check (
    (species = 'Beef') or
    (species = 'Hog'  and portion in ('Whole', 'Half')) or
    (species = 'Lamb' and portion = 'Whole')
  )
);

create index if not exists share_requests_waiting_idx
  on public.share_requests (species, created_at) where status = 'waiting';
create index if not exists share_requests_appointment_idx
  on public.share_requests (appointment_id);
create unique index if not exists share_requests_portal_item_key
  on public.share_requests (portal_order_item_id, portal_seq)
  where portal_order_item_id is not null;

create or replace function public.share_requests_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists trg_share_requests_touch on public.share_requests;
create trigger trg_share_requests_touch before update on public.share_requests
  for each row execute function public.share_requests_touch();

alter table public.share_requests enable row level security;
revoke all on public.share_requests from anon, authenticated;
revoke all on function public.share_requests_touch() from anon, authenticated, public;

commit;

-- After it runs, the first entry (Charlie's desk note, 2026-12-07) goes in on
-- the Shares tab, or with:
--   insert into public.share_requests (name, phone, species, portion, notes, source, taken_by)
--   values ('Mark Bakke', '351-3555', 'Beef', 'Quarter', 'ASAP (desk note)', 'desk', 'Charlie');
