// Tickets data layer. Self-contained — not threaded through AppContext for now,
// since tickets are read on-demand by the Register screen and the ticket modal.
// Money is integer cents end-to-end.

import { supabase } from './supabase';
import { getTodayLA } from '../utils/time';
import type { Payment, Ticket, TicketItem } from '../types';

// ── visit id helper ─────────────────────────────────────────────────────────
//
// All queue entries derive from a "parent" UUID. SPLIT_AND_ASSIGN children
// have ids of the form `${parent}-${manicuristId}` or `${parent}-waiting`,
// where the parent is a standard 36-char v4 UUID. A non-split entry's id IS
// the parent. Tickets are keyed on the parent (the "visit id"), so when we
// need to ask "which ticket does this queue entry / completed services row
// belong to?" we must use the parent prefix, not the row's raw id.
//
// getVisitId pulls the leading UUID off an id. If the id is a plain UUID
// (non-split case) it returns the id unchanged. If the id has a suffix
// (split child) it returns the parent UUID alone.

const VISIT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function getVisitId(id: string): string {
  if (!id) return id;
  const m = id.match(VISIT_ID_RE);
  return m ? m[0] : id;
}

// ── walk-in block backing ───────────────────────────────────────────────────
//
// A walk-in block's id is `walkin:<queueEntryId>`, keyed by synthWalkInAppt off
// the queue entry that existed WHEN THE BLOCK WAS CREATED. SPLIT_AND_ASSIGN then
// RE-KEYS the visit: it drops the parent entry outright and replaces it with
// `${parent}-${manicuristId}` / `${parent}-waiting` children. The block keeps
// the parent's id, so an exact-id lookup against the live queue finds nothing and
// the block looks orphaned the instant a second service goes to a second tech —
// while its own tech is still mid-service.
//
// (Nanette x SAM/PANDA, 2026-08-20: the Gel Pedicure was split to PANDA at ~11:05
// and the load-time orphan sweep deleted SAM's Gel Fill block at 11:07, ~17 min
// into the service, then again at 11:36. Turn credit and ticket #16 both survived;
// only the block died. Same shape as Jennifer Logan 2026-08-15.)
//
// So a block is ALSO backed when its id is an ANCESTOR of a live/completed id.
// The DIRECTION is what preserves the sweep's original purpose:
//   block `walkin:<parent>`, live `<parent>-mani-4`  -> a child is live -> KEEP
//   block `walkin:<parent>-mani-9` (a stale forked child that some other device
//     keeps re-uploading), live `<parent>-mani-4`    -> nothing beneath it is
//     live and it is not live itself                 -> SWEEP
// Sibling-level staleness — the regenerating phantom this sweep exists to kill —
// is still caught; only a parent whose OWN descendants are alive is spared.
// Deliberately NOT getVisitId(): collapsing both sides to the root UUID would
// make every stale sibling look backed and resurrect that phantom.
//
// Matching on `${qid}-` rather than a bare prefix stops an unrelated id that
// merely starts with the same characters from counting as a descendant.
// `claimedApptIds` closes the case where the ids are not related at all. Every
// match above compares the block's id to a queue/completed id — exactly or as an
// ancestor — so it only works while the visit KEEPS its identity. When a visit
// is re-keyed to an unrelated uuid, the block's id and the working id share
// nothing, both tests fail, and a live visit reads as an orphan (Cherie x
// KIMBERLY 2026-09-10: block `walkin:223b02e8…`, work under `80a5ef9d…`,
// deleted 9x mid-service). But the work has always known where it came from —
// `completed_services.original_appointment_id` (and a queue entry's
// `originalAppointment.id`) names the block directly. Passing those in means a
// block is backed whenever live or completed work CLAIMS it, whatever the ids
// look like.
//
// This can only ever spare a block, never delete one, and it spares it on the
// strongest possible evidence: real work pointing at it. Voided completed rows
// are excluded by the caller — a void means the work didn't happen, matching how
// assignHelpers treats originalAppointmentId.
export function isWalkInBlockBacked(
  qid: string,
  liveQueueIds: ReadonlySet<string>,
  completedIds: ReadonlySet<string>,
  claimedApptIds?: ReadonlySet<string>,
): boolean {
  if (!qid) return false;
  if (liveQueueIds.has(qid) || completedIds.has(qid)) return true;
  if (claimedApptIds?.has(`walkin:${qid}`)) return true;
  const childPrefix = `${qid}-`;
  for (const id of liveQueueIds) if (id.startsWith(childPrefix)) return true;
  for (const id of completedIds) if (id.startsWith(childPrefix)) return true;
  return false;
}

/**
 * The queue-entry id a check-in should USE for this appointment block, or null
 * to mint a fresh uuid.
 *
 * A walk-in block carries its visit's identity inside its own id
 * (`walkin:<visitId>`) — that convention is what `isWalkInBlockBacked` parses,
 * what the `tickets_complete_appointment_on_close` DB trigger matches on, and
 * what the ticket opened at check-in is keyed to. Check-in nevertheless minted a
 * brand-new `crypto.randomUUID()` every time, which is harmless the FIRST time
 * (the ticket is created against that new id) and destructive on a RE-check-in:
 * cancel a client off a tech and check the surviving block back in, and the same
 * visit now has two identities — the block and the ticket holding the old one,
 * the work carrying the new one. Everything downstream keys off that identity,
 * so both lookups miss at once:
 *   - `reconcileMissingTicketsForDate` finds no ticket for the new id and mints
 *     a phantom duplicate (Cherie #14, an unpaid $40 twin of the paid #5)
 *   - the orphan sweep no longer recognises the block and deletes it mid-service
 *     (the same visit, deleted 9x between 9:54 and 10:33)
 * Reusing the embedded id keeps block, queue entry and ticket as ONE identity
 * across a cancel/re-check-in, which kills both symptoms at the source.
 * (Cherie x KIMBERLY, 2026-09-10.)
 *
 * Only reuses an id that is genuinely free. An id already held by a live queue
 * entry, by one of its split children, or by a completed row belongs to a visit
 * that already exists — a second visit today on the same block, or a double
 * check-in — and must get its own fresh uuid instead.
 */
export function visitIdForCheckIn(
  apptId: string,
  liveQueueIds: ReadonlySet<string>,
  completedIds: ReadonlySet<string>,
): string | null {
  // Walk-in blocks carry their visit in their id (`walkin:<visitId>`). A
  // booked appointment's own uuid IS its visit id: checking it in, sending it
  // back to the book and checking it in again must land on the same visit,
  // or the database opens a second ticket for the same client (Haley Seder /
  // Maddie Samuelian, 2026-11-20: 3 and 2 visit ids for one booking each).
  let embedded: string;
  if (apptId.startsWith('walkin:')) embedded = apptId.slice('walkin:'.length);
  else if (BARE_UUID_RE.test(apptId)) embedded = apptId;
  else return null;
  if (!embedded) return null;
  if (liveQueueIds.has(embedded) || completedIds.has(embedded)) return null;
  const childPrefix = `${embedded}-`;
  for (const id of liveQueueIds) if (id.startsWith(childPrefix)) return null;
  for (const id of completedIds) if (id.startsWith(childPrefix)) return null;
  return embedded;
}

const BARE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The id a check-in should use. Reuses the candidate from visitIdForCheckIn
 * unless that visit already has a PAID or VOIDED ticket: the database never
 * touches a settled ticket again, so a reused id would leave the new visit's
 * services with no ticket at all. Any doubt (no candidate, lookup error)
 * falls back to a fresh id, which is the old behaviour.
 */
export async function resolveCheckInVisitId(candidate: string | null): Promise<string> {
  if (!candidate) return crypto.randomUUID();
  const { data, error } = await supabase
    .from('tickets')
    .select('id')
    .eq('queue_entry_id', candidate)
    .in('status', ['closed', 'voided'])
    .limit(1);
  if (error) {
    console.warn('[tickets] resolveCheckInVisitId:', error.message);
    return crypto.randomUUID();
  }
  return (data ?? []).length > 0 ? crypto.randomUUID() : candidate;
}

// ── DB ↔ TS mappers ──────────────────────────────────────────────────────────

interface DbTicket {
  id: string;
  ticket_number: number;
  business_date: string;
  queue_entry_id: string | null;
  appointment_id: string | null;
  completed_service_id: string | null;
  shift_id: string | null;
  client_name: string;
  client_phone: string;
  client_email: string;
  primary_manicurist_id: string | null;
  primary_manicurist_name: string;
  primary_manicurist_color: string;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  tip_cents: number;
  total_cents: number;
  paid_cents: number;
  status: Ticket['status'];
  note: string;
  void_reason: string;
  voided_by_receptionist_id: string | null;
  discounted_by_receptionist_id: string | null;
  opened_at: string;
  closed_at: string | null;
  updated_at: string;
}

interface DbTicketItem {
  id: string;
  ticket_id: string;
  kind: TicketItem['kind'];
  name: string;
  service_id: string | null;
  /** Specific queue entry id that produced this line (child id for split
   *  visits, own id for non-split). Null for manually-added lines from the
   *  ticket modal. */
  queue_entry_id: string | null;
  staff1_id: string | null;
  staff1_name: string;
  staff1_color: string;
  staff2_id: string | null;
  staff2_name: string;
  staff2_color: string;
  unit_price_cents: number;
  quantity: number;
  discount_cents: number;
  ext_price_cents: number;
  sort_order: number;
}

interface DbPayment {
  id: string;
  ticket_id: string;
  shift_id: string | null;
  method: Payment['method'];
  amount_cents: number;
  tendered_cents: number | null;
  change_cents: number | null;
  gift_card_code: string;
  processor: Payment['processor'];
  processor_payment_id: string;
  card_brand: string;
  card_last4: string;
  refund_of: string | null;
  captured_at: string;
}

function fromDbItem(row: DbTicketItem): TicketItem {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    kind: row.kind,
    name: row.name,
    serviceId: row.service_id,
    staff1Id: row.staff1_id,
    staff1Name: row.staff1_name,
    staff1Color: row.staff1_color,
    staff2Id: row.staff2_id,
    staff2Name: row.staff2_name,
    staff2Color: row.staff2_color,
    unitPriceCents: row.unit_price_cents,
    quantity: row.quantity,
    discountCents: row.discount_cents,
    extPriceCents: row.ext_price_cents,
    sortOrder: row.sort_order,
    queueEntryId: row.queue_entry_id ?? null,
  };
}

function fromDbPayment(row: DbPayment): Payment {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    shiftId: row.shift_id,
    method: row.method,
    amountCents: row.amount_cents,
    tenderedCents: row.tendered_cents,
    changeCents: row.change_cents,
    giftCardCode: row.gift_card_code,
    processor: row.processor,
    processorPaymentId: row.processor_payment_id,
    cardBrand: row.card_brand,
    cardLast4: row.card_last4,
    refundOf: row.refund_of,
    capturedAt: new Date(row.captured_at).getTime(),
  };
}

function fromDbTicket(row: DbTicket, items: DbTicketItem[], payments: DbPayment[]): Ticket {
  return {
    id: row.id,
    ticketNumber: row.ticket_number,
    businessDate: row.business_date,
    queueEntryId: row.queue_entry_id,
    appointmentId: row.appointment_id,
    completedServiceId: row.completed_service_id,
    shiftId: row.shift_id,
    clientName: row.client_name,
    clientPhone: row.client_phone,
    clientEmail: row.client_email,
    primaryManicuristId: row.primary_manicurist_id,
    primaryManicuristName: row.primary_manicurist_name,
    primaryManicuristColor: row.primary_manicurist_color,
    subtotalCents: row.subtotal_cents,
    discountCents: row.discount_cents,
    taxCents: row.tax_cents,
    tipCents: row.tip_cents,
    totalCents: row.total_cents,
    paidCents: row.paid_cents,
    status: row.status,
    note: row.note,
    voidReason: row.void_reason,
    voidedByReceptionistId: row.voided_by_receptionist_id ?? null,
    discountedByReceptionistId: row.discounted_by_receptionist_id ?? null,
    openedAt: new Date(row.opened_at).getTime(),
    closedAt: row.closed_at ? new Date(row.closed_at).getTime() : null,
    updatedAt: new Date(row.updated_at).getTime(),
    items: items
      .filter((i) => i.ticket_id === row.id)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(fromDbItem),
    payments: payments
      .filter((p) => p.ticket_id === row.id)
      .sort((a, b) => new Date(a.captured_at).getTime() - new Date(b.captured_at).getTime())
      .map(fromDbPayment),
  };
}

// ── money formatting ─────────────────────────────────────────────────────────

/**
 * Format integer cents as a dollar string. Negative values get a leading
 * minus, never parens. Always shows two decimals.
 */
export function formatMoneyCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remainder = abs % 100;
  return `${sign}$${dollars.toLocaleString('en-US')}.${remainder.toString().padStart(2, '0')}`;
}

/**
 * Coerce a free-text dollar input into integer cents. Strips $, commas, and
 * whitespace. Negative numbers and decimals supported. Empty/garbage → 0.
 * Rounds to the nearest cent (avoids 5.005 → 500 floor truncation).
 */
export function parseDollarsToCents(input: string | number | null | undefined): number {
  if (input == null) return 0;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return 0;
    return Math.round(input * 100);
  }
  const cleaned = input.replace(/[$,\s]/g, '');
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return 0;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/**
 * Allocate the next gift-card serial number. Sequential, salon-wide. Reads
 * the current max serial off existing gift_card_sale ticket_items by name
 * pattern ("Gift Certificate #1606834460") and returns the next one as a
 * 5-digit-min padded string. Race-prone at huge scale but salon volume is far
 * below where that matters; if a collision ever happens the cashier just
 * picks a new number manually.
 *
 * Paginated: Supabase caps a single .select() at 1000 rows by default and
 * we silently undercount the max once we cross that threshold (which we
 * did after the SalonBiz history import). We page through in chunks and
 * track the max as we go.
 */
// TurnEm gift cards use a "TM<number>" serial (e.g. TM10100) to distinguish
// them from the imported SalonBiz cards (bare digit serials like 1606834481).
// This returns the NEXT TurnEm serial: max existing "TM<n>" + 1, seeded at
// TM10100 when none exist yet. SalonBiz digit serials are intentionally
// ignored so the two sequences never collide.
const TM_SERIAL_SEED = 10100;
export async function nextGiftCardSerial(): Promise<string> {
  const pageSize = 1000;
  let maxTm = 0;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('ticket_items')
      .select('name, tickets(status)')
      .eq('kind', 'gift_card_sale')
      .range(offset, offset + pageSize - 1);
    if (error) {
      console.warn('[tickets] nextGiftCardSerial:', error.message);
      return `TM${TM_SERIAL_SEED}`;
    }
    const rows = (data ?? []) as Array<{ name: string; tickets: { status?: string } | { status?: string }[] | null }>;
    for (const row of rows) {
      // Skip sale lines on a VOIDED ticket — that serial was never really
      // sold, so it's free to reuse for the next purchase.
      const tk = Array.isArray(row.tickets) ? row.tickets[0] : row.tickets;
      if (tk?.status === 'voided') continue;
      const m = (row.name ?? '').match(/#TM(\d+)/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (Number.isFinite(n) && n > maxTm) maxTm = n;
      }
    }
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return `TM${maxTm > 0 ? maxTm + 1 : TM_SERIAL_SEED}`;
}

// ── pricing math ─────────────────────────────────────────────────────────────

export function computeLineExt(line: { unitPriceCents: number; quantity: number; discountCents: number; kind?: string }): number {
  const raw = line.unitPriceCents * line.quantity - line.discountCents;
  // A redo line is a deduction charged back to the manicurist whose work was
  // redone, so it is meant to be negative. Every other line floors at $0.
  if (line.kind === 'redo') return Math.min(0, raw);
  return Math.max(0, raw);
}

/** Subtotal of raw ticket_items rows, with the same per-line rules as
 *  computeLineExt (redo lines count negative). */
export function sumItemRowsCents(
  rows: Array<{ unit_price_cents: number; quantity: number; discount_cents: number; kind?: string | null }>,
): number {
  return rows.reduce(
    (s, it) =>
      s +
      computeLineExt({
        unitPriceCents: it.unit_price_cents,
        quantity: it.quantity,
        discountCents: it.discount_cents,
        kind: it.kind ?? undefined,
      }),
    0,
  );
}

// ── line identity (phantom-duplicate prevention) ─────────────────────────────
//
// Every inserted ticket_items row carries a stable `line_uid`. The DB has a
// UNIQUE index on it, and all inserts use ON CONFLICT (line_uid) DO NOTHING,
// so the SAME logical line written twice — by a different code path or at a
// different queue stage — collapses to a single row instead of becoming a
// phantom duplicate. This replaces the fragile family of queue_entry_id
// pattern-matching triggers, which kept missing new qid shapes.
//
// The hard constraint: a line_uid must be IDENTICAL for the two writes of one
// logical line, yet DISTINCT for two genuinely separate lines — including a
// legitimate second copy of the same service, same price, same technician.
//
// Two namespaces:
//   * Structured queue lines (qid like `<visit>-mani-7`, `<visit>-waiting-mani-7`,
//     `<visit>-mani-7#svc1`) get a deterministic id built from the parts that
//     survive a stage change:
//        q:<visitRoot>:<manicuristToken>:<slot>
//     - visitRoot      = getVisitId(qid): strips the volatile stage prefix so
//                        `-mani-7` and `-waiting-mani-7` map to the same visit.
//     - manicuristToken= last `mani-<n>` in the qid: keeps split-visit siblings
//                        (different techs on one visit) distinct. '_' if absent.
//     - slot           = trailing `#svc<i>` / `#<i>` number: keeps multiple
//                        service slots — incl. a legit repeat of the same
//                        service in one entry (#svc0/#svc1) — distinct. '0' if
//                        absent.
//     Two writes of one logical slot collapse; distinct slots/techs do not.
//   * Everything else (no qid, a bare visit id with no structure, or a
//     synthetic `-add-` id) is a cashier/modal line with no shared queue
//     identity, so it gets a FRESH unique id. This guarantees a legitimately
//     duplicated modal line is never collapsed. (It also means a modal line
//     that happens to duplicate a queue line is not auto-collapsed — no worse
//     than before, and never drops real revenue.)
function genLineUid(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === 'function') {
    try {
      return c.randomUUID();
    } catch {
      /* fall through to manual id */
    }
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// The service name a deferred-row entry carries after its tech token.
//
// One tech doing several services back-to-back on one visit gets one queue
// entry PER SERVICE (MultiServiceAssign deferred rows):
//   `<visit>-mani-13-Gel Full Set`, `<visit>-mani-13-Gel Pedicure`
// Visit + tech + slot alone are identical for those two, so both mapped to
// `q:<visit>:mani-13:0` and the second service's line was silently dropped by
// ON CONFLICT DO NOTHING. (Tatum Allende x BRIAN, ticket #26, 2026-12-01: the
// Gel Pedicure started at 4:04pm and never reached the ticket.)
//
// Returns '' for every other shape, so their uids are unchanged:
//   `<visit>-mani-7`, `<visit>-mani-7#svc1`, `<visit>-mani-3-mani-7`,
//   `<visit>-mani-7-waiting` (stage suffix, not a service).
// SQL twin: public.ticket_line_uid_for_qid. MUST stay in lockstep.
function serviceTailForQid(qid: string): string {
  const re = /mani-\d+/g;
  let end = -1;
  for (let m = re.exec(qid); m; m = re.exec(qid)) end = m.index + m[0].length;
  if (end < 0) return '';
  return qid
    .slice(end)
    .replace(/#.*$/, '')
    .replace(/^-+/, '')
    .replace(/(?:-waiting)+$/, '')
    .replace(/^waiting$/, '');
}

export function lineUidForQid(qid: string | null | undefined): string {
  if (qid && !qid.includes('-add-')) {
    const visitRoot = getVisitId(qid);
    // Only treat as a structured queue line if getVisitId actually stripped
    // something — a bare visit id (no suffix) is a modal fallback line and
    // must stay unique so legit duplicates survive.
    if (visitRoot && visitRoot !== qid) {
      const maniMatches = qid.match(/mani-\d+/g);
      const maniToken =
        maniMatches && maniMatches.length ? maniMatches[maniMatches.length - 1] ?? '_' : '_';
      // Trailing `#svc<i>` or `#<i>` number = the service slot. Keeps multiple
      // slots (incl. a legit repeat of the same service) distinct.
      let slot = '0';
      const slotMatches = qid.match(/#(?:svc)?\d+/g);
      const lastSlot = slotMatches && slotMatches.length ? slotMatches[slotMatches.length - 1] : null;
      const slotNum = lastSlot ? lastSlot.match(/\d+/) : null;
      if (slotNum && slotNum[0]) slot = slotNum[0];
      const svcTail = serviceTailForQid(qid);
      return svcTail
        ? `q:${visitRoot}:${maniToken}:${slot}:${svcTail}`
        : `q:${visitRoot}:${maniToken}:${slot}`;
    }
  }
  return `u:${genLineUid()}`;
}

// ── reads ────────────────────────────────────────────────────────────────────

/** Fetch a single ticket with its items and payments. Internal — used by
 * fetchTicketByQueueEntry and the reconcile helpers. Not exported because
 * no external caller needs to read a ticket by raw id today. */
async function fetchTicket(ticketId: string): Promise<Ticket | null> {
  const [tRes, iRes, pRes] = await Promise.all([
    supabase.from('tickets').select('*').eq('id', ticketId).maybeSingle(),
    supabase.from('ticket_items').select('*').eq('ticket_id', ticketId),
    supabase.from('payments').select('*').eq('ticket_id', ticketId),
  ]);
  if (tRes.error) { console.error('[tickets] fetchTicket:', tRes.error.message); return null; }
  if (!tRes.data) return null;
  return fromDbTicket(
    tRes.data as DbTicket,
    (iRes.data ?? []) as DbTicketItem[],
    (pRes.data ?? []) as DbPayment[],
  );
}

/**
 * List tickets for an LA-local business date. Use status filter to get just
 * Open or just Closed for the Register tab.
 */
// Paginated reads of children scoped by ticket_id. Supabase caps a single
// .select() at 1000 rows by default. A single bootstrap ticket (the SalonBiz
// gift-cert migration) carries ~1900 line items and starved the page —
// fetchTicketsForDate's `.in('ticket_id', ids)` for items returned all 1000
// rows of the migration ticket and zero rows for every other open ticket on
// the same day, leaving the Register's SERVICES column blank.
const PAGE_SIZE = 1000;

// Max ticket_ids per `.in(...)` filter. Supabase sends the filter in the URL
// query string (ticket_id=in.(uuid,uuid,…)); a wide report range yields
// thousands of ids (~37 chars each), which overflows the gateway URL limit and
// fails the WHOLE request — so items/payments came back empty and Service /
// Gift / Payment totals showed $0 on custom ranges. Batching keeps every URL
// small; batches run in parallel and each is still paginated past 1000 rows.
const ID_BATCH_SIZE = 200;

function chunkIds(ids: string[], size: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

async function fetchItemsForTicketIds(ids: string[]): Promise<DbTicketItem[]> {
  if (ids.length === 0) return [];
  const batches = await Promise.all(
    chunkIds(ids, ID_BATCH_SIZE).map(async (batch) => {
      const rows: DbTicketItem[] = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const { data, error } = await supabase
          .from('ticket_items')
          .select('*')
          .in('ticket_id', batch)
          .range(offset, offset + PAGE_SIZE - 1);
        if (error) { console.error('[tickets] fetchItemsForTicketIds:', error.message); break; }
        const page = (data ?? []) as DbTicketItem[];
        rows.push(...page);
        if (page.length < PAGE_SIZE) break;
      }
      return rows;
    }),
  );
  return batches.flat();
}

async function fetchPaymentsForTicketIds(ids: string[]): Promise<DbPayment[]> {
  if (ids.length === 0) return [];
  const batches = await Promise.all(
    chunkIds(ids, ID_BATCH_SIZE).map(async (batch) => {
      const rows: DbPayment[] = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const { data, error } = await supabase
          .from('payments')
          .select('*')
          .in('ticket_id', batch)
          .range(offset, offset + PAGE_SIZE - 1);
        if (error) { console.error('[tickets] fetchPaymentsForTicketIds:', error.message); break; }
        const page = (data ?? []) as DbPayment[];
        rows.push(...page);
        if (page.length < PAGE_SIZE) break;
      }
      return rows;
    }),
  );
  return batches.flat();
}

export async function fetchTicketsForDate(
  dateLA: string,
  status?: Ticket['status'] | 'all',
): Promise<Ticket[]> {
  let query = supabase.from('tickets').select('*').eq('business_date', dateLA);
  if (status && status !== 'all') query = query.eq('status', status);
  query = query.order('opened_at', { ascending: false });
  const { data: tRows, error } = await query;
  if (error) { console.error('[tickets] fetchTicketsForDate:', error.message); return []; }
  if (!tRows || tRows.length === 0) return [];

  const ids = tRows.map((r) => (r as DbTicket).id);
  const [items, payments] = await Promise.all([
    fetchItemsForTicketIds(ids),
    fetchPaymentsForTicketIds(ids),
  ]);
  return tRows.map((r) => fromDbTicket(r as DbTicket, items, payments));
}

/**
 * List every ticket attached to a single shift (i.e. closed against it).
 * Used by the Close Shift screen to show itemized payment and ticket lists.
 */
export async function fetchTicketsForShift(shiftId: string): Promise<Ticket[]> {
  const { data: tRows, error } = await supabase
    .from('tickets')
    .select('*')
    .eq('shift_id', shiftId)
    .order('closed_at', { ascending: true });
  if (error) { console.error('[tickets] fetchTicketsForShift:', error.message); return []; }
  if (!tRows || tRows.length === 0) return [];

  const ids = tRows.map((r) => (r as DbTicket).id);
  const [items, payments] = await Promise.all([
    fetchItemsForTicketIds(ids),
    fetchPaymentsForTicketIds(ids),
  ]);
  return tRows.map((r) => fromDbTicket(r as DbTicket, items, payments));
}

/**
 * List tickets across an inclusive LA-local business-date range — used by the
 * Reports tabs. Returns every ticket whose `business_date` falls in
 * [fromDateLA, toDateLA], regardless of status. Caller can filter further.
 */
export async function fetchTicketsForRange(
  fromDateLA: string,
  toDateLA: string,
): Promise<Ticket[]> {
  const { data: tRows, error } = await supabase
    .from('tickets')
    .select('*')
    .gte('business_date', fromDateLA)
    .lte('business_date', toDateLA)
    .order('opened_at', { ascending: false });
  if (error) { console.error('[tickets] fetchTicketsForRange:', error.message); return []; }
  if (!tRows || tRows.length === 0) return [];

  const ids = tRows.map((r) => (r as DbTicket).id);
  const [items, payments] = await Promise.all([
    fetchItemsForTicketIds(ids),
    fetchPaymentsForTicketIds(ids),
  ]);
  return tRows.map((r) => fromDbTicket(r as DbTicket, items, payments));
}

/**
 * List every VOIDED ticket whose void actually happened within an inclusive
 * LA-local date range — used by the Sales report's Cancellations & Void
 * section. Deliberately separate from fetchTicketsForRange: that one scopes
 * by business_date (when the ticket was opened), but a ticket can be voided
 * on a later calendar day than it was opened, and the report should show the
 * void on the day it happened, not the ticket's original business day.
 *
 * `closed_at` doubles as "voided at" here — voidTicket() stamps it in the
 * same update that sets status='voided'. Falls back to updated_at for the
 * rare legacy row where closed_at is somehow null. The '-07:00' fixed offset
 * mirrors the todayMidnightLA construction already used in AppContext.tsx.
 */
export async function fetchVoidedTicketsForRange(
  fromDateLA: string,
  toDateLA: string,
): Promise<Ticket[]> {
  const fromMs = new Date(fromDateLA + 'T00:00:00-07:00').toISOString();
  const toMs = new Date(toDateLA + 'T23:59:59.999-07:00').toISOString();
  const { data: tRows, error } = await supabase
    .from('tickets')
    .select('*')
    .eq('status', 'voided')
    .or(
      `and(closed_at.gte.${fromMs},closed_at.lte.${toMs}),` +
      `and(closed_at.is.null,updated_at.gte.${fromMs},updated_at.lte.${toMs})`,
    )
    .order('closed_at', { ascending: false });
  if (error) { console.error('[tickets] fetchVoidedTicketsForRange:', error.message); return []; }
  if (!tRows || tRows.length === 0) return [];

  const ids = tRows.map((r) => (r as DbTicket).id);
  const [items, payments] = await Promise.all([
    fetchItemsForTicketIds(ids),
    fetchPaymentsForTicketIds(ids),
  ]);
  return tRows.map((r) => fromDbTicket(r as DbTicket, items, payments));
}

/**
 * Find a ticket that already has a LINE for this visit, even when the ticket
 * itself is keyed to a different queue entry. Matches the visit id exactly or
 * as the prefix of a split line (`${visitId}#...`).
 *
 * Returns the most recently opened non-voided match, or null.
 */
export async function fetchTicketByLineQueueEntry(visitId: string): Promise<Ticket | null> {
  const { data: itemRows, error: itemErr } = await supabase
    .from('ticket_items')
    .select('ticket_id')
    .or(`queue_entry_id.eq.${visitId},queue_entry_id.like.${visitId}#%`);
  if (itemErr) {
    console.warn('[tickets] fetchTicketByLineQueueEntry items:', itemErr.message);
    return null;
  }
  if (!itemRows || itemRows.length === 0) return null;

  const ids = Array.from(
    new Set((itemRows as { ticket_id: string }[]).map((r) => r.ticket_id).filter(Boolean)),
  );
  if (ids.length === 0) return null;

  const { data: tRows, error: tErr } = await supabase
    .from('tickets')
    .select('id')
    .in('id', ids)
    .neq('status', 'voided')
    .order('opened_at', { ascending: false });
  if (tErr) {
    console.warn('[tickets] fetchTicketByLineQueueEntry tickets:', tErr.message);
    return null;
  }
  if (!tRows || tRows.length === 0) return null;

  return fetchTicket((tRows[0] as { id: string }).id);
}

/**
 * Find an existing OPEN ticket for the given client on a business date.
 * Matches in priority order:
 *   1. clientPhone (when both sides have one) — strict equality.
 *   2. clientName (case-insensitive trim) — fallback for walk-ins without
 *      a phone, or when one of them is missing the phone.
 *
 * Returns the most recently opened matching ticket, or null. Used to
 * consolidate multiple queue entries for the same visit onto one ticket.
 */
export async function findOpenTicketForClient(
  clientName: string,
  clientPhone: string,
  businessDate: string,
): Promise<Ticket | null> {
  const phone = (clientPhone ?? '').trim();
  const name = (clientName ?? '').trim();
  if (!name && !phone) return null;

  // Pull all open tickets for the date, then match in JS so we can do
  // case-insensitive name comparison without a Postgres ilike chain.
  const { data, error } = await supabase
    .from('tickets')
    .select('id, client_name, client_phone, opened_at')
    .eq('business_date', businessDate)
    .eq('status', 'open')
    .order('opened_at', { ascending: false });
  if (error) {
    console.warn('[tickets] findOpenTicketForClient:', error.message);
    return null;
  }
  if (!data || data.length === 0) return null;

  type Row = { id: string; client_name: string; client_phone: string; opened_at: string };
  const rows = data as Row[];

  // Phone match wins when both sides have a phone.
  if (phone) {
    const byPhone = rows.find((r) => (r.client_phone ?? '').trim() === phone);
    if (byPhone) return fetchTicket(byPhone.id);
  }
  // Otherwise fall back to case-insensitive name match.
  const lowerName = name.toLowerCase();
  const byName = rows.find((r) => (r.client_name ?? '').trim().toLowerCase() === lowerName);
  if (byName) return fetchTicket(byName.id);
  return null;
}

/**
 * Stamp a `visitId` onto a closed ticket whose `queue_entry_id` is currently
 * NULL. Used by `reconcileMissingTicketsForDate` (and `TicketModal.handleProcess`)
 * to retroactively link a manual "+ NEW TICKET" ticket to the manicurist's
 * completed visit so subsequent reconcile passes can see the linkage and
 * don't spawn a phantom duplicate open ticket.
 *
 * Guarded by `.is('queue_entry_id', null)` so we never overwrite an existing
 * link (protects the legitimate "two visits same day, same client" case —
 * the second visit gets its own row). Optionally backfills primary manicurist
 * fields if they're also null. Returns true if any column changed.
 *
 * Safe to call against tickets in any status; only the queue_entry_id-null
 * condition gates the write.
 */
export async function linkClosedTicketToVisit(
  ticketId: string,
  visitId: string,
  staff?: { id: string; name: string; color: string },
): Promise<boolean> {
  if (!ticketId || !visitId) return false;

  // Fetch current state so we know whether to also backfill staff.
  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('id, queue_entry_id, primary_manicurist_id, status')
    .eq('id', ticketId)
    .maybeSingle();
  if (tErr) {
    console.warn('[tickets] linkClosedTicketToVisit fetch:', tErr.message);
    return false;
  }
  if (!tRow) return false;
  const row = tRow as {
    id: string;
    queue_entry_id: string | null;
    primary_manicurist_id: string | null;
    status: string;
  };
  if (row.queue_entry_id) return false; // already linked, never overwrite

  const patch: Record<string, unknown> = { queue_entry_id: visitId };
  if (!row.primary_manicurist_id && staff?.id) {
    patch.primary_manicurist_id = staff.id;
    patch.primary_manicurist_name = staff.name;
    patch.primary_manicurist_color = staff.color;
  }
  patch.updated_at = new Date().toISOString();

  const { error: uErr } = await supabase
    .from('tickets')
    .update(patch)
    .eq('id', ticketId)
    .is('queue_entry_id', null); // re-check at write time to avoid TOCTOU
  if (uErr) {
    console.warn('[tickets] linkClosedTicketToVisit update:', uErr.message);
    return false;
  }
  return true;
}

/**
 * Continuous backfill of a ticket's appointment_id while the visit is open.
 *
 * The appointment id is otherwise written only once, at ticket creation, off
 * the queue entry's originalAppointment. If that link wasn't on the entry yet
 * at that instant (check-in ordering) or the ticket was opened via the
 * append/consolidate path, the id is silently left null and never recovered —
 * which is why a paid appointment could fail to darken in the book (Jone
 * Coleman 2026-06-02). Calling this on every reconcile pass gives the link the
 * whole service window to attach, so by checkout the ticket reliably points at
 * its appointment. The book then darkens the EXACT block by id (never by name),
 * so two same-name/same-tech bookings (mother + daughter) can't darken each
 * other.
 *
 * Guarded by `.is('appointment_id', null)` so we never overwrite an existing
 * link (protects the legit "two visits same day, same client" case). Idempotent:
 * a no-op once the id is set.
 */
export async function backfillTicketAppointment(
  visitId: string,
  appointmentId: string,
): Promise<void> {
  if (!visitId || !appointmentId) return;
  const { error } = await supabase
    .from('tickets')
    .update({ appointment_id: appointmentId, updated_at: new Date().toISOString() })
    .eq('queue_entry_id', visitId)
    .is('appointment_id', null);
  if (error) console.warn('[tickets] backfillTicketAppointment:', error.message);
}

/**
 * Reconcile: for each completed entry on `dateLA` that has no matching
 * ticket, either:
 *   - append its services to an existing OPEN ticket for the same client
 *     (so a customer who got a manicure + pedicure ends up on one ticket
 *     for checkout), or
 *   - retroactively link a CLOSED manual "+ NEW TICKET" ticket for the same
 *     client whose queue_entry_id is still null (the cashier closed the
 *     visit at the register before the manicurist pressed DONE), or
 *   - create a new ticket if neither of the above matches.
 *
 * Returns { created, appendedTo } counts so callers can log. The closed-ticket
 * link path doesn't increment either counter — it's a silent repair.
 *
 * Matching priority for "same client":
 *   1. Phone match (when both sides have a phone)
 *   2. Case-insensitive trimmed name match
 * Same priority that `findOpenTicketForClient` uses elsewhere in the app.
 *
 * Idempotent — safe to run repeatedly. The first pass checks queue_entry_id
 * uniqueness; the consolidation pass keeps appending into the same open
 * ticket without ever duplicating service lines (appendItemsToTicket already
 * de-dupes by name + serviceId).
 */
export async function reconcileMissingTicketsForDate(
  dateLA: string,
  completedEntries: Array<{
    id: string;
    clientName: string;
    clientPhone?: string;
    services: string[];
    manicuristId: string;
    manicuristName: string;
    manicuristColor: string;
    completedAt: number;
    /** The appointment block this work came from (`originalAppointmentId`).
     *  Used to recognise a ticket opened under the visit's PREVIOUS identity —
     *  see the re-key guard below. Optional: omit and behaviour is unchanged. */
    originalAppointmentId?: string | null;
  }>,
  salonServices: Array<{ id: string; name: string; price: number }>,
): Promise<{ created: number; appendedTo: number }> {
  if (completedEntries.length === 0) return { created: 0, appendedTo: 0 };

  // Bulk-fetch in one round trip: every ticket for the date plus its lookup
  // keys (queue_entry_id, client_name/phone, primary_manicurist_id). The
  // previous implementation re-queried for every completed entry via
  // findOpenTicketForClient — O(N) round trips for N candidates. This is
  // O(1) plus pure-JS lookups inside the loop.
  const { data: existing, error } = await supabase
    .from('tickets')
    .select('id, queue_entry_id, client_name, client_phone, primary_manicurist_id, status')
    .eq('business_date', dateLA);
  if (error) {
    console.warn('[tickets] reconcileMissingTicketsForDate fetch failed:', error.message);
    return { created: 0, appendedTo: 0 };
  }
  type ExistingRow = {
    id: string;
    queue_entry_id: string | null;
    client_name: string | null;
    client_phone: string | null;
    primary_manicurist_id: string | null;
    status: string;
  };
  const existingRows = (existing ?? []) as ExistingRow[];
  // Set of "visit ids" already on a ticket. We NORMALIZE through getVisitId
  // here so the set always contains the bare visit UUID, even if a given
  // ticket happens to store a non-canonical suffixed form like
  // `${parent}-waiting` in its queue_entry_id (older code paths and the DB
  // trigger using parent_queue_id directly can both produce that).
  // Without this normalization, an existing ticket with a suffixed
  // queue_entry_id would be invisible to `existingByVisitId.has(visitId)`
  // on the lookup side (which IS normalized via getVisitId), and we'd
  // create a phantom duplicate ticket. Seen in ticket #66 (2026-05-17).
  const existingByVisitId = new Set(
    existingRows
      .map((r) => (r.queue_entry_id ? getVisitId(r.queue_entry_id) : null))
      .filter((v): v is string => !!v),
  );
  // Ticket ids for the date: a `${ticketId}-add-${staff}` row (a service rung
  // on a ticket with no queue visit) belongs to that ticket already.
  const ticketIds = new Set(existingRows.map((r) => r.id));

  // Lookup maps for the "is there already an open ticket for this client?"
  // check. Phone wins when both sides have one, then case-insensitive name.
  // We only consider OPEN tickets — closed/voided tickets shouldn't absorb
  // newly completed services.
  type OpenLookup = { id: string; primaryManicuristId: string | null };
  const openByPhone = new Map<string, OpenLookup>();
  const openByName = new Map<string, OpenLookup>();
  // Parallel lookup maps for CLOSED tickets whose queue_entry_id is still
  // null. These are manual "+ NEW TICKET" tickets the cashier created and
  // closed at the register WITHOUT a queue linkage. When a manicurist later
  // presses DONE on the queue card for the same visit, we want to stamp the
  // visit_id onto the existing closed ticket — NOT create a phantom new one.
  // (Closed tickets that already have a queue_entry_id are excluded: they
  //  represent a different, already-linked visit. Voided tickets are also
  //  excluded — voiding means "this didn't happen, retry the visit fresh".)
  type ClosedLookup = { id: string };
  const closedNoQidByPhone = new Map<string, ClosedLookup>();
  const closedNoQidByName = new Map<string, ClosedLookup>();
  for (const r of existingRows) {
    if (r.status === 'open') {
      const lookup: OpenLookup = { id: r.id, primaryManicuristId: r.primary_manicurist_id };
      const phone = (r.client_phone ?? '').trim();
      if (phone) openByPhone.set(phone, lookup);
      const lname = (r.client_name ?? '').trim().toLowerCase();
      // 'walk-in' is the generic name — never merge two anonymous walk-ins.
      if (lname && lname !== 'walk-in') openByName.set(lname, lookup);
    } else if (r.status === 'closed' && !r.queue_entry_id) {
      const lookup: ClosedLookup = { id: r.id };
      const phone = (r.client_phone ?? '').trim();
      if (phone) closedNoQidByPhone.set(phone, lookup);
      const lname = (r.client_name ?? '').trim().toLowerCase();
      if (lname && lname !== 'walk-in') closedNoQidByName.set(lname, lookup);
    }
  }

  // Sort by completion time so the first service for a given client wins
  // the "create" path, and subsequent ones append.
  const ordered = [...completedEntries].sort((a, b) => a.completedAt - b.completedAt);

  let created = 0;
  let appendedTo = 0;

  for (const c of ordered) {
    if (!c.manicuristId) continue;          // can't credit a ticket without staff
    const visitId = getVisitId(c.id);
    if (existingByVisitId.has(visitId)) continue; // already linked to a ticket via the visit
    // `${ticketId}-add-${staff}`: the "visit" IS that ticket, so there is
    // nothing to append or create (Dec 13–14 phantom tickets #21/#39/#45/#50).
    if (ticketIds.has(visitId) && c.id.startsWith(`${visitId}-add-`)) continue;

    // Re-key guard. The check above asks "is a ticket keyed to the id this work
    // carries NOW?" — which misses whenever the visit was re-keyed after its
    // ticket was opened. All three of this function's paths then fall through:
    // the visit-id lookup misses, the open-ticket-by-client lookup misses if
    // checkout just closed the real ticket (a seconds-wide race), and the
    // closed-ticket adoption below only accepts a ticket whose key is EMPTY, not
    // one whose key is merely from the visit's earlier identity. Result: a
    // phantom duplicate — Cherie's unpaid ticket #14, a $40 twin of the paid #5,
    // minted 1.4s after #5 closed.
    //
    // The work names its originating block, and that block names the visit id
    // the ticket was opened under. If THAT is already on a ticket, this work is
    // already accounted for and must not spawn a second one.
    //
    // Deliberately only SKIPS — it never creates, adopts or edits. The worst
    // case is that a service goes unbilled and a human has to add it, which is
    // recoverable; minting a duplicate ticket is how clients get charged twice.
    // Logged loudly rather than silently, so it is visible when it happens.
    const originVisitId = c.originalAppointmentId?.startsWith('walkin:')
      ? getVisitId(c.originalAppointmentId.slice('walkin:'.length))
      : null;
    if (originVisitId && existingByVisitId.has(originVisitId)) {
      console.warn(
        `[tickets] reconcile: "${c.clientName}" completed as ${visitId} but its block ` +
        `(${c.originalAppointmentId}) is already on a ticket under ${originVisitId} — ` +
        `the visit was re-keyed. Skipping ticket creation; check the service is on that ticket.`,
      );
      continue;
    }

    const items = (c.services ?? [])
      .filter((name) => typeof name === 'string' && name.trim().length > 0)
      .map((svcName) => {
        const svc = salonServices.find((s) => s.name === svcName);
        return {
          name: svcName,
          serviceId: svc?.id ?? null,
          staff1Id: c.manicuristId,
          staff1Name: c.manicuristName,
          staff1Color: c.manicuristColor,
          unitPriceCents: Math.round((svc?.price ?? 0) * 100),
          quantity: 1,
        };
      });
    if (items.length === 0) continue;

    // Look for an existing OPEN ticket for the same client on this date in
    // the in-memory map. No round trip.
    const phone = (c.clientPhone ?? '').trim();
    const lname = (c.clientName ?? '').trim().toLowerCase();
    const match =
      (phone && openByPhone.get(phone)) ||
      (lname && lname !== 'walk-in' ? openByName.get(lname) : undefined);

    if (match) {
      await appendItemsToTicket(match.id, items, { allowDuplicates: true });
      // Backfill staff on the existing ticket if it's missing one.
      if (!match.primaryManicuristId && c.manicuristId) {
        await backfillTicketStaff(
          // No queue_entry_id captured in the lookup; fall back to the
          // visit id which matches what backfillTicketStaff expects for
          // ticket-creation cases (it looks up tickets by queue_entry_id).
          visitId,
          c.manicuristId,
          c.manicuristName,
          c.manicuristColor,
        );
        match.primaryManicuristId = c.manicuristId;
      }
      // Record the visit id so subsequent split-sibling iterations don't
      // re-append the same lines on this run.
      existingByVisitId.add(visitId);
      appendedTo += 1;
      continue;
    }

    // No open ticket for this client — but check whether the cashier
    // already created and CLOSED a manual "+ NEW TICKET" ticket for the
    // same client today that's still missing its queue_entry_id link.
    // If so, stamp this visit's id onto it instead of spawning a phantom
    // duplicate open ticket. Use the canonical phone-then-name priority.
    // We pick a closed match only if it's still unlinked — never overwrite
    // an existing queue_entry_id (that protects the legitimate "two visits
    // same day, same client" case, where the second visit gets its own row).
    const closedMatch =
      (phone && closedNoQidByPhone.get(phone)) ||
      (lname && lname !== 'walk-in' ? closedNoQidByName.get(lname) : undefined);
    if (closedMatch) {
      const linked = await linkClosedTicketToVisit(closedMatch.id, visitId, {
        id: c.manicuristId,
        name: c.manicuristName,
        color: c.manicuristColor,
      });
      if (linked) {
        console.info(
          '[tickets] reconcile: linked closed manual ticket', closedMatch.id,
          'to visit', visitId, 'for client', c.clientName,
        );
        // Remove from the lookup so a later iteration in this same pass
        // can't re-link the same closed ticket to a different visit.
        if (phone) closedNoQidByPhone.delete(phone);
        if (lname) closedNoQidByName.delete(lname);
        existingByVisitId.add(visitId);
        continue;
      }
      // Link failed (race: someone else stamped queue_entry_id between
      // the fetch and the update). Fall through to the create path; the
      // worst case is a phantom we can mop up via the dedupe query.
    }

    const ticket = await createTicketAtCheckin({
      // Always store the visit id on the ticket. For non-split entries this
      // equals c.id; for SPLIT_AND_ASSIGN children it points at the parent
      // so subsequent siblings find this same ticket on lookup.
      queueEntryId: visitId,
      appointmentId: null,
      clientName: c.clientName,
      clientPhone: c.clientPhone ?? '',
      primaryManicuristId: c.manicuristId,
      primaryManicuristName: c.manicuristName,
      primaryManicuristColor: c.manicuristColor,
      items,
      businessDate: dateLA,
    });
    if (ticket) {
      created += 1;
      existingByVisitId.add(visitId);
      // Register the newly-created ticket in the lookups so the next
      // iteration for the same client appends to it instead of creating a
      // second ticket.
      const lookup: OpenLookup = { id: ticket.id, primaryManicuristId: c.manicuristId };
      if (phone) openByPhone.set(phone, lookup);
      if (lname && lname !== 'walk-in') openByName.set(lname, lookup);
    }
  }
  return { created, appendedTo };
}

/**
 * Find groups of OPEN tickets for the same client on a business date and
 * merge them into one. The oldest ticket wins ("primary"); each "secondary"
 * has its line items appended into the primary and is then deleted.
 *
 * Match priority for "same client":
 *   - phone equality if both sides have a phone, else
 *   - case-insensitive trimmed name equality
 *
 * Idempotent — once merged the next pass finds only single tickets per
 * client and does nothing.
 *
 * Returns the number of secondary tickets that were merged + deleted.
 */
export async function mergeOpenTicketsByClient(dateLA: string): Promise<number> {
  const { data: rows, error } = await supabase
    .from('tickets')
    .select('id, client_name, client_phone, opened_at')
    .eq('business_date', dateLA)
    .eq('status', 'open')
    .order('opened_at', { ascending: true });
  if (error) {
    console.warn('[tickets] mergeOpenTicketsByClient fetch failed:', error.message);
    return 0;
  }
  if (!rows || rows.length < 2) return 0;

  type Row = { id: string; client_name: string; client_phone: string; opened_at: string };
  const open = rows as Row[];

  // Group by phone first (when present), else by lowercased trimmed name.
  function keyOf(r: Row): string | null {
    const phone = (r.client_phone ?? '').trim();
    if (phone) return `p:${phone}`;
    const name = (r.client_name ?? '').trim().toLowerCase();
    if (!name) return null; // anonymous, never merge
    if (name === 'walk-in') return null; // multiple generic walk-ins should stay separate
    return `n:${name}`;
  }

  const groups = new Map<string, Row[]>();
  for (const r of open) {
    const k = keyOf(r);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }

  let merged = 0;
  for (const [, list] of groups) {
    if (list.length < 2) continue;
    // Oldest = primary (first by opened_at asc).
    const [primary, ...secondaries] = list;

    for (const sec of secondaries) {
      // Pull the secondary's items and dispatch them through
      // appendItemsToTicket — that path handles de-dupe + totals recompute.
      const { data: itemRows, error: iErr } = await supabase
        .from('ticket_items')
        .select('*')
        .eq('ticket_id', sec.id);
      if (iErr) {
        console.warn('[tickets] mergeOpenTicketsByClient items fetch:', iErr.message);
        continue;
      }
      const items = (itemRows ?? []) as DbTicketItem[];
      // Preserve queue_entry_id when forwarding to appendItemsToTicket.
      // Without this, every merged line landed on the primary with
      // queue_entry_id = NULL, which (a) disabled the dedupe filter inside
      // appendItemsToTicket (it short-circuits on `if (it.queueEntryId && …)`)
      // and (b) bypassed the partial unique index `uniq_ticket_items_per_entry`
      // (WHERE queue_entry_id IS NOT NULL). The RegisterScreen reconcile
      // effect fires on every state.completed change, so as soon as a fresh
      // secondary ticket was created for the same client, its items
      // re-appended on the primary as new NULL-qid rows on every cycle —
      // 13+ phantom Gel Pedicure lines on ticket #29 (Rebecca, 2026-05-29)
      // in under 5 minutes. With the qid preserved, appendItemsToTicket's
      // seenEntryIds filter skips items whose qids are already on the
      // primary, and any new qids land under the partial unique index.
      const toAppend = items.map((it) => ({
        name: it.name,
        serviceId: it.service_id,
        staff1Id: it.staff1_id,
        staff1Name: it.staff1_name,
        staff1Color: it.staff1_color,
        unitPriceCents: it.unit_price_cents,
        quantity: it.quantity,
        queueEntryId: it.queue_entry_id ?? null,
      }));
      if (toAppend.length > 0) {
        const r = await appendItemsToTicket(primary.id, toAppend, { allowDuplicates: true });
        if (!r) {
          console.warn('[tickets] mergeOpenTicketsByClient append failed, skipping delete for', sec.id);
          continue;
        }
      }
      // Delete the now-redundant secondary. ticket_items + payments cascade
      // via the DB schema; if a payment somehow exists on an OPEN ticket
      // (shouldn't, but just in case) it'll go with it.
      const { error: dErr } = await supabase.from('tickets').delete().eq('id', sec.id);
      if (dErr) {
        console.warn('[tickets] mergeOpenTicketsByClient delete failed:', dErr.message);
        continue;
      }
      merged += 1;
    }
  }
  return merged;
}

/** Find an existing ticket attached to a queue entry. */
export async function fetchTicketByQueueEntry(queueEntryId: string): Promise<Ticket | null> {
  const { data, error } = await supabase
    .from('tickets')
    .select('id')
    .eq('queue_entry_id', queueEntryId)
    .order('opened_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) { console.error('[tickets] fetchTicketByQueueEntry:', error.message); return null; }
  if (!data) return null;
  return fetchTicket((data as { id: string }).id);
}

// ── the ticket line that bills one History entry ─────────────────────────────
//
// The paid ticket decides who did a service (migration 20261123120000): once a
// ticket is closed, the database moves any History entry whose tech disagrees
// with its line back to the line's tech. So History must not offer a tech
// change it can't keep, and while the ticket is still open a tech change in
// History has to move the ticket line with it (Monique Aoki × TAMMY/HANA,
// 2026-11-18: History said HANA, the ticket said TAMMY, HANA got paid).
//
// EXACT id match only, same as the database rule. A cashier "+ Add line" is
// stored as `${visit}#n`, which shares its prefix with the first tech's row;
// a prefix match would hand that row the added tech's line.

export interface EntryTicketLine {
  lineId: string;
  ticketId: string;
  ticketNumber: number;
  status: 'open' | 'closed';
  staff1Id: string | null;
  staff1Name: string | null;
}

export async function fetchTicketLineForEntry(entryId: string): Promise<EntryTicketLine | null> {
  if (!entryId) return null;
  const { data, error } = await supabase
    .from('ticket_items')
    .select('id, staff1_id, staff1_name, tickets!inner(id, ticket_number, status, opened_at)')
    .eq('queue_entry_id', entryId)
    .eq('kind', 'service')
    .in('tickets.status', ['open', 'closed']);
  if (error) {
    console.warn('[tickets] fetchTicketLineForEntry:', error.message);
    return null;
  }
  type Row = {
    id: string;
    staff1_id: string | null;
    staff1_name: string | null;
    tickets: { id: string; ticket_number: number; status: 'open' | 'closed'; opened_at: string }
      | { id: string; ticket_number: number; status: 'open' | 'closed'; opened_at: string }[];
  };
  const rows = ((data ?? []) as Row[]).map((r) => ({
    ...r,
    t: Array.isArray(r.tickets) ? r.tickets[0] : r.tickets,
  })).filter((r) => r.t);
  if (rows.length === 0) return null;
  // A paid line outranks an open one; otherwise the most recent ticket.
  rows.sort((a, b) =>
    (a.t.status === 'closed' ? 0 : 1) - (b.t.status === 'closed' ? 0 : 1) ||
    b.t.opened_at.localeCompare(a.t.opened_at),
  );
  const r = rows[0];
  return {
    lineId: r.id,
    ticketId: r.t.id,
    ticketNumber: r.t.ticket_number,
    status: r.t.status,
    staff1Id: r.staff1_id,
    staff1Name: r.staff1_name,
  };
}

/**
 * Move the OPEN ticket line that bills this entry to another tech. No-op (and
 * returns false) when there is no line or its ticket is already closed: a
 * paid ticket is changed at the register, never from History.
 */
export async function moveOpenTicketLineForEntry(
  entryId: string,
  manicurist: { id: string; name: string; color: string },
): Promise<boolean> {
  const line = await fetchTicketLineForEntry(entryId);
  if (!line || line.status !== 'open' || line.staff1Id === manicurist.id) return false;
  const { error } = await supabase
    .from('ticket_items')
    .update({ staff1_id: manicurist.id, staff1_name: manicurist.name, staff1_color: manicurist.color })
    .eq('id', line.lineId);
  if (error) {
    console.warn('[tickets] moveOpenTicketLineForEntry:', error.message);
    return false;
  }
  return true;
}

// fetchTicketByAppointment removed — no callers. Look up by queue entry or
// re-add this helper if you wire appointments to the register screen.

// ── ticket creation (check-in) ───────────────────────────────────────────────

export interface CreateTicketAtCheckinInput {
  queueEntryId: string | null;
  appointmentId: string | null;
  clientName: string;
  clientPhone?: string;
  clientEmail?: string;
  primaryManicuristId: string | null;
  primaryManicuristName: string;
  primaryManicuristColor: string;
  /** Pre-populated services from the queue entry. Prices come from salon_services. */
  items: Array<{
    name: string;
    serviceId: string | null;
    staff1Id: string | null;
    staff1Name: string;
    staff1Color: string;
    unitPriceCents: number;
    quantity: number;
    /** Source queue entry id (child id for split visits). */
    queueEntryId?: string | null;
  }>;
  businessDate?: string; // YYYY-MM-DD; defaults to today LA
}

/**
 * Patch an open ticket's staff fields from a queue entry id, when the
 * ticket was created at queue-add time before a manicurist was assigned.
 *
 * Conservative by design: only fills fields that are currently empty/null.
 * Will not overwrite a manicurist a user already picked manually in the
 * ticket modal.
 *
 * Returns true if anything was changed, false if the ticket wasn't found
 * or already had staff. Network errors are logged but swallowed — this is
 * a background backfill, not a user-blocking action.
 */
export async function backfillTicketStaff(
  queueEntryId: string,
  manicuristId: string,
  manicuristName: string,
  manicuristColor: string,
): Promise<boolean> {
  if (!queueEntryId || !manicuristId) return false;

  // 1. Find the OPEN ticket linked to this queue entry. If the ticket has
  //    been closed/voided we leave it alone — staff edits there require
  //    explicit manager action.
  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('id, primary_manicurist_id, status')
    .eq('queue_entry_id', queueEntryId)
    .eq('status', 'open')
    .maybeSingle();
  if (tErr) {
    console.warn('[tickets] backfillTicketStaff fetch:', tErr.message);
    return false;
  }
  if (!tRow) return false;

  const ticketId = (tRow as { id: string; primary_manicurist_id: string | null }).id;
  const currentPrimary = (tRow as { primary_manicurist_id: string | null }).primary_manicurist_id;

  let changed = false;

  // 2. Patch primary manicurist if currently empty.
  if (!currentPrimary) {
    const { error } = await supabase
      .from('tickets')
      .update({
        primary_manicurist_id: manicuristId,
        primary_manicurist_name: manicuristName,
        primary_manicurist_color: manicuristColor,
      })
      .eq('id', ticketId)
      .eq('status', 'open');
    if (error) {
      console.warn('[tickets] backfillTicketStaff ticket update:', error.message);
    } else {
      changed = true;
    }
  }

  // 3. Patch each ticket_items row's staff1_* fields IF currently null.
  //    Postgres `is.null` filter means we only target untouched rows.
  const { data: itemRows, error: iErr } = await supabase
    .from('ticket_items')
    .update({
      staff1_id: manicuristId,
      staff1_name: manicuristName,
      staff1_color: manicuristColor,
    })
    .eq('ticket_id', ticketId)
    .is('staff1_id', null)
    .select('id');
  if (iErr) {
    console.warn('[tickets] backfillTicketStaff items update:', iErr.message);
  } else if (itemRows && itemRows.length > 0) {
    changed = true;
  }

  return changed;
}

/**
 * Remove ticket lines that were auto-created at queue-assignment time for
 * a queue entry that has since disappeared from the queue WITHOUT being
 * completed. Without this cleanup the ticket keeps billing the client for
 * services the manicurist never performed — e.g. a cashier ran
 * MultiServiceAssign, changed their mind, and reassigned to different
 * staff before the work happened.
 *
 * Safety rails:
 *   - Only targets `kind = 'service'` rows with the specific staff1_id;
 *     never touches retail, discounts, or gift-card lines.
 *   - Cross-checks `completed_services` for the same visit + staff: if any
 *     candidate service has a matching completion record, we keep the
 *     ticket line. Real work always wins over the orphan heuristic.
 *   - Returns the count of rows actually removed; safe to call when the
 *     entry never had a ticket line.
 *
 * `visitId` is the visit id (parent UUID) the ticket is keyed on. `staffId`
 * is the manicurist the entry was assigned to (what landed on staff1_id at
 * append time). `services` is the entry's services array; each name is
 * matched case-insensitively against ticket_items.name.
 */
export async function removeOrphanTicketLines(
  visitId: string,
  staffId: string,
  services: string[],
): Promise<number> {
  if (!visitId || !staffId || !services || services.length === 0) return 0;

  // 1. Find the open ticket for this visit.
  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('id, subtotal_cents, discount_cents, tax_cents, tip_cents')
    .eq('queue_entry_id', visitId)
    .eq('status', 'open')
    .maybeSingle();
  if (tErr) {
    console.warn('[tickets] removeOrphanTicketLines find ticket:', tErr.message);
    return 0;
  }
  if (!tRow) return 0;
  const ticket = tRow as {
    id: string;
    subtotal_cents: number;
    discount_cents: number;
    tax_cents: number;
    tip_cents: number;
  };

  // 2. Candidate services (lowercased) the entry claimed it would perform.
  const candidateLower = new Set(
    services
      .map((s) => (s ?? '').trim().toLowerCase())
      .filter((s) => s.length > 0),
  );
  if (candidateLower.size === 0) return 0;

  // 3. Subtract anything that DID complete for this staff + visit. Match
  //    completed_services.id by prefix because SPLIT_AND_ASSIGN children
  //    have ids like `${visitId}-mani-N`, `${visitId}-waiting`, or even
  //    `${visitId}-waiting-mani-N` for nested splits.
  const { data: completedRows, error: cErr } = await supabase
    .from('completed_services')
    .select('services, manicurist_id')
    .eq('manicurist_id', staffId)
    .like('id', `${visitId}%`);
  if (cErr) {
    console.warn('[tickets] removeOrphanTicketLines completed lookup:', cErr.message);
  }
  const performed = new Set<string>();
  for (const r of (completedRows ?? []) as Array<{ services: string[] | null }>) {
    for (const svc of r.services ?? []) {
      performed.add((svc ?? '').trim().toLowerCase());
    }
  }
  const orphanLower = new Set<string>();
  for (const s of candidateLower) {
    if (!performed.has(s)) orphanLower.add(s);
  }
  if (orphanLower.size === 0) return 0;

  // 4. Find the matching ticket_items rows by ticket + kind + staff.
  const { data: candidateItems, error: iErr } = await supabase
    .from('ticket_items')
    .select('id, name, unit_price_cents, quantity, discount_cents')
    .eq('ticket_id', ticket.id)
    .eq('kind', 'service')
    .eq('staff1_id', staffId);
  if (iErr) {
    console.warn('[tickets] removeOrphanTicketLines items lookup:', iErr.message);
    return 0;
  }
  type ItemRow = {
    id: string;
    name: string;
    unit_price_cents: number;
    quantity: number;
    discount_cents: number;
  };
  const items = (candidateItems ?? []) as ItemRow[];
  const toDelete = items.filter((it) =>
    orphanLower.has((it.name ?? '').trim().toLowerCase()),
  );
  if (toDelete.length === 0) return 0;

  // 5. Delete and recompute totals.
  const { error: dErr } = await supabase
    .from('ticket_items')
    .delete()
    .in('id', toDelete.map((it) => it.id));
  if (dErr) {
    console.warn('[tickets] removeOrphanTicketLines delete:', dErr.message);
    return 0;
  }

  const removedSubtotal = toDelete.reduce(
    (s, it) => s + Math.max(0, it.unit_price_cents * it.quantity - it.discount_cents),
    0,
  );
  const newSubtotal = Math.max(0, (ticket.subtotal_cents ?? 0) - removedSubtotal);
  const newTotal = Math.max(
    0,
    newSubtotal -
      (ticket.discount_cents ?? 0) +
      (ticket.tax_cents ?? 0) +
      (ticket.tip_cents ?? 0),
  );
  const { error: uErr } = await supabase
    .from('tickets')
    .update({
      subtotal_cents: newSubtotal,
      total_cents: newTotal,
      updated_at: new Date().toISOString(),
    })
    .eq('id', ticket.id)
    .eq('status', 'open');
  if (uErr) {
    console.warn('[tickets] removeOrphanTicketLines totals update:', uErr.message);
  }

  return toDelete.length;
}

/**
 * Delete ticket_items whose `queue_entry_id` points at a queue entry that
 * no longer exists, scoped to a specific entry id. Counterpart to
 * `removeOrphanTicketLines` for the case where intermediate sync passes
 * (syncEntryToTicket name-fallback match in particular) have rewritten the
 * row's `staff1_id` so the staff-keyed orphan helper can't find it.
 *
 * Matches by qid: exact `entryId` or `entryId#...` (the `#`-suffixed
 * collision / multi-service siblings the rest of the codebase appends).
 * Does NOT match `entryId-...` because dash-suffixed ids are LEGITIMATE
 * child split entries — deleting them would clobber the staff change we
 * just made, not clean up after it.
 *
 * Conservative: preserves rows whose service name appears in any
 * completed_services row for this visit. Real work is never deleted by
 * this sweep, only attribution-orphans.
 *
 * Returns the number of rows actually removed.
 *
 * Audit 2026-05-31 Bug B v2.
 */
export async function removeTicketLinesByEntryPrefix(
  visitId: string,
  entryId: string,
): Promise<number> {
  if (!visitId || !entryId) return 0;

  // 1. Open ticket for this visit.
  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('id, subtotal_cents, discount_cents, tax_cents, tip_cents')
    .eq('queue_entry_id', visitId)
    .eq('status', 'open')
    .maybeSingle();
  if (tErr) {
    console.warn('[tickets] removeTicketLinesByEntryPrefix find ticket:', tErr.message);
    return 0;
  }
  if (!tRow) return 0;
  const ticket = tRow as {
    id: string;
    subtotal_cents: number;
    discount_cents: number;
    tax_cents: number;
    tip_cents: number;
  };

  // 2. Items keyed to this entry (exact or `#`-suffix siblings).
  const { data: itemRows, error: iErr } = await supabase
    .from('ticket_items')
    .select('id, name, unit_price_cents, quantity, discount_cents, queue_entry_id')
    .eq('ticket_id', ticket.id)
    .or(`queue_entry_id.eq.${entryId},queue_entry_id.like.${entryId}#%`);
  if (iErr) {
    console.warn('[tickets] removeTicketLinesByEntryPrefix items lookup:', iErr.message);
    return 0;
  }
  type ItemRow = {
    id: string;
    name: string;
    unit_price_cents: number;
    quantity: number;
    discount_cents: number;
  };
  const items = (itemRows ?? []) as ItemRow[];
  if (items.length === 0) return 0;

  // 3. Performed services across the whole visit — preserved.
  const { data: completedRows, error: cErr } = await supabase
    .from('completed_services')
    .select('services')
    .like('id', `${visitId}%`);
  if (cErr) {
    console.warn('[tickets] removeTicketLinesByEntryPrefix completed lookup:', cErr.message);
  }
  const performed = new Set<string>();
  for (const r of (completedRows ?? []) as Array<{ services: string[] | null }>) {
    for (const svc of r.services ?? []) {
      performed.add((svc ?? '').trim().toLowerCase());
    }
  }

  const toDelete = items.filter(
    (it) => !performed.has((it.name ?? '').trim().toLowerCase()),
  );
  if (toDelete.length === 0) return 0;

  // 4. Delete and recompute ticket totals.
  const { error: dErr } = await supabase
    .from('ticket_items')
    .delete()
    .in('id', toDelete.map((it) => it.id));
  if (dErr) {
    console.warn('[tickets] removeTicketLinesByEntryPrefix delete:', dErr.message);
    return 0;
  }

  const removedSubtotal = toDelete.reduce(
    (s, it) => s + Math.max(0, it.unit_price_cents * it.quantity - it.discount_cents),
    0,
  );
  const newSubtotal = Math.max(0, (ticket.subtotal_cents ?? 0) - removedSubtotal);
  const newTotal = Math.max(
    0,
    newSubtotal -
      (ticket.discount_cents ?? 0) +
      (ticket.tax_cents ?? 0) +
      (ticket.tip_cents ?? 0),
  );
  const { error: uErr } = await supabase
    .from('tickets')
    .update({
      subtotal_cents: newSubtotal,
      total_cents: newTotal,
      updated_at: new Date().toISOString(),
    })
    .eq('id', ticket.id)
    .eq('status', 'open');
  if (uErr) {
    console.warn('[tickets] removeTicketLinesByEntryPrefix totals update:', uErr.message);
  }

  return toDelete.length;
}

/**
 * Append additional service line items to an existing OPEN ticket and
 * recompute its subtotal/total. Used when a SPLIT_AND_ASSIGN sibling gets
 * assigned to a manicurist after the parent's ticket already exists — the
 * sibling's services get added to the same ticket, with each new line
 * tagged with the sibling's manicurist on staff1.
 *
 * Conservative: only inserts services NOT already present on the ticket
 * (matched on serviceId when set, else on case-insensitive name). Avoids
 * creating duplicate lines if a sync runs twice.
 *
 * Returns the refreshed ticket on success, null on failure.
 */
export async function appendItemsToTicket(
  ticketId: string,
  items: Array<{
    name: string;
    serviceId: string | null;
    staff1Id: string | null;
    staff1Name: string;
    staff1Color: string;
    unitPriceCents: number;
    quantity: number;
    /** Source queue entry. When present and already on the ticket, the
     *  line is skipped on dedupe — no matter what options.allowDuplicates
     *  says. Different siblings of a split visit pass different ids, so
     *  three manicures by the same staff land as three lines. */
    queueEntryId?: string | null;
  }>,
  options: { allowDuplicates?: boolean } = {},
): Promise<Ticket | null> {
  // Skip cashier-created add-children. TicketModal.updateOpenTicket owns
  // their ticket_items lifecycle. Without this filter, the AppContext
  // syncQueue (justAssigned + sibling-reconcile) paths race with the
  // cashier's save and insert a duplicate line for the same (visit,
  // staff, service). Parallels the DB trigger fix in migration
  // 20260522050000_ticket_trigger_skip_add_children.
  const filteredAddChildren = items.filter(
    (it) => !it.queueEntryId || !it.queueEntryId.includes('-add-'),
  );
  if (filteredAddChildren.length === 0) return fetchTicket(ticketId);
  items = filteredAddChildren;

  // Pull the existing ticket + its current items so we can de-dupe and
  // know the next sort_order to assign. auto_attributed_sources carries
  // the per-(source_row, service) tombstones the DB trigger writes —
  // see migration 20260520134828_ticket_trigger_per_service_tombstone
  // for the contract. We honor the same tombstones here so client-side
  // safety-net paths (AppContext syncCompleted, justAssigned, etc.)
  // can't resurrect a line the cashier just deleted via TicketModal.
  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('id, status, subtotal_cents, discount_cents, tax_cents, tip_cents, auto_attributed_sources')
    .eq('id', ticketId)
    .eq('status', 'open')
    .maybeSingle();
  if (tErr) {
    console.warn('[tickets] appendItemsToTicket fetch ticket:', tErr.message);
    return null;
  }
  if (!tRow) return null;

  const { data: existingItemRows, error: iErr } = await supabase
    .from('ticket_items')
    .select('id, service_id, name, sort_order, queue_entry_id, staff1_id')
    .eq('ticket_id', ticketId);
  if (iErr) {
    console.warn('[tickets] appendItemsToTicket fetch items:', iErr.message);
    return null;
  }
  const existing = (existingItemRows ?? []) as Array<{
    id: string;
    service_id: string | null;
    name: string;
    sort_order: number;
    queue_entry_id: string | null;
    staff1_id: string | null;
  }>;
  const startSort = existing.reduce((m, r) => Math.max(m, r.sort_order ?? 0), 0) + 1;

  // Build a lookup so we can patch an existing line's staff in place when
  // an incoming item shares the same queue_entry_id but carries a different
  // manicurist. Without this, a cancel-then-reassign flow leaves the OLD
  // staff on the ticket: the dedupe below filters the incoming item out
  // because the qid already exists, and if the syncEntryToTicket reconcile
  // pass doesn't fire for that entry (e.g. a SPLIT_AND_ASSIGN re-fire whose
  // siblings are joined via the justAssigned path only), the stale staff
  // sticks on the line. Symptom: tickets that show BOTH the original and
  // the new manicurist instead of just the new one.
  const existingByQid = new Map<string, typeof existing[number]>();
  for (const e of existing) {
    if (e.queue_entry_id) existingByQid.set(e.queue_entry_id, e);
  }
  const staffPatchUpdates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  for (const it of items) {
    if (!it.queueEntryId) continue;
    const match = existingByQid.get(it.queueEntryId);
    if (!match) continue;
    if (it.staff1Id && match.staff1_id !== it.staff1Id) {
      staffPatchUpdates.push({
        id: match.id,
        patch: {
          staff1_id: it.staff1Id,
          staff1_name: it.staff1Name,
          staff1_color: it.staff1Color,
        },
      });
    }
  }

  // Entry-id first dedupe: any item whose queue_entry_id is already on the
  // ticket is a re-fire of a sync we already processed — skip the INSERT.
  // The staff-patch loop above handles the case where the re-fire wants to
  // change the staff. This rule applies regardless of options.allowDuplicates
  // because it's about NOT double-inserting the same source row.
  //
  // For items without a queue_entry_id (manual ticket-modal adds, legacy
  // backfilled flows), fall back to the older service-id / name dedupe so
  // we don't regress the existing behavior. allowDuplicates still bypasses
  // that fallback for callers that explicitly want every item to land.
  const seenEntryIds = new Set(
    existing.filter((e) => e.queue_entry_id).map((e) => e.queue_entry_id as string),
  );

  // Tombstone respect (mirrors the DB trigger fix in migration
  // 20260520134828): if `${source_row}::${service_name}` has already
  // been attributed once, never resurrect it. The trigger writes these
  // tuples on every fire whose service either landed on the ticket or
  // was guarded out. Without this client-side check, syncCompleted's
  // safety-net `appendItemsToTicket(..., { allowDuplicates: true })`
  // call ignores the tombstone and re-adds a line the cashier just
  // deleted via TicketModal.
  const attributed = ((tRow as { auto_attributed_sources?: string[] | null }).auto_attributed_sources ?? []) as string[];
  const tombstones = new Set(attributed.filter((a) => typeof a === 'string' && a.includes('::')));
  // For items WITHOUT a queueEntryId, also collapse by (sourceFromAnyExistingEntry::name)?
  // No — items without a queueEntryId are manual cashier adds; the cashier
  // is the source of truth there. Tombstone matching is qid-keyed.
  const tombstoneKey = (qid: string | null | undefined, name: string): string | null => {
    if (!qid) return null;
    const root = qid.includes('#') ? qid.split('#')[0] : qid;
    return `${root}::${name}`;
  };
  let toInsert = items.filter((it) => {
    if (it.queueEntryId && seenEntryIds.has(it.queueEntryId)) return false;
    const tk = tombstoneKey(it.queueEntryId, it.name);
    if (tk && tombstones.has(tk)) return false;
    return true;
  });
  if (!options.allowDuplicates) {
    const seenServiceIds = new Set(existing.filter((e) => e.service_id).map((e) => e.service_id as string));
    const seenLowerNames = new Set(existing.filter((e) => !e.service_id).map((e) => (e.name ?? '').trim().toLowerCase()));
    toInsert = toInsert.filter((it) => {
      // Items WITH a queue_entry_id that's NOT already on the ticket are
      // distinct work — never collapse them by service name.
      if (it.queueEntryId) return true;
      if (it.serviceId) return !seenServiceIds.has(it.serviceId);
      return !seenLowerNames.has((it.name ?? '').trim().toLowerCase());
    });
  }

  // Apply staff patches BEFORE the early-return on empty insert. The dedupe
  // filter above may leave nothing to insert (every incoming item already
  // has a line on the ticket by qid), but we still need to patch those
  // lines' staff when the queue side moved the work to a different
  // manicurist.
  if (staffPatchUpdates.length > 0) {
    for (const u of staffPatchUpdates) {
      const { error } = await supabase.from('ticket_items').update(u.patch).eq('id', u.id);
      if (error) {
        console.warn('[tickets] appendItemsToTicket staff patch:', error.message);
      }
    }
  }

  if (toInsert.length === 0) return fetchTicket(ticketId);

  // Suffix in-batch duplicate queue_entry_ids with `#N` so they don't
  // violate the partial unique index `uniq_ticket_items_per_entry`. NULL
  // qids are exempt because the index has WHERE queue_entry_id IS NOT NULL.
  const qeCount = new Map<string, number>();
  for (const it of toInsert) {
    if (it.queueEntryId != null) {
      qeCount.set(it.queueEntryId, (qeCount.get(it.queueEntryId) ?? 0) + 1);
    }
  }
  const qeUsed = new Map<string, number>();
  const itemRows = toInsert.map((it, idx) => {
    let qe: string | null = it.queueEntryId ?? null;
    if (qe != null && (qeCount.get(qe) ?? 0) > 1) {
      const used = (qeUsed.get(qe) ?? 0) + 1;
      qeUsed.set(qe, used);
      qe = `${qe}#${used}`;
    }
    return {
      ticket_id: ticketId,
      kind: 'service' as const,
      name: it.name,
      service_id: it.serviceId,
      staff1_id: it.staff1Id,
      staff1_name: it.staff1Name,
      staff1_color: it.staff1Color,
      unit_price_cents: it.unitPriceCents,
      quantity: it.quantity,
      discount_cents: 0,
      ext_price_cents: Math.max(0, it.unitPriceCents * it.quantity),
      sort_order: startSort + idx,
      queue_entry_id: qe,
      line_uid: lineUidForQid(qe),
    };
  });
  // Plain INSERT — the previous upsert used `onConflict:
  // 'ticket_id,queue_entry_id'`, but the underlying unique index is
  // PARTIAL (WHERE queue_entry_id IS NOT NULL). Supabase JS doesn't pass
  // the WHERE predicate, so Postgres rejected the upsert with
  // "no unique or exclusion constraint matching". seenEntryIds above
  // already filters out items whose qid is on the ticket, and the
  // suffix logic above disambiguates in-batch collisions, so no
  // conflict resolution is needed at the DB level.
  const { error: insErr } = await supabase
    .from('ticket_items')
    .upsert(itemRows, { onConflict: 'line_uid', ignoreDuplicates: true });
  if (insErr) {
    console.warn('[tickets] appendItemsToTicket items insert:', insErr.message);
    return null;
  }

  // Record tombstone tuples for every line we just inserted that had a
  // queue_entry_id. Future trigger fires (and future client-side calls)
  // will skip these tuples, so if the cashier later deletes the line
  // it stays deleted. Items without a queueEntryId are manual cashier
  // adds and don't get tombstones — their lifecycle is fully under the
  // cashier's control via TicketModal.
  const newTombstones = Array.from(
    new Set(
      toInsert
        .map((it) => tombstoneKey(it.queueEntryId ?? null, it.name))
        .filter((k): k is string => !!k),
    ),
  );
  if (newTombstones.length > 0) {
    const merged = Array.from(new Set([...attributed, ...newTombstones]));
    const { error: tsErr } = await supabase
      .from('tickets')
      .update({ auto_attributed_sources: merged })
      .eq('id', ticketId)
      .eq('status', 'open');
    if (tsErr) {
      console.warn('[tickets] appendItemsToTicket tombstone update:', tsErr.message);
    }
  }

  // Recompute subtotal/total. Tip/tax/ticket-discount stay as-is — those
  // were entered manually by the cashier at checkout.
  const t = tRow as { subtotal_cents: number; discount_cents: number; tax_cents: number; tip_cents: number };
  const addedSubtotal = toInsert.reduce((s, it) => s + Math.max(0, it.unitPriceCents * it.quantity), 0);
  const newSubtotal = (t.subtotal_cents ?? 0) + addedSubtotal;
  const newTotal = Math.max(
    0,
    newSubtotal - (t.discount_cents ?? 0) + (t.tax_cents ?? 0) + (t.tip_cents ?? 0),
  );
  const { error: uErr } = await supabase
    .from('tickets')
    .update({ subtotal_cents: newSubtotal, total_cents: newTotal, updated_at: new Date().toISOString() })
    .eq('id', ticketId)
    .eq('status', 'open');
  if (uErr) {
    console.warn('[tickets] appendItemsToTicket totals update:', uErr.message);
  }

  return fetchTicket(ticketId);
}

/**
 * Reconcile a single queue entry's ticket lines to match the entry's CURRENT
 * services + assigned manicurist. Used by syncQueue so that edits made to a
 * client in the queue (added/removed/renamed services, reassigned staff,
 * request changes) flow into the matching open ticket in the register
 * without the cashier having to manually re-add the service at checkout.
 *
 * Scope: ONLY touches ticket_items rows whose `queue_entry_id` is `entry.id`
 * or `entry.id#svc<idx>`. Manually-added cashier lines, retail, gift card
 * sales — anything not tagged with this entry's queue_entry_id — is left
 * alone.
 *
 * Cashier-friendly: existing items are updated in place when the same slot
 * still maps to a desired service, so the cashier's `unit_price_cents` and
 * `discount_cents` overrides survive a queue edit. Only new services get the
 * catalog price applied; renamed lines keep whatever override was on them.
 *
 * Returns true if anything on the ticket changed (used by callers for logs).
 * Silently no-ops if the entry has no assigned manicurist (no ticket yet)
 * or if the ticket is closed/voided (don't touch settled work).
 */
export async function syncEntryToTicket(
  entry: {
    id: string;
    parentQueueId?: string | null;
    services: string[];
    serviceRequests?: Array<{ service: string; manicuristIds: string[] }>;
    assignedManicuristId: string | null;
  },
  manicurists: Array<{ id: string; name: string; color: string }>,
  salonServices: Array<{ id: string; name: string; price: number }>,
  /** Other manicurists with live or completed work of their own on this visit.
   *  Their ticket lines are not this entry's to rewrite or delete — see the
   *  filter on `existing` below. Omit and the behaviour is unchanged. */
  otherWorkersOnVisit?: ReadonlySet<string>,
  /** Services this entry's OWN tech has on their other entries for the visit
   *  (an add card, a finished entry). A line naming one of those that this
   *  entry doesn't list is that other entry's — see the filter below. */
  sameTechOtherServices?: ReadonlySet<string>,
): Promise<boolean> {
  // Skip cashier-created add-children. TicketModal owns their lifecycle —
  // without this guard, the broad syncEntryToTicket pass in
  // AppContext.syncQueue recreates ticket_items that the cashier removed
  // via the modal. Parallels the DB trigger fix in migration
  // 20260522050000_ticket_trigger_skip_add_children.
  if (entry.id.includes('-add-')) return false;

  if (!entry.assignedManicuristId) return false;

  // Normalize via getVisitId so deeper sibling entries (whose
  // parentQueueId carries `-waiting` suffixes) still resolve to the root.
  const visitId = getVisitId(entry.parentQueueId ?? entry.id);

  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('id, status, primary_manicurist_id, discount_cents, tax_cents, tip_cents')
    .eq('queue_entry_id', visitId)
    .eq('status', 'open')
    .maybeSingle();
  if (tErr) {
    console.warn('[tickets] syncEntryToTicket find ticket:', tErr.message);
    return false;
  }
  if (!tRow) return false;
  const ticket = tRow as {
    id: string;
    status: string;
    primary_manicurist_id: string | null;
    discount_cents: number;
    tax_cents: number;
    tip_cents: number;
  };

  // All existing ticket_items rows for THIS entry. Matched by prefix so
  // both `entry.id` (single-service entries) and `entry.id#svc<idx>`
  // (multi-service or split-multi) come back together.
  type ItemRow = {
    id: string;
    queue_entry_id: string | null;
    name: string;
    service_id: string | null;
    staff1_id: string | null;
    staff2_id: string | null;
    unit_price_cents: number;
    ext_price_cents: number;
    quantity: number;
    discount_cents: number;
    sort_order: number;
  };
  // Match THIS entry's lines only: the canonical id (bare) OR its own `#svcN`
  // slots. A bare LIKE `${entry.id}%` looks tempting but over-matches because
  // manicurist ids like `mani-1` are a string prefix of `mani-10`, `mani-15`,
  // etc. — so processing Tommy's entry would grab Christina's row, mark it
  // "unmatched", and DELETE it.
  //
  // `#%` — the WIDE net, and it has to stay wide.
  //
  // Do NOT narrow this to `#svc%`. Tried on 2026-08-31 and reverted within the
  // hour: it double-charged. The reasoning was that `#svcN` is this function's
  // own slot namespace while `#N` belongs to updateOpenTicket's cashier-line
  // disambiguation — but `#N` has a THIRD writer, the queue→ticket DB trigger,
  // which is what creates the lines for an ordinary multi-service entry. With
  // the narrow selector this function stopped seeing those, concluded both
  // services were missing, and INSERTED its own `#svc0`/`#svc1` copies beside
  // them: Gina Waters, ticket #43, four lines and $190 for a $95 visit. Worse
  // than the bug it was chasing, because it overcharges instead of undercharging
  // and the extra lines look legitimate.
  //
  // The real hazard the narrowing was aimed at — cashier "+ Add line" rows on a
  // PLAIN WALK-IN, where entry.id IS the bare visit id so `${visit}#1` is
  // genuinely ambiguous — is handled by `otherWorkersOnVisit` below instead:
  // scope by whose work it is, not by the shape of the id. On a split entry
  // (`${visit}-mani-N`) there is no ambiguity at all, since cashier lines carry
  // the bare visit id and never match this pattern.
  // Symptom: ticket #88 (Maria Aguilar) repeatedly lost Christina's
  // Gel Fill line whenever syncEntryToTicket ran for Tommy's entry on
  // the same visit. The `#` delimiter is reserved by updateOpenTicket /
  // syncEntryToTicket for collision suffixes, so it's a safe boundary.
  const { data: itemRows, error: iErr } = await supabase
    .from('ticket_items')
    .select('id, queue_entry_id, name, service_id, staff1_id, staff2_id, unit_price_cents, ext_price_cents, quantity, discount_cents, sort_order')
    .eq('ticket_id', ticket.id)
    .or(`queue_entry_id.eq.${entry.id},queue_entry_id.like.${entry.id}#%`);
  if (iErr) {
    console.warn('[tickets] syncEntryToTicket items fetch:', iErr.message);
    return false;
  }
  //
  // ...and never another tech's line. The `#N` suffix is OVERLOADED: this
  // function mints `#svcN` for its own extra service slots, but
  // updateOpenTicket ALSO mints `#N` to disambiguate a new cashier line whose
  // qid collides with one already on the ticket. On a plain walk-in the entry
  // id IS the bare visit id, so every "+ Add line" on that visit lands as
  // `${visit}#1`, `#2` and is pulled in here as if it were this entry's own
  // slot — then fails to match `desired` (built from entry.services alone) and
  // is DELETED, ~300ms after the cashier saved it. Ticket #14, 2026-08-31:
  // POST 201 at 17:31:38.375, DELETE 204 at 17:31:38.700, no error shown, the
  // customer simply never charged. The greedy "any unused row" match below is
  // the same hazard in the other direction — it would re-label another tech's
  // line as this entry's service.
  //
  // A split visit hides both, because its entry ids carry `-mani-N` and never
  // match `${visit}#%`.
  //
  // Scoped by real work, matching cleanupDuplicateLinesForEntry: a line naming
  // a tech who has their OWN live entry or non-voided completed row on this
  // visit is that tech's, not this entry's. A tech this entry was reassigned
  // AWAY from is not in that set, so a genuine cancel-then-reassign still
  // re-points and cleans up exactly as before.
  //
  // The same hazard with the SAME tech: a service the cashier adds for a tech
  // already on the visit lands as `${visit}#1` too, and belongs to that tech's
  // add card, not this entry. It's left alone when this entry doesn't list the
  // service and another entry of this tech on the visit does. A service the
  // queue really removed from this entry is listed nowhere else, so it is
  // still deleted below.
  const ownServices = new Set(entry.services);
  const existing = ((itemRows ?? []) as ItemRow[]).filter(
    (r) =>
      !(r.staff1_id && otherWorkersOnVisit?.has(r.staff1_id)) &&
      !(
        r.staff1_id === entry.assignedManicuristId &&
        !ownServices.has(r.name) &&
        sameTechOtherServices?.has(r.name)
      ),
  );

  // Resolve the entry's assigned manicurist (used as the per-line staff
  // when no per-service request override exists).
  const assignedM = manicurists.find((m) => m.id === entry.assignedManicuristId) ?? null;

  type Desired = {
    name: string;
    serviceId: string | null;
    staff1Id: string | null;
    staff1Name: string;
    staff1Color: string;
    queueEntryId: string;
    catalogUnitPriceCents: number;
  };
  const desired: Desired[] = entry.services.map((svcName, idx) => {
    const svc = salonServices.find((s) => s.name === svcName);
    const sr = (entry.serviceRequests ?? []).find((r) => r.service === svcName);
    const lineMid = sr?.manicuristIds?.[0] ?? assignedM?.id ?? null;
    const lineM = lineMid ? manicurists.find((mm) => mm.id === lineMid) ?? null : assignedM;
    return {
      name: svcName,
      serviceId: svc?.id ?? null,
      staff1Id: lineM?.id ?? null,
      staff1Name: lineM?.name ?? '',
      staff1Color: lineM?.color ?? '#9ca3af',
      queueEntryId: entry.services.length > 1 ? `${entry.id}#svc${idx}` : entry.id,
      catalogUnitPriceCents: Math.round((svc?.price ?? 0) * 100),
    };
  });

  // Greedy match — try queue_entry_id slot first (exact), then service
  // name, then any unused existing row (covers wholesale rename / staff
  // swap cases). usedExisting prevents the same row matching twice.
  const usedExisting = new Set<string>();
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const inserts: Array<Record<string, unknown>> = [];
  let nextSortOrder = existing.reduce((mx, r) => Math.max(mx, r.sort_order ?? 0), 0) + 1;

  for (const d of desired) {
    let match: ItemRow | undefined =
      existing.find((e) => !usedExisting.has(e.id) && e.queue_entry_id === d.queueEntryId);
    if (!match) match = existing.find((e) => !usedExisting.has(e.id) && e.name === d.name);
    if (!match) match = existing.find((e) => !usedExisting.has(e.id));

    if (match) {
      usedExisting.add(match.id);
      const patch: Record<string, unknown> = {};
      if (match.name !== d.name) {
        patch.name = d.name;
        patch.service_id = d.serviceId;
        // When the queue side renames a service (Pedicure -> Gel Pedicure),
        // the cashier's last-saved price is by definition the OLD service's
        // price. Refresh unit_price_cents + ext_price_cents to the NEW
        // service's catalog price so the ticket header total reflects the
        // upgraded service. Any explicit per-line discount on `match` is
        // preserved by leaving discount_cents untouched. If the cashier
        // really intended to charge the upgraded service at the old price
        // they can re-key the line in TicketModal after the queue change.
        patch.unit_price_cents = d.catalogUnitPriceCents;
        patch.ext_price_cents = Math.max(
          0,
          d.catalogUnitPriceCents * (match.quantity ?? 1) - (match.discount_cents ?? 0),
        );
      }
      if (match.staff1_id !== d.staff1Id) {
        patch.staff1_id = d.staff1Id;
        patch.staff1_name = d.staff1Name;
        patch.staff1_color = d.staff1Color;
      }
      if (match.queue_entry_id !== d.queueEntryId) {
        patch.queue_entry_id = d.queueEntryId;
      }
      if (Object.keys(patch).length > 0) {
        updates.push({ id: match.id, patch });
      }
    } else {
      // New service line — use catalog price; cashier can adjust later.
      inserts.push({
        ticket_id: ticket.id,
        kind: 'service',
        name: d.name,
        service_id: d.serviceId,
        staff1_id: d.staff1Id,
        staff1_name: d.staff1Name,
        staff1_color: d.staff1Color,
        staff2_id: null,
        staff2_name: '',
        staff2_color: '#9ca3af',
        unit_price_cents: d.catalogUnitPriceCents,
        quantity: 1,
        discount_cents: 0,
        ext_price_cents: Math.max(0, d.catalogUnitPriceCents),
        sort_order: nextSortOrder++,
        queue_entry_id: d.queueEntryId,
        line_uid: lineUidForQid(d.queueEntryId),
      });
    }
  }

  // Anything in `existing` that didn't get matched is a removed service.
  const deletes = existing.filter((e) => !usedExisting.has(e.id)).map((e) => e.id);

  let changed = false;
  for (const u of updates) {
    const { error } = await supabase.from('ticket_items').update(u.patch).eq('id', u.id);
    if (error) {
      console.error('[tickets] syncEntryToTicket update:', error.message);
      return false;
    }
    changed = true;
  }
  if (inserts.length > 0) {
    // Plain INSERT — the previous upsert used `onConflict: 'ticket_id,
    // queue_entry_id'` but the underlying unique index is PARTIAL
    // (WHERE queue_entry_id IS NOT NULL), and Supabase JS doesn't pass
    // the WHERE predicate, so Postgres rejected with "no unique or
    // exclusion constraint matching the ON CONFLICT specification".
    // The desired-line builder above gives each insert a distinct
    // queue_entry_id (`${entry.id}#svc{idx}` for multi-service, or
    // entry.id for single-service), so in-batch collisions can't happen.
    const { error } = await supabase
      .from('ticket_items')
      .upsert(inserts, { onConflict: 'line_uid', ignoreDuplicates: true });
    if (error) {
      console.error('[tickets] syncEntryToTicket insert:', error.message);
      return false;
    }
    changed = true;
  }
  if (deletes.length > 0) {
    const { error } = await supabase.from('ticket_items').delete().in('id', deletes);
    if (error) {
      console.error('[tickets] syncEntryToTicket delete:', error.message);
      return false;
    }
    changed = true;
  }

  // Backfill the ticket's primary manicurist if this entry IS the primary
  // visit AND the ticket either has no primary yet, or the previous primary
  // matched the staff this entry was reassigned away from. Conservative —
  // we never overwrite a cashier-picked primary that doesn't match either.
  if (assignedM) {
    const isPrimaryVisit = (entry.parentQueueId ?? entry.id) === visitId;
    if (isPrimaryVisit) {
      const cur = ticket.primary_manicurist_id;
      const oldStaffIds = new Set(existing.map((e) => e.staff1_id).filter((x): x is string => !!x));
      if (!cur || (cur !== assignedM.id && oldStaffIds.has(cur))) {
        const { error } = await supabase
          .from('tickets')
          .update({
            primary_manicurist_id: assignedM.id,
            primary_manicurist_name: assignedM.name,
            primary_manicurist_color: assignedM.color,
          })
          .eq('id', ticket.id)
          .eq('status', 'open');
        if (error) {
          console.warn('[tickets] syncEntryToTicket primary update:', error.message);
        } else {
          changed = true;
        }
      }
    }
  }

  if (!changed) return false;

  // Recompute subtotal + total from current items.
  const { data: freshItems } = await supabase
    .from('ticket_items')
    .select('unit_price_cents, quantity, discount_cents, kind')
    .eq('ticket_id', ticket.id);
  const subtotal = sumItemRowsCents(
    (freshItems ?? []) as Array<{ unit_price_cents: number; quantity: number; discount_cents: number; kind: string }>,
  );
  const total = Math.max(
    0,
    subtotal - (ticket.discount_cents ?? 0) + (ticket.tax_cents ?? 0) + (ticket.tip_cents ?? 0),
  );
  const { error: uErr } = await supabase
    .from('tickets')
    .update({ subtotal_cents: subtotal, total_cents: total, updated_at: new Date().toISOString() })
    .eq('id', ticket.id)
    .eq('status', 'open');
  if (uErr) {
    console.warn('[tickets] syncEntryToTicket totals update:', uErr.message);
  }

  return true;
}

/**
 * Allocate the next ticket number for the given business date. Race-prone at
 * scale, but the salon's daily volume is far below the threshold where that
 * matters. If a collision happens, the unique constraint will surface it and
 * the caller can retry with the next number.
 */
async function allocateNextTicketNumber(businessDate: string): Promise<number> {
  const { data, error } = await supabase
    .from('tickets')
    .select('ticket_number')
    .eq('business_date', businessDate)
    .order('ticket_number', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) { console.warn('[tickets] allocateNextTicketNumber:', error.message); }
  const max = data ? (data as { ticket_number: number }).ticket_number : 0;
  return max + 1;
}

/**
 * Create an Open ticket at check-in time. One row per visit. Items are
 * pre-populated from the queue entry's services with the catalog price.
 */
export async function createTicketAtCheckin(input: CreateTicketAtCheckinInput): Promise<Ticket | null> {
  const businessDate = input.businessDate ?? getTodayLA();
  const ticketNumber = await allocateNextTicketNumber(businessDate);

  const subtotalCents = input.items.reduce(
    (s, it) => s + Math.max(0, it.unitPriceCents * it.quantity),
    0,
  );

  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .insert({
      ticket_number: ticketNumber,
      business_date: businessDate,
      queue_entry_id: input.queueEntryId,
      appointment_id: input.appointmentId,
      client_name: input.clientName || 'Walk-in',
      client_phone: input.clientPhone ?? '',
      client_email: input.clientEmail ?? '',
      primary_manicurist_id: input.primaryManicuristId,
      primary_manicurist_name: input.primaryManicuristName,
      primary_manicurist_color: input.primaryManicuristColor,
      subtotal_cents: subtotalCents,
      total_cents: subtotalCents, // no tax/tip/discount yet
      status: 'open',
    })
    .select('*')
    .single();
  if (tErr || !tRow) {
    console.error('[tickets] createTicketAtCheckin:', tErr?.message);
    return null;
  }

  const ticketId = (tRow as DbTicket).id;
  if (input.items.length > 0) {
    // Each item needs a DISTINCT queue_entry_id within the batch — otherwise
    // the partial unique index `uniq_ticket_items_per_entry (ticket_id,
    // queue_entry_id) WHERE queue_entry_id IS NOT NULL` will reject the
    // 2nd+ rows. Strategy:
    //   - If the caller supplied a per-item queueEntryId, use it as-is.
    //   - Otherwise fall back to the ticket-level input.queueEntryId, but
    //     suffix multi-item batches with `#<idx>` so each line has its own
    //     unique key (same convention the DB trigger uses).
    //   - If input.queueEntryId is also null (the rare unattached-walk-in
    //     case), pass null and rely on the partial-index's WHERE predicate
    //     to skip uniqueness entirely.
    const baseQe = input.queueEntryId ?? null;
    const multi = input.items.length > 1;
    const itemRows = input.items.map((it, idx) => {
      let qe: string | null;
      if (it.queueEntryId != null) {
        qe = it.queueEntryId;
      } else if (baseQe != null) {
        qe = multi ? `${baseQe}#${idx + 1}` : baseQe;
      } else {
        qe = null;
      }
      return {
        ticket_id: ticketId,
        kind: 'service' as const,
        name: it.name,
        service_id: it.serviceId,
        staff1_id: it.staff1Id,
        staff1_name: it.staff1Name,
        staff1_color: it.staff1Color,
        unit_price_cents: it.unitPriceCents,
        quantity: it.quantity,
        discount_cents: 0,
        ext_price_cents: Math.max(0, it.unitPriceCents * it.quantity),
        sort_order: idx,
        queue_entry_id: qe,
        line_uid: lineUidForQid(qe),
      };
    });

    // Plain INSERT — no ON CONFLICT clause. The unique index on
    // (ticket_id, queue_entry_id) is PARTIAL (WHERE queue_entry_id IS NOT
    // NULL) and Supabase JS's `onConflict` option does not pass the WHERE
    // predicate, so Postgres rejects with "no unique or exclusion
    // constraint matching the ON CONFLICT specification". Plain insert
    // works because:
    //   - The ticket is freshly created above, so there are no existing
    //     ticket_items rows to conflict with.
    //   - We just guaranteed each input row has a distinct queue_entry_id
    //     within the batch (or queue_entry_id IS NULL, which the partial
    //     index doesn't enforce).
    const { error: iErr } = await supabase
      .from('ticket_items')
      .upsert(itemRows, { onConflict: 'line_uid', ignoreDuplicates: true });
    if (iErr) {
      console.error('[tickets] createTicketAtCheckin items, rolling back:', iErr.message);
      await supabase.from('tickets').delete().eq('id', ticketId);
      return null;
    }
  }

  return fetchTicket(ticketId);
}

// ── ticket edits (while open) ────────────────────────────────────────────────

export interface UpdateOpenTicketInput {
  ticketId: string;
  clientName?: string;
  clientPhone?: string;
  clientEmail?: string;
  primaryManicuristId?: string | null;
  primaryManicuristName?: string;
  primaryManicuristColor?: string;
  note?: string;
  ticketDiscountCents?: number;
  tipCents?: number;
  taxCents?: number;
  items?: Array<{
    id?: string;
    kind: TicketItem['kind'];
    name: string;
    serviceId: string | null;
    staff1Id: string | null;
    staff1Name: string;
    staff1Color: string;
    staff2Id: string | null;
    staff2Name: string;
    staff2Color: string;
    unitPriceCents: number;
    quantity: number;
    discountCents: number;
    // Original queue_entry_id snapshot — passed through so save round-trips
    // don't drop the link back to completed_services. Without this, edits
    // that delete+reinsert items lose the visit-id binding and downstream
    // sync (turn counts, requested flag) can't find the matching row.
    queueEntryId?: string | null;
  }>;
  // Ticket-item ids the cashier explicitly removed via the trash icon
  // during this edit session. Only these rows get DELETE'd from
  // ticket_items. Rows in the DB that aren't in `items` and aren't in
  // `removedItemIds` are LEFT ALONE — that protects lines that the
  // `tickets_ensure_for_visit` trigger added after the cashier's modal
  // snapshot (e.g. a second manicurist on a split client hitting DONE
  // mid-edit) from being silently nuked by the save.
  // See ticket #18 (Bree / Leo Manicure missing) and #47 (Brandi / Macy
  // Hard Gel Fill missing) on 2026-05-21 — both were trigger-added lines
  // that vanished after the cashier saved an edit that pre-dated them.
  removedItemIds?: string[];
}

/**
 * Update an open ticket. Items are reconciled diff-style:
 *   - rows whose id appears in `removedItemIds` → DELETE
 *   - rows in `items` with an `id` → UPDATE in place
 *   - rows in `items` without an `id` → INSERT (newly-added lines)
 *   - rows in the DB not mentioned by either set → LEFT ALONE
 *
 * The last bucket is what prevents the trigger-vs-cashier race that used
 * to silently drop multi-staff split lines: if the queue/completed-services
 * trigger added a sibling staff's line after the cashier's modal snapshot,
 * the save no longer wipes it.
 *
 * Subtotal/total are always recomputed from the post-write DB state so
 * the header reflects whatever survived the reconciliation.
 */
export async function updateOpenTicket(input: UpdateOpenTicketInput): Promise<Ticket | null> {
  const headerPatch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (input.clientName !== undefined) headerPatch.client_name = input.clientName || 'Walk-in';
  if (input.clientPhone !== undefined) headerPatch.client_phone = input.clientPhone;
  if (input.clientEmail !== undefined) headerPatch.client_email = input.clientEmail;
  if (input.primaryManicuristId !== undefined) headerPatch.primary_manicurist_id = input.primaryManicuristId;
  if (input.primaryManicuristName !== undefined) headerPatch.primary_manicurist_name = input.primaryManicuristName;
  if (input.primaryManicuristColor !== undefined) headerPatch.primary_manicurist_color = input.primaryManicuristColor;
  if (input.note !== undefined) headerPatch.note = input.note;
  if (input.ticketDiscountCents !== undefined) headerPatch.discount_cents = input.ticketDiscountCents;
  if (input.tipCents !== undefined) headerPatch.tip_cents = input.tipCents;
  if (input.taxCents !== undefined) headerPatch.tax_cents = input.taxCents;

  // Reconcile items diff-style. See header comment on UpdateOpenTicketInput
  // for the rationale and for the symptom this replaced.
  if (input.items || (input.removedItemIds && input.removedItemIds.length > 0)) {
    // 1. Explicit removals first so id-based collisions can't trip a
    //    subsequent UPDATE/INSERT.
    if (input.removedItemIds && input.removedItemIds.length > 0) {
      const { error: dErr } = await supabase
        .from('ticket_items')
        .delete()
        .eq('ticket_id', input.ticketId)
        .in('id', input.removedItemIds);
      if (dErr) { console.error('[tickets] updateOpenTicket delete removed items:', dErr.message); return null; }
    }

    if (input.items && input.items.length > 0) {
      // Disambiguate same-queue_entry_id collisions for newly-inserted lines
      // the same way the original delete+reinsert code did. The partial
      // unique index `uniq_ticket_items_per_entry` on
      // (ticket_id, queue_entry_id) WHERE queue_entry_id IS NOT NULL
      // rejects same-qid duplicates; suffix collisions with `#N`.
      // Existing rows (those with an id) keep their stored queue_entry_id
      // via UPDATE — they don't go through this disambiguation since
      // their qid was already legal when first inserted.
      const newItems = input.items.filter((it) => !it.id);
      // Seed the in-use set with qids ALREADY held by existing (persisted)
      // lines on this ticket. Those rows keep their stored queue_entry_id via
      // the UPDATE branch below, so a NEW line carrying the same qid would
      // violate uniq_ticket_items_per_entry (ticket_id, queue_entry_id) and
      // reject the whole insert. This bites WALK-IN tickets specifically: the
      // original line stores the BARE visit id — exactly what the modal's
      // add-line fallback (ticket.queueEntryId) also produces — so adding a
      // second service collided. Previously only collisions AMONG new lines
      // were suffixed; a new-vs-existing collision slipped through and the
      // save failed silently (e.g. adding a Pedicure to walk-in ticket #18).
      const usedQids = new Set<string>();
      for (const it of input.items) {
        if (it.id && it.queueEntryId != null) usedQids.add(it.queueEntryId);
      }
      const disambiguated = new Map<typeof newItems[number], string | null>();
      for (const it of newItems) {
        let qe: string | null = it.queueEntryId ?? null;
        if (qe != null) {
          if (usedQids.has(qe)) {
            // Next free `#N` suffix on the base qid. lineUidForQid turns this
            // into a deterministic, distinct line_uid (`q:<visit>:_:<N>`).
            let n = 1;
            while (usedQids.has(`${qe}#${n}`)) n++;
            qe = `${qe}#${n}`;
          }
          usedQids.add(qe);
        }
        disambiguated.set(it, qe);
      }

      // 2. UPDATE each existing line (id present) in place. We re-issue
      //    every field the cashier could have edited; sort_order is
      //    re-stamped from the input position so a reorder in the modal
      //    is reflected without DELETEing anything.
      for (let i = 0; i < input.items.length; i++) {
        const it = input.items[i];
        if (!it.id) continue;
        const { error: uErr } = await supabase
          .from('ticket_items')
          .update({
            kind: it.kind,
            name: it.name,
            service_id: it.serviceId,
            staff1_id: it.staff1Id,
            staff1_name: it.staff1Name,
            staff1_color: it.staff1Color,
            staff2_id: it.staff2Id,
            staff2_name: it.staff2Name,
            staff2_color: it.staff2Color,
            unit_price_cents: it.unitPriceCents,
            quantity: it.quantity,
            discount_cents: it.discountCents,
            ext_price_cents: computeLineExt(it),
            sort_order: i,
          })
          .eq('id', it.id)
          .eq('ticket_id', input.ticketId);
        if (uErr) { console.error('[tickets] updateOpenTicket update item:', uErr.message); return null; }
      }

      // 3. INSERT each new line (no id). These are catalog adds or
      //    add-line flows in the modal.
      //
      // Defense-in-depth: drop any row whose disambiguated queue_entry_id
      // contains `-add-`. The cashier's add-line flow constructs a
      // synthetic queue entry id of `${visit}-add-${staff}` to flip the
      // manicurist card to BUSY (see TicketModal.ensureManicuristBusyForAddedLine),
      // and that id must NEVER land on a ticket_item — TicketModal owns
      // the ticket_items lifecycle for those lines via the bare
      // ticket.queueEntryId fallback in buildItemsForSave (line 611).
      // Parallels the appendItemsToTicket filter at the top of that
      // function and the syncEntryToTicket early-return for
      // `entry.id.includes('-add-')`. The same predicate is also enforced
      // by the BEFORE INSERT trigger
      // `silently_skip_ticket_items_with_add_child_qid` (migration
      // 20260522080000) — this client-side filter just avoids the
      // pointless round-trip.
      // Phase 2 (2026-06-01): the composite-key dedupe that used to live here
      // was REMOVED. It dropped any second line with the same
      // (kind, name, staff, price), which silently deleted a LEGITIMATE repeat
      // service (same service, same tech, twice) and undercharged the client.
      // Phantom duplicates are now prevented structurally by line_uid + the
      // ON CONFLICT DO NOTHING on insert (see lineUidForQid), so this blanket
      // filter is no longer needed — and removing it lets real repeat services
      // stick. The `-add-` guard below stays: those synthetic ids must never
      // become ticket lines.
      const insertRows = newItems
        .map((it, idx) => ({
          ticket_id: input.ticketId,
          kind: it.kind,
          name: it.name,
          service_id: it.serviceId,
          staff1_id: it.staff1Id,
          staff1_name: it.staff1Name,
          staff1_color: it.staff1Color,
          staff2_id: it.staff2Id,
          staff2_name: it.staff2Name,
          staff2_color: it.staff2Color,
          unit_price_cents: it.unitPriceCents,
          quantity: it.quantity,
          discount_cents: it.discountCents,
          ext_price_cents: computeLineExt(it),
          // Sort new lines to the end of the existing/edited block.
          sort_order: (input.items?.length ?? 0) + idx,
          queue_entry_id: disambiguated.get(it) ?? null,
          line_uid: lineUidForQid(disambiguated.get(it) ?? null),
        }))
        .filter((row) => {
          if (row.queue_entry_id && row.queue_entry_id.includes('-add-')) {
            console.warn(
              '[tickets] updateOpenTicket: dropping insert with add-child qid',
              row.queue_entry_id,
              row.name,
            );
            return false;
          }
          return true;
        });
      if (insertRows.length > 0) {
        const { error: iErr } = await supabase.from('ticket_items').upsert(insertRows, { onConflict: 'line_uid', ignoreDuplicates: true });
        if (iErr) { console.error('[tickets] updateOpenTicket insert new items:', iErr.message); return null; }
      }
    }
  }

  // Always recompute totals from the post-write DB state — diff
  // reconciliation may have left untouched rows the cashier never saw, so
  // summing from input.items would understate the subtotal. One extra
  // round-trip but the source of truth stays in Postgres.
  let subtotalCents = 0;
  {
    const { data } = await supabase
      .from('ticket_items')
      .select('unit_price_cents, quantity, discount_cents, kind')
      .eq('ticket_id', input.ticketId);
    subtotalCents = sumItemRowsCents(
      (data ?? []) as Array<{ unit_price_cents: number; quantity: number; discount_cents: number; kind: string }>,
    );
  }

  const ticketDiscount = input.ticketDiscountCents ?? null;
  const tax = input.taxCents ?? null;
  const tip = input.tipCents ?? null;

  // Read current values for any field not provided so total is consistent.
  if (ticketDiscount === null || tax === null || tip === null) {
    const { data: existing } = await supabase
      .from('tickets')
      .select('discount_cents, tax_cents, tip_cents')
      .eq('id', input.ticketId)
      .maybeSingle();
    const e = existing as { discount_cents: number; tax_cents: number; tip_cents: number } | null;
    headerPatch.subtotal_cents = subtotalCents;
    headerPatch.total_cents = Math.max(
      0,
      subtotalCents -
        (ticketDiscount ?? e?.discount_cents ?? 0) +
        (tax ?? e?.tax_cents ?? 0) +
        (tip ?? e?.tip_cents ?? 0),
    );
  } else {
    headerPatch.subtotal_cents = subtotalCents;
    headerPatch.total_cents = Math.max(0, subtotalCents - ticketDiscount + tax + tip);
  }

  const { error: uErr } = await supabase.from('tickets').update(headerPatch).eq('id', input.ticketId);
  if (uErr) { console.error('[tickets] updateOpenTicket header:', uErr.message); return null; }

  return fetchTicket(input.ticketId);
}

// ── close ticket (process payment) ───────────────────────────────────────────

export interface ClosingPaymentInput {
  method: Payment['method'];
  amountCents: number;
  tenderedCents?: number;
  changeCents?: number;
  giftCardCode?: string;
}

export interface CloseTicketInput {
  ticketId: string;
  shiftId: string | null;
  payments: ClosingPaymentInput[];
  // Receptionist who PIN-confirmed checkout on a discounted ticket. Always
  // written (defaults to null below) so re-processing a reopened ticket
  // after the discount was removed clears stale attribution instead of
  // leaving a prior close's value behind.
  discountedByReceptionistId?: string | null;
}

/**
 * Mark an open ticket closed: insert payment rows, set status='closed',
 * record closed_at and shift_id, refresh paid_cents. The ticket is locked
 * for edits after this returns successfully.
 */
export async function closeTicket(input: CloseTicketInput): Promise<Ticket | null> {
  // Zero-balance close (e.g. fully-discounted / comped ticket) is allowed —
  // we still flip the ticket to closed so it leaves the open-tickets list,
  // we just skip the payment-row insert since there's nothing to record.

  // 0. Clear any non-refund payments already on this ticket. A payment can be
  //    SAVED while the ticket is still open (held/partial — per Tony 2026-06-06);
  //    without this, the insert in step 1 would DUPLICATE those rows and
  //    double-count the drawer + sales reports. Refund rows are audit-only and
  //    preserved. No-ops on the normal path (open ticket with no saved payment).
  {
    const { error: clearErr } = await supabase
      .from('payments')
      .delete()
      .eq('ticket_id', input.ticketId)
      .is('refund_of', null);
    if (clearErr) {
      console.error('[tickets] closeTicket pre-clear saved payments:', clearErr.message);
      return null;
    }
  }

  // 1. Insert payment rows. Capture the returned ids so we can roll them back
  //    if step 2 fails or matches zero rows — otherwise the payments end up
  //    stranded on a ticket we didn't actually close, and a retry inserts
  //    them again (the close-shift / sales-report sums then double-count).
  let insertedPaymentIds: string[] = [];
  if (input.payments.length > 0) {
    const paymentRows = input.payments.map((p) => ({
      ticket_id: input.ticketId,
      shift_id: input.shiftId,
      method: p.method,
      amount_cents: p.amountCents,
      tendered_cents: p.tenderedCents ?? null,
      change_cents: p.changeCents ?? null,
      gift_card_code: p.giftCardCode ?? '',
    }));
    const { data: insertedPayments, error: pErr } = await supabase
      .from('payments')
      .insert(paymentRows)
      .select('id');
    if (pErr) {
      console.error('[tickets] closeTicket payments insert:', pErr.message);
      return null;
    }
    insertedPaymentIds = (insertedPayments ?? []).map((r) => r.id as string);
  }

  // 2. Compute paid_cents and flip status to closed. We .select() so we can
  //    detect the "matched zero rows" case — when the ticket has already been
  //    closed by another tab / a stuck retry / a realtime echo, Supabase
  //    reports error: null but updates nothing. Without this check we'd
  //    silently insert payments against a ticket we didn't actually close.
  const paidCents = input.payments.reduce((s, p) => s + p.amountCents, 0);
  const { data: updatedTickets, error: tErr } = await supabase
    .from('tickets')
    .update({
      status: 'closed',
      closed_at: new Date().toISOString(),
      shift_id: input.shiftId,
      paid_cents: paidCents,
      updated_at: new Date().toISOString(),
      discounted_by_receptionist_id: input.discountedByReceptionistId ?? null,
    })
    .eq('id', input.ticketId)
    .eq('status', 'open')
    .select('id');

  const updateFailed = !!tErr;
  const matchedZeroRows = !tErr && (!updatedTickets || updatedTickets.length === 0);
  if (updateFailed || matchedZeroRows) {
    // Roll back the payments we just inserted. If the rollback itself fails
    // we log the orphan ids so they can be manually cleaned up — there's no
    // safe way to retry from here without risking a second insert.
    if (insertedPaymentIds.length > 0) {
      const { error: rollbackErr } = await supabase
        .from('payments')
        .delete()
        .in('id', insertedPaymentIds);
      if (rollbackErr) {
        console.error(
          '[tickets] closeTicket payment rollback failed:',
          rollbackErr.message,
          'orphan payment ids:',
          insertedPaymentIds,
        );
      }
    }
    if (updateFailed) {
      console.error('[tickets] closeTicket ticket update:', tErr.message);
    } else {
      console.error(
        '[tickets] closeTicket: ticket', input.ticketId,
        'was not open at close time (concurrent close?); payments rolled back',
      );
    }
    return null;
  }

  return fetchTicket(input.ticketId);
}

/**
 * Defensive reconcile: ensure the ticket has a `service` line for every
 * service in every (non-voided) completed_services row tied to this visit.
 *
 * Why: syncEntryToTicket can transiently see a shorter `entry.services` array
 * during a SPLIT_AND_ASSIGN race or a sibling reconcile, and its delete branch
 * removes the "extra" ticket_items line. Later the completed_services row
 * lands with the full services list, but ticket_items stays short — the
 * cashier ends up undercharging the client. This helper diffs the two and
 * fills in any missing service line so the ticket can't drift below what was
 * actually performed.
 *
 * Safe to call multiple times — it skips entries already represented on the
 * ticket (matched on a service-name + staff multiset).
 */
export async function reconcileTicketItemsFromCompleted(
  ticketId: string,
  visitId: string | null,
  salonServices: Array<{ name: string; price: number; id: string }>,
): Promise<{ added: number; ticket: Ticket | null } | null> {
  if (!visitId) return { added: 0, ticket: null };

  // Pull all completed_services rows for this visit (parent + split children).
  // Visit id is the canonical key; children use `${visitId}-${staffId}` and may
  // also carry a per-service suffix like `${visitId}-mani-3#svc1`.
  const { data: cRows, error: cErr } = await supabase
    .from('completed_services')
    .select('id, services, manicurist_id, manicurist_name, manicurist_color, voided')
    .or(`id.eq.${visitId},id.like.${visitId}-%`);
  if (cErr) {
    console.warn('[tickets] reconcile completed fetch:', cErr.message);
    return null;
  }
  const completed = (cRows ?? [])
    .filter((r) => !(r as { voided: boolean }).voided) as Array<{
      id: string;
      services: string[];
      manicurist_id: string | null;
      manicurist_name: string | null;
      manicurist_color: string | null;
    }>;

  // Pull current ticket service lines.
  const { data: iRows, error: iErr } = await supabase
    .from('ticket_items')
    .select('id, name, kind, staff1_id, quantity')
    .eq('ticket_id', ticketId);
  if (iErr) {
    console.warn('[tickets] reconcile items fetch:', iErr.message);
    return null;
  }
  const serviceLines = (iRows ?? []).filter(
    (r) => (r as { kind: string }).kind === 'service',
  ) as Array<{ id: string; name: string; staff1_id: string | null; quantity: number }>;

  // Build a multiset of (name|staff_id) keys for what's on the ticket.
  const actualCounts = new Map<string, number>();
  // Lines with no tech yet, by service name. They stand in for a completed
  // service of the same name for ANY tech: the cashier is still assigning it.
  // Without this, a Manicure line awaiting its tech plus a History entry
  // listing Manicure for Z-TEMPS read as "missing", and opening the ticket
  // inserted a second Manicure line (Z-TEST #1, 2026-12-12).
  const unassignedCounts = new Map<string, number>();
  for (const r of serviceLines) {
    const qty = Math.max(1, r.quantity ?? 1);
    if (!r.staff1_id) {
      unassignedCounts.set(r.name, (unassignedCounts.get(r.name) ?? 0) + qty);
      continue;
    }
    const k = `${r.name}|${r.staff1_id}`;
    actualCounts.set(k, (actualCounts.get(k) ?? 0) + qty);
  }

  // Compute the missing services. We allow each completed row to contribute
  // multiple entries (e.g. two identical Pedicures).
  const missing: Array<{
    name: string;
    serviceId: string | null;
    staff1Id: string | null;
    staff1Name: string;
    staff1Color: string;
    unitPriceCents: number;
    quantity: number;
    queueEntryId: string | null;
  }> = [];
  for (const c of completed) {
    for (const svcName of c.services ?? []) {
      const key = `${svcName}|${c.manicurist_id ?? ''}`;
      const remaining = actualCounts.get(key) ?? 0;
      if (remaining > 0) {
        actualCounts.set(key, remaining - 1);
        continue;
      }
      const unassigned = unassignedCounts.get(svcName) ?? 0;
      if (unassigned > 0) {
        unassignedCounts.set(svcName, unassigned - 1);
        continue;
      }
      const svc = salonServices.find((s) => s.name === svcName);
      missing.push({
        name: svcName,
        serviceId: svc?.id ?? null,
        staff1Id: c.manicurist_id,
        staff1Name: c.manicurist_name ?? '',
        staff1Color: c.manicurist_color ?? '#9ca3af',
        unitPriceCents: Math.round((svc?.price ?? 0) * 100),
        quantity: 1,
        // Tie each refilled line to the completed_services row id so future
        // reconciles don't re-add it (queue_entry_id is the dedupe key in
        // appendItemsToTicket). Different services within the same row get
        // distinct suffixes so the partial unique index is happy.
        queueEntryId: `${c.id}#refill-${missing.length}`,
      });
    }
  }

  if (missing.length === 0) return { added: 0, ticket: null };

  const updated = await appendItemsToTicket(ticketId, missing, { allowDuplicates: true });
  return { added: missing.length, ticket: updated };
}

// void ticket --------------------------------------------------------------

/** true / false = the ticket exists or not; null = lookup failed. */
export async function ticketIdExists(id: string): Promise<boolean | null> {
  const { data, error } = await supabase.from('tickets').select('id').eq('id', id).maybeSingle();
  if (error) {
    console.warn('[tickets] ticketIdExists:', error.message);
    return null;
  }
  return !!data;
}

/**
 * The completed_services rows a void of `ticketId` is allowed to touch.
 *
 * ONE definition, used by voidTicket() and by the load-time half-applied-void
 * reconciliation in AppContext, so the local `completed` array is never
 * stripped of rows the database itself refused to void.
 *
 * `resolved` distinguishes "the server answered" from "we could not ask".
 * A resolved-but-EMPTY list is a real answer meaning *touch nothing* — every
 * row on this visit is claimed by a different, non-voided ticket. Only an
 * unresolved scope may fall back to visit-prefix matching.
 */
export async function completedServiceIdsForTicketVoid(
  ticketId: string,
): Promise<{ resolved: boolean; ids: string[] }> {
  const { data, error } = await supabase
    .rpc('completed_service_ids_for_ticket_void', { p_ticket_id: ticketId });
  if (error) {
    console.warn('[tickets] voidTicket scope rpc:', error.message);
    return { resolved: false, ids: [] };
  }
  return {
    resolved: true,
    ids: Array.from(new Set(
      ((data ?? []) as unknown as string[]).filter((id) => typeof id === 'string' && id.length > 0),
    )),
  };
}

/**
 * Mark an open ticket as voided. Idempotent at the status layer: a second
 * call where status is already 'voided' is a no-op. Manager-gated in the UI;
 * no database role check here yet.
 */
export async function voidTicket(
  ticketId: string,
  reason: string,
  receptionistId?: string | null,
): Promise<boolean> {
  // Fetch the ticket's visit id BEFORE we mark it voided — we need it to
  // sweep up the completed_services rows that the ticket was built from,
  // and the row's queue_entry_id is the canonical link between the ticket
  // and every completed_services entry for the visit (split children,
  // mid-visit "add" rows, etc. all carry the visit id as a prefix).
  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('queue_entry_id, status')
    .eq('id', ticketId)
    .maybeSingle();
  if (tErr) {
    console.error('[tickets] voidTicket fetch ticket:', tErr.message);
    return false;
  }
  if (!tRow) return false;
  const visitId = (tRow as { queue_entry_id: string | null }).queue_entry_id;
  const currentStatus = (tRow as { status: string }).status;
  const alreadyVoided = currentStatus === 'voided';

  // Mark voided first so concurrent flows (queue sync, trigger fires)
  // see status='voided' and bail before adding any new lines. We now accept
  // BOTH 'open' and 'closed' as valid source states — the cashier may need
  // to void after a payment has already been processed (per user request
  // 2026-05-22). The completed_services rollback below runs unconditionally
  // so turns are credited back either way.
  if (!alreadyVoided) {
    const { error } = await supabase
      .from('tickets')
      .update({
        status: 'voided',
        void_reason: reason,
        closed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        voided_by_receptionist_id: receptionistId ?? null,
      })
      .eq('id', ticketId)
      .in('status', ['open', 'closed']);
    if (error) {
      console.error('[tickets] voidTicket:', error.message);
      return false;
    }
  }

  // Voiding means the transaction did not happen — no money taken. Delete
  // any payment rows that were attached to the ticket (typically the cashier
  // ran the card or accepted cash, then realized the ticket was wrong and
  // voided it). Without this, the close-shift Sales Validation popup
  // surfaces a non-zero Error equal to SUM(payments) over voided tickets,
  // because breakdown.totalReceipts iterates `tickets.status != 'voided'`
  // while totalPayments iterates every payments row in the shift regardless
  // of ticket status. Observed 2026-05-29 close-shift: tickets #29 ($107
  // visa) and #102 ($40 visa) both voided with payment rows intact -> Sales
  // Validation Error +$147. The cashier intentionally voided both (e.g.
  // ticket #29 was Rebecca's phantom-line ticket from the merge bug) so the
  // payments should never have stayed on the books.
  //
  // Idempotent: a second void call on an already-voided ticket re-runs this
  // delete and finds nothing to remove, so it's safe to call repeatedly — so
  // returning false here is recoverable. We MUST return false on failure
  // though, otherwise the ticket stays in 'voided' status with payment rows
  // still attached, which is the exact close-shift +$147 Sales Validation
  // Error this whole function was added to prevent (2026-05-31 audit N31-H1).
  const { error: payDelErr } = await supabase
    .from('payments')
    .delete()
    .eq('ticket_id', ticketId);
  if (payDelErr) {
    console.error('[tickets] voidTicket payments delete:', payDelErr.message);
    return false;
  }

  // Roll back the turn credit + remove the completed_services rows that
  // belonged to this visit. We do BOTH steps based on the visit id (NOT
  // ticket_items.queue_entry_id) so a void still cleans up correctly when
  // the cashier removed every line at checkout before voiding — that path
  // leaves ticket_items empty but the completed_services rows are still
  // out there crediting turns. The visit-prefix match also catches
  // SPLIT_AND_ASSIGN child rows and mid-visit "add" rows whose ids carry
  // suffixes off the parent visit id.
  // Scope every step below to THIS ticket's own lines. Two tickets can share
  // one visit id — that is exactly what void-and-recreate produces — and the
  // old visit-prefix scoping then reached across into the other ticket's
  // credited work: voiding Katie's ticket #30 (KELLY, one line) on 2026-08-13
  // also deleted KATELYN's Gel Manicure row belonging to ticket #23, which was
  // never voided. The refund pass had the same reach, so her turn was clawed
  // back too.
  //
  // A line's queue_entry_id can carry a `#N` collision suffix (see
  // appendItemsToTicket) that never appears in a completed_services id, so
  // strip it before matching.
  //
  // ONE definition of the scope, shared with the delete: see
  // completed_service_ids_for_ticket_void in the DB. Scoping to the ticket's
  // own lines alone is not enough — a row whose id never appears as a line
  // qid (an add-child, when the line fell back to the bare visit id) would
  // survive the void still credited to the tech. The function returns
  // everything on this visit plus this ticket's own lines, minus anything a
  // different, non-voided ticket claims. That subtraction is the whole point,
  // so an EMPTY result is an answer, not a missing answer: it means every row
  // on this visit is claimed by a live ticket and we must touch NOTHING.
  //
  // Reading empty as "no scope available" and sweeping the visit prefix
  // instead is what cost SAM $45 and half a turn on 2026-08-20. Leyla
  // Paziranzeh's Gel Fill was rung on ticket #59 (closed, $45 collected) but
  // its line carried visit `f392634b…#1`; ticket #66 opened on the bare
  // `f392634b…` and was voided as a dupe 30 min later. The RPC correctly
  // returned zero rows — #59 claims that visit — the fallback fired anyway,
  // and marked the completed row backing the PAID ticket voided=true while
  // refunding its turn. (The server-side delete refused, which is why the row
  // survived to be caught by the nightly reconcile instead of vanishing.)
  //
  // So: fall back to the visit prefix ONLY when the RPC could not answer.
  // The no-lines case the prefix behaviour originally existed for (the
  // cashier removed every line before voiding) is already covered inside the
  // RPC — its `mine` CTE unions the visit-prefix rows itself.
  const { resolved: scopeResolved, ids: rpcIds } =
    await completedServiceIdsForTicketVoid(ticketId);
  let scopedIds = rpcIds;
  let useLineScope = scopeResolved;
  // A ticket with no queue visit keys its added services' turn rows on its
  // OWN id (`${ticketId}-add-${staff}`, TicketModal). The RPC scopes by visit
  // and by line ids, so it can't see them; add them here (Dec 13–14 #20/#38/
  // #43/#48: voiding the ticket left the tech's turn credited).
  if (!visitId) {
    const { data: addRows, error: addErr } = await supabase
      .from('completed_services')
      .select('id')
      .like('id', `${ticketId}-add-%`);
    if (addErr) console.warn('[tickets] voidTicket ticket-add rows:', addErr.message);
    const addIds = ((addRows ?? []) as Array<{ id: string }>).map((r) => r.id);
    if (addIds.length > 0) {
      scopedIds = Array.from(new Set([...scopedIds, ...addIds]));
      useLineScope = true;
    }
  }

  // Every manicurist whose credit this void touches, collected before the rows
  // are deleted (afterwards there is nothing left to read them from) so the
  // derived total can be re-asserted at the end.
  const affectedStaff = new Set<string>();

  if (useLineScope ? scopedIds.length > 0 : !!visitId) {
    try {
      // 1. Note WHICH manicurists this void touches. We no longer need the
      //    turn arithmetic — total_turns is derived in the database from
      //    non-voided completed_services plus in-progress queue_entries, and
      //    the row triggers recompute it as part of the void-mark and delete
      //    below (migration 20260827230000_total_turns_single_writer.sql).
      //    Subtracting a delta here as well would refund the same turn twice.
      //
      //    We still collect the ids so step 3b can re-assert the derived value
      //    explicitly. The `voided` flag is deliberately NOT filtered now:
      //    an already-voided row contributes 0 either way, and we want its
      //    owner in the recompute set regardless.
      const scopedSelect = supabase
        .from('completed_services')
        .select('id, manicurist_id');
      const { data: completedRows, error: csFetchErr } = await (
        useLineScope
          ? scopedSelect.in('id', scopedIds)
          : scopedSelect.or(`id.eq.${visitId},id.like.${visitId}-%`)
      );
      if (csFetchErr) {
        console.warn('[tickets] voidTicket completed fetch:', csFetchErr.message);
      } else {
        for (const r of (completedRows ?? []) as Array<{
          id: string;
          manicurist_id: string | null;
        }>) {
          if (r.manicurist_id) affectedStaff.add(r.manicurist_id);
        }
      }

      // 2b. Mark every row for this visit voided=true BEFORE deleting. If the
      //     delete below fails (network blip), the rows survive as voided=true
      //     instead of as live credited work. This is also what removes the
      //     credit: the row trigger recomputes the owner's derived total the
      //     moment `voided` flips, so a delete that never lands still leaves
      //     the turns correct. Double-refunding is now impossible by
      //     construction — a derived total cannot be applied twice — which is
      //     what the old `if (r.voided) continue` guard was protecting against.
      //     (2026-06-20; reworked 2026-08-27)
      const scopedMark = supabase
        .from('completed_services')
        .update({ voided: true });
      const { error: voidMarkErr } = await (
        useLineScope
          ? scopedMark.in('id', scopedIds)
          : scopedMark.or(`id.eq.${visitId},id.like.${visitId}-%`)
      );
      if (voidMarkErr) {
        console.warn('[tickets] voidTicket completed_services void-mark:', voidMarkErr.message);
      }

      // 3. Delete the completed_services rows for this visit. Doing this
      //    AFTER the step above ensures we still have the manicurist_id
      //    information we need for the recompute set. The deletion is what
      //    keeps voided services off the staff portal's "today's services"
      //    list (otherwise Kelly et al. keep showing voided work).
      //
      // A direct .delete() here is silently blocked by the
      // guard_completed_services_delete trigger for any row completed in
      // the last 7 days (2026-08-06: every recent void was leaving its rows
      // behind as orphaned-but-voided, and the load-time half-applied-void
      // reconciliation kept retrying — and re-failing — the same delete on
      // every page load). void_completed_services_for_visit is a narrow
      // escape hatch that only deletes rows for a visit whose ticket is
      // ALREADY 'voided', so we route through it instead.
      // void_completed_services_for_ticket applies the SAME line-scoping
      // server-side (and the same no-lines visit-prefix fallback).
      const { error: delErr } = await supabase.rpc('void_completed_services_for_ticket', {
        p_ticket_id: ticketId,
      });
      if (delErr) {
        console.warn('[tickets] voidTicket completed_services delete:', delErr.message);
      }

      // 3b. Re-assert each affected manicurist's derived total. The triggers
      //     already did this inside the void-mark and the delete; this is the
      //     explicit, idempotent backstop described on syncTurnTotal.
      for (const mid of affectedStaff) {
        await syncTurnTotal(mid);
      }
    } catch (err) {
      console.warn('[tickets] voidTicket cleanup unexpected:', err);
    }
  }

  return true;
}

/**
 * When a cashier changes the staff on a ticket line at checkout, the turn
 * credit should follow the work — the old assignee gives up their turn,
 * the new assignee earns it. Same logic regardless of whether they were
 * requested, walk-in, or part of a split visit.
 *
 * For each (queueEntryId, oldStaffId, newStaffId) tuple:
 *   1. Look up the matching completed_services row to get the turn_value.
 *   2. Decrement totalTurns on oldStaffId, increment on newStaffId.
 *   3. Repoint completed_services.manicurist_id (+ name + color) to the
 *      new staff so reports attribute the work correctly.
 *
 * Skips entries where the queue_entry_id is null or the staff didn't
 * actually change (caller pre-filters).
 */
/**
 * Re-derive one manicurist's total_turns from the source tables.
 *
 * REPLACES applyTurnDelta(staffId, delta) — deleted 2026-08-27. That helper
 * read total_turns, added a delta, and wrote the result back under a
 * compare-and-swap guard. Every call site had already made the underlying
 * change (repointed a completed row, voided it, edited its turn_value), so the
 * delta was a SECOND, independent expression of the same fact — and the two
 * could disagree.
 *
 * total_turns is now derived in the database from non-voided completed_services
 * plus in-progress queue_entries, recomputed by row triggers on both tables
 * (migration 20260827230000_total_turns_single_writer.sql). The triggers fire
 * in the same transaction as the row change, so by the time any of these call
 * sites returns, the total is already right. Keeping the delta arithmetic on
 * top of that would double-apply it.
 *
 * This call is therefore belt-and-braces, not load-bearing: it re-asserts the
 * derived value, is idempotent, and marks in the code where a credit changed.
 * It also covers any future path that writes with triggers disabled.
 *
 * Why not CAS any more: CAS protects against a concurrent writer clobbering a
 * read-modify-write. There is no read-modify-write left, and no second writer
 * — that was the whole point. See the Molani x BRIAN note in the migration for
 * why CAS would not have prevented the incident that motivated this.
 */
export async function syncTurnTotal(staffId: string): Promise<boolean> {
  if (!staffId) return false;
  const { error } = await supabase.rpc('recompute_total_turns', {
    p_ids: [staffId],
  });
  if (error) {
    console.warn('[tickets] syncTurnTotal failed for', staffId, error.message);
    return false;
  }
  return true;
}

export async function reallocateTurnsForStaffChanges(
  changes: Array<{
    queueEntryId: string;
    oldStaffId: string | null;
    newStaffId: string | null;
    newStaffName: string;
    newStaffColor: string;
  }>,
): Promise<void> {
  for (const c of changes) {
    if (!c.queueEntryId) continue;
    if (c.oldStaffId === c.newStaffId) continue;
    try {
      const { data: completed, error: cErr } = await supabase
        .from('completed_services')
        .select('id, manicurist_id')
        .eq('id', c.queueEntryId)
        .maybeSingle();
      if (cErr || !completed) continue;

      // Repoint the completed_services row. This is the ONLY write needed: the
      // row trigger recomputes BOTH the old and the new staff's derived total
      // in the same transaction, so the credit moves atomically with the work.
      // (Before 2026-08-27 this also applied +/- deltas by hand, which is now
      // a double-application — see syncTurnTotal.)
      await supabase.from('completed_services').update({
        manicurist_id: c.newStaffId,
        manicurist_name: c.newStaffName,
        manicurist_color: c.newStaffColor,
      }).eq('id', c.queueEntryId);
      if (c.oldStaffId) await syncTurnTotal(c.oldStaffId);
      if (c.newStaffId) await syncTurnTotal(c.newStaffId);
    } catch (err) {
      console.warn('[tickets] reallocateTurnsForStaffChanges failed for', c.queueEntryId, err);
    }
  }
}

// ── Turn-credit reconciliation at close (exact-match only) ──────────────────
//
// The closed ticket is the final authority on who earned the turn. A DONE
// press can land on the wrong card — a receptionist hits it by accident, or a
// drifted pointer aimed it at another tech — whereas the receipt is what the
// cashier confirmed while taking money. This pass repoints any turn record
// whose credit disagrees with its own receipt line.
//
// CRITICAL — why this is NOT the heal reverted in 03be248 (2026-06-19):
// that version *inferred* which row belonged to which line and, when it
// guessed wrong on a multi-tech ticket, swapped two already-correct credits at
// payment ("nothing changed during service but the credit moved after I hit
// process"). The single rule that makes this version safe is the no-match
// branch below: when a line has no row at its exact id, this does NOTHING and
// reports it. There is deliberately no positional, name, price, or
// best-effort fallback. A queue entry's id encodes its technician and is
// destroyed and recreated on reassignment, so ANY inferred pairing is unsound
// by construction — an exact id hit is the only pairing that carries
// information. Do not add a fallback here; that is precisely the regression.
//
// Two-staff lines are skipped: they split credit between techs under their own
// rules, so repointing a single row would misrepresent them.
//
// Returns what changed and what could not be paired, so the caller can surface
// the unpaired lines for a human rather than swallowing them.

export interface TurnCreditReconcileReport {
  corrected: Array<{
    queueEntryId: string;
    serviceName: string;
    fromStaffName: string;
    toStaffName: string;
    turnValue: number;
  }>;
  unpaired: Array<{ queueEntryId: string; serviceName: string; staffName: string }>;
}

export async function reconcileTurnCreditToTicketLines(
  lines: Array<{
    kind: string;
    name: string;
    queueEntryId?: string | null;
    staff1Id?: string | null;
    staff1Name?: string;
    staff1Color?: string;
    staff2Id?: string | null;
  }>,
): Promise<TurnCreditReconcileReport> {
  const report: TurnCreditReconcileReport = { corrected: [], unpaired: [] };
  for (const l of lines) {
    if (l.kind !== 'service') continue;
    const qid = l.queueEntryId;
    if (!qid || !l.staff1Id) continue;
    if (l.staff2Id) continue;
    try {
      const { data, error } = await supabase
        .from('completed_services')
        .select('id, manicurist_id, manicurist_name, turn_value, voided')
        .eq('id', qid)
        .maybeSingle();
      if (error) continue;
      if (!data) {
        // No exact pair — report, never guess. See the note above.
        report.unpaired.push({
          queueEntryId: qid,
          serviceName: l.name,
          staffName: l.staff1Name ?? '(unknown)',
        });
        continue;
      }
      const row = data as {
        manicurist_id: string | null;
        manicurist_name: string | null;
        turn_value: number | string | null;
        voided: boolean | null;
      };
      if (row.voided) continue;                       // voided rows carry no turns
      if (row.manicurist_id === l.staff1Id) continue; // already agrees — nothing to do
      const turn = Number(row.turn_value) || 0;
      // Repoint the row FIRST. If this write fails we must not have already
      // moved total_turns, or the counter and the row would disagree.
      const { error: uErr } = await supabase.from('completed_services').update({
        manicurist_id: l.staff1Id,
        manicurist_name: l.staff1Name,
        manicurist_color: l.staff1Color,
      }).eq('id', qid);
      if (uErr) {
        console.warn('[tickets] credit reconcile: repoint failed for', qid, uErr.message);
        continue;
      }
      // The repoint's row trigger already moved the derived total off the old
      // staff and onto the new one. These calls only re-assert it.
      if (row.manicurist_id) await syncTurnTotal(row.manicurist_id);
      await syncTurnTotal(l.staff1Id);
      report.corrected.push({
        queueEntryId: qid,
        serviceName: l.name,
        fromStaffName: row.manicurist_name ?? '(unknown)',
        toStaffName: l.staff1Name ?? '(unknown)',
        turnValue: turn,
      });
    } catch (err) {
      console.warn('[tickets] reconcileTurnCreditToTicketLines failed for', qid, err);
    }
  }
  return report;
}

// replace payments on a closed ticket --------------------------------------

/**
 * Wholesale replacement of a closed ticket's payments. Used by the
 * receptionist-edit flow when a payment method or split needs to be corrected
 * after checkout (e.g. customer paid card but it was recorded as gift).
 *
 * Deletes the existing non-refund rows, inserts the supplied set, and
 * re-derives `tickets.paid_cents` from the sum.
 */
export async function replaceTicketPayments(
  ticketId: string,
  newPayments: Array<{ method: 'cash' | 'visa_mc' | 'gift'; amountCents: number; giftCardCode?: string | null }>,
): Promise<boolean> {
  // Pull shift_id from the ticket so the new rows stay attached to the
  // same shift the original payments belonged to.
  const { data: tr, error: tErr } = await supabase
    .from('tickets')
    .select('shift_id')
    .eq('id', ticketId)
    .maybeSingle();
  if (tErr || !tr) { console.error('[tickets] replaceTicketPayments read ticket:', tErr?.message ?? 'not found'); return false; }
  const shiftId = (tr as { shift_id: string | null }).shift_id;

  // Drop existing non-refund payments. Refund rows are preserved as audit.
  const { error: dErr } = await supabase
    .from('payments')
    .delete()
    .eq('ticket_id', ticketId)
    .is('refund_of', null);
  if (dErr) { console.error('[tickets] replaceTicketPayments delete:', dErr.message); return false; }

  if (newPayments.length > 0) {
    // Several columns on `payments` are NOT NULL with text defaults (''):
    // gift_card_code, processor, processor_payment_id, card_brand, card_last4.
    // Send empty strings, not nulls, so the defaults apply and inserts don't
    // trip the NOT NULL constraint. tendered_cents / change_cents are
    // nullable; we leave tendered as null for non-cash receptionist edits.
    const rows = newPayments.map((p) => ({
      ticket_id: ticketId,
      shift_id: shiftId,
      method: p.method,
      amount_cents: p.amountCents,
      tendered_cents: null,
      change_cents: 0,
      gift_card_code: p.giftCardCode ?? '',
      processor: 'manual',
      processor_payment_id: '',
      card_brand: '',
      card_last4: '',
      refund_of: null,
      captured_at: new Date().toISOString(),
    }));
    const { error: iErr } = await supabase.from('payments').insert(rows);
    if (iErr) { console.error('[tickets] replaceTicketPayments insert:', iErr.message); return false; }
  }

  // Re-derive paid_cents on the parent ticket from the new payment set.
  const paidCents = newPayments.reduce((s, p) => s + p.amountCents, 0);
  const { error: uErr } = await supabase
    .from('tickets')
    .update({ paid_cents: paidCents })
    .eq('id', ticketId);
  if (uErr) { console.error('[tickets] replaceTicketPayments update paid:', uErr.message); return false; }

  return true;
}

// update payment ----------------------------------------------------------

/**
 * Adjust a recorded payment's amount before shift close. Used by the
 * Cash/Card/Gift transaction tabs on the Close Shift surface so receptionists
 * can fix mis-entered amounts without voiding and re-tendering.
 *
 * For cash payments, `tenderedCents` is left intact (it represents what the
 * customer physically handed over) and `changeCents` is recomputed as
 * max(0, tendered - amount) so the drawer math stays consistent.
 *
 * After updating the row, the parent ticket's `paid_cents` is re-derived
 * from the sum of every non-refund payment so totals don't drift.
 */
export async function updatePayment(
  paymentId: string,
  newAmountCents: number,
): Promise<boolean> {
  // 1. Read the existing row to know which ticket + tendered amount apply.
  const { data: existing, error: rErr } = await supabase
    .from('payments')
    .select('id, ticket_id, method, tendered_cents')
    .eq('id', paymentId)
    .maybeSingle();
  if (rErr || !existing) {
    console.error('[tickets] updatePayment read:', rErr?.message ?? 'not found');
    return false;
  }
  const row = existing as { id: string; ticket_id: string; method: 'cash' | 'visa_mc' | 'gift'; tendered_cents: number | null };

  // 2. Update the payment row.
  const patch: Record<string, number | null> = { amount_cents: newAmountCents };
  if (row.method === 'cash' && row.tendered_cents != null) {
    patch.change_cents = Math.max(0, row.tendered_cents - newAmountCents);
  }
  const { error: uErr } = await supabase.from('payments').update(patch).eq('id', paymentId);
  if (uErr) {
    console.error('[tickets] updatePayment update:', uErr.message);
    return false;
  }

  // 3. Re-derive paid_cents on the parent ticket from every non-refund row
  //    so totals don't drift after the amount change.
  const { data: allPays, error: aErr } = await supabase
    .from('payments')
    .select('amount_cents, refund_of')
    .eq('ticket_id', row.ticket_id);
  if (aErr) {
    console.error('[tickets] updatePayment re-sum:', aErr.message);
    return false;
  }
  const paidCents = ((allPays ?? []) as Array<{ amount_cents: number; refund_of: string | null }>)
    .filter((p) => p.refund_of == null)
    .reduce((s, p) => s + (p.amount_cents ?? 0), 0);

  const { error: tErr } = await supabase
    .from('tickets')
    .update({ paid_cents: paidCents })
    .eq('id', row.ticket_id);
  if (tErr) {
    console.error('[tickets] updatePayment ticket paid_cents:', tErr.message);
    return false;
  }

  return true;
}

/**
 * Switch a recorded payment between cash and card before shift close — for
 * when a tender was rung up under the wrong type and the drawer won't
 * balance. Gift payments are excluded (they're tied to a gift card balance).
 *
 * Cash → card clears tendered/change (no physical cash changed hands).
 * Card → cash sets tendered = amount with zero change, so the drawer math
 * picks up exactly the payment amount.
 */
export async function updatePaymentMethod(
  paymentId: string,
  newMethod: 'cash' | 'visa_mc',
): Promise<boolean> {
  const { data: existing, error: rErr } = await supabase
    .from('payments')
    .select('id, method, amount_cents')
    .eq('id', paymentId)
    .maybeSingle();
  if (rErr || !existing) {
    console.error('[tickets] updatePaymentMethod read:', rErr?.message ?? 'not found');
    return false;
  }
  const row = existing as { id: string; method: 'cash' | 'visa_mc' | 'gift'; amount_cents: number };
  if (row.method === 'gift') return false;
  if (row.method === newMethod) return true;

  const patch: Record<string, string | number | null> =
    newMethod === 'cash'
      ? { method: 'cash', tendered_cents: row.amount_cents, change_cents: 0 }
      : { method: 'visa_mc', tendered_cents: null, change_cents: 0 };
  const { error: uErr } = await supabase.from('payments').update(patch).eq('id', paymentId);
  if (uErr) {
    console.error('[tickets] updatePaymentMethod update:', uErr.message);
    return false;
  }
  return true;
}

/**
 * Brute-force dedupe pass: ensure a single-service queue entry has AT MOST
 * one ticket line, and that line's staff matches the entry's current
 * assigned manicurist.
 *
 * Why this exists: a cancel-then-reassign flow that happens to fall between
 * a sibling-reconcile pass and a justAssigned-auto-create pass can produce a
 * ticket with both the OLD staff's line (still tagged with the original
 * entry id) AND a NEW line for the reassigned staff (tagged with the same
 * entry id but suffixed `#1` by appendItemsToTicket's in-batch collision
 * logic). The regular syncEntryToTicket pass deletes whichever line wasn't
 * matched, but races between writes can leave the deleted-then-resurrected
 * variant on the ticket. This function is a last-line-of-defense that runs
 * at the very end of syncQueue and converges every visible duplicate to a
 * single canonical line per entry.
 *
 * Returns the number of duplicate lines deleted.
 */
export async function cleanupDuplicateLinesForEntry(
  entry: {
    id: string;
    services: string[];
    assignedManicuristId: string | null;
    parentQueueId?: string | null;
  },
  manicurists: Array<{ id: string; name: string; color: string }>,
  /** Other manicurists with live or completed work of their own on this visit.
   *  A line naming one of them is that tech's real work — never a stale twin of
   *  this entry's — so it is never deleted here. Omit and the function behaves
   *  as it did before the exemption existed. */
  otherWorkersOnVisit?: ReadonlySet<string>,
): Promise<number> {
  if (!entry.assignedManicuristId) return 0;
  if (!entry.services || entry.services.length !== 1) return 0; // multi-svc has legit `#svcN` siblings — skip

  const visitId = getVisitId(entry.parentQueueId ?? entry.id);
  const { data: tRow, error: tErr } = await supabase
    .from('tickets')
    .select('id, discount_cents, tax_cents, tip_cents')
    .eq('queue_entry_id', visitId)
    .eq('status', 'open')
    .maybeSingle();
  if (tErr || !tRow) return 0;
  const ticket = tRow as { id: string; discount_cents: number; tax_cents: number; tip_cents: number };

  // Same prefix-collision guard as syncEntryToTicket: match the bare
  // entry.id OR explicit `#`-suffixed siblings, not a naive LIKE that
  // would over-match `mani-1` against `mani-15` etc. Without this,
  // de-duping Tommy's entry was eating Christina's row.
  const { data: rows, error: iErr } = await supabase
    .from('ticket_items')
    .select('id, queue_entry_id, staff1_id, name, sort_order, unit_price_cents, quantity, discount_cents')
    .eq('ticket_id', ticket.id)
    .or(`queue_entry_id.eq.${entry.id},queue_entry_id.like.${entry.id}#%`);
  if (iErr || !rows) return 0;
  type Row = {
    id: string;
    queue_entry_id: string | null;
    staff1_id: string | null;
    name: string;
    sort_order: number;
    unit_price_cents: number;
    quantity: number;
    discount_cents: number;
  };
  const allRows = (rows ?? []) as Row[];

  // Only rows for the service THIS ENTRY is doing are candidates. The `#N`
  // suffix does not mean "duplicate" — it is also how updateOpenTicket
  // disambiguates a NEW cashier line whose qid collides with one already on
  // the ticket, and on a plain walk-in the entry id IS the bare visit id, so
  // every "+ Add line" on that visit lands as `${visit}#1`, `#2`, `#3` and got
  // swept up here as a duplicate of the original service. Seconds after each
  // save, silently: the block and the queue card survived, the ticket line did
  // not, and the customer was never charged (Test x PANDA/DANNY, 2026-08-31 —
  // three added lines, all deleted). A split visit hid it, because its entry
  // ids carry `-mani-N` and never matched the pattern.
  //
  // Name-matched, not qid-shaped: the duplicate this function exists to
  // collapse is two rows for the SAME work (a cancel-then-reassign leaving the
  // old staff's line beside the new one), which always share the service name
  // — including the case where they differ by staff, which is the whole point
  // of the keeper preference below.
  //
  // ...and never a line belonging to another tech who is genuinely working
  // this visit. The name filter alone cannot tell DANNY's added Pedicure on a
  // Pedicure walk-in from a stale twin — both are "same service, different
  // staff, `#N` qid". Whether that tech has work of their own on the visit is
  // what separates them, and it is the same backed-work test the appointment
  // guards use.
  const svcKey = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
  const entryService = svcKey(entry.services[0]);
  const items = allRows.filter(
    (it) =>
      svcKey(it.name) === entryService &&
      !(it.staff1_id && otherWorkersOnVisit?.has(it.staff1_id)),
  );
  if (items.length <= 1) return 0;

  const assignedM = manicurists.find((m) => m.id === entry.assignedManicuristId);
  if (!assignedM) return 0;

  // Choose the keeper:
  //   1. Bare-qid line (entry.id with no suffix) — canonical form.
  //   2. If none, the line whose staff matches the current assigned manicurist.
  //   3. Else the lowest sort_order.
  const byBareQid = items.find((it) => it.queue_entry_id === entry.id);
  const byMatchingStaff = items.find((it) => it.staff1_id === assignedM.id);
  const byFirstSort = [...items].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))[0];
  const keeper = byBareQid ?? byMatchingStaff ?? byFirstSort;
  if (!keeper) return 0;

  const toDelete = items.filter((it) => it.id !== keeper.id);
  if (toDelete.length === 0) return 0;

  const { error: dErr } = await supabase
    .from('ticket_items')
    .delete()
    .in('id', toDelete.map((it) => it.id));
  if (dErr) {
    console.warn('[tickets] cleanupDuplicateLinesForEntry delete:', dErr.message);
    return 0;
  }

  // Normalize the keeper: bare qid + correct staff.
  const patch: Record<string, unknown> = {};
  if (keeper.queue_entry_id !== entry.id) patch.queue_entry_id = entry.id;
  if (keeper.staff1_id !== assignedM.id) {
    patch.staff1_color = assignedM.color;
  }
  if (Object.keys(patch).length > 0) {
    const { error: uErr } = await supabase.from('ticket_items').update(patch).eq('id', keeper.id);
    if (uErr) {
      console.warn('[tickets] cleanupDuplicateLinesForEntry update keeper:', uErr.message);
    }
  }

  // Recompute the ticket's subtotal/total from the surviving items.
  const { data: freshItems } = await supabase
    .from('ticket_items')
    .select('unit_price_cents, quantity, discount_cents, kind')
    .eq('ticket_id', ticket.id);
  const subtotal = sumItemRowsCents(
    (freshItems ?? []) as Array<{ unit_price_cents: number; quantity: number; discount_cents: number; kind: string }>,
  );
  const total = Math.max(
    0,
    subtotal - (ticket.discount_cents ?? 0) + (ticket.tax_cents ?? 0) + (ticket.tip_cents ?? 0),
  );
  await supabase
    .from('tickets')
    .update({ subtotal_cents: subtotal, total_cents: total, updated_at: new Date().toISOString() })
    .eq('id', ticket.id)
    .eq('status', 'open');

  return toDelete.length;
}


// ─── Dropped ticket lines ───────────────────────────────────────────────────
//
// Three BEFORE INSERT guards on ticket_items cancel a row and return NULL, so
// PostgREST answers 200 and the app never learns the line is gone. That is how
// LEO's $55.00 Gel Pedicure vanished from Penny's ticket on 08/18 while her
// $55.00 cash was accepted. The guards now record every drop in
// ticket_line_drop_log; these read it back so the register can say so out loud.

export type DroppedLine = {
  id: number;
  droppedAt: number;
  ticketId: string | null;
  ticketNumber: number | null;
  ticketStatus: string | null;
  service: string | null;
  manicuristName: string | null;
  priceCents: number | null;
};

/**
 * Work performed after its ticket was settled, still unbilled, for one business
 * date. Filtered to the closed-ticket guards — `-add-` qid drops are structural
 * (TicketModal owns those lines) and are not a loss.
 */
export async function fetchUnbilledDroppedLines(dateLA: string): Promise<DroppedLine[]> {
  const { data, error } = await supabase
    .from('ticket_line_drop_log')
    .select('id, dropped_at, ticket_id, ticket_number, ticket_status, service, manicurist_name, unit_price_cents')
    .eq('business_date', dateLA)
    .eq('resolved', false)
    .like('source', 'closed%')
    .order('dropped_at', { ascending: true });
  if (error) {
    console.warn('[tickets] fetchUnbilledDroppedLines:', error.message);
    return [];
  }
  return ((data ?? []) as Array<{
    id: number; dropped_at: string; ticket_id: string | null; ticket_number: number | null;
    ticket_status: string | null; service: string | null; manicurist_name: string | null;
    unit_price_cents: number | null;
  }>).map((r) => ({
    id: r.id,
    droppedAt: new Date(r.dropped_at).getTime(),
    ticketId: r.ticket_id,
    ticketNumber: r.ticket_number,
    ticketStatus: r.ticket_status,
    service: r.service,
    manicuristName: r.manicurist_name,
    priceCents: r.unit_price_cents,
  }));
}

/** Mark one dropped line as dealt with, so it leaves the register banner. */
export async function resolveDroppedLine(id: number): Promise<boolean> {
  const { error } = await supabase
    .from('ticket_line_drop_log')
    .update({ resolved: true, resolved_at: new Date().toISOString() })
    .eq('id', id);
  if (error) {
    console.warn('[tickets] resolveDroppedLine:', error.message);
    return false;
  }
  return true;
}

// ── refund / redo deductions ─────────────────────────────────────────────────

export interface RedoDeduction {
  itemId: string;
  ticketId: string;
  ticketNumber: number;
  businessDate: string;
  name: string;
  cents: number; // negative
}

/**
 * Redo deduction lines (kind='redo') charged to one manicurist on the given
 * business dates. Voided tickets are excluded; open and closed both count, the
 * same as the Staff Portal's service amounts.
 */
export async function fetchRedoDeductions(staffId: string, dates: string[]): Promise<RedoDeduction[]> {
  if (!staffId || dates.length === 0) return [];
  const { data: tRows, error: tErr } = await supabase
    .from('tickets')
    .select('id, ticket_number, business_date')
    .in('business_date', dates)
    .in('status', ['open', 'closed']);
  if (tErr) { console.error('[tickets] fetchRedoDeductions tickets:', tErr.message); return []; }
  const byId = new Map<string, { ticket_number: number; business_date: string }>();
  for (const t of (tRows ?? []) as Array<{ id: string; ticket_number: number; business_date: string }>) {
    byId.set(t.id, t);
  }
  if (byId.size === 0) return [];
  const { data: iRows, error: iErr } = await supabase
    .from('ticket_items')
    .select('id, ticket_id, name, ext_price_cents')
    .eq('kind', 'redo')
    .eq('staff1_id', staffId)
    .in('ticket_id', Array.from(byId.keys()));
  if (iErr) { console.error('[tickets] fetchRedoDeductions items:', iErr.message); return []; }
  return ((iRows ?? []) as Array<{ id: string; ticket_id: string; name: string; ext_price_cents: number }>)
    .map((i) => {
      const t = byId.get(i.ticket_id)!;
      return {
        itemId: i.id,
        ticketId: i.ticket_id,
        ticketNumber: t.ticket_number,
        businessDate: t.business_date,
        name: i.name,
        cents: i.ext_price_cents,
      };
    })
    .sort((a, b) => a.businessDate.localeCompare(b.businessDate) || a.ticketNumber - b.ticketNumber);
}
