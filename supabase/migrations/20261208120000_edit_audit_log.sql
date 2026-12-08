-- edit_audit_log — who changed what, for edits that pass a receptionist PIN.
--
-- Ticket #28 on 2026-12-04: Rondy's manicure moved from MIA to BRIAN at
-- 1:07 PM and nothing could say who did it. Tech changes on ticket lines,
-- History edits and closed-ticket edit unlocks now ask for a receptionist PIN
-- and write a row here. Append-only; nothing reads it at runtime.

create table if not exists public.edit_audit_log (
  id                 bigserial primary key,
  logged_at          timestamptz not null default now(),
  kind               text not null,          -- 'ticket:tech-change' | 'history:edit' | 'ticket:closed-edit-unlock'
  receptionist_id    text,
  receptionist_name  text,
  ticket_id          uuid,
  ticket_number      integer,
  business_date      date,
  entry_id           text,                   -- completed_services / History entry id
  client_name        text,
  reason             text,
  details            jsonb                   -- e.g. {service, from_id, from_name, to_id, to_name}
);

comment on table public.edit_audit_log is
  'Append-only record of PIN-confirmed edits: ticket-line tech changes, History edits, closed-ticket edit unlocks. Who, when, what changed. Nothing reads it at runtime.';

create index if not exists edit_audit_log_ticket_idx on public.edit_audit_log (ticket_id);
create index if not exists edit_audit_log_date_idx   on public.edit_audit_log (business_date);

alter table public.edit_audit_log enable row level security;

drop policy if exists edit_audit_log_insert on public.edit_audit_log;
create policy edit_audit_log_insert on public.edit_audit_log
  for insert to anon, authenticated with check (true);
