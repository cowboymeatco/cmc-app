-- Merge PLU 204 "85% LEAN 15% FAT GROUND BEEF" into PLU 100 "GROUND BEEF".
--
-- Charlie, 2026-11-16 (/demand feedback): "Ground beef and 85/15 mean the same
-- thing to us." 2026-12-10: merge everywhere, price $7.99, leave 80/20 (202)
-- and 70/30 (203) alone.
--
-- 100 survives: it is what the Hobart scale prints and the floor scans (55,044
-- box scans, the catalog product, cut links, scale callups). 204 was a Clover
-- price group — 95 scans, 12 fulfilled order lines, and the Clover till item
-- and QuickBooks item 1102 (812 historical invoice lines). Those two links move
-- onto 100 so till sales keep posting to the same QuickBooks item.
--
-- Same pattern as scripts/2026-11-11_merge_rack_plus.sql. 204 is deactivated,
-- not deleted; push logs and qbo_invoice_lines are history and stay as they
-- were. 204 has no products row, so the products_price_sync trigger has
-- nothing to switch off.
--
-- Effect at the till: the next Clover push renames Clover item 0ZHX17S9SBTVE
-- to GROUND BEEF at $7.99 (was 85/15 at $6.99). QuickBooks item 1102 keeps its
-- own name there; nothing here renames it.

begin;

-- 1. The survivor takes 204's selling links.
update plu_items set
  clover_item_id     = '0ZHX17S9SBTVE',   -- from 204
  quickbooks_item_id = '1102',            -- from 204
  updated_at         = now()
where plu_number = '100';                 -- stays GROUND BEEF, $7.99, retail

-- 2. The old PLU stops being pickable and stops claiming the Clover/QBO items.
update plu_items set
  active             = false,
  clover_item_id     = '',                -- NOT NULL; '' is how a PLU says "none"
  quickbooks_item_id = '',
  notes              = btrim(coalesce(notes, '') || E'\nMerged into PLU 100 on 2026-12-10.', E'\n '),
  updated_at         = now()
where plu_number = '204';

-- 3. History moves with it, so reports and /demand count one item.
update box_scans          set plu_number = '100', item_name = 'GROUND BEEF' where plu_number = '204';  -- 95 rows
update retail_order_items set plu_number = '100', item_name = 'GROUND BEEF' where plu_number = '204';  -- 12 rows

-- 4. The Clover→QBO map names the item the way the till will.
update clover_qbo_item_map set clover_name = 'GROUND BEEF' where clover_item_id = '0ZHX17S9SBTVE';

select plu_number, item_name, active, price, clover_item_id, quickbooks_item_id,
       (select count(*) from box_scans b where b.plu_number = p.plu_number) scans,
       (select count(*) from retail_order_items r where r.plu_number = p.plu_number) order_lines
from plu_items p where plu_number in ('100', '204');

commit;
