-- ─────────────────────────────────────────────────────────────────────────────
-- Phase 1: QuickBooks invoices in the app.
--
-- NOT YET APPLIED. Run on Charlie's go, after lockdown 0a (these tables hold
-- every customer's bills and must never be readable with the public key; they
-- are created locked below anyway).
--
-- 1. Booking numbers. Every booking gets a short number, BK1001, BK1002, ...
--    (existing 434 bookings numbered in the order they were made). Typed on a
--    QuickBooks invoice (memo, message or any line), it ties that invoice to
--    that booking with no guessing. When the app makes invoices (phase 3) it
--    writes it there itself.
-- 2. A copy of every QuickBooks invoice, its lines and the payments against it,
--    kept current by /api/cron/qbo-invoice-sync. Read only from QuickBooks:
--    nothing here writes to QuickBooks.
-- 3. Links between invoices and bookings:
--    - appointment_invoice_links (already used by In the Building) gets a
--      method column: manual (a person picked it), booking_no (BK number on the
--      invoice), tag_customer (kill tag + kill date on the invoice AND billed to
--      that booking's QuickBooks customer). Those are the sure ones.
--    - qbo_invoice_link_suggestions holds everything less certain for the front
--      desk to accept or reject on /invoices.
-- ─────────────────────────────────────────────────────────────────────────────

begin;

-- ── 1. Booking numbers ──────────────────────────────────────────────────────

create sequence if not exists public.booking_no_seq start 1001;

alter table public.harvest_appointments add column if not exists booking_no text;

with ordered as (
  select id, row_number() over (order by created_at, id) as n
  from public.harvest_appointments
  where booking_no is null
)
update public.harvest_appointments a
   set booking_no = 'BK' || (1000 + o.n)
  from ordered o
 where a.id = o.id;

select setval('public.booking_no_seq',
  greatest(1001, coalesce((select max(substring(booking_no from 3)::int) from public.harvest_appointments where booking_no ~ '^BK[0-9]+$'), 1000) + 1),
  false);

alter table public.harvest_appointments
  alter column booking_no set default 'BK' || nextval('public.booking_no_seq'),
  alter column booking_no set not null;
create unique index if not exists harvest_appointments_booking_no_key on public.harvest_appointments (booking_no);

-- ── 2. The invoice copy ─────────────────────────────────────────────────────

create table if not exists public.qbo_invoices (
  qbo_id           text primary key,          -- QuickBooks Invoice.Id
  doc_number       text,                      -- the invoice number people see (3055C)
  txn_date         date,
  due_date         date,
  qbo_customer_id  text,
  customer_name    text,
  total            numeric(12,2) not null default 0,
  balance          numeric(12,2) not null default 0,
  status           text not null default 'open' check (status in ('open', 'paid', 'voided', 'deleted')),
  email_status     text,
  bill_email       text,
  private_note     text,                      -- QuickBooks "memo on statement" / internal note
  customer_memo    text,                      -- message shown on the invoice
  booking_nos      text[] not null default '{}', -- BK numbers found anywhere on the invoice
  qbo_created_at   timestamptz,
  qbo_updated_at   timestamptz,
  raw              jsonb,                     -- the whole QuickBooks record, for anything not pulled out above
  synced_at        timestamptz not null default now()
);
create index if not exists qbo_invoices_doc_number_idx  on public.qbo_invoices (upper(doc_number));
create index if not exists qbo_invoices_customer_idx    on public.qbo_invoices (qbo_customer_id, txn_date desc);
create index if not exists qbo_invoices_txn_date_idx    on public.qbo_invoices (txn_date desc);
create index if not exists qbo_invoices_open_idx        on public.qbo_invoices (txn_date desc) where status = 'open';
create index if not exists qbo_invoices_booking_nos_idx on public.qbo_invoices using gin (booking_nos);
create index if not exists qbo_invoices_name_idx        on public.qbo_invoices (lower(customer_name));

create table if not exists public.qbo_invoice_lines (
  qbo_invoice_id  text not null references public.qbo_invoices (qbo_id) on delete cascade,
  position        int  not null,              -- order on the invoice, from 1
  kind            text not null check (kind in ('item', 'text', 'subtotal', 'discount', 'other')),
  description     text,
  item_name       text,
  qty             numeric,
  rate            numeric,
  amount          numeric(12,2),
  service_date    date,
  primary key (qbo_invoice_id, position)
);

create table if not exists public.qbo_invoice_payments (
  qbo_payment_id  text not null,
  qbo_invoice_id  text not null,              -- no FK: a payment can arrive before its invoice is copied
  txn_date        date,
  amount          numeric(12,2) not null default 0, -- the part of the payment applied to this invoice
  method          text,
  reference       text,
  synced_at       timestamptz not null default now(),
  primary key (qbo_payment_id, qbo_invoice_id)
);
create index if not exists qbo_invoice_payments_invoice_idx on public.qbo_invoice_payments (qbo_invoice_id);

create table if not exists public.qbo_sync_state (
  key         text primary key,
  value       text,
  updated_at  timestamptz not null default now()
);

-- ── 3. Links ────────────────────────────────────────────────────────────────

alter table public.appointment_invoice_links
  add column if not exists method       text not null default 'manual',
  add column if not exists confirmed_by text,
  add column if not exists confirmed_at timestamptz;
do $$ begin
  alter table public.appointment_invoice_links
    add constraint appointment_invoice_links_method_check
    check (method in ('manual', 'booking_no', 'tag_customer', 'confirmed'));
exception when duplicate_object then null; end $$;
-- (appointment_id, qbo_invoice_id) is already unique: appointment_invoice_links_appointment_id_qbo_invoice_id_key.
create index if not exists appointment_invoice_links_invoice_idx
  on public.appointment_invoice_links (qbo_invoice_id);

create table if not exists public.qbo_invoice_link_suggestions (
  id              uuid primary key default gen_random_uuid(),
  qbo_invoice_id  text not null,
  appointment_id  text not null,
  reason          text not null,              -- plain words for the front desk
  score           numeric(4,2) not null default 0,
  status          text not null default 'open' check (status in ('open', 'accepted', 'rejected')),
  decided_by      text,
  decided_at      timestamptz,
  created_at      timestamptz not null default now(),
  unique (qbo_invoice_id, appointment_id)
);
create index if not exists qbo_invoice_link_suggestions_open_idx
  on public.qbo_invoice_link_suggestions (created_at desc) where status = 'open';

-- ── Locked: cmc-app reads these with the service role only ──────────────────
do $$
declare t text;
begin
  foreach t in array array['qbo_invoices', 'qbo_invoice_lines', 'qbo_invoice_payments',
                           'qbo_sync_state', 'qbo_invoice_link_suggestions', 'appointment_invoice_links'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;
revoke all on sequence public.booking_no_seq from anon, authenticated;

commit;

-- After running: set QBO_INVOICE_MIRROR_ENABLED=1 in Vercel, then start the
-- one-time copy of all ~11,100 invoices (see app/api/cron/qbo-invoice-sync).
