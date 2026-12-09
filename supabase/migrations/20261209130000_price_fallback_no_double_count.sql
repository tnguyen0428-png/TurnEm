-- Follow-up to 20261209120000: the fallback double-counted.
--
-- The "line already belongs to another entry" guard also required the
-- service name to match. But the exact-id pass sums EVERY line under an id,
-- so a second service rung under the bare visit (#svc1) is already inside
-- that entry's price. Kendra 12/07 (MACY): Gel Full Set entry = $75
-- ($60 + $15 removal); the fallback also gave her separate "Acrylic Removal
-- Only" add entry $15, counting it twice. The guard now mirrors the exact-id
-- pass (id + tech only, any service name).
--
-- Re-run over Sep 1 - Dec 8: 5 of the 7 unpriced entries price correctly
-- (Ashley, Gabrielle, Jonie, Trish, Ramona); Kendra's removal correctly stays
-- null; Carrie 10/29 remains a manual fix.

create or replace function public.add_child_price_cents(p_cs_id text, p_manicurist_id text, p_services text[])
returns integer
language sql
stable
security definer
set search_path to 'public'
as $function$
  with r as (select public.tickets_visit_id(p_cs_id) as visit)
  select sum(ti.ext_price_cents)::int
  from public.ticket_items ti
  join public.tickets t on t.id = ti.ticket_id
  cross join r
  where r.visit is not null
    and p_manicurist_id is not null
    and t.status = 'closed'
    and ti.kind = 'service'
    and ti.staff1_id = p_manicurist_id
    and ti.name = any(coalesce(p_services, '{}'::text[]))
    and ti.queue_entry_id is not null
    and public.tickets_visit_id(ti.queue_entry_id) = r.visit
    and split_part(ti.queue_entry_id, '#', 1) <> p_cs_id
    -- line already belongs (exactly) to another entry of this tech, whatever
    -- the service name: the exact-id pass sums every line under that id, so a
    -- second service rung under the bare visit (#svc1) is already in that
    -- entry's price (Kendra 12/07: Gel Full Set $75 = $60 + $15 removal).
    and not exists (
      select 1 from public.completed_services cs2
      where cs2.id = split_part(ti.queue_entry_id, '#', 1)
        and cs2.id <> p_cs_id
        and not coalesce(cs2.voided, false)
        and (ti.staff1_id is null or cs2.manicurist_id is null
             or cs2.manicurist_id = ti.staff1_id)
    )
    -- another unmatched entry of this tech + service in the visit: ambiguous
    and not exists (
      select 1 from public.completed_services cs3
      where public.tickets_visit_id(cs3.id) = r.visit
        and cs3.id <> p_cs_id
        and not coalesce(cs3.voided, false)
        and cs3.manicurist_id = p_manicurist_id
        and ti.name = any(cs3.services)
        and not exists (
          select 1 from public.ticket_items ti4
          join public.tickets t4 on t4.id = ti4.ticket_id
          where t4.status = 'closed'
            and ti4.queue_entry_id is not null
            and split_part(ti4.queue_entry_id, '#', 1) = cs3.id
        )
    )
$function$;
