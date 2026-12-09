-- History entries lost their price when a service was moved, split or added
-- on the floor.
--
-- The close-time pricing matches a completed_services row to a ticket line by
-- exact id (split_part(ti.queue_entry_id,'#',1) = cs.id). Moving or splitting
-- a service gives the History row a suffixed id (`<visit>-mani-8-waiting`,
-- `<visit>-mani-13-Gel Pedicure`, `<visit>-add-mani-17`) while the paid line
-- keeps a different form (bare `<visit>`, `<visit>-waiting#1`, `<visit>#svc1`).
-- The only fallback, add_child_price_cents, ran for `-add-` ids alone and
-- required the line's tag to be exactly the bare visit, so the rest stayed null.
--
-- LEO / Ashley 12/05 ($40, card started as HANA's waiting bucket) and
-- BRIAN / Gabrielle 12/01 ($55, split card) are the cases that surfaced it.
-- Sep 1 - Dec 8: 7 unpriced History entries, $303.
--
-- Fallback is now: same visit (by tickets_visit_id on both sides), same tech,
-- service name on the entry, and the line is not the exact match of another
-- live entry of that tech + service. If another entry in the visit with the
-- same tech + service also lacks an exact line, the match is ambiguous and the
-- fallback returns null (unchanged from the old `-add-` sibling rule).
-- Untagged lines still never match (tickets_visit_id(null) is null).
--
-- Dry run: prices 6 of the 7 archived holes correctly, no ticket line claimed
-- twice; 0 of today's 24 live priced entries change. The 7th (Carrie 10/29,
-- KELLY) was restored by hand under a different visit id and is out of reach.
--
-- Exact-id matches keep priority everywhere: price_completed_service_on_insert
-- only falls back when the exact sum is null, and the visit reprice below only
-- falls back for rows with no exact line.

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
    -- line already belongs (exactly) to another entry of this tech + service
    and not exists (
      select 1 from public.completed_services cs2
      where cs2.id = split_part(ti.queue_entry_id, '#', 1)
        and cs2.id <> p_cs_id
        and not coalesce(cs2.voided, false)
        and cs2.manicurist_id is not distinct from ti.staff1_id
        and ti.name = any(cs2.services)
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

create or replace function public.reprice_completed_services_for_visit(p_visit text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if p_visit is null then
    return;
  end if;

  with want as (
    select cs.id, cs.manicurist_id as old_id, cs.manicurist_name as old_name,
           cs.client_name, array_to_string(cs.services, ' + ') as services,
           cs.price_cents as old_cents,
           p.staff1_id, coalesce(m.name, p.staff1_name) as new_name,
           coalesce(m.color, p.staff1_color, cs.manicurist_color) as new_color,
           p.cents, p.ticket_number, p.business_date
    from public.completed_services cs
    cross join lateral public.paid_ticket_staff_for_entry(cs.id) p
    left join public.manicurists m on m.id = p.staff1_id
    where public.tickets_visit_id(cs.id) = p_visit
      and not coalesce(cs.voided, false)
      and p.staff1_id is distinct from cs.manicurist_id
  ),
  moved as (
    update public.completed_services cs
       set manicurist_id    = w.staff1_id,
           manicurist_name  = w.new_name,
           manicurist_color = w.new_color
      from want w
     where cs.id = w.id
    returning w.*
  )
  insert into public.ticket_tech_moves
    (source, business_date, ticket_number, entry_id, client_name, services,
     from_tech_id, from_tech, to_tech_id, to_tech, old_cents, new_cents)
  select 'live', business_date, ticket_number, id, client_name, services,
         old_id, old_name, staff1_id, new_name, old_cents, cents
  from moved;

  update public.completed_services cs
  set price_cents = (
    select sum(ti.ext_price_cents)
    from public.ticket_items ti
    join public.tickets t on t.id = ti.ticket_id
    where t.status = 'closed'
      and ti.queue_entry_id is not null
      and split_part(ti.queue_entry_id, '#', 1) = cs.id
      and (ti.staff1_id is null or cs.manicurist_id is null
           or ti.staff1_id = cs.manicurist_id)
  )
  where public.tickets_visit_id(cs.id) = p_visit
    and exists (
      select 1
      from public.ticket_items ti
      join public.tickets t on t.id = ti.ticket_id
      where t.status = 'closed'
        and ti.queue_entry_id is not null
        and split_part(ti.queue_entry_id, '#', 1) = cs.id
        and (ti.staff1_id is null or cs.manicurist_id is null
             or ti.staff1_id = cs.manicurist_id)
    );

  -- Fallback for any entry without an exact line (was: `-add-` ids only).
  update public.completed_services cs
  set price_cents = public.add_child_price_cents(cs.id, cs.manicurist_id, cs.services)
  where public.tickets_visit_id(cs.id) = p_visit
    and not exists (
      select 1
      from public.ticket_items ti
      join public.tickets t on t.id = ti.ticket_id
      where t.status = 'closed'
        and ti.queue_entry_id is not null
        and split_part(ti.queue_entry_id, '#', 1) = cs.id
        and (ti.staff1_id is null or cs.manicurist_id is null
             or ti.staff1_id = cs.manicurist_id)
    )
    and public.add_child_price_cents(cs.id, cs.manicurist_id, cs.services) is not null;

  update public.completed_services cs
  set price_cents = null
  where public.tickets_visit_id(cs.id) = p_visit
    and cs.price_cents is not null
    and not exists (
      select 1
      from public.ticket_items ti
      join public.tickets t on t.id = ti.ticket_id
      where t.status = 'closed'
        and ti.queue_entry_id is not null
        and split_part(ti.queue_entry_id, '#', 1) = cs.id
        and (ti.staff1_id is null or cs.manicurist_id is null
             or ti.staff1_id = cs.manicurist_id)
    )
    and public.add_child_price_cents(cs.id, cs.manicurist_id, cs.services) is null;
end;
$function$;
