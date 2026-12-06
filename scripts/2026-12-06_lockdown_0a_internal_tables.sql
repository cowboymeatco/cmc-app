-- ─────────────────────────────────────────────────────────────────────────────
-- Lockdown 0a: every table only cmc-app uses.
--
-- NOT YET APPLIED. Run only on Charlie's go, after the cmc-app deploy that
-- moves the last 26 API routes from the public (anon) key to the service role
-- (branch claude/qbo-invoices-phase0-1) is live in production. Supersedes the
-- never-run 2026-09-29 scripts 1a / 1b / 1c (same idea, every table this time).
--
-- What it does, per table below:
--   - RLS on, every existing policy dropped (they were "allow all" for anon or
--     for everyone), all grants to anon and authenticated revoked.
--   cmc-app's API routes use the service role, which ignores RLS, so the app
--   keeps working. The public key, which is in every browser and in the GitHub
--   history, stops reading or writing any of these tables.
-- Also: the six SECURITY DEFINER functions nobody outside calls lose anon /
-- authenticated EXECUTE, and the nine staff-only SECURITY DEFINER views become
-- security_invoker and are revoked from anon / authenticated.
--
-- Who uses the public key today (Supabase API logs Dec 2, 3-4, 5 and 6, 2026):
--   - portal.cowboymeats.com (signed-in customers), the cutting-instruction
--     form, and the scale kiosk on the shop PC. None of them touch a table in
--     this file. Their tables are in lockdown 0b, which needs a cmc-platform
--     change first.
--   - cmc-app's own routes on lib/supabase.ts. Moved to the service role in the
--     same branch, so that deploy must be live first.
-- Not seen in 3 days of logs, check before running:
--   - scripts/thermoworks/sync.py on the shop PC writes cold_storage_log and
--     cook_reading with SUPABASE_KEY. If that key is the public one, it stops.
--     Its supabase.env should hold the service role key.
--
-- Check after (Mountain Time, after close): scanner, box labels, receiving,
-- harvest/chill, cure tags, value add, cleaning (shift, morning view, photos),
-- assets, cold storage, corrective actions, inventory count, delivery runs,
-- plant points, rolls, scale push button, billing, register sync, /exec.
-- Then: a request with the public key to /rest/v1/qbo_customers returns [].
-- ─────────────────────────────────────────────────────────────────────────────

begin;

do $$
declare
  t   text;
  pol record;
begin
  foreach t in array array[
    'animal_listings', 'animal_splits', 'appointment_invoice_links',
    'asset_energy_readings', 'asset_service_log', 'assets',
    'billable_events', 'box_receiving_log', 'box_scans', 'box_writeoffs', 'boxes',
    'call_log', 'carcass_assignments', 'chill_log',
    'cleaning_areas', 'cleaning_crew', 'cleaning_equipment', 'cleaning_issues',
    'cleaning_map_settings', 'cleaning_photos', 'cleaning_shift_items', 'cleaning_shifts',
    'cleaning_step_suggestions', 'cleaning_steps', 'cleaning_supplies',
    'cleaning_supply_requests', 'cleaning_tasks',
    'clover_capital_advance', 'clover_card_days', 'clover_card_deposits',
    'clover_daily_report_log', 'clover_daily_sales', 'clover_daily_sales_log',
    'clover_push_log', 'clover_qbo_item_map', 'clover_ringup_sweep_log',
    'cold_storage_log', 'cook_profile', 'cook_reading', 'cook_session', 'cook_settings',
    'corrective_actions', 'cure_tags', 'customer_prices', 'customer_qbo_links',
    'delivery_runs', 'delivery_scans', 'energy_rates',
    'exec_config', 'exec_cost_buckets', 'exec_sessions',
    'feedback', 'feedback_archive_2026_07_11', 'haccp_documents', 'harvest_rolls',
    'improvement_log', 'inspector_activity', 'inspector_allowed_networks', 'inspector_visits',
    'inventory_count_lines', 'inventory_counts', 'invoice_log',
    'kanban_items', 'kanban_signals', 'kanban_vendors',
    'labor_pay_rates', 'labor_reports', 'labor_studies', 'labor_study_segments',
    'nav_events', 'plant_points', 'plu_cut_links', 'price_book', 'price_book_changes',
    'processing_records', 'producer_labels', 'producer_plu_items',
    'qbo_customers', 'qbo_items', 'qbo_push_log', 'qbo_tokens', 'ringup_payment_log',
    'scale_callup_requests', 'scale_label_formats', 'scale_plu_records',
    'scale_read_requests', 'scale_readings', 'scale_reads', 'scale_wedges',
    'smokehouse_alarm', 'smokehouse_blend_lines', 'smokehouse_cook', 'smokehouse_reading',
    'smokehouse_recipe_lines', 'smokehouse_recipes', 'smokehouse_supplies',
    'sms_log', 'value_add_job_box', 'value_add_jobs', 'value_add_loads', 'waste_hauls'
  ] loop
    if to_regclass('public.' || t) is null then
      raise notice 'skip %, no such table', t;
      continue;
    end if;
    for pol in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', pol.policyname, t);
    end loop;
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

-- producer_qbo_links keeps its staff-only read policy (portal staff screens),
-- but the public key loses its grants.
revoke all on public.producer_qbo_links from anon;

-- SECURITY DEFINER functions nobody outside calls. Five are triggers (a trigger
-- runs without the caller needing EXECUTE); refresh_product_weights_and_cases
-- is only run from cmc-app with the service role.
revoke execute on function public.log_order_event()                   from public, anon, authenticated;
revoke execute on function public.notify_cutting_instruction()        from public, anon, authenticated;
revoke execute on function public.sync_cut_sheet_appointment()        from public, anon, authenticated;
revoke execute on function public.sync_portal_order_status()          from public, anon, authenticated;
revoke execute on function public.sync_product_from_plu()             from public, anon, authenticated;
revoke execute on function public.refresh_product_weights_and_cases() from public, anon, authenticated;
-- Kept on purpose: cutting_instruction_draft (cut form, anon), claim_customer_profile,
-- create_split_buyer, find_split_buyer, current_customer_id, is_staff (portal).

-- Staff-only views: read as the caller, and not by the public key at all.
-- (wizard_upsells_live and cutting_instruction_contact_links are portal-facing; see 0b.)
do $$
declare v text;
begin
  foreach v in array array[
    'smokehouse_alarm_v', 'smokehouse_rh_fault_v', 'v_box_session_stats',
    'v_carcass_boxed_yield', 'v_freezer_orders', 'v_nav_page_stats',
    'v_nav_transitions', 'v_producer_customer_ties', 'v_used_plu_numbers'
  ] loop
    if to_regclass('public.' || v) is null then continue; end if;
    execute format('alter view public.%I set (security_invoker = true)', v);
    execute format('revoke all on public.%I from anon, authenticated', v);
  end loop;
end $$;

commit;

-- ── ROLLBACK (re-opens the tables; the old permissive policies are not recreated) ──
-- begin;
-- do $$ declare t text; begin
--   foreach t in array array[ ...same list... ] loop
--     execute format('grant select, insert, update, delete on public.%I to anon, authenticated', t);
--     execute format('create policy temp_open on public.%I for all to anon, authenticated using (true) with check (true)', t);
--   end loop;
-- end $$;
-- commit;
