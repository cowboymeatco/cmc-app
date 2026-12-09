-- ─────────────────────────────────────────────────────────────────────────────
-- Customer status texts, phase 1 (ready for release, picked up, paid).
--
-- NOT YET APPLIED. Run only on Charlie's go. Plan:
-- /mnt/project-files/customer-texts/plan.md (Dec 8, 2026).
--
-- What it adds:
--   sms_outbox    one row per text the app drafts. The desk approves, edits
--                 or skips it on /texts; only an approved row is ever sent.
--                 dedupe_key is unique, so one event drafts one text however
--                 often the cron runs or a status flips back and forth.
--   sms_opt_outs  numbers that replied STOP (from the MessageDesk Reach
--                 "Message Received" Zap). No draft is made for them and send
--                 checks again.
--   phone_book    every name + number the app learns (desk entries, MessageDesk
--                 contact export, later Mandy's cut-card scans), with where it
--                 came from.
--   sms_log.outbox_id  links a sent text back to its draft.
--
-- All three new tables: RLS on, no policies, nothing granted to anon or
-- authenticated. cmc-app reads and writes them with the service role only.
-- sms_log also loses its anon / authenticated grants here (lockdown 0a covers
-- it too; doing it now means the texting tables are closed on day one).
-- ─────────────────────────────────────────────────────────────────────────────

begin;

create table if not exists public.sms_outbox (
  id                     uuid primary key default gen_random_uuid(),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  -- ready_release | picked_up | producer_picked_up | paid | retail_ready
  kind                   text not null,
  -- processing_session | harvest_log | qbo_invoice | retail_order
  source_type            text not null,
  source_id              text not null,
  dedupe_key             text not null unique,
  customer_name          text,
  customer_id            uuid,
  phone                  text,             -- +1XXXXXXXXXX, null = desk must enter one
  phone_source           text,             -- cut card, booking, customer, quickbooks, retail order, phone book, call log, desk
  phone_choices          jsonb,            -- [{phone, source}] when sources disagree
  body                   text not null,
  why                    text,             -- one line for the desk: what triggered it
  meta                   jsonb,            -- event details (box count, amount, invoice) for merging texts
  -- draft | queued (approved, waiting for send hours) | sending | sent
  -- | failed | skipped | check (no answer from Zapier in 10 min) | merged
  status                 text not null default 'draft',
  merged_into            uuid references public.sms_outbox(id),
  approved_by            text,
  approved_at            timestamptz,
  sent_to                text,             -- the number it actually went to (test mode: Charlie's cell)
  sending_at             timestamptz,
  sent_at                timestamptz,
  messagedesk_message_id text,
  error                  text,
  skipped_by             text,
  constraint sms_outbox_status_chk check (status in ('draft','queued','sending','sent','failed','skipped','check','merged'))
);
create index if not exists sms_outbox_status_idx on public.sms_outbox (status, created_at desc);
create index if not exists sms_outbox_phone_idx  on public.sms_outbox (phone, created_at desc);

create table if not exists public.sms_opt_outs (
  phone      text primary key,              -- +1XXXXXXXXXX
  source     text not null,                 -- messagedesk_stop | desk
  body       text,                          -- the reply that opted them out
  created_at timestamptz not null default now()
);

create table if not exists public.phone_book (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  norm_name  text not null,                 -- lower case, letters/digits/spaces
  phone      text not null,                 -- +1XXXXXXXXXX
  source     text not null,                 -- desk | messagedesk export | cut card {year} | call log
  seen_at    timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (norm_name, phone)
);
create index if not exists phone_book_norm_idx on public.phone_book (norm_name);

alter table public.sms_log add column if not exists outbox_id uuid references public.sms_outbox(id);

-- Lock them down: service role only.
alter table public.sms_outbox   enable row level security;
alter table public.sms_opt_outs enable row level security;
alter table public.phone_book   enable row level security;
alter table public.sms_log      enable row level security;
revoke all on public.sms_outbox, public.sms_opt_outs, public.phone_book, public.sms_log from anon, authenticated;

do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'sms_log' loop
    execute format('drop policy %I on public.sms_log', p.policyname);
  end loop;
end $$;

commit;

-- Check after:
--   select relname, relrowsecurity from pg_class where relname in ('sms_outbox','sms_opt_outs','phone_book','sms_log');
--   select grantee, table_name, privilege_type from information_schema.role_table_grants
--     where table_name in ('sms_outbox','sms_opt_outs','phone_book','sms_log') and grantee in ('anon','authenticated');  -- expect none
