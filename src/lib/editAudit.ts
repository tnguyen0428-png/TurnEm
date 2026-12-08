import { supabase } from './supabase';

/**
 * One PIN-confirmed edit, written to `edit_audit_log`.
 *
 * Ticket #28 (2026-12-04): Rondy's manicure moved from MIA to BRIAN and
 * nothing could say who did it. Every edit that now passes a receptionist PIN
 * (ticket-line tech change, History edit, closed-ticket unlock) records a row
 * here so the next one can be traced.
 *
 * Fire-and-forget, like recordPinAttempt: a logging failure must never block
 * the edit itself.
 */
export interface EditAuditRow {
  kind: 'ticket:tech-change' | 'history:edit' | 'ticket:closed-edit-unlock';
  receptionistId: string | null;
  receptionistName?: string | null;
  ticketId?: string | null;
  ticketNumber?: number | null;
  businessDate?: string | null;
  entryId?: string | null;
  clientName?: string | null;
  reason?: string | null;
  details?: Record<string, unknown> | null;
}

export function recordEdit(row: EditAuditRow) {
  void supabase
    .from('edit_audit_log')
    .insert({
      kind: row.kind,
      receptionist_id: row.receptionistId,
      receptionist_name: row.receptionistName ?? null,
      ticket_id: row.ticketId ?? null,
      ticket_number: row.ticketNumber ?? null,
      business_date: row.businessDate ?? null,
      entry_id: row.entryId ?? null,
      client_name: row.clientName ?? null,
      reason: row.reason || null,
      details: row.details ?? null,
    })
    .then(({ error }) => {
      if (error) console.warn('[edit audit] log failed:', error.message);
    });
}
