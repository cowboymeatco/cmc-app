-- Data cleanup from the 2026-12-10 feedback review (Charlie approved).

begin;

-- Ronnie Hofer: the Dec 8 session re-packed what the Nov 23 box already held.
-- Its 6106 COUNTRY BROTWURST carries the same barcode as Nov 23
-- (2061060010475), and its 10.04 lb 6103 JALAPENO POPPER case label equals the
-- eight Nov 23 packs (7 x 1.25 + 1.29). The order read 41 lb packed against
-- 20 ordered. Remove the duplicate box and its now-empty session, and close
-- out the Nov 23 session, which was left at value_add (order is fulfilled).
delete from box_scans where box_id = '2893aac8-a1c6-4e6e-83f8-418cd7e22328';                -- 2 scans
delete from boxes     where id     = '2893aac8-a1c6-4e6e-83f8-418cd7e22328'
  and delivery_id is null and picked_up_at is null;
delete from processing_sessions where id = '863f4bbd-0e05-4860-9106-4c9e4fc02467'
  and not exists (select 1 from boxes where customer_name = 'Ronnie Hofer' and pack_date = '2026-12-08');
update processing_sessions set status = 'complete', updated_at = now()
where id = '6782806f-1ecd-47f2-8c05-19cf93259475';

-- Cowboy Meat Company tag 12 (killed Oct 29): scanned into a cut session on
-- Nov 23 but still marked chilling, so it kept showing in the cooler.
update harvest_log set status = 'cut' where id = '96d72f04-cd9c-4561-8b18-f2dd066f9115' and status = 'chilling';

commit;
