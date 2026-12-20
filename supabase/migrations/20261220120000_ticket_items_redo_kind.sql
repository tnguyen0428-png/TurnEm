-- Refund / redo deductions on tickets.
--
-- When a customer returns and another manicurist redoes a service, the redo is
-- rung up as a normal service (queued, turn credited as usual), and the desk
-- adds a REDO line: a NEGATIVE amount charged to the manicurist whose work was
-- redone, with a note. kind = 'redo'.
--
-- Redo lines carry no queue_entry_id, so the pricing / turn triggers (which
-- match lines to completed_services by queue_entry_id and kind = 'service')
-- never see them. They only come off that manicurist's money for the day.

alter table public.ticket_items drop constraint if exists ticket_items_kind_check;
alter table public.ticket_items
  add constraint ticket_items_kind_check
  check (kind in ('service', 'retail', 'discount', 'gift_card_sale', 'redo'));
