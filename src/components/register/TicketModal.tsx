// TicketModal — TurnEm checkout ticket pane.
//
// Shows the full ticket: header (client, ticket number, primary staff),
// editable line-items grid (Qty, Service, Staff, Price, Discount, Ext. Price),
// per-ticket discount + tip + tax, payment buttons (Cash, Credit Card, Gift),
// totals column.
//
// Footer actions (open ticket): Cust History, Book Appt, Void, Process.
// Per-line trash icon removes a single line.
//
// Modes:
//   - status='open'   → editable; Process button captures payment(s)
//                       and flips status to 'closed'
//   - status='closed' → read-only view; payments shown
//   - status='voided' → read-only with VOID banner
//
// Money is integer cents end-to-end. Free-text dollar inputs are coerced via
// parseDollarsToCents on blur.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Gift, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { useApp } from '../../state/AppContext';
import {
  computeLineExt,
  formatMoneyCents,
  getVisitId,
  linkClosedTicketToVisit,
  nextGiftCardSerial,
  parseDollarsToCents,
  updateOpenTicket,
  replaceTicketPayments,
  closeTicket,
  voidTicket,
  reallocateTurnsForStaffChanges,
  reconcileTurnCreditToTicketLines,
  reconcileTicketItemsFromCompleted,
  syncTurnTotal,
  type ClosingPaymentInput,
} from '../../lib/tickets';
import { fetchOpenShift } from '../../lib/shifts';
import GiftCardSaleModal from './GiftCardSaleModal';
import RedoModal, { type RedoLineInput } from './RedoModal';
import GiftRedeemModal from './GiftRedeemModal';
import ReceptionistPinGate from '../shared/ReceptionistPinGate';
import { recordEdit } from '../../lib/editAudit';
import { useServiceCategories } from '../../hooks/useServiceCategories';
import { supabase } from '../../lib/supabase';
import { lookupGiftCardBalance, normalizeSerial, type GiftCardBalance } from '../../lib/giftCertificates';
import { reconcileServiceRequests } from '../../lib/serviceRequests';
import type { PaymentMethod, QueueEntry, ServiceType, Ticket } from '../../types';

interface Props {
  ticket: Ticket;
  onClose: () => void;
  onChanged?: (saved: Ticket) => void;
  /** Open the gift-card sale modal as soon as the ticket opens ("+ GIFT CARD"). */
  autoOpenGift?: boolean;
  /** Open the customer-history view for the current client phone. */
  /** Open the appointment booking flow for the current client. */
}

interface DraftLine {
  existingId?: string;
  serviceId: string | null;
  name: string;
  staff1Id: string | null;
  staff1Name: string;
  staff1Color: string;
  staff2Id: string | null;
  staff2Name: string;
  staff2Color: string;
  priceInput: string;       // free-text dollar input
  // True once the cashier types in the price box. Swapping the service then
  // asks before replacing the number instead of silently re-stamping the
  // catalog price over it — that is how MIA's $45 on ticket #95 (08/15) became
  // $40 while the $45 payment went through unchallenged.
  priceEdited?: boolean;
  discountInput: string;    // free-text dollar input (discount per line)
  quantity: number;
  kind: 'service' | 'retail' | 'discount' | 'gift_card_sale' | 'redo';
  // Snapshot of the original ticket_items.queue_entry_id so the visit link
  // survives the delete+reinsert cycle in updateOpenTicket. Without this
  // queue_entry_id ends up null after the first save and the
  // completed_services sync can no longer find the row.
  queueEntryId?: string | null;
  // True when this service was a client request — credits the manicurist
  // half a turn (or 1 for Combo) instead of the full base turn value.
  // Initialized from the matching completed_services.requestedServices on
  // mount; togglable via the R chip in the line row.
  isRequested?: boolean;
}

interface PendingPayment {
  method: PaymentMethod;
  amountInput: string;       // free-text dollar input
  tenderedInput?: string;    // cash only
  giftCardCode?: string;     // gift only
}

export default function TicketModal({
  ticket,
  onClose,
  onChanged,
  autoOpenGift,
}: Props) {
  const { state, dispatch } = useApp();
  const { categoryNames } = useServiceCategories();
  // History panel state — opens a side modal showing this customer's
  // past tickets. Wired by the HISTORY footer button.
  const [showHistory, setShowHistory] = useState(false);
  const isOpen = ticket.status === 'open';
  const isVoided = ticket.status === 'voided';
  // VOID requires a receptionist PIN — the modal renders inline once this is true.
  const [showVoidGate, setShowVoidGate] = useState(false);
  // PROCESS on a discounted ticket requires a receptionist PIN too, so the
  // Sales report can show "discount by" — same pattern as the void gate.
  const [showDiscountGate, setShowDiscountGate] = useState(false);

  // Closed-ticket edit unlock. By default a CLOSED ticket is read-only; a
  // receptionist can tap EDIT in the footer to open a PIN gate. Once they
  // confirm, `unlockedForEdit` flips true and the form behaves like an open
  // ticket (inputs editable, SAVE button visible) for the duration of this
  // modal instance.
  const [showEditGate, setShowEditGate] = useState(false);
  const [unlockedForEdit, setUnlockedForEdit] = useState(false);
  // Centered "pick a tech" pop-up, shown when SAVE or checkout finds a service
  // line with no tech. A line of red text by the buttons was easy to miss.
  // action 'queue': an unlinked ("+ GIFT CARD") ticket holds a service line.
  const [missingTech, setMissingTech] = useState<{ names: string[]; action: 'save' | 'pay' | 'queue' } | null>(null);
  // Who entered the PIN to unlock this closed ticket. Their PIN covers every
  // edit made while it stays unlocked, including tech changes.
  const [unlockedBy, setUnlockedBy] = useState<string | null>(null);
  const canEdit = ticket.status === 'open' || unlockedForEdit;
  // No queue visit and no appointment: a walk-up gift card ticket. Services
  // can't be rung here; they must go through the queue so the turn is tied
  // to a visit (Dec 13–14 phantom tickets #43/#48).
  const isUnlinked = !ticket.queueEntryId && !ticket.appointmentId;

  // Tech change on a saved service line needs a receptionist PIN (Tony
  // 2026-12-08). Ticket #28 on 12/04 had Rondy's manicure moved MIA → BRIAN
  // with nobody on record. The swap is held here until the PIN is entered;
  // who confirmed it is kept per line and written to edit_audit_log on save.
  const [pendingTechChange, setPendingTechChange] = useState<{
    idx: number;
    patch: Partial<DraftLine>;
    service: string;
    fromName: string;
    toName: string;
  } | null>(null);
  const [techChangeBy, setTechChangeBy] = useState<Record<string, { id: string; reason: string }>>({});
  // Changes already written to the log, so a second SAVE in the same modal
  // doesn't log the same change twice. Key: `${itemId}:${newStaffId}`.
  const loggedTechChangesRef = useRef<Set<string>>(new Set());

  // When a receptionist unlocks a closed ticket, seed the `pending` editor
  // with the ticket's existing captured payments so the row is visible and
  // editable — otherwise the user sees an empty pending block and can't tell
  // what was previously recorded. Pre-fill only fires once per unlock.
  useEffect(() => {
    if (unlockedForEdit && ticket.status === 'closed') {
      setPending(
        ticket.payments
          .filter((p) => p.refundOf === null)
          .map((p) => ({
            method: p.method,
            amountInput: (p.amountCents / 100).toFixed(2),
            tenderedInput: p.tenderedCents != null ? (p.tenderedCents / 100).toFixed(2) : '',
            giftCardCode: p.giftCardCode ?? '',
          })),
      );
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlockedForEdit]);

  // Defensive ticket-items reconcile. Runs once on open for any 'open' ticket.
  // Compares what the cashier sees on the ticket to the completed_services
  // rows for the same visit (parent + split children) and auto-inserts any
  // missing service line. Stops the "Barbara had 2 pedis on the appt book
  // but the ticket only billed 1" pattern dead — the receipt now reflects
  // what was actually performed even if syncEntryToTicket lost a duplicate
  // line during a SPLIT_AND_ASSIGN race. Idempotent + safe to no-op.
  useEffect(() => {
    if (ticket.status !== 'open') return;
    let cancelled = false;
    (async () => {
      try {
        const result = await reconcileTicketItemsFromCompleted(
          ticket.id,
          ticket.queueEntryId,
          state.salonServices,
        );
        if (cancelled || !result || result.added === 0) return;
        console.info('[ticket-modal] reconciled ticket — added', result.added, 'missing service line(s)');
        if (result.ticket) onChanged?.(result.ticket);
      } catch (err) {
        console.warn('[ticket-modal] reconcile failed', err);
      }
    })();
    return () => { cancelled = true; };
  // Only on first open per ticket — re-running on every state.salonServices
  // change isn't necessary and could double-fire.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.id]);

  // ─── Header state ─────────────────────────────────────────────────────────
  // Split the stored single-string client name into first/last on first render.
  // We persist it back as `${first} ${last}`.trim() so the data layer is unchanged.
  const [clientFirstName, setClientFirstName] = useState(() => {
    const idx = ticket.clientName.indexOf(' ');
    return idx === -1 ? ticket.clientName : ticket.clientName.slice(0, idx);
  });
  const [clientLastName, setClientLastName] = useState(() => {
    const idx = ticket.clientName.indexOf(' ');
    return idx === -1 ? '' : ticket.clientName.slice(idx + 1);
  });
  const clientName = `${clientFirstName.trim()} ${clientLastName.trim()}`.trim();
  // Tickets created before the phone was carried over (and ones opened by the
  // reconcile path) have a blank phone. Fill it from the linked booking —
  // by the ticket's appointment id, else the visit's queue entry — so the
  // cashier sees it and the next save persists it.
  const [clientPhone, setClientPhone] = useState(() => {
    if (ticket.clientPhone?.trim()) return ticket.clientPhone;
    const appt = ticket.appointmentId
      ? state.appointments.find((a) => a.id === ticket.appointmentId)
      : undefined;
    if (appt?.clientPhone) return appt.clientPhone;
    const visitId = ticket.queueEntryId;
    const q = visitId
      ? state.queue.find((e) => (e.id === visitId || e.parentQueueId === visitId) && e.originalAppointment?.clientPhone)
      : undefined;
    return q?.originalAppointment?.clientPhone ?? '';
  });
  const [primaryManicuristId, setPrimaryManicuristId] = useState<string | null>(
    ticket.primaryManicuristId,
  );
  const [note, setNote] = useState(ticket.note);

  // ─── Line items ───────────────────────────────────────────────────────────
  const [lines, setLines] = useState<DraftLine[]>(() =>
    ticket.items.map((it) => {
      // Was this service flagged as a client request when its completed_services
      // row was first written? Find the matching entry by stripping the
      // index suffix from the queue_entry_id and checking requestedServices.
      let isRequested = false;
      if (it.queueEntryId && it.kind === 'service') {
        const visitId = it.queueEntryId.includes('#') ? it.queueEntryId.split('#')[0] : it.queueEntryId;
        const entry = state.completed.find((e) => e.id === visitId);
        // (1) Per-service request recorded on the completed_services row.
        if (entry?.requestedServices?.includes(it.name as ServiceType)) {
          isRequested = true;
        }
        // (2) Whole-entry request flag — the SingleServiceAssign path sets this
        //     without populating requestedServices per-service. Applies to the
        //     entry's own manicurist's lines.
        if (!isRequested && entry?.isRequested && (!it.staff1Id || entry.manicuristId === it.staff1Id)) {
          isRequested = true;
        }
        // (3) Authoritative cross-check against the linked appointment's
        //     serviceRequests — the SAME source the appt book uses to draw the
        //     red R. This guarantees "R on the book" == "R on the ticket" even
        //     if the completed_services request flags were dropped upstream,
        //     which otherwise makes the save-time turn recompute bake in a
        //     full (wrong) turn and clear the R. (Per Tony 2026-06-06: Lea's
        //     Gel Mani request for HANA was lost at the register → wrong turn.)
        //     SCOPED TO THIS VISIT'S OWN APPOINTMENT. This used to fall back to
        //     matching ANY appointment whose client name equalled the ticket's,
        //     on ANY date — state.appointments is loaded unfiltered and holds
        //     every booking ever made, not just today's. Kim x MIA 2026-08-22:
        //     a non-request Pedicure was stamped as a request off a DIFFERENT
        //     "Kim" booked 2026-07-24 (same service, same tech,
        //     clientRequest: true), costing MIA half a turn. A month-old
        //     booking says nothing about what this customer asked for today.
        //     The link survives a reload via the ticket's own appointment_id,
        //     which is why the name fallback is no longer needed for it.
        if (!isRequested) {
          const apptId = entry?.originalAppointmentId ?? ticket.appointmentId ?? null;
          const appt = apptId ? state.appointments.find((a) => a.id === apptId) : null;
          const matched = (appt?.serviceRequests || []).some((r) =>
            r.service === it.name &&
            r.clientRequest === true &&
            (r.manicuristIds || []).length > 0 &&
            // Credit the request only when the staff who served this line is
            // the one the customer requested — mirrors the completion rule.
            (!it.staff1Id || (r.manicuristIds || []).includes(it.staff1Id)),
          );
          if (matched) isRequested = true;
        }
        // (4) The live queue entry — a walk-in requested at assign time that
        //     the tech hasn't finished yet has no completed row and no booking,
        //     so (1)–(3) all miss and the ticket showed no R, which then let
        //     checkout record a full turn for a request.
        if (!isRequested) {
          const live = state.queue.find((q) => q.id === visitId);
          if (live && (!it.staff1Id || live.assignedManicuristId === it.staff1Id) && isRequestOnEntry(live, it.name)) {
            isRequested = true;
          }
        }
      }
      return {
        existingId: it.id,
        serviceId: it.serviceId,
        name: it.name,
        staff1Id: it.staff1Id,
        staff1Name: it.staff1Name,
        staff1Color: it.staff1Color,
        staff2Id: it.staff2Id,
        staff2Name: it.staff2Name,
        staff2Color: it.staff2Color,
        priceInput: (it.unitPriceCents / 100).toFixed(2),
        discountInput: (it.discountCents / 100).toFixed(2),
        quantity: it.quantity,
        kind: it.kind,
        queueEntryId: it.queueEntryId ?? null,
        isRequested,
      };
    }),
  );
  // Snapshot of the original line content per item id, captured once on
  // mount. We diff this against the current `lines` state on Save to know:
  //   - which manicurist reassignments to push through the turn-credit
  //     reallocation path
  //   - which service-name changes need to propagate back to the matching
  //     completed_services row + the manicurist's totalTurns
  const originalStaffByItemId = useMemo(() => {
    const m = new Map<string, {
      staff1Id: string | null;
      queueEntryId: string | null;
      name: string;
      serviceId: string | null;
    }>();
    for (const it of ticket.items) {
      m.set(it.id, {
        staff1Id: it.staff1Id,
        queueEntryId: it.queueEntryId ?? null,
        name: it.name,
        serviceId: it.serviceId,
      });
    }
    return m;
  }, [ticket.items]);

  // ─── Ticket-level totals state ────────────────────────────────────────────
  const [ticketDiscountInput, setTicketDiscountInput] = useState((ticket.discountCents / 100).toFixed(2));
  const [taxInput, setTaxInput] = useState((ticket.taxCents / 100).toFixed(2));
  const [tipInput, setTipInput] = useState((ticket.tipCents / 100).toFixed(2));

  // ─── Payments scratchpad (for processing on close) ────────────────────────
  // Seed from any payments already saved on this ticket so a payment SAVED on
  // an OPEN ticket (held/partial, not yet processed) reloads when the ticket is
  // reopened instead of vanishing. Refund rows are audit-only and excluded.
  // (Per Tony 2026-06-06: allow saving a payment on an open ticket.)
  const [pending, setPending] = useState<PendingPayment[]>(() =>
    ticket.payments
      .filter((p) => p.refundOf === null)
      .map((p) => ({
        method: p.method,
        amountInput: (p.amountCents / 100).toFixed(2),
        tenderedInput: p.tenderedCents != null ? (p.tenderedCents / 100).toFixed(2) : '',
        giftCardCode: p.giftCardCode ?? '',
      })),
  );

  // ─── Explicitly-removed item ids ──────────────────────────────────────────
  // Tracks which existing ticket_items the cashier removed via the trash icon
  // during this modal session. Sent through to updateOpenTicket on save so it
  // knows to DELETE only these rows — anything else in the DB but missing
  // from `lines` (e.g. a sibling staff's line the trigger inserted after
  // mount) is preserved. See the diff-based save in lib/tickets.ts.
  const [removedItemIds, setRemovedItemIds] = useState<string[]>([]);

  // ─── Removed SERVICE lines, for completed_services cleanup ────────────────
  // Deleting a line used to leave the tech's completed_services row untouched,
  // so the service stayed in their History AND inflated their portal day total
  // — entryTotalDollars falls back to the CATALOG price when a row has no
  // price_cents snapshot and no ticket line left to take a share of. (SAM,
  // Acrylic Removal Only, ticket #18, 2026-08-26: customer changed her mind,
  // line removed, SAM still read $20 up.) removedItemIds only carries
  // ticket_items ids, so capture what the sync needs before the line is gone.
  const [removedServiceLines, setRemovedServiceLines] = useState<
    Array<{ queueEntryId: string; service: string; staffId: string | null }>
  >([]);

  // ─── Derived totals ───────────────────────────────────────────────────────
  const subtotalCents = useMemo(
    () =>
      lines.reduce(
        (s, l) =>
          s +
          computeLineExt({
            unitPriceCents: parseDollarsToCents(l.priceInput),
            quantity: l.quantity,
            discountCents: parseDollarsToCents(l.discountInput),
            kind: l.kind,
          }),
        0,
      ),
    [lines],
  );
  const ticketDiscountCents = parseDollarsToCents(ticketDiscountInput);
  const taxCents = parseDollarsToCents(taxInput);
  const tipCents = parseDollarsToCents(tipInput);
  const totalCents = Math.max(0, subtotalCents - ticketDiscountCents + taxCents + tipCents);
  const pendingPaidCents = pending.reduce((s, p) => s + parseDollarsToCents(p.amountInput), 0);
  const dueCents = totalCents - (isOpen ? pendingPaidCents : ticket.paidCents);
  // PROCESS is only allowed once the cashier has captured payment that
  // matches the total exactly. Without this gate, hitting PROCESS on a
  // partially-paid ticket leaves the cashier with a closed ticket whose
  // payments don't reconcile against the day's drawer.

  // ─── Helpers ──────────────────────────────────────────────────────────────
  const sortedServices = useMemo(
    () =>
      [...state.salonServices]
        .filter((s) => s.isActive)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [state.salonServices],
  );
  // Category → Service picker state, mirroring the queue Add Client form
  // so receptionists land on the same two-step flow whether they're
  // checking in or checking out.
  const [pickerCategory, setPickerCategory] = useState('');
  const [pickerServiceId, setPickerServiceId] = useState('');
  const availableCategories = useMemo(() => {
    const set = new Set(sortedServices.map((s) => s.category).filter(Boolean));
    return categoryNames.filter((c) => set.has(c));
  }, [sortedServices, categoryNames]);
  const servicesInCategory = useMemo(() => {
    if (!pickerCategory) return [];
    return sortedServices.filter((s) => s.category === pickerCategory);
  }, [sortedServices, pickerCategory]);
  // Front-desk-only staff are not service providers. KAYLA (is_receptionist,
  // no skills, hidden from the book) was offered in the line STAFF picker and
  // took DANNY's $55.00 Gel Pedicure plus 1.5 turns on ticket #79 (08/19) — the
  // credit, the money and the rotation all moved to someone who does not do
  // nails.
  //
  // The test is receptionist AND no skills, not the flag alone: StaffModal
  // treats the two as independent, so a person can work the desk and take
  // clients. Someone with skills stays selectable.
  //
  // Anyone the ticket ALREADY points at also stays, whatever their flags —
  // dropping them would render the select blank and the next save would
  // silently clear the staff off that line. Filter the choice, never the
  // existing value.
  const manicurists = useMemo(() => {
    const alreadyOnTicket = new Set<string>();
    if (ticket.primaryManicuristId) alreadyOnTicket.add(ticket.primaryManicuristId);
    for (const l of lines) {
      // A redo deduction names someone who is usually NOT working today; it
      // must not make them pickable on the ticket's service lines.
      if (l.kind === 'redo') continue;
      if (l.staff1Id) alreadyOnTicket.add(l.staff1Id);
      if (l.staff2Id) alreadyOnTicket.add(l.staff2Id);
    }
    const deskOnly = (m: typeof state.manicurists[number]) =>
      !!m.isReceptionist && (m.skills?.length ?? 0) === 0;
    // On an OPEN ticket only clocked-in techs can be picked: the work is
    // happening now, and picking someone who isn't here flips their card to
    // busy, credits them a turn and books them a slot (Z-TEST 2026-12-12:
    // TOMMY, clocked out, picked by mistake for a second Pedicure). A closed
    // ticket unlocked for correction keeps everyone — fixing yesterday's
    // ticket after hours must still be able to name the tech who did it.
    const notHere = (m: typeof state.manicurists[number]) =>
      ticket.status === 'open' && !m.clockedIn;
    return [...state.manicurists]
      .filter((m) => alreadyOnTicket.has(m.id) || (!deskOnly(m) && !notHere(m)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [state.manicurists, ticket.primaryManicuristId, ticket.status, lines]);

  // Staff a redo deduction can be charged to: everyone who does services,
  // clocked in or not. The manicurist whose work is being redone is often not
  // working today, so the open-ticket "clocked-in only" filter must not apply.
  const redoStaffChoices = useMemo(
    () =>
      [...state.manicurists]
        .filter((m) => !(m.isReceptionist && (m.skills?.length ?? 0) === 0))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [state.manicurists],
  );
  function manicuristById(id: string | null) {
    return id ? state.manicurists.find((m) => m.id === id) ?? null : null;
  }

  // Turn value one service contributes to a queue entry: the catalog value,
  // or the request rate (Combo 1 / anything else 0.5) when it was a client
  // request — the same rule as MultiServiceAssign and the completed-row
  // recompute in doSave.
  function serviceTurn(name: string, requested: boolean): number {
    const svc = state.salonServices.find((s) => s.name === name);
    const base = Number(svc?.turnValue ?? 0);
    if (base <= 0) return 0;
    return requested ? (svc?.category === 'Combo' ? 1 : 0.5) : base;
  }
  function isRequestOnEntry(entry: QueueEntry, name: string): boolean {
    const staff = entry.assignedManicuristId;
    return (entry.serviceRequests ?? []).some(
      (r) => r.service === name && r.clientRequest === true && (!staff || (r.manicuristIds ?? []).includes(staff)),
    ) || (!!entry.isRequested && !!staff && entry.requestedManicuristId === staff);
  }

  // When a fresh service line on an existing (parent) ticket gets a staff
  // assignment, flip that manicurist's card to BUSY and surface the service
  // they're rendering. We do this by:
  //   1. Creating (or updating) a synthetic "add-child" queue entry whose
  //      id is `${visitId}-add-${staffId}`. It carries the added service in
  //      its `services` array so ManicuristCard's `currentClient.services`
  //      render can display it. parentQueueId points at the visit so the
  //      ticket-creation trigger still pegs work onto the same ticket.
  //   2. Pointing the manicurist's `currentClient` at the synthetic child
  //      so the queue panel finds it via getClientForManicurist.
  //
  // turnValue stays 0 on the child — turn credit for the new staff is
  // already handled by reallocateTurnsForStaffChanges during ticket save,
  // and we don't want a second crediting via COMPLETE_SERVICE.
  //
  // Cleared automatically when the ticket is closed or voided (see
  // handleProcess / handleVoidConfirmed below — both sweep up any
  // manicurist still pointing at a `${visitId}-add-` child and remove
  // those queue entries).
  //
  // Guard: only fire when the manicurist isn't already busy with a DIFFERENT
  // client — otherwise we'd clobber their existing work pointer. We treat
  // "already busy with the same visit's primary OR add-child" as fine to
  // overwrite/extend.
  function ensureManicuristBusyForAddedLine(line: DraftLine, idx: number) {
    if (line.kind !== 'service') return;
    if (line.existingId) return;
    if (!line.staff1Id) return;
    const visitId = ticket.queueEntryId;
    if (!visitId) return;
    const target = state.manicurists.find((m) => m.id === line.staff1Id);
    if (!target) return;
    const svcName = (line.name ?? '').trim();
    if (!svcName) {
      // Without a service name there's nothing to append to a queue entry.
      // Just flip the card to busy pointing at the visit so the cashier
      // still sees a status change.
      dispatch({
        type: 'UPDATE_MANICURIST',
        id: line.staff1Id,
        updates: { status: 'busy', currentClient: visitId },
      });
      return;
    }

    // CRITICAL: when this staff already has a queue entry for THIS visit
    // (a SPLIT_AND_ASSIGN child, an earlier add-child, or any descendant
    // whose root visit id matches), APPEND the new service to that
    // entry's services array rather than creating a separate "add-child"
    // sibling. Creating a second entry causes the queue->ticket trigger
    // to fire twice for the same (visit, staff, service) tuple — once
    // for the original entry and once for the new add-child — which
    // produces duplicate ticket_items. Symptom: ticket #5 ended up with
    // Z-TEST 1 having TWO Gel Pedicure lines (one on the split child's
    // qe, one on the add-child's qe) plus a phantom Gel Pedicure on
    // Z-TEST 4 from a stray add-child.
    //
    // We resolve "root visit" via getVisitId on parentQueueId so split
    // children (`${visit}-${staff}`), nested splits, AND prior
    // add-children (`${visit}-add-${staff}`) all share the same root.
    const reusable = state.queue.find((q) =>
      q.assignedManicuristId === line.staff1Id &&
      getVisitId(q.parentQueueId ?? q.id) === visitId
    );

    // `reusable` can only see the LIVE queue. Once the tech presses DONE their
    // entry leaves the queue for `completed`, so a cashier adding that same
    // service afterwards finds nothing to reuse and mints an `-add-` child for
    // work the board already recorded. DANNY on Brandy's ticket #32 (08/16)
    // ended up with a second "Kid's Gel Mani" row beside the one he had
    // finished; KIM and LY have the same shape on other visits.
    //
    // A duplicate row is not just untidy: it claims a second turn, and it can
    // put the tech back on BUSY for work that is already done — on a ticket
    // that is already closed there is no later close to clear it.
    //
    // So tie the line to the completed entry instead of inventing a sibling.
    // That is also what prices it correctly: price_completed_service_on_insert
    // matches a ticket line whose queue_entry_id IS the completed row's id.
    const completedMatch = reusable
      ? undefined
      : state.completed.find((c) =>
          c.manicuristId === line.staff1Id &&
          !c.voided &&
          getVisitId(c.id) === getVisitId(visitId) &&
          c.services.includes(svcName as ServiceType),
        );
    if (completedMatch) {
      if (line.queueEntryId !== completedMatch.id) {
        setLines((prev) => prev.map((l, i) => (
          i === idx ? { ...l, queueEntryId: completedMatch.id } : l
        )));
      }
      // No card change: this tech finished this service already. Flipping them
      // back to busy would take them out of the rotation for work they have
      // completed.
      return;
    }

    const isAlreadyOnThisVisit =
      !target.currentClient ||
      target.currentClient === visitId ||
      (reusable && target.currentClient === reusable.id) ||
      target.currentClient.startsWith(`${visitId}-`);
    // Busy on a DIFFERENT client. This used to `return` outright, which threw
    // away the work record along with the card update — two separate concerns:
    //
    //   the manicurist's card (status / currentClient) is a display pointer,
    //   and hijacking it onto another visit really would blank the client
    //   they are mid-service on. That part of the guard is right.
    //
    //   the add-child QUEUE ENTRY is the record that the work happened. It is
    //   what the checkout completion pass matches each ticket line against,
    //   and what synthesizes the block on the book. Skipping it means the
    //   service is billed but the tech gets no history row, no turn credit
    //   and no slot — silently.
    //
    // September Adams, 2026-08-14: two Nail Art lines added to ticket #76
    // moments apart. CHRISTINA was free at 00:09:09 so her add-child was
    // created and she got both a block and a history row. PANDA was
    // mid-service on Veronica Reyna at 00:10:45, so this returned early and
    // she got neither — her $15 was collected, but the work vanished from
    // her book and her portal. With no add-child to key off, her ticket line
    // also fell back to the bare visit id and collided into `#1`.
    //
    // So: always record the work; only move the card when it is safe to.
    const busyElsewhere = target.status === 'busy' && !isAlreadyOnThisVisit;

    const now = Date.now();

    if (reusable) {
      // Update the existing entry's services array — no new queue row,
      // no second trigger fire for the same (visit, staff) pair. The
      // service-edit sync block in doSave will see this on save and
      // reconcile the rest. If the service is already in the list, no-op.
      if (!reusable.services.includes(svcName as ServiceType)) {
        const services = [...reusable.services, svcName as ServiceType];
        dispatch({
          type: 'UPDATE_CLIENT',
          id: reusable.id,
          updates: { services, assignedManicuristId: line.staff1Id },
        });
      }
      if (!busyElsewhere) {
        dispatch({
          type: 'UPDATE_MANICURIST',
          id: line.staff1Id,
          updates: { status: 'busy', currentClient: reusable.id },
        });
      }
      return;
    }

    // No existing entry for this (visit, staff) — create a brand-new
    // add-child. Use a deterministic id so re-runs don't pile up duplicates.
    const addChildId = `${visitId}-add-${line.staff1Id}`;
    // Credit turn value from the catalog. The pre-convergeTotalTurns design
    // parked add-children at turnValue=0 and relied on a separate credit
    // path at checkout, but recomputeTotalTurns now derives totals from
    // queue.turnValue + completed.turnValue and skips anything at 0 — so an
    // add-child at 0 silently never credits its tech, even after the
    // service is completed (MACY's Dip Manicure, Pat 2026-07-29).
    const svcCat = state.salonServices.find((s) => s.name === svcName);
    const svcTurnValue = Number(svcCat?.turnValue ?? 0);
    dispatch({
      type: 'ADD_CLIENT',
      client: {
        id: addChildId,
        parentQueueId: visitId,
        clientName: clientName || ticket.clientName || 'Walk-in',
        services: [svcName as ServiceType],
        turnValue: svcTurnValue,
        serviceRequests: [],
        requestedManicuristId: null,
        isRequested: false,
        isAppointment: false,
        assignedManicuristId: line.staff1Id,
        status: 'inProgress',
        arrivedAt: now,
        startedAt: now,
        completedAt: null,
        extraTimeMs: 0,
      },
    });
    // Card only moves when this tech isn't mid-service on someone else — the
    // add-child above is recorded either way. ManicuristPanel prefers a real
    // entry over an `-add-` child when both exist, so a tech holding both
    // keeps showing the client they're actually sitting with.
    if (!busyElsewhere) {
      dispatch({
        type: 'UPDATE_MANICURIST',
        id: line.staff1Id,
        updates: { status: 'busy', currentClient: addChildId },
      });
    }

    // Belt-and-suspenders direct DB write (see commit 5ffadda for why).
    const nowIso = new Date(now).toISOString();
    void supabase.from('queue_entries').upsert({
      id: addChildId,
      parent_queue_id: visitId,
      client_name: clientName || ticket.clientName || 'Walk-in',
      service: svcName,
      services: [svcName],
      turn_value: svcTurnValue,
      service_requests: [],
      requested_manicurist_id: null,
      is_requested: false,
      is_appointment: false,
      assigned_manicurist_id: line.staff1Id,
      status: 'inProgress',
      arrived_at: nowIso,
      started_at: nowIso,
      completed_at: null,
      extra_time_ms: 0,
    }, { onConflict: 'id' }).then(({ error }) => {
      if (error) console.warn('[ticket modal] add-child direct upsert:', error.message);
    });
  }

  function updateLine(idx: number, patch: Partial<DraftLine>) {
    const before = lines[idx];
    setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
    if (
      before &&
      before.kind === 'service' &&
      !before.existingId &&
      patch.staff1Id !== undefined &&
      patch.staff1Id !== null &&
      patch.staff1Id !== before.staff1Id
    ) {
      // Tear down the OLD staff's add-child first when the cashier swaps
      // the staff on an unsaved line. Without this step, picking staff A
      // then changing to B leaves A's add-child queue entry orphaned and
      // A's card stuck on BUSY pointing at it. removeLine has equivalent
      // teardown logic for the line-delete path; this mirrors it for the
      // staff-swap path. Mirrors the same "any remaining lines for this
      // staff?" check so a multi-line ticket where A still has work
      // elsewhere keeps A busy on the narrowed services.
      if (before.staff1Id) {
        const visitId = ticket.queueEntryId;
        if (visitId) {
          const oldStaffId = before.staff1Id;
          const remainingForOldStaff = lines
            .filter((l, i) =>
              i !== idx &&
              l.kind === 'service' &&
              l.staff1Id === oldStaffId,
            )
            .map((l) => (l.name ?? '').trim())
            .filter((n) => n.length > 0);
          const oldAddChildId = `${visitId}-add-${oldStaffId}`;
          const oldAddChild = state.queue.find((q) => q.id === oldAddChildId);
          // The add-child's TURN CREDIT is a completed_services row under the
          // same id, and it does not come off with the queue entry. Swapping a
          // line's tech dropped the entry and left the credit standing, so the
          // old tech kept earnings for work now billed to someone else — and
          // nothing surfaced it until the nightly reconciler. CHRISTINA × Nail
          // Art × Jenifer, 2026-08-31: swapped away at 09:14, credit lived on
          // into the archive and read as $5 of unbilled work.
          const oldAddCredit = state.completed.find((c) => c.id === oldAddChildId && !c.voided);
          if (remainingForOldStaff.length === 0) {
            // Old staff has no other work on this ticket. Drop the
            // add-child and return them to AVAILABLE if they were
            // pointing at it.
            if (oldAddChild) {
              dispatch({ type: 'REMOVE_CLIENT', id: oldAddChildId });
            }
            if (oldAddCredit) {
              dispatch({
                type: 'TOGGLE_VOID_COMPLETED',
                id: oldAddChildId,
                reason: 'line reassigned to another tech',
              });
            }
            const m = state.manicurists.find((mm) => mm.id === oldStaffId);
            if (m && m.currentClient === oldAddChildId) {
              dispatch({
                type: 'UPDATE_MANICURIST',
                id: m.id,
                updates: { status: 'available', currentClient: null },
              });
            }
          } else {
            // Narrow the old staff's add-child services to what's left
            // so their card stops advertising the just-swapped service.
            if (oldAddChild) {
              dispatch({
                type: 'UPDATE_CLIENT',
                id: oldAddChildId,
                updates: { services: remainingForOldStaff as ServiceType[] },
              });
            }
            if (oldAddCredit) {
              dispatch({
                type: 'UPDATE_COMPLETED',
                id: oldAddChildId,
                updates: { services: remainingForOldStaff as ServiceType[] },
              });
            }
          }
        }
      }
      ensureManicuristBusyForAddedLine({ ...before, ...patch }, idx);
    }
  }
  function removeLine(idx: number) {
    const removed = lines[idx];
    setLines((prev) => prev.filter((_, i) => i !== idx));
    // Record the explicit removal so the diff-based updateOpenTicket DELETEs
    // this row in the DB. Lines without `existingId` were never persisted,
    // so they don't need a tombstone — the trash icon click is enough.
    if (removed?.existingId) {
      setRemovedItemIds((prev) => (prev.includes(removed.existingId!) ? prev : [...prev, removed.existingId!]));
      // Queue the completed_services cleanup for this line (see
      // removedServiceLines). Only SAVED service lines matter: an unsaved add
      // never produced a completed row, and retail / discount / gift-card
      // lines have no tech credit behind them.
      if (removed.kind === 'service' && removed.queueEntryId) {
        setRemovedServiceLines((prev) => [
          ...prev,
          {
            queueEntryId: removed.queueEntryId!,
            service: (removed.name ?? '').trim(),
            staffId: removed.staff1Id ?? null,
          },
        ]);
      }
    }

    // Tear down the synthetic add-child if this was a just-added (unsaved)
    // line. Saved lines (have `existingId`) go through the modal save's
    // removed-line sync path, which already handles queue-entry cleanup.
    // For unsaved adds the queue child was created eagerly by
    // ensureManicuristBusyForAddedLine and would otherwise sit around
    // forever (the card stays BUSY and Cancel may find no client to act
    // on) if the user just removes the line and doesn't save.
    if (!removed || removed.existingId || removed.kind !== 'service' || !removed.staff1Id) return;
    const visitId = ticket.queueEntryId;
    if (!visitId) return;

    const remainingForStaff = lines
      .filter((l, i) => i !== idx && l.kind === 'service' && l.staff1Id === removed.staff1Id)
      .map((l) => (l.name ?? '').trim())
      .filter((n) => n.length > 0);

    const addChildId = `${visitId}-add-${removed.staff1Id}`;
    const addChild = state.queue.find((q) => q.id === addChildId);

    if (remainingForStaff.length === 0) {
      // Last line for this staff is gone — drop the add-child and free
      // the manicurist if they were pointing at it.
      if (addChild) {
        dispatch({ type: 'REMOVE_CLIENT', id: addChildId });
      }
      const m = state.manicurists.find((mm) => mm.id === removed.staff1Id);
      if (m && m.currentClient === addChildId) {
        dispatch({
          type: 'UPDATE_MANICURIST',
          id: m.id,
          updates: { status: 'available', currentClient: null },
        });
      }
      return;
    }

    // Staff still has other lines for this visit — narrow the add-child's
    // services to what's left so the card stops advertising the removed
    // one.
    if (addChild) {
      dispatch({
        type: 'UPDATE_CLIENT',
        id: addChildId,
        updates: { services: remainingForStaff as ServiceType[] },
      });
    }
  }
  function addCatalogService(svcId: string) {
    const svc = sortedServices.find((s) => s.id === svcId);
    if (!svc) return;
    // Do NOT default the staff to the ticket's primary. The cashier must
    // explicitly pick a staff via the dropdown so ensureManicuristBusyForAddedLine
    // only runs for the intended manicurist. Previously, defaulting to the
    // primary staff appended the new service to that primary's queue entry
    // immediately, which caused a phantom ticket_item to be inserted by
    // updateOpenTicket when the cashier later changed the dropdown to a
    // different staff (the modal's `lines` state held a stale draft).
    const newLine: DraftLine = {
      serviceId: svc.id,
      name: svc.name,
      staff1Id: null,
      staff1Name: '',
      staff1Color: '#9ca3af',
      staff2Id: null,
      staff2Name: '',
      staff2Color: '#9ca3af',
      priceInput: svc.price.toFixed(2),
      discountInput: '0.00',
      quantity: 1,
      kind: 'service',
    };
    setLines((prev) => [...prev, newLine]);
    // No ensureManicuristBusyForAddedLine here — staff is null at this point.
  }

  /**
   * Add a gift-card-sale line for the given serial, value (cents), and the
   * staff member who sold it (credited via staff1 so it shows up in the
   * cashier's daily sales / commission report).
   */
  function addGiftLine(
    serial: string,
    valueCents: number,
    staff: { id: string | null; name: string; color: string },
  ) {
    setLines((prev) => [
      ...prev,
      {
        serviceId: null,
        name: `Gift Certificate #${serial}`,
        staff1Id: staff.id,
        staff1Name: staff.name,
        staff1Color: staff.color,
        staff2Id: null,
        staff2Name: '',
        staff2Color: '#9ca3af',
        priceInput: (valueCents / 100).toFixed(2),
        discountInput: '0.00',
        quantity: 1,
        kind: 'gift_card_sale',
      },
    ]);
  }

  /**
   * Add a refund/redo deduction line: a negative amount charged to the
   * manicurist whose earlier work had to be redone. No queue entry, no turn —
   * it only comes off that manicurist's money for the day.
   */
  const [showRedoModal, setShowRedoModal] = useState(false);
  function addRedoLine(input: RedoLineInput) {
    setLines((prev) => [
      ...prev,
      {
        serviceId: null,
        name: `Redo: ${input.note}`,
        staff1Id: input.staff.id,
        staff1Name: input.staff.name,
        staff1Color: input.staff.color,
        staff2Id: null,
        staff2Name: '',
        staff2Color: '#9ca3af',
        priceInput: (-input.amountCents / 100).toFixed(2),
        discountInput: '0.00',
        quantity: 1,
        kind: 'redo',
        queueEntryId: null,
      },
    ]);
  }

  // ─── Gift card sale modal ─────────────────────────────────────────────────
  //
  // Sequential gift serials must work for multiple gift cards added to the
  // SAME ticket (e.g. a couple buying two $50 gifts). Strategy:
  //   1. Pre-fetch the salon-wide max serial ONCE when this TicketModal
  //      mounts. Cached in `dbMaxSerial`. The DB doesn't get re-queried for
  //      subsequent ADD GIFT clicks on the same ticket — instead we derive
  //      the next number synchronously from cache + current draft lines.
  //   2. On each ADD GIFT click, compute the next serial as
  //      `max(dbMaxSerial, ...pendingSerialsFromCurrentLines) + 1`.
  //   3. Pass that pre-computed serial as a prop to GiftCardSaleModal so it
  //      can render the number instantly (no loading state, no async race).
  //
  // The "next number pops up the moment you click ADD GIFT" UX comes from
  // (3) — the modal opens already showing the next serial because we
  // computed it before mounting it. Each subsequent gift bumps further past
  // the previously-added (unsaved) lines, so a 2nd / 3rd / Nth gift on the
  // same ticket gets a unique sequential number every time.

  const [dbMaxSerial, setDbMaxSerial] = useState<number | null>(null);
  const [giftModalSerial, setGiftModalSerial] = useState<string | null>(null);
  // Gift-certificate REDEMPTION dialog (distinct from the gift-card SALE modal
  // above). Opened from the "Gift" tender button; on save it pushes a gift
  // pending payment row. (Per Tony 2026-06-08.)
  const [showGiftRedeem, setShowGiftRedeem] = useState(false);

  // Pre-fetch the salon-wide max gift serial when this ticket modal opens.
  // Idempotent in the React sense — if the fetch fails we leave dbMaxSerial
  // null and the openGiftModal() helper falls back to a fresh fetch on
  // first click. The "…" delay only ever appears on the first ADD GIFT
  // click if the user clicks faster than this fetch resolves.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await nextGiftCardSerial();
        // Serials are "TM<n>" (the TurnEm sequence). Parse the numeric part.
        const n = parseInt(s.replace(/^TM/i, ''), 10);
        if (!cancelled && Number.isFinite(n)) {
          // nextGiftCardSerial returns the next serial. We store the max
          // (next-1) so openGiftModal can add 1 once it knows about pendingSerials.
          setDbMaxSerial(n - 1);
        }
      } catch (err) {
        console.warn('[ticket modal] gift serial prefetch failed', err);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  async function openGiftModal() {
    // Pull pending serials from THIS modal's current draft lines. Includes
    // both gift lines loaded from ticket.items at mount (existingId set) and
    // gift lines added during this session (existingId undefined) — both
    // sit in `lines` with kind='gift_card_sale'.
    const pendingFromLines = lines
      .filter((l) => l.kind === 'gift_card_sale')
      .map((l) => {
        // Only the TurnEm "TM<n>" sequence counts here; old SalonBiz digit
        // serials live in a separate space and never increment this counter.
        const m = (l.name ?? '').match(/#TM(\d+)/i);
        return m ? parseInt(m[1], 10) : NaN;
      })
      .filter((n) => Number.isFinite(n));

    // Resolve DB max — usually pre-fetched; if not, fetch now (one-time
    // cost on the first ADD GIFT click before prefetch resolved).
    let max = dbMaxSerial;
    if (max == null) {
      try {
        const s = await nextGiftCardSerial();
        const n = parseInt(s.replace(/^TM/i, ''), 10);
        if (Number.isFinite(n)) {
          max = n - 1;
          setDbMaxSerial(max);
        }
      } catch (err) {
        console.warn('[ticket modal] gift serial fetch failed', err);
      }
    }
    // Floor at 10099 so the first TurnEm card is TM10100 even when nothing is
    // found yet. The "TM" prefix distinguishes these from imported SalonBiz cards.
    const next = Math.max(max ?? 10099, ...pendingFromLines, 10099) + 1;
    setGiftModalSerial(`TM${next}`);
  }

  // "+ GIFT CARD" from the register: show the next gift number right away.
  // Mount-only, so a later rebind of the same ticket doesn't reopen it.
  useEffect(() => {
    if (autoOpenGift) void openGiftModal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── Pending payment edits ────────────────────────────────────────────────
  function addPending(method: PaymentMethod) {
    setPending((prev) => {
      // Default amount = remaining due (rounded to dollars).
      const remaining = Math.max(0, totalCents - prev.reduce((s, p) => s + parseDollarsToCents(p.amountInput), 0));
      const def = (remaining / 100).toFixed(2);
      const row: PendingPayment = { method, amountInput: def };
      if (method === 'cash') row.tenderedInput = def;
      if (method === 'gift') row.giftCardCode = '';
      return [...prev, row];
    });
  }
  function removePending(idx: number) {
    setPending((prev) => prev.filter((_, i) => i !== idx));
  }
  function patchPending(idx: number, patch: Partial<PendingPayment>) {
    setPending((prev) => prev.map((p, i) => (i === idx ? { ...p, ...patch } : p)));
  }

  // ─── Gift card balance lookup ─────────────────────────────────────────────
  //
  // Keyed by normalized serial (so the cashier can switch between two gift
  // pending rows without re-fetching). Each entry holds the lookup result OR
  // 'loading' while the supabase query is in flight. When the cashier types
  // a new serial into the gift_card_code field, we look it up on blur and
  // stash the result here so the UI can:
  //   - show "Balance $X.XX" in pink next to the gift card code label
  //   - hard-cap that pending row's amount input at the remaining balance
  const [giftBalances, setGiftBalances] = useState<Record<string, GiftCardBalance | 'loading' | 'unknown'>>({});

  async function refreshGiftBalance(rawSerial: string) {
    const norm = normalizeSerial(rawSerial);
    if (!norm) return;
    setGiftBalances((prev) => ({ ...prev, [norm]: 'loading' }));
    try {
      const result = await lookupGiftCardBalance(norm, ticket.id);
      setGiftBalances((prev) => ({ ...prev, [norm]: result }));
    } catch (err) {
      console.warn('[ticket modal] gift balance lookup failed:', err);
      setGiftBalances((prev) => ({ ...prev, [norm]: 'unknown' }));
    }
  }

  // Cap amount input at the looked-up balance. Returns the input string
  // clamped to min(typed, balance). If no balance known yet (loading or
  // unknown serial), passes through unchanged.
  function capGiftAmountToBalance(rawSerial: string, amountInput: string): string {
    const norm = normalizeSerial(rawSerial);
    const lookup = norm ? giftBalances[norm] : undefined;
    if (!lookup || lookup === 'loading' || lookup === 'unknown') return amountInput;
    if (!lookup.found) return amountInput;
    const typedCents = parseDollarsToCents(amountInput);
    if (typedCents <= lookup.balanceCents) return amountInput;
    return (lookup.balanceCents / 100).toFixed(2);
  }

  // Hard guard: a gift certificate can't be redeemed for more than its
  // remaining balance. capGiftAmountToBalance above is only a SOFT input clamp
  // — it passes the value through while the balance is still loading/unknown,
  // and canProcess checks only the grand total — so a $35 cert was redeemed
  // for $65 (Bella, ticket #40, 6/7). This re-checks every gift pending row at
  // save/process time, summing per serial so two rows on one cert can't
  // jointly overdraw it. Returns an error string to show, or null when OK.
  async function giftOverdraftError(): Promise<string | null> {
    const bySerial = new Map<string, { amountCents: number; label: string }>();
    for (const p of pending) {
      if (p.method !== 'gift') continue;
      const norm = normalizeSerial(p.giftCardCode ?? '');
      if (!norm) return 'Enter the gift certificate number for the gift payment.';
      const amt = parseDollarsToCents(p.amountInput);
      const prev = bySerial.get(norm);
      bySerial.set(norm, { amountCents: (prev?.amountCents ?? 0) + amt, label: (p.giftCardCode ?? norm).trim() });
    }
    for (const [norm, g] of bySerial) {
      const bal = await lookupGiftCardBalance(norm, ticket.id);
      if (bal.lookupError) {
        return `Couldn't verify gift cert #${g.label} — check the connection and try again.`;
      }
      if (!bal.found) {
        return `Gift cert #${g.label} isn't in the system — double-check the number. Only gift certs sold here can be redeemed.`;
      }
      if (g.amountCents > bal.balanceCents) {
        return `Gift cert #${g.label} only has ${formatMoneyCents(bal.balanceCents)} left — you applied ${formatMoneyCents(g.amountCents)}. Lower it and put the remainder on another tender.`;
      }
    }
    return null;
  }

  // ─── Save (without closing) ───────────────────────────────────────────────
  const [busy, setBusy] = useState<'idle' | 'saving' | 'processing' | 'voiding'>('idle');
  const [error, setError] = useState<string | null>(null);
  // Outcome of the post-close turn-credit reconcile. Surfaced as a passive
  // notice rather than a blocking dialog — the sale is already done and paid,
  // and this must never stand between the cashier and the next customer.
  const [creditNotice, setCreditNotice] = useState<{ corrected: number; unpaired: number } | null>(null);

  function buildItemsForSave() {
    return lines.map((l) => ({
      id: l.existingId,
      kind: l.kind,
      name: l.name.trim(),
      serviceId: l.serviceId,
      staff1Id: l.staff1Id,
      staff1Name: l.staff1Name,
      staff1Color: l.staff1Color,
      staff2Id: l.staff2Id,
      staff2Name: l.staff2Name,
      staff2Color: l.staff2Color,
      unitPriceCents: parseDollarsToCents(l.priceInput),
      quantity: l.quantity,
      discountCents: parseDollarsToCents(l.discountInput),
      // Heal legacy nulls: if this line has no queueEntryId of its own but
      // the ticket itself does, write the ticket's qid back so the next save
      // doesn't need the fallback.
      queueEntryId: l.queueEntryId ?? (l.kind === 'service' ? (ticket.queueEntryId ?? null) : null),
    }));
  }

  const canProcess =
    isOpen &&
    lines.length > 0 &&
    // Zero-balance tickets process without a payment row; non-zero requires
    // at least one pending payment that fully covers the total.
    (totalCents === 0 || pending.length > 0) &&
    Math.abs(pendingPaidCents - totalCents) === 0;

  // True if any discount (line-level OR ticket-level) is currently applied.
  const hasAnyDiscount =
    ticketDiscountCents > 0 ||
    lines.some((l) => parseDollarsToCents(l.discountInput) > 0);

  async function doSave(opts: { closing?: boolean } = {}): Promise<Ticket | null> {
    setError(null);
    if (lines.some((l) => !l.name.trim())) {
      setError('Every line needs a name.');
      return null;
    }
    // A service saved with no tech gets attributed by guesswork downstream:
    // the History reconcile and the open-time refill both had to infer whose
    // it was, and on Z-TEST #1 (2026-12-12) that left a second Manicure line
    // on the ticket. Checkout already refuses unassigned services; SAVE does too.
    if (isUnlinked) {
      const services = lines.filter((l) => l.kind === 'service');
      if (services.length > 0) {
        setMissingTech({ names: services.map((l) => l.name.trim()), action: 'queue' });
        return null;
      }
    }
    const unassignedServices = lines.filter((l) => l.kind === 'service' && !l.staff1Id);
    if (unassignedServices.length > 0) {
      setMissingTech({ names: unassignedServices.map((l) => l.name.trim()), action: 'save' });
      return null;
    }
    if (hasAnyDiscount && !note.trim()) {
      setError('A note is required when a discount is applied. Add a note explaining the discount.');
      setShowNote(true);
      return null;
    }
    setBusy('saving');
    const m = manicuristById(primaryManicuristId);
    const saved = await updateOpenTicket({
      ticketId: ticket.id,
      clientName,
      clientPhone,
      primaryManicuristId,
      primaryManicuristName: m?.name ?? '',
      primaryManicuristColor: m?.color ?? '#9ca3af',
      note,
      ticketDiscountCents,
      taxCents,
      tipCents,
      items: buildItemsForSave(),
      removedItemIds,
    });
    setBusy('idle');
    if (!saved) {
      setError('Could not save — check connection and try again.');
      return null;
    }
    // Save succeeded — clear the explicit-removal log so a follow-up edit
    // in the same modal session doesn't re-send DELETEs for ids that no
    // longer exist (the second DELETE would be a no-op but the noise is
    // confusing in the logs).
    if (removedItemIds.length > 0) setRemovedItemIds([]);

    // Stamp the new rows' ids onto the lines that created them. onChanged
    // hands `saved` back as the `ticket` prop, which rebuilds
    // originalStaffByItemId to include these rows — but `lines` kept them as
    // unsaved (no existingId). The NEXT save then saw a saved row with no
    // matching line, treated it as removed, and the removed-line sync dropped
    // the tech's add-child queue entry, deleting its book block while the
    // ticket line and turn stayed (Simran × MIA Gel Pedicure, #61 2026-10-30:
    // block made 22:06:50, saved 22:06:53, second save 22:06:57 deleted it).
    //
    // savedItemIdByLine[i] is the ticket_items row id behind lines[i] after
    // this save (null if none matched). The History reconcile below needs it
    // to re-link a cashier-added line to the tech's finished entry.
    let savedItemIdByLine: (string | null)[] = lines.map((l) => l.existingId ?? null);
    {
      const claimed = new Set(lines.filter((l) => l.existingId).map((l) => l.existingId as string));
      const fresh = saved.items.filter((it) => !claimed.has(it.id));
      const matched = lines.map((l) => {
        if (l.existingId) return null;
        const i = fresh.findIndex(
          (it) =>
            it.kind === l.kind &&
            (it.name ?? '').trim() === (l.name ?? '').trim() &&
            (it.staff1Id ?? null) === (l.staff1Id ?? null),
        );
        return i === -1 ? null : fresh.splice(i, 1)[0];
      });
      savedItemIdByLine = lines.map((l, i) => l.existingId ?? matched[i]?.id ?? null);
      if (matched.some(Boolean)) {
        const savedLines = lines;
        setLines((prev) => prev.map((l, i) => {
          const it = matched[i];
          // Only stamp a line the cashier hasn't touched since this save began.
          if (!it || prev[i] !== savedLines[i]) return l;
          return { ...l, existingId: it.id, queueEntryId: l.queueEntryId ?? it.queueEntryId ?? null };
        }));
      }
    }

    // ─── Removed service lines → clean up the tech's completed_services row ──
    // Without this the row survives the line's deletion and keeps showing (and
    // paying, via the catalog fallback) work that was never billed.
    //
    // VOID, never DELETE: completed_services has a delete guard
    // (guard_completed_services_delete — "Clearing completed turns is
    // disabled"), and voiding is the established mechanism anyway; every
    // reader skips voided rows for turns and dollars.
    //
    // A row can back SEVERAL services. Only void when the removed line was its
    // LAST one — otherwise just drop that service, or we would erase work that
    // really happened. total_turns needs no manual fix: recomputeTotalTurns
    // derives from state.completed and skips voided rows once the realtime
    // echo lands.
    if (removedServiceLines.length > 0) {
      const bareId = (q: string | null | undefined) =>
        !q ? '' : (q.includes('#') ? q.split('#')[0] : q);
      for (const rem of removedServiceLines) {
        // Lines can carry a `#N` in-batch suffix; the completed row is keyed
        // on the bare queue entry id.
        const rowId = bareId(rem.queueEntryId);
        // Delete-then-re-add is how a cashier re-points a service at another
        // tech: the trash click queues a removal, but an equivalent line is
        // back on the ticket by save time. Stripping the service then would
        // erase work that IS still billed, so skip when the saved lines still
        // carry this service for this visit.
        const stillOnTicket = lines.some(
          (l) =>
            l.kind === 'service' &&
            bareId(l.queueEntryId) === rowId &&
            (l.name ?? '').trim() === rem.service,
        );
        if (stillOnTicket) continue;
        // Two places the credit can live, and the bare id alone missed one.
        // A cashier-added line stores the BARE visit id as its queue_entry_id
        // (the `-add-` form is barred from ticket_items), but the tech's credit
        // row is keyed `${visit}-add-${staffId}`. Looking up only the bare id
        // found nothing, hit the `continue` below, and left the credit standing
        // while the charge came off the ticket — the tech stayed paid for work
        // no longer billed. Try the add-child id too, scoped to the staff whose
        // line was removed so this can never touch another tech's row.
        const candidateIds = [rowId];
        if (rem.staffId) {
          const addChildId = `${rowId}-add-${rem.staffId}`;
          if (!candidateIds.includes(addChildId)) candidateIds.push(addChildId);
        }
        const { data: rows, error: fErr } = await supabase
          .from('completed_services')
          .select('id, services, voided')
          .in('id', candidateIds);
        if (fErr) { console.error('[ticket modal] removed-line lookup failed:', fErr.message); continue; }
        const row = (rows ?? []).find(
          (r) => ((r as { services: string[] | null }).services ?? [])
            .some((s) => (s ?? '').trim() === rem.service),
        ) ?? (rows ?? [])[0];
        if (!row) continue;
        const rowIdToPatch = (row as { id: string }).id;
        const current = ((row as { services: string[] | null }).services ?? []).slice();
        // Drop ONE occurrence of the removed service — a row legitimately can
        // list the same service twice.
        const at = current.findIndex((s) => (s ?? '').trim() === rem.service);
        const remaining = at === -1 ? current : [...current.slice(0, at), ...current.slice(at + 1)];
        const patch = remaining.length === 0
          ? { voided: true }
          : { services: remaining, service: remaining[0] };
        const { error: uErr } = await supabase
          .from('completed_services')
          .update(patch)
          .eq('id', rowIdToPatch);
        if (uErr) console.error('[ticket modal] removed-line completed sync failed:', uErr.message);
      }
      setRemovedServiceLines([]);
    }
    // Who changed which tech — one edit_audit_log row per saved swap.
    for (const l of lines) {
      if (l.kind !== 'service' || !l.existingId) continue;
      const orig = originalStaffByItemId.get(l.existingId);
      if (!orig || orig.staff1Id === l.staff1Id) continue;
      const key = `${l.existingId}:${l.staff1Id ?? ''}`;
      if (loggedTechChangesRef.current.has(key)) continue;
      const by = techChangeBy[l.existingId];
      const whoId = by?.id ?? unlockedBy;
      loggedTechChangesRef.current.add(key);
      recordEdit({
        kind: 'ticket:tech-change',
        receptionistId: whoId,
        receptionistName: whoId ? (manicuristById(whoId)?.name ?? null) : null,
        ticketId: ticket.id,
        ticketNumber: ticket.ticketNumber,
        businessDate: ticket.businessDate,
        entryId: orig.queueEntryId,
        clientName: ticket.clientName,
        reason: by?.reason ?? null,
        details: {
          service: (l.name ?? orig.name ?? '').trim(),
          from_id: orig.staff1Id,
          from_name: orig.staff1Id ? (manicuristById(orig.staff1Id)?.name ?? null) : null,
          to_id: l.staff1Id,
          to_name: l.staff1Name || null,
          ticket_status: ticket.status,
        },
      });
    }

    // Turn reallocation: any line whose staff1 changed reassigns the turn
    // credit from the old assignee to the new one. Only service-kind lines
    // with a queue_entry_id (i.e. ones tied to a completed entry) qualify;
    // manually-added lines never had a turn credited to begin with.
    const changes: Array<{
      queueEntryId: string;
      serviceName: string;
      oldStaffId: string | null;
      newStaffId: string | null;
      newStaffName: string;
      newStaffColor: string;
    }> = [];
    for (const l of lines) {
      if (l.kind !== 'service' || !l.existingId) continue;
      const orig = originalStaffByItemId.get(l.existingId);
      if (!orig || !orig.queueEntryId) continue;
      if (orig.staff1Id === l.staff1Id) continue;
      changes.push({
        queueEntryId: orig.queueEntryId,
        serviceName: l.name,
        oldStaffId: orig.staff1Id,
        newStaffId: l.staff1Id,
        newStaffName: l.staff1Name,
        newStaffColor: l.staff1Color,
      });
    }
    if (changes.length > 0) {
      void reallocateTurnsForStaffChanges(changes);
    }

    // ── Appt-book sync: mirror the cashier's per-line edits — BOTH a staff
    // reassignment AND a service rename — onto the linked appointment so the
    // book shows what was actually done. Accumulated per appointment so several
    // edits on one appt can't clobber each other, and it runs for staff-only,
    // name-only, or both. (Per Tony 2026-06-07: a ticket service/manicurist
    // change must show in the appt book — e.g. Emree's "Polish Change Feet" was
    // changed to "Gel Polish Feet" but the book kept the old name.)
    //
    // Link priority: queue.originalAppointment.id (in-progress) →
    // completed.originalAppointmentId (awaiting payment, same session) →
    // client-name match against today's appts (reopened closed ticket, where
    // the in-memory appt link is gone).
    {
      type Appt = typeof state.appointments[number];
      type SvcReq = Appt['serviceRequests'][number];
      type Svc = Appt['services'][number];
      const norm = (s?: string) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

      const resolveApptId = (orig: { queueEntryId: string | null; name: string }): string | null => {
        const qid = orig.queueEntryId;
        const queueEntry = qid ? state.queue.find((q) => q.id === qid) : null;
        const completedRow = qid ? state.completed.find((cs) => cs.id === qid) : null;
        const direct = queueEntry?.originalAppointment?.id ?? completedRow?.originalAppointmentId ?? null;
        if (direct) return direct;
        // The ticket's own appointment_id is a real link, not a guess, and it
        // survives the queue entry being completed away. Prefer it over any
        // name matching.
        if (ticket.appointmentId && state.appointments.some((a) => a.id === ticket.appointmentId)) {
          return ticket.appointmentId;
        }
        // Last resort: match by client name. This USED to search every loaded
        // appointment with no date bound and take the FIRST hit — which skews
        // old, because the list is not ordered by relevance. So a rename at
        // the register landed on a visit from MONTHS ago: Erica Anderson's
        // 08-01 rename rewrote her 05-30 booking, Trish Blaauw's 07-24 rename
        // rewrote her 06-29 one, and so on for 8 confirmed cases since June.
        // Two kinds of damage from one write: today's book stayed stale AND a
        // historical record was silently falsified, with no audit trail to
        // recover the original from.
        //
        // Now bounded to THIS ticket's own business date, and — the important
        // half — it refuses to guess when the day holds more than one
        // candidate. A wrong write here is worse than no write: no write
        // leaves today's book stale and visible, a wrong one corrupts a past
        // day nobody will ever look at again.
        const tname = norm(ticket.clientName);
        const sameDay = state.appointments.filter(
          (a) =>
            a.date === ticket.businessDate &&
            norm(a.clientName) === tname &&
            (a.services ?? []).some((s) => norm(s) === norm(orig.name)),
        );
        if (sameDay.length !== 1) {
          if (sameDay.length > 1) {
            console.warn(
              `[ticket] ${sameDay.length} appointments on ${ticket.businessDate} match ` +
              `"${ticket.clientName}" / "${orig.name}" — refusing to guess which one this ` +
              `edit belongs to. The booking is left alone; link the ticket to its appointment ` +
              `to make this unambiguous.`,
            );
          }
          return null;
        }
        return sameDay[0].id;
      };

      // Queue-side rename, accumulated per entry so several line edits on one
      // entry compose instead of clobbering each other.
      //
      // The block below mirrors the cashier's rename onto the APPOINTMENT, but
      // the live queue entry kept the OLD service name. That stale name is
      // precisely why the queue->appointment sync can't be trusted to add a
      // service the booking doesn't list: addMissingServiceRequests gates on
      // appt.services[] so a stale entry can't resurrect a renamed-away service
      // (Debbie Ma x Brian, 2026-08-05). That gate is also what stops a service
      // a customer ADDS mid-visit from ever reaching the booking, which is the
      // larger half of the missing-block problem (27 tickets since 07/01).
      //
      // Renaming the entry removes the inconsistency at its source rather than
      // defending against it downstream, so the gate can later be relaxed
      // safely. On its own this is just correctness: after a rename the board
      // and the queue currently disagree about what is being done.
      //
      // turnValue is deliberately NOT recomputed here. Turn credit for an
      // edited line is reallocated at ticket save
      // (reallocateTurnsForStaffChanges); adjusting it here too would correct
      // the same change twice.
      // services[] AND serviceRequests[] travel together: COMPLETE_SERVICE
      // reads the request flag off serviceRequests by service name, so
      // renaming only services[] left the request on the OLD name and the
      // finished service came through as a non-request, full turn (Karen Bak
      // x SAM, Gel Full Set -> Gel Fill at checkout, 2026-10-21).
      const queueRenames = new Map<string, { services: Svc[]; serviceRequests: SvcReq[] }>();

      // `renamed` tracks whether any line on this appointment had its SERVICE
      // NAME changed, as opposed to only its staff. It gates the
      // allowDroppingBackedServices opt-out on the dispatch below: a rename
      // legitimately drops the old name, a staff-only edit has no business
      // switching the guard off.
      // `renamed` is really "this write retires a service name on purpose" —
      // set by a rename OR by a removed line, both of which legitimately drop
      // a name that the queue/completed rows may still be carrying.
      type Working = { services: Svc[]; serviceRequests: SvcReq[]; manicuristId: string | null; touched: boolean; renamed: boolean };
      const work = new Map<string, Working>();
      const getWork = (apptId: string): Working | null => {
        const existing = work.get(apptId);
        if (existing) return existing;
        const appt = state.appointments.find((a) => a.id === apptId);
        if (!appt) return null;
        const w: Working = {
          services: [...(appt.services ?? [])],
          serviceRequests: (appt.serviceRequests ?? []).map((r) => ({ ...r, manicuristIds: [...(r.manicuristIds ?? [])] })),
          manicuristId: appt.manicuristId ?? null,
          touched: false,
          renamed: false,
        };
        work.set(apptId, w);
        return w;
      };

      // ── One added line, one slot ─────────────────────────────────────────
      // A "+ Add line" for a tech who isn't otherwise on the visit already
      // has a book slot of its own: ensureManicuristBusyForAddedLine mints an
      // add-child queue entry and ADD_CLIENT synthesizes it the block
      // `walkin:${visit}-add-${staff}` (the amber W slot). Putting that same
      // service on the BOOKING as well draws the work twice — the W slot plus
      // a gray twin in the same column (Jenifer × Z-TEMPS, 2026-08-31: one
      // Nail Art line, two slots, one of which the receptionist has to hunt
      // down and delete).
      //
      // The add block is the half that stays: every downstream link an added
      // line has is keyed to it — its completed_services row, the
      // add_child_price_cents bridge, History, the staff portal, and the
      // checkout promotion to a completed placement. So a line that has one
      // is simply not the booking's business, on the add itself or on any
      // later edit of it.
      //
      // Matched on the block's OWN services, not just its existence: a second
      // added line for the same tech appends to the existing add-child entry
      // and gets no second block, so it still belongs on the booking rather
      // than nowhere.
      //
      // Names are matched against EITHER end of an edit. Checking only the
      // line's current name would let a RENAME slip through — the block still
      // says "Nail Art" while the line now says "Eyebrows", so it would miss,
      // fall through to the booking, and mint a fresh twin under the new name.
      const ownAddChildBlockId = (
        staffId: string | null,
        ...serviceNames: Array<string | undefined>
      ): string | null => {
        const visitId = ticket.queueEntryId;
        if (!visitId || !staffId) return null;
        const id = `walkin:${visitId}-add-${staffId}`;
        const block = state.appointments.find((a) => a.id === id);
        if (!block) return null;
        const has = (n?: string) =>
          !!n && (block.services ?? []).some((s) => norm(s) === norm(n));
        return serviceNames.some(has) ? id : null;
      };

      for (const l of lines) {
        if (l.kind !== 'service' || !l.existingId) continue;
        const orig = originalStaffByItemId.get(l.existingId);
        if (!orig) continue;
        const oldName = orig.name?.trim();
        const newName = l.name?.trim();
        const nameChanged = !!oldName && !!newName && oldName !== newName;
        const staffChanged = orig.staff1Id !== l.staff1Id;
        if (!nameChanged && !staffChanged) continue;

        // Does this line's work live on an add-child block of its own? Checked
        // against the new staff first (a staff swap has already re-minted the
        // block under the new tech by the time Save runs) and the old staff
        // second (they keep their block when other lines still hold them).
        const ownBlockId =
          ownAddChildBlockId(l.staff1Id, newName, oldName) ??
          ownAddChildBlockId(orig.staff1Id, oldName, newName);

        // Rename the LIVE queue entry this line came from, if it's still on the
        // floor. Matched by the line's own queueEntryId — the exact entry the
        // cashier edited — never by service name alone, which on a split visit
        // would rename a sibling tech's identical service instead.
        //
        // An added line is the exception, and has to be: its ticket item carries
        // the BARE visit id (the `-add-` id is barred from ticket_items by three
        // separate guards), so the id lookup can never find the add-child that
        // is actually doing the work, and the tech's card would keep advertising
        // the old service forever. Resolved by (visit, staff) instead — the same
        // key that minted it.
        if (nameChanged && oldName && newName) {
          const qe =
            (orig.queueEntryId ? state.queue.find((q) => q.id === orig.queueEntryId) : null) ??
            (ownBlockId
              ? state.queue.find((q) => `walkin:${q.id}` === ownBlockId)
              : null);
          if (qe) {
            const cur = queueRenames.get(qe.id) ?? {
              services: [...(qe.services ?? [])],
              serviceRequests: (qe.serviceRequests ?? []).map((r) => ({ ...r })),
            };
            const qi = cur.services.findIndex((s) => s === oldName);
            // Only the first matching occurrence, mirroring the services[]
            // rename below. No match means this entry never carried the old
            // name and renaming anything here would be a guess.
            if (qi >= 0) {
              cur.services[qi] = newName as Svc;
              // Same slot on the request side, matched on staff first. Only the
              // name moves; clientRequest / manicuristIds stay as booked.
              let ri = cur.serviceRequests.findIndex(
                (r) => r.service === oldName && (orig.staff1Id ? (r.manicuristIds ?? []).includes(orig.staff1Id) : true),
              );
              if (ri < 0) ri = cur.serviceRequests.findIndex((r) => r.service === oldName);
              if (ri >= 0) cur.serviceRequests[ri] = { ...cur.serviceRequests[ri], service: newName as Svc };
              queueRenames.set(qe.id, cur);
            }
          }
        }

        // An added line edits its OWN block, never the booking. Retargeting
        // rather than skipping: the block is synthesized once at add time and
        // nothing else ever updates it, so a skip would leave it advertising
        // the old service name after a rename. This is also what keeps the
        // duplicate closed — the booking is simply never the target for a line
        // that has a slot of its own.
        const apptId = ownBlockId ?? resolveApptId(orig);
        if (!apptId) continue;
        const w = getWork(apptId);
        if (!w) continue;

        // services[]: rename the first occurrence of the old service name.
        if (nameChanged && oldName && newName) {
          const si = w.services.findIndex((s) => s === oldName);
          if (si >= 0) w.services[si] = newName as Svc;
          else if (!w.services.includes(newName as Svc)) w.services.push(newName as Svc);
          w.touched = true;
          w.renamed = true;
        }

        // serviceRequests[]: update the request that owns this line (matched by
        // old service + old staff, else by old service name) with the new name
        // and/or new staff. clientRequest / startTime are preserved. The
        // no-staff-match fallback excludes clientRequest entries — without a
        // staff match to confirm identity, a same-named customer-requested
        // slot must never be the one silently renamed/reassigned instead of
        // the line actually being edited (same failure class as the
        // ASSIGN_CLIENT/SPLIT_AND_ASSIGN request-clobber bug — see
        // lib/serviceRequests.ts).
        let ri = w.serviceRequests.findIndex(
          (r) => r.service === oldName && (orig.staff1Id ? (r.manicuristIds ?? []).includes(orig.staff1Id) : true),
        );
        if (ri < 0) ri = w.serviceRequests.findIndex((r) => r.service === oldName && r.clientRequest !== true);
        if (ri >= 0) {
          const r = w.serviceRequests[ri];
          w.serviceRequests[ri] = {
            ...r,
            service: (newName || r.service) as Svc,
            manicuristIds: l.staff1Id ? [l.staff1Id] : (r.manicuristIds ?? []),
          };
          w.touched = true;
        } else if (l.staff1Id && (newName || oldName)) {
          // No matching request (e.g. walk-in saved with empty service_requests)
          // — synth one so the book renders this line under the right staff/name.
          w.serviceRequests.push({
            service: (newName || oldName) as Svc,
            manicuristIds: [l.staff1Id],
            clientRequest: false,
          } as SvcReq);
          w.touched = true;
        }

        // Keep the appt's primary column in sync if it was the reassigned staff.
        if (staffChanged && l.staff1Id && w.manicuristId === orig.staff1Id) {
          w.manicuristId = l.staff1Id;
        }
      }

      // ── Lines REMOVED from the ticket ────────────────────────────────────
      //
      // The loop above only ever sees a line that SURVIVED the edit: it diffs
      // each remaining line against what that same line said when the modal
      // opened. Change a service by deleting the row and adding a new one —
      // which looks identical to the person doing it — and there is no
      // surviving line to diff. The removal half was invisible here, and the
      // added half is invisible below, so the booking was never told anything
      // and kept showing the service that was originally booked.
      //
      // Measured over 90 days: ~49 bookings left advertising a service that
      // was never billed while the ticket billed something the booking never
      // learned about. That is the quiet, common half of this bug — quieter
      // than the duplicate slot because nothing looks broken, there is just
      // one block and it is wrong.
      //
      // The other cleanup for a removed line (its completed_services row) runs
      // earlier in doSave and writes straight to the DB; this is the booking
      // half, which nothing did.
      //
      // Two rules keep this from taking the WRONG slot (Karen Boone, ticket
      // #11, 2026-11-24: three Gel Pedicures, two saves in a minute, and MIA —
      // mid-pedicure — fell off the book while an unbacked slot stayed):
      //
      //  1. Delete-then-re-add nets out. A line removed and an equivalent one
      //     (same service, same tech) added back in the same save is a cashier
      //     tidying a line, not a service leaving the visit. The booking is
      //     left alone; the added-lines block below stays count-aware, so it
      //     still adds a slot only if this tech has none.
      //
      //  2. Never remove a slot that has work behind it on someone else's
      //     behalf. The removed line's own tech loses their slot only when
      //     they hold more slots for this service than lines still on the
      //     ticket. Otherwise — or when the tech has no slot at all — the
      //     fallback takes a slot nobody is working (live queue card,
      //     non-voided completed row, or a line still on the ticket). If every
      //     slot is backed, NOTHING is removed: a leftover slot is visible and
      //     one click to delete, a wrongly removed one vanishes silently.
      const netNewLines = new Map<string, number>();
      const lineKey = (name: string, staffId: string | null | undefined) => `${name}|${staffId ?? ''}`;
      for (const l of lines) {
        if (l.kind !== 'service' || l.existingId) continue;
        const name = (l.name ?? '').trim();
        if (!name) continue;
        const k = lineKey(name, l.staff1Id);
        netNewLines.set(k, (netNewLines.get(k) ?? 0) + 1);
      }
      for (const rem of removedServiceLines) {
        const service = (rem.service ?? '').trim();
        if (!service) continue;

        // Rule 1: one re-added equivalent line cancels one removal.
        const k = lineKey(service, rem.staffId);
        const readded = netNewLines.get(k) ?? 0;
        if (readded > 0) {
          netNewLines.set(k, readded - 1);
          continue;
        }

        const apptId = resolveApptId({ queueEntryId: rem.queueEntryId, name: service });
        if (!apptId) continue;
        const w = getWork(apptId);
        if (!w) continue;

        // Rule 2: pick the slot.
        const slotsForService = w.serviceRequests
          .map((r, i) => ({ r, i }))
          .filter(({ r }) => r.service === service);
        let ri = -1;
        if (slotsForService.length > 0) {
          const remainingLinesFor = (staffId: string) =>
            lines.filter(
              (x) => x.kind === 'service' && (x.name ?? '').trim() === service && x.staff1Id === staffId,
            ).length;
          if (rem.staffId) {
            const own = slotsForService.filter(({ r }) => (r.manicuristIds ?? []).includes(rem.staffId as string));
            if (own.length > remainingLinesFor(rem.staffId)) ri = own[0].i;
          }
          if (ri < 0) {
            // Who has work behind this service on this booking. The removed
            // line's own tech is included on purpose: reaching here means
            // their remaining lines already account for every slot they hold.
            const backed = new Set<string>();
            for (const q of state.queue) {
              if (q.originalAppointment?.id !== apptId || !q.assignedManicuristId) continue;
              if ((q.services ?? []).includes(service as Svc)) backed.add(q.assignedManicuristId);
            }
            for (const c of state.completed) {
              if (c.originalAppointmentId !== apptId || c.voided || !c.manicuristId) continue;
              if ((c.services ?? []).includes(service as Svc)) backed.add(c.manicuristId);
            }
            for (const x of lines) {
              if (x.kind === 'service' && (x.name ?? '').trim() === service && x.staff1Id) backed.add(x.staff1Id);
            }
            const free = slotsForService.filter(
              ({ r }) => r.clientRequest !== true && !(r.manicuristIds ?? []).some((id) => backed.has(id)),
            );
            // An unstaffed slot first, then any slot nobody is working.
            const pick = free.find(({ r }) => (r.manicuristIds ?? []).length === 0) ?? free[0];
            if (pick) ri = pick.i;
          }
          if (ri < 0) {
            console.warn(
              `[ticket] removed "${service}" line: every "${service}" slot on booking ${apptId} ` +
              `has work behind it — leaving the booking alone rather than dropping a working tech's slot.`,
            );
            continue;
          }
        }

        const si = w.services.findIndex((sv) => sv === service);
        if (si >= 0) {
          w.services.splice(si, 1);
          w.touched = true;
          // A removal retires the name on purpose, exactly like a rename: the
          // queue entry or completed row may still carry it, and the
          // backed-work guard would otherwise put it straight back.
          w.renamed = true;
        }
        if (ri >= 0) {
          w.serviceRequests.splice(ri, 1);
          w.touched = true;
        }
      }

      // ── Lines ADDED to the ticket ────────────────────────────────────────
      //
      // The other half of delete-and-add, and also a plain add-on rung up at
      // the chair. A brand-new line has no `existingId`, so the diff loop
      // skips it entirely. Resolved through the ticket's own appointment_id —
      // a real link rather than a name guess — so this can only ever touch the
      // booking this ticket is actually for.
      const addedLineApptId =
        ticket.appointmentId && state.appointments.some((a) => a.id === ticket.appointmentId)
          ? ticket.appointmentId
          : null;
      if (addedLineApptId) {
        for (const l of lines) {
          if (l.kind !== 'service' || l.existingId) continue;
          const name = (l.name ?? '').trim();
          if (!name || !l.staff1Id) continue;
          // Already drawn once, in this tech's own add-child block — see
          // ownAddChildBlockId. Adding it to the booking too is the duplicate
          // slot.
          if (ownAddChildBlockId(l.staff1Id, name)) continue;
          const w = getWork(addedLineApptId);
          if (!w) continue;
          // Count-aware: only add what the booking does not already cover for
          // this tech. A second identical service for the SAME tech is a real
          // second slot here (the salon does that), so identity of the slot,
          // not just the name, decides.
          const coveredForStaff = w.serviceRequests.filter(
            (r) => r.service === name && (r.manicuristIds ?? []).includes(l.staff1Id as string),
          ).length;
          const wantedForStaff = lines.filter(
            (x) => x.kind === 'service' && (x.name ?? '').trim() === name && x.staff1Id === l.staff1Id,
          ).length;
          if (coveredForStaff >= wantedForStaff) continue;
          w.services.push(name as Svc);
          w.serviceRequests.push({
            service: name as Svc,
            manicuristIds: [l.staff1Id],
            clientRequest: false,
          } as SvcReq);
          w.touched = true;
        }
      }

      // ── Checkout: trim the booking to what was actually paid for ────────
      // Only when this save is the one closing the ticket. A service still on
      // the booking but on no ticket line was not done (customer changed her
      // mind), and leaving it draws a slot in the book for work that never
      // happened (Megan Smith 2026-10-29: booked Gel Fill + Gel Pedicure, paid
      // only the Gel Fill, Gel Pedicure block stayed on the book).
      //
      // Runs on the same working copy as the renames/adds above, so it sees
      // the booking as this save is about to write it. Deliberately narrow:
      //   • exact link only (ticket.appointmentId), never a name match;
      //   • count-aware: two Pedicures booked, one paid, drops exactly one;
      //   • anything still IN PROGRESS on the floor for this booking is kept;
      //   • never empties a booking (no matching names is not evidence that
      //     nothing was done).
      if (opts.closing && ticket.appointmentId && !ticket.appointmentId.startsWith('walkin:')) {
        const w = getWork(ticket.appointmentId);
        if (w) {
          const covered = new Map<string, number>();
          for (const l of lines) {
            if (l.kind !== 'service') continue;
            const n = (l.name ?? '').trim();
            if (n) covered.set(n, (covered.get(n) ?? 0) + 1);
          }
          for (const q of state.queue) {
            if (q.status !== 'inProgress' || q.originalAppointment?.id !== ticket.appointmentId) continue;
            for (const sv of q.services ?? []) covered.set(sv, (covered.get(sv) ?? 0) + 1);
          }
          const kept: Svc[] = [];
          const dropped: string[] = [];
          for (const sv of w.services) {
            const left = covered.get(sv) ?? 0;
            if (left > 0) { covered.set(sv, left - 1); kept.push(sv); }
            else dropped.push(sv);
          }
          if (dropped.length > 0 && kept.length > 0) {
            console.info(`[ticket] removing unpaid service(s) from booking ${ticket.appointmentId}: ${dropped.join(', ')}`);
            w.services = kept;
            w.touched = true;
            // Intentional drop: a leftover waiting entry may still carry the
            // name, and the backed-work guard would otherwise put it back.
            w.renamed = true;
          }
        }
      }

      // Flush the queue-side renames. Dispatched BEFORE the appointment writes
      // so the queue is never briefly the only place still holding the old
      // name — the window in which the sync effect could act on it.
      for (const [qid, renamed] of queueRenames) {
        // Deliberate rename: opt out of retainBackedServices on the mirror this
        // action runs onto the linked appointment. Without the flag the guard
        // sees the OLD name still backed by its completed_services row and
        // keeps it beside the new one — the Debbie Ma phantom. The appointment
        // side of this rename is written explicitly just below.
        dispatch({
          type: 'UPDATE_CLIENT',
          id: qid,
          updates: { services: renamed.services, serviceRequests: renamed.serviceRequests },
          allowDroppingBackedServices: true,
        });
      }

      for (const [apptId, w] of work) {
        if (!w.touched) continue;
        // Purge any serviceRequests entries whose service is no longer in
        // the touched services[]. Without this, a rename that fell into the
        // "no matching request" push branch above — or a request seeded by
        // a prior drag/synth path we don't own — leaves the old-name entry
        // behind alongside the new one. The appt book renders one block per
        // serviceRequests entry, so the orphan shows up as a phantom block
        // at whatever startTime the stale entry carried (Connie 2026-07-29:
        // stale Manicure/08:00 next to real Gel Manicure/16:45 on TOMMY).
        // reconcileServiceRequests (../../lib/serviceRequests.ts) is
        // count-aware — a plain membership check here would keep every
        // same-named entry regardless of how many services[] actually wants,
        // silently letting an extra one through instead of pruning it.
        const scrubbedRequests = reconcileServiceRequests(w.services, w.serviceRequests);
        const updates: Partial<Appt> = {
          services: w.services,
          service: (w.services[0] ?? '') as Svc,
          serviceRequests: scrubbedRequests,
          manicuristId: w.manicuristId,
        };
        // A rename drops the old name on purpose, so opt out of
        // retainBackedServices — the old name is still backed by its queue
        // entry / completed row and the guard would otherwise keep it beside
        // the new one (Debbie Ma x Brian, 2026-08-05). Gated on `renamed`: a
        // staff-only edit changes no service names and must stay guarded.
        dispatch({
          type: 'UPDATE_APPOINTMENT',
          id: apptId,
          updates,
          allowDroppingBackedServices: w.renamed,
        });
      }
    }

    // In-progress queue sync: when a line's service NAME is changed on an
    // existing in-progress ticket (e.g. customer asks to upgrade Pedicure ->
    // Gel Pedicure), mirror the change onto the matching queue_entries row
    // so the manicurist's BUSY card shows the new service and their
    // total_turns get the delta. Skip lines whose staff also changed —
    // those go through reallocateTurnsForStaffChanges above. Skip if the
    // queue entry no longer exists (already completed) — completed_services
    // path handles that case.
    for (const l of lines) {
      if (l.kind !== 'service' || !l.existingId) continue;
      const orig = originalStaffByItemId.get(l.existingId);
      if (!orig) continue;
      if (orig.staff1Id !== l.staff1Id) continue;
      // Find the queue entry for THIS staff on THIS visit. The ticket_item
      // may carry the bare visit id as queue_entry_id, but the actual
      // queue entry is often a split child (`${visitId}-${staffId}`) or a
      // NESTED split child (`${visitId}-${parentSplit}-${staffId}`) whose
      // parentQueueId points at an intermediate ancestor — NOT the root
      // visit. A naive `q.parentQueueId === visitId` misses those.
      // getVisitId strips down to the leading UUID so both single- and
      // multi-level splits resolve to the same root.
      const visitId = ticket.queueEntryId;
      if (!visitId || !l.staff1Id) continue;
      const entry = state.queue.find(
        (q) =>
          getVisitId(q.parentQueueId ?? q.id) === visitId &&
          q.assignedManicuristId === l.staff1Id,
      );
      if (!entry) continue;
      const oldName = orig.name?.trim();
      const newName = l.name?.trim();
      if (!oldName || !newName || oldName === newName) continue;
      const idx = entry.services.indexOf(oldName as ServiceType);
      if (idx === -1) continue;
      const updatedServices = [...entry.services];
      updatedServices[idx] = newName as ServiceType;
      // Swap only the renamed service's share of the turn, keeping its
      // request rate. Re-summing catalog values here dropped the request
      // half-turn: Maureen x BRIAN, Dip Manicure -> Dip Only at the register,
      // was paid at checkout as a full 1 turn (2026-10-30, ticket #34).
      const req = !!l.isRequested || isRequestOnEntry(entry, oldName);
      const newTurnValue = Math.max(
        0,
        (Number(entry.turnValue) || 0) - serviceTurn(oldName, req) + serviceTurn(newName, req),
      );
      dispatch({
        type: 'UPDATE_CLIENT',
        id: entry.id,
        updates: { services: updatedServices, turnValue: newTurnValue },
      });
    }

    // Removed-line sync: when a line that existed at mount is no longer in
    // `lines`, mirror the removal onto the matching in-progress queue entry.
    // Without this, the existing appendItemsToTicket / reconcile flow re-adds
    // the ticket_item on the next queue tick because the queue entry still
    // lists the service. If the queue entry's services array becomes empty
    // after removal, drop the entry entirely (REMOVE_CLIENT) so the
    // manicurist is no longer marked busy with phantom work. The
    // UPDATE_CLIENT reducer applies the turn-value delta to total_turns;
    // REMOVE_CLIENT alone doesn't, so we explicitly subtract the entry's
    // current turn credit from the assigned manicurist before removing.
    {
      const remainingItemIds = new Set(lines.filter((l) => l.existingId).map((l) => l.existingId as string));
      const visitId = ticket.queueEntryId;
      if (visitId) {
        for (const [itemId, orig] of originalStaffByItemId) {
          if (remainingItemIds.has(itemId)) continue;
          if (!orig.staff1Id || !orig.name) continue;
          // Match via getVisitId so NESTED split children (e.g.
          // `${visit}-${innerParent}-${staffId}`, whose parentQueueId
          // points at the inner split rather than the root visit) still
          // resolve. The previous `q.parentQueueId === visitId` check
          // only caught one level of nesting — split-of-a-split entries
          // sailed past the removed-line sync and kept the service on
          // the queue card forever. Symptom: ticket #2 deleted Z-TEST 2's
          // line but Z-TEST 2's card kept "Pedicure" because their entry
          // was a grandchild of the visit.
          const entry = state.queue.find(
            (q) =>
              getVisitId(q.parentQueueId ?? q.id) === visitId &&
              q.assignedManicuristId === orig.staff1Id,
          );
          if (!entry) continue;
          const oldName = orig.name.trim();
          const idx = entry.services.indexOf(oldName as ServiceType);
          if (idx === -1) continue;
          const updatedServices = [...entry.services];
          updatedServices.splice(idx, 1);
          if (updatedServices.length === 0) {
            const credit = Number(entry.turnValue) || 0;
            if (credit > 0 && entry.assignedManicuristId) {
              const m = state.manicurists.find((mm) => mm.id === entry.assignedManicuristId);
              if (m) {
                dispatch({
                  type: 'UPDATE_MANICURIST',
                  id: m.id,
                  updates: {
                    totalTurns: Math.max(0, (m.totalTurns || 0) - credit),
                    status: m.currentClient === entry.id ? 'available' : m.status,
                    currentClient: m.currentClient === entry.id ? null : m.currentClient,
                  },
                });
              }
            }
            dispatch({ type: 'REMOVE_CLIENT', id: entry.id });
          } else {
            // Take off only the removed service's share (at its request rate
            // if it was one), not a catalog re-sum that would also strip the
            // request discount off every service left on the entry.
            const newTurnValue = Math.max(
              0,
              (Number(entry.turnValue) || 0) - serviceTurn(oldName, isRequestOnEntry(entry, oldName)),
            );
            dispatch({
              type: 'UPDATE_CLIENT',
              id: entry.id,
              updates: { services: updatedServices, turnValue: newTurnValue },
            });
          }
        }
      }
    }

    // Staff-change sync: when an existing line's staff1Id changes (cashier
    // swaps Kayla → Z-TEST 1 on a Gel Pedicure), mirror the swap onto the
    // queue side so:
    //   1. The OLD staff's queue card stops showing the service (the service
    //      is removed from her queue_entry's services array; if that empties
    //      her services, her queue_entry is deleted entirely).
    //   2. The NEW staff's queue card shows the service (added to her existing
    //      queue_entry on this visit, or a synthetic add-child is created if
    //      she didn't have one).
    //
    // Without this block, ticket_items.staff1_id updates via updateOpenTicket
    // but queue_entries stays stale — symptom: ticket #15 swapped Kayla → Z-TEST 1
    // on a Gel Pedicure line, the cashier saw the name flip in the modal, but
    // Kayla's manicurist card kept showing the work and Z-TEST 1's didn't
    // pick it up. Turns also didn't move because reallocateTurnsForStaffChanges
    // only repoints completed_services rows; with no DONE pressed yet there's
    // no row to repoint, so turn credit was stuck on Kayla.
    {
      const visitId = ticket.queueEntryId;
      if (visitId) {
        for (const l of lines) {
          if (l.kind !== 'service' || !l.existingId) continue;
          const orig = originalStaffByItemId.get(l.existingId);
          if (!orig) continue;
          if (orig.staff1Id === l.staff1Id) continue;          // staff unchanged
          const svcName = (l.name ?? orig.name ?? '').trim();
          if (!svcName) continue;

          // 1. Strip the service from the OLD staff's queue_entry.
          if (orig.staff1Id) {
            const oldEntry = state.queue.find(
              (q) =>
                getVisitId(q.parentQueueId ?? q.id) === visitId &&
                q.assignedManicuristId === orig.staff1Id,
            );
            if (oldEntry) {
              const idx = oldEntry.services.indexOf(svcName as ServiceType);
              if (idx !== -1) {
                const remaining = [...oldEntry.services];
                remaining.splice(idx, 1);
                if (remaining.length === 0) {
                  // Old staff had this as her only service on this visit —
                  // delete the queue_entry and free her card.
                  const credit = Number(oldEntry.turnValue) || 0;
                  if (credit > 0 && oldEntry.assignedManicuristId) {
                    const m = state.manicurists.find((mm) => mm.id === oldEntry.assignedManicuristId);
                    if (m) {
                      dispatch({
                        type: 'UPDATE_MANICURIST',
                        id: m.id,
                        updates: {
                          totalTurns: Math.max(0, (m.totalTurns || 0) - credit),
                          status: m.currentClient === oldEntry.id ? 'available' : m.status,
                          currentClient: m.currentClient === oldEntry.id ? null : m.currentClient,
                        },
                      });
                    }
                  }
                  dispatch({ type: 'REMOVE_CLIENT', id: oldEntry.id });
                } else {
                  const newTurnValue = remaining.reduce((sum, sv) => {
                    const cat = state.salonServices.find((s) => s.name === sv);
                    return sum + Number(cat?.turnValue ?? 0);
                  }, 0);
                  dispatch({
                    type: 'UPDATE_CLIENT',
                    id: oldEntry.id,
                    updates: { services: remaining, turnValue: newTurnValue },
                  });
                }
              }
            }
          }

          // 2. Add the service to the NEW staff's queue_entry, or create one.
          if (l.staff1Id) {
            const newEntry = state.queue.find(
              (q) =>
                getVisitId(q.parentQueueId ?? q.id) === visitId &&
                q.assignedManicuristId === l.staff1Id,
            );
            if (newEntry) {
              if (!newEntry.services.includes(svcName as ServiceType)) {
                const next = [...newEntry.services, svcName as ServiceType];
                const newTurnValue = next.reduce((sum, sv) => {
                  const cat = state.salonServices.find((s) => s.name === sv);
                  return sum + Number(cat?.turnValue ?? 0);
                }, 0);
                dispatch({
                  type: 'UPDATE_CLIENT',
                  id: newEntry.id,
                  updates: { services: next as ServiceType[], turnValue: newTurnValue },
                });
              }
              // Flip the new staff's card to busy + point at this entry.
              dispatch({
                type: 'UPDATE_MANICURIST',
                id: l.staff1Id,
                updates: { status: 'busy', currentClient: newEntry.id },
              });
            } else {
              // No existing queue entry for new staff — create an add-child
              // AND explicitly credit the turn. ADD_CLIENT doesn't touch
              // totalTurns (turn credits normally come from COMPLETE_SERVICE
              // or the cashier-add-line credit block at checkout), so without
              // this UPDATE_MANICURIST the swap leaves the new staff missing
              // her credit even though the old staff lost hers. Symptom:
              // ticket #15 swap moved Gel Pedicure to Z-TEST 3 but only the
              // dropdown text changed — old staff's turns went down, Z-TEST 3's
              // didn't go up.
              const addChildId = `${visitId}-add-${l.staff1Id}`;
              const cat = state.salonServices.find((s) => s.name === svcName);
              const turnValueForSvc = Number(cat?.turnValue ?? 0);
              const now = Date.now();
              dispatch({
                type: 'ADD_CLIENT',
                client: {
                  id: addChildId,
                  parentQueueId: visitId,
                  clientName: clientName || ticket.clientName || 'Walk-in',
                  services: [svcName as ServiceType],
                  turnValue: turnValueForSvc,
                  serviceRequests: [],
                  requestedManicuristId: null,
                  isRequested: false,
                  isAppointment: false,
                  assignedManicuristId: l.staff1Id,
                  status: 'inProgress',
                  arrivedAt: now,
                  startedAt: now,
                  completedAt: null,
                  extraTimeMs: 0,
                },
              });
              const newStaff = state.manicurists.find((m) => m.id === l.staff1Id);
              if (newStaff) {
                dispatch({
                  type: 'UPDATE_MANICURIST',
                  id: l.staff1Id,
                  updates: {
                    status: 'busy',
                    currentClient: addChildId,
                    totalTurns: Math.max(0, (newStaff.totalTurns || 0) + turnValueForSvc),
                  },
                });
              }
            }
          }
        }
      }
    }

    // Service-edit sync: reconcile each touched visit's completed_services row
    // against the FINAL line state in the ticket. This is intentionally a
    // reconciliation pass (rebuild from current lines) rather than a diff
    // (compare to originalStaffByItemId) — the diff approach only catches
    // renames of EXISTING lines and silently drops two common edit shapes:
    //   1. Delete the old line + add a new one from the catalog dropdown
    //      (the natural way receptionists "change a service" in the UI).
    //   2. Add an extra line for an additional service performed during
    //      checkout.
    // Reconciling per-visit fixes all four shapes uniformly: rename,
    // R-toggle, removal, addition.
    //
    // Visit attribution is resilient to lines that lack a queue_entry_id
    // (legacy items, manually-added catalog lines): we collect candidate
    // visits from BOTH the original ticket items AND the current lines, and
    // when the ticket touches exactly one visit (the common single-visit
    // case) every service line is attributed to that visit. For multi-visit
    // tickets, lines with their own queue_entry_id map directly; orphaned
    // new lines fall back to staff1Id matching across the candidate set.
    //
    // Turn-value math (mirrors MultiServiceAssign):
    //   - non-request service     => contributes its full catalog turnValue
    //   - client-requested service => contributes 1 if Combo, 0.5 otherwise
    // We bypass dispatch UPDATE_COMPLETED + reducer + trackSave because the
    // ticket_items write above sets isApplyingRemoteRef.current and the sync
    // effect would skip the completed_services flush. Writing directly to
    // Supabase ensures the change lands; realtime then echoes back into
    // state.completed via REMOTE_COMPLETED_UPSERT for the UI.

    function visitIdOf(qid: string | null | undefined): string | null {
      if (!qid) return null;
      return qid.includes('#') ? qid.split('#')[0] : qid;
    }

    // Collect every visit ID this ticket might touch, from the original
    // items + the current lines + the ticket header. Then resolve each to
    // an actual state.completed entry. If a candidate id doesn't resolve
    // directly (e.g. ticket.queueEntryId is the parent UUID of a SPLIT
    // visit while completed_services has child rows), also accept any
    // entry whose id starts with the candidate — that gathers the children.
    const candidateIds = new Set<string>();
    for (const orig of originalStaffByItemId.values()) {
      const v = visitIdOf(orig.queueEntryId);
      if (v) candidateIds.add(v);
    }
    for (const l of lines) {
      if (l.kind !== 'service') continue;
      const v = visitIdOf(l.queueEntryId);
      if (v) candidateIds.add(v);
    }
    const ticketVisit = visitIdOf(ticket.queueEntryId);
    if (ticketVisit) candidateIds.add(ticketVisit);

    type CandidateEntry = (typeof state.completed)[number];
    const candidateEntries: CandidateEntry[] = [];
    const seenEntryIds = new Set<string>();
    for (const cid of candidateIds) {
      for (const e of state.completed) {
        if (seenEntryIds.has(e.id)) continue;
        if (e.id === cid || e.id.startsWith(`${cid}-`)) {
          candidateEntries.push(e);
          seenEntryIds.add(e.id);
        }
      }
    }

    type Bucket = { entry: CandidateEntry; services: ServiceType[]; requested: ServiceType[] };
    const bucketByEntry = new Map<string, Bucket>();
    for (const e of candidateEntries) {
      bucketByEntry.set(e.id, { entry: e, services: [], requested: [] });
    }

    // Lines that landed on a finished entry by staff match rather than by their
    // own queue_entry_id. Their ticket_items row is re-pointed at that entry
    // after the reconcile; see the block after this loop.
    const relinks: Array<{ lineIdx: number; itemId: string; entryId: string; slot: number }> = [];

    // Lines whose work a LIVE queue entry on this visit still owns, keyed by
    // line index → that entry's id. A service added for a tech who already
    // pressed DONE gets its own card (`${visit}-add-${staff}`). That card is
    // the record of the work: it counts toward turns while live and writes
    // its own History entry on DONE. Folding the same line into the tech's
    // FINISHED entry as well recorded the service twice and credited it twice
    // (Z-TEST #1 2026-12-12: Pedicure entry became Pedicure + Manicure at 1.5,
    // then DONE on the Manicure card added a second Manicure entry at 0.5).
    // Lines carry the bare visit id, never the `-add-` id, so the claim is by
    // tech + service name. Walk newest-first so a repeat of a service the
    // finished entry already had leaves the older line on that entry.
    const deferredLines = new Map<number, string>();
    {
      const visitRoots = new Set([...candidateIds].map((c) => getVisitId(c)));
      const claims: Array<{ key: string; entryId: string }> = [];
      const claimedIds = new Set<string>();
      for (const q of state.queue) {
        if (!q.assignedManicuristId) continue;
        const isAdd = q.id.includes('-add-');
        // A live History entry under the card's id means the card is
        // finished — except for an add card. Its entry is written by the
        // save that created it, while the card is still live, so having one
        // says nothing. Treating it as finished let the NEXT save fold the
        // added service into the tech's first entry too (Z-TEST 2026-12-12:
        // second Pedicure → first entry Pedicure + Pedicure at 2 turns, plus
        // the add entry: 3+ turns for 2 services).
        // A VOIDED entry never means finished: the add card id is reused when
        // an added service is removed and another is added for the same tech
        // (Z-TEST 2026-12-12: Manicure removed, Gel Manicure added).
        if (!isAdd && state.completed.some((c) => c.id === q.id && !c.voided)) continue;
        if (!visitRoots.has(getVisitId(q.parentQueueId ?? q.id))) continue;
        claimedIds.add(q.id);
        for (const s of q.services) claims.push({ key: `${q.assignedManicuristId}|${s}`, entryId: q.id });
      }
      // An add card already DONE is gone from the queue but its entry is
      // still the record of that service. Keep claiming its lines, or the
      // next save after DONE folds them onto the tech's first entry.
      for (const c of state.completed) {
        if (c.voided || !c.id.includes('-add-') || claimedIds.has(c.id)) continue;
        if (!c.manicuristId || !visitRoots.has(getVisitId(c.id))) continue;
        for (const s of c.services) claims.push({ key: `${c.manicuristId}|${s}`, entryId: c.id });
      }
      for (let i = lines.length - 1; i >= 0 && claims.length > 0; i--) {
        const l = lines[i];
        if (l.kind !== 'service' || !l.staff1Id) continue;
        const at = claims.findIndex((c) => c.key === `${l.staff1Id}|${l.name.trim()}`);
        if (at === -1) continue;
        deferredLines.set(i, claims[at].entryId);
        claims.splice(at, 1);
      }
      // A renamed added service no longer matches its card by name (Z-TEST
      // 2026-12-12: added line switched Pedi & Mani → Pedicure; the add
      // entry kept Pedi & Mani and the line was welded onto the first
      // Pedicure entry too: 3.5 turns for 2 services). For each tech with a
      // card slot still unclaimed, the tech's finished entries take the lines
      // that match them (oldest first); a line left over is the renamed one
      // and goes to the card.
      if (claims.length > 0) {
        const finishedLeft = new Map<string, string[]>();
        for (const c of state.completed) {
          if (c.voided || c.id.includes('-add-') || !c.manicuristId) continue;
          if (!visitRoots.has(getVisitId(c.id))) continue;
          const list = finishedLeft.get(c.manicuristId) ?? [];
          list.push(...c.services);
          finishedLeft.set(c.manicuristId, list);
        }
        const leftover: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          if (l.kind !== 'service' || !l.staff1Id || deferredLines.has(i)) continue;
          if (!claims.some((c) => c.key.startsWith(`${l.staff1Id}|`))) continue;
          const left = finishedLeft.get(l.staff1Id) ?? [];
          const at = left.indexOf(l.name.trim());
          if (at !== -1) { left.splice(at, 1); continue; }
          leftover.push(i);
        }
        for (const i of leftover.reverse()) {
          const at = claims.findIndex((c) => c.key.startsWith(`${lines[i].staff1Id}|`));
          if (at === -1) continue;
          deferredLines.set(i, claims[at].entryId);
          claims.splice(at, 1);
        }
      }
    }

    // Attribute each surviving service line to one bucket.
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const l = lines[lineIdx];
      if (l.kind !== 'service') continue;
      const name = l.name.trim();
      if (!name) continue;
      // A claimed line belongs to its add card. When the card's entry is
      // already a bucket, record it there (and only there), so later saves
      // keep that entry in step; otherwise its entry is written below.
      if (deferredLines.has(lineIdx)) {
        const own = bucketByEntry.get(deferredLines.get(lineIdx)!);
        if (own) {
          own.services.push(name as ServiceType);
          if (l.isRequested) own.requested.push(name as ServiceType);
        }
        continue;
      }

      let target: Bucket | undefined;
      const lineVisit = visitIdOf(l.queueEntryId);
      // An id hit only counts when the row belongs to the line's own tech. A
      // cashier-added line is stored under the bare visit id (`${visit}#1`),
      // which is ALSO the first tech's row id, so an id-only match welded the
      // added tech's service onto the first tech's History row and credited
      // it twice (Simran #61, 2026-10-30: MIA's added Gel Pedicure landed on
      // JOE's Gel Manicure row as well as MIA's own). On a staff mismatch,
      // fall through to the staff-matched branches below.
      const idHit = lineVisit ? bucketByEntry.get(lineVisit) : undefined;
      // A line bound to its OWN live queue entry (an added service the tech
      // is still doing) belongs to that entry, not to a finished History row.
      // Its row is written when that entry hits DONE. Folding it into the
      // finished row as well recorded the service twice and credited its
      // turn twice (Jill × JOE, 2026-11-02: an added Manicure in progress as
      // `${visit}-mani-17` was also merged into JOE's finished Pedicure row,
      // so that row became Pedicure + Manicure = 1.5 and JOE showed 2 turns).
      if (
        !idHit &&
        l.queueEntryId &&
        state.queue.some((q) => q.id === l.queueEntryId && !state.completed.some((c) => c.id === q.id))
      ) {
        continue;
      }
      if (idHit &&(!l.staff1Id || !idHit.entry.manicuristId || idHit.entry.manicuristId === l.staff1Id)) {
        target = idHit;
      } else if (
        candidateEntries.length === 1 &&
        (!l.staff1Id || candidateEntries[0].manicuristId === l.staff1Id)
      ) {
        // Single-visit ticket AND this line's staff matches the only
        // completed entry's manicurist (or the line has no staff — legacy /
        // manual-add path): safe to attribute every line to that one bucket.
        //
        // CRITICAL: the staff-match guard is what keeps a multi-staff visit
        // from welding sibling staff's services into the first manicurist's
        // history row. Pre-2026-05-28 this branch attributed EVERY ticket
        // line to the single candidate regardless of staff. When a multi-
        // staff visit had only ONE staff DONE'd so far (very common — staff
        // finish at different times), candidateEntries.length was still 1,
        // every ticket line — including the other staff's lines — got
        // pushed into the first staff's bucket, and the UPDATE below wrote
        // `services = [all staff's services]` and `turn_value = sum of all
        // base turns` to that one row. Hit Rebecca/Macy (turn=5), Janice/
        // Kimberly (turn=3, services welded), Tiffany 3/Macy (turn=2)
        // 2026-05-27. Now lines whose staff differs from the single
        // candidate fall through to the staff-match branch below (or end
        // up handled as a new-staff auto-credit later in doSave).
        target = bucketByEntry.get(candidateEntries[0].id);
      } else if (l.staff1Id) {
        // Multi-visit ticket with a line that lacks its own visit binding —
        // best-effort match by staff. Picks the first candidate whose
        // manicurist matches; if several do, this collapses them onto the
        // earliest. Acceptable for the rare manual-add-after-split path.
        // Prefer the entry that already lists this service: once an add card
        // is DONE the tech has two entries on the visit, and the first-match
        // rule put the added service back on the finished one too.
        const mine = candidateEntries
          .map((e) => bucketByEntry.get(e.id))
          .filter((b): b is Bucket => !!b && b.entry.manicuristId === l.staff1Id);
        target = mine.find((b) => b.entry.services.includes(name as ServiceType)) ?? mine[0];
      }
      if (!target) continue;
      // A line with no tech is unassigned work. It may stay on an entry that
      // already lists it (legacy lines saved before techs were required), but
      // it must never be ADDED to someone's finished entry. Z-TEST 2026-12-12
      // (#1, Z-TEMPS): Manicure saved with no tech was welded onto Z-TEMPS's
      // finished Pedicure; reopening the ticket then refilled a second
      // Manicure line for Z-TEMPS from that entry, and picking the tech on the
      // first line left two.
      if (!l.staff1Id && !target.entry.services.includes(name as ServiceType)) continue;
      target.services.push(name as ServiceType);
      if (l.isRequested) target.requested.push(name as ServiceType);
      const itemId = savedItemIdByLine[lineIdx];
      if (
        target !== idHit &&
        itemId &&
        l.staff1Id &&
        target.entry.manicuristId === l.staff1Id &&
        // `-add-` ids are barred from ticket_items; add_child_price_cents
        // already prices those entries by name.
        !target.entry.id.includes('-add-')
      ) {
        relinks.push({ lineIdx, itemId, entryId: target.entry.id, slot: target.services.length - 1 });
      }
    }

    // Point each staff-matched line at the finished entry it was folded into.
    //
    // The loop above adds the line's service NAME to the tech's History entry,
    // and that UPDATE makes the DB re-price the entry. But pricing only sums
    // ticket lines whose queue_entry_id IS the entry's id, and a line added
    // after the tech pressed DONE is stored under the bare visit id. So the
    // name landed on the board and the money didn't. (Veronica × MIA, #63
    // 2026-12-10: Kid's Gel Polish Hand $20 added at 6:26 PM, two minutes after
    // MIA's DONE; her entry listed both services but stayed at $10.) The
    // add-on fallback can't catch it either: it only prices entries that have
    // no exact line, and MIA's entry already had the $10 one.
    //
    // uniq_ticket_items_per_entry allows one line per (ticket, qid), and the
    // entry's original line already holds the bare entry id, so use the
    // per-service slot form `${entry.id}#svc<i>`. Pricing strips the `#…`
    // tail. Changing queue_entry_id fires the ticket_items reprice trigger.
    if (relinks.length > 0) {
      const usedQids = new Set(
        saved.items.map((it) => it.queueEntryId).filter((q): q is string => !!q),
      );
      const qidByLine = new Map<number, string>();
      for (const r of relinks) {
        let n = Math.max(1, r.slot);
        while (usedQids.has(`${r.entryId}#svc${n}`)) n++;
        const qid = `${r.entryId}#svc${n}`;
        usedQids.add(qid);
        const { error: rErr } = await supabase
          .from('ticket_items')
          .update({ queue_entry_id: qid })
          .eq('id', r.itemId)
          .eq('ticket_id', ticket.id);
        if (rErr) {
          console.error('[ticket modal] re-link added line to History entry failed:', rErr.message);
          continue;
        }
        qidByLine.set(r.lineIdx, qid);
      }
      // Keep the draft in step so the next save in this modal sees the link
      // (and its idHit path) instead of the bare visit id.
      if (qidByLine.size > 0) {
        const relinkedIds = new Map<string, string>();
        for (const [i, qid] of qidByLine) relinkedIds.set(savedItemIdByLine[i] as string, qid);
        setLines((prev) => prev.map((l, i) => {
          const id = l.existingId ?? savedItemIdByLine[i];
          const qid = id ? relinkedIds.get(id) : undefined;
          return qid ? { ...l, queueEntryId: qid } : l;
        }));
      }
    }

    // Stable string key for shallow array equality — services/requested are
    // order-sensitive in the reducer, so we DON'T sort here.
    const arrKey = (a: readonly string[]) => JSON.stringify(a);

    for (const [, bucket] of bucketByEntry) {
      const { entry, services: newServices, requested: newRequested } = bucket;
      // Don't blank out a row if every line for this visit was trashed —
      // that's almost certainly a mid-edit mistake. Use History → Void to
      // wipe a visit intentionally.
      if (newServices.length === 0) continue;
      const sameServices = arrKey(entry.services) === arrKey(newServices);
      const sameRequested =
        arrKey(entry.requestedServices ?? []) === arrKey(newRequested);
      if (sameServices && sameRequested) continue;

      const newTurnValue = newServices.reduce((sum, name) => {
        const svc = state.salonServices.find((s) => s.name === name);
        const base = svc?.turnValue ?? 0;
        if (base === 0) return sum;
        if (newRequested.includes(name)) {
          return sum + (svc?.category === 'Combo' ? 1 : 0.5);
        }
        return sum + base;
      }, 0);

      const turnDelta = newTurnValue - entry.turnValue;
      // Mirror the per-manicurist totalTurns delta into LOCAL state so
      // syncManicurists doesn't race the DB-side update below. Without
      // this dispatch, any unrelated UPDATE_MANICURIST that fires between
      // now and the realtime echo can upload stale total_turns and
      // overwrite the credit we just wrote to DB.
      if (turnDelta !== 0 && entry.manicuristId) {
        const eMid = entry.manicuristId;
        const localCur = Number(
          state.manicurists.find((mm) => mm.id === eMid)?.totalTurns ?? 0,
        );
        dispatch({
          type: 'UPDATE_MANICURIST',
          id: eMid,
          updates: { totalTurns: Math.max(0, localCur + turnDelta) },
        });
      }

      void (async () => {
        const { error } = await supabase.from('completed_services').update({
          services: newServices,
          service: newServices[0] ?? '',
          requested_services: newRequested,
          turn_value: newTurnValue,
          is_requested: newRequested.length > 0,
          edited: true,
        }).eq('id', entry.id);
        if (error) {
          console.error('[ticket modal] completed_services sync failed:', error.message);
          return;
        }
        // The turn_value write above already moved this manicurist's derived
        // total — a row trigger on completed_services recomputes it from the
        // source tables in the same transaction. Re-assert it explicitly so
        // the queue card / staff portal converge immediately; idempotent.
        // (2026-05-31 audit N31-H2; delta arithmetic removed 2026-08-27, it
        // would now double-apply on top of the trigger — see syncTurnTotal.)
        if (turnDelta !== 0 && entry.manicuristId) {
          await syncTurnTotal(entry.manicuristId);
        }
      })();
    }

    // Persist a completed_services row (and, where earned, a turn credit) for
    // service lines added during checkout for a staff who isn't already part
    // of the visit's completed_services buckets. The bucket recompute above
    // handles additions for staff who ARE part of the visit (their bucket
    // gets the new service + recomputed turn value with delta applied). For a
    // brand-new staff on this visit (Kayla added by the cashier even though
    // she wasn't in the queue for this client), no bucket exists, so we
    // persist a fresh completed_services row here so History / the staff
    // portal / the blueprint all agree.
    //
    // This MUST run even for a zero-turn service (Nail Art, Eyebrows, a
    // Polish Change, any A-La-Carte / Wax / Kids item). It used to `continue`
    // on `baseTurns <= 0`, which meant a $8 Nail Art rung up for a second
    // tech at checkout was charged on the ticket but never reached the board
    // — no History row, nothing on the portal, portal < blueprint (Lily ×
    // CHRISTINA, 2026-08-29 #91). The turn credit is still gated on
    // `turnValue > 0`; only the row write is unconditional.
    const bucketStaffIds = new Set<string>();
    for (const [, bucket] of bucketByEntry) {
      if (bucket.entry.manicuristId) bucketStaffIds.add(bucket.entry.manicuristId);
    }
    const visitForAdds = ticketVisit ?? (candidateEntries[0]?.id ? visitIdOf(candidateEntries[0].id) : null);
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const l = lines[lineIdx];
      if (l.kind !== 'service') continue;
      // Existing lines were credited at the original assignment time.
      if (l.existingId) continue;
      if (!l.staff1Id || !l.name.trim()) continue;
      const addEntryId = visitForAdds
        ? `${visitForAdds}-add-${l.staff1Id}`
        : `${ticket.id}-add-${l.staff1Id}`;
      // If this staff already has a bucket, the recompute above already
      // adjusted their total_turns by the correct delta — unless the line was
      // held back for this tech's own add card (deferredLines). Then nothing
      // above recorded it, and the card's History entry is written here, the
      // same as for a tech new to the visit. Writing it now (not only on DONE)
      // keeps it when the ticket is closed before the card is: checkout
      // removes the card without completing it (Veronica × MIA #63 shape).
      if (bucketStaffIds.has(l.staff1Id) && deferredLines.get(lineIdx) !== addEntryId) continue;
      const svc = state.salonServices.find((s) => s.name === l.name.trim());
      const baseTurns = Number(svc?.turnValue ?? 0);
      // Mirror the request-half-credit rule used in MultiServiceAssign and
      // the bucket recompute: a requested service for a specific staff
      // earns Combo=1 / non-Combo=0.5; otherwise it earns the full
      // catalog turnValue. A zero-turn service earns nothing regardless of
      // the request flag.
      const turnValue = baseTurns <= 0
        ? 0
        : l.isRequested
          ? (svc?.category === 'Combo' ? 1 : 0.5)
          : baseTurns;
      // Use the SAME deterministic id as the synthetic add-child queue
      // entry created by ensureManicuristBusyForAddedLine
      // (`${visit}-add-${staff}`). When the manicurist later hits DONE,
      // the reducer's COMPLETE_SERVICE writes a completed_services row
      // keyed on the queue entry's id; if we use a timestamp-suffixed id
      // here, that later write inserts a SECOND row for the same
      // (visit, staff, service) and History double-counts the turn.
      // Symptom: Lauren × Tommy × Manicure showed twice in History on
      // ticket #32, 2026-05-21.
      const newEntryId = addEntryId;
      // The add card can hold several services (a second line for the same
      // tech appends to it). Record them all on the one History entry, at the
      // card's turn value, so the entry matches what DONE would write; a
      // second line's upsert below is then a no-op instead of a lost service.
      const addCard = state.queue.find((q) => q.id === newEntryId);
      const rowServices = addCard && addCard.services.length > 0 ? addCard.services : [l.name];
      const rowTurnValue = addCard
        ? rowServices.reduce((sum, n) => sum + serviceTurn(n, n === l.name.trim() && !!l.isRequested), 0)
        : turnValue;
      // If a row with this id already exists in local state, the turn has
      // already been credited (either by a prior Save whose realtime echo
      // has landed, or by a COMPLETE_SERVICE that beat this save). Skip
      // to avoid double-incrementing the manicurist's total_turns.
      //
      // A VOIDED row under this id is a removed earlier add for the same tech,
      // not a credit: write over it (voided → false, new services) instead of
      // skipping, or the new service never reaches History. It also stops the
      // voided row from hiding the live card in turn_total_for, which skips a
      // queue entry whose id has ANY completed row.
      const priorRow = state.completed.find((c) => c.id === newEntryId);
      if (priorRow && !priorRow.voided) continue;
      const overwriteVoided = !!priorRow?.voided;
      const nowIso = new Date().toISOString();

      const lStaffId = l.staff1Id;
      // Dispatch the turn credit LOCALLY first so state.manicurists reflects
      // the new total before the async DB writes happen. Without this, the
      // direct supabase update below races with syncManicurists (which
      // uploads the local manicurist row whenever it changes for an
      // unrelated reason). The local-then-DB ordering keeps both sides
      // converged on the correct total even if the realtime echo arrives
      // late, and the card shows the credited turn immediately instead of
      // waiting for a round-trip. A zero-turn service skips this entirely —
      // there is no credit to make and no manicurists row to touch.
      const localCurrentTurns = Number(
        state.manicurists.find((mm) => mm.id === lStaffId)?.totalTurns ?? 0,
      );
      // A live add card already counts toward this tech's turns, and the row
      // below takes the card's id (recomputeTotalTurns counts one id once), so
      // adding turnValue on top would double the total until the next resync.
      if (turnValue > 0 && !addCard) {
        dispatch({
          type: 'UPDATE_MANICURIST',
          id: lStaffId,
          updates: { totalTurns: localCurrentTurns + turnValue },
        });
      }

      // Upsert (ignoring duplicates) a completed_services row so reports
      // and History reflect this manually-added work. We use upsert with
      // ignoreDuplicates rather than insert so a duplicate PK from a
      // rapid double-Save (before the realtime echo has updated
      // state.completed) is a harmless no-op instead of an error log.
      // Subsequent saves take the existingId / state.completed early-exit
      // branches and don't reach this code.
      //
      // AWAITED, not fire-and-forget: runProcess calls closeTicket()
      // immediately after doSave() returns, and the tickets→closed trigger
      // sync_completed_service_prices reprices this row from the ticket
      // line via add_child_price_cents. If the row isn't in the DB yet when
      // close fires, price_cents stays null and the portal falls back to a
      // render-time remainder. Awaiting the insert closes that window.
      //
      // original_appointment_id points at the synthetic add-child book
      // block (`walkin:${visit}-add-${staff}`) that
      // ensureManicuristBusyForAddedLine created. The checkout add-child
      // sweep promotes that block to a completed placement instead of
      // deleting it (see runProcess), so the History row and book slot
      // line up 1:1.
      const { error: csErr } = await supabase.from('completed_services').upsert({
        id: newEntryId,
        client_name: clientName || ticket.clientName || 'Walk-in',
        manicurist_id: l.staff1Id,
        manicurist_name: l.staff1Name,
        manicurist_color: l.staff1Color,
        service: rowServices[0],
        services: rowServices,
        requested_services: l.isRequested ? [l.name] : [],
        turn_value: rowTurnValue,
        is_appointment: false,
        is_requested: !!l.isRequested,
        edited: true,
        voided: false,
        original_appointment_id: `walkin:${newEntryId}`,
        started_at: nowIso,
        completed_at: nowIso,
      }, { onConflict: 'id', ignoreDuplicates: !overwriteVoided });
      if (csErr) {
        console.error('[ticket modal] completed_services upsert for added line failed:', csErr.message);
        // The completed_services row is best-effort for reports — fall
        // through and still attempt the turn credit so the cashier
        // doesn't lose the count on a schema mismatch / RLS edge case.
      }
      if (addCard) {
        // Let the DB re-derive the total from queue + History (see above).
        void syncTurnTotal(lStaffId);
        continue;
      }
      if (turnValue <= 0) continue;

      void (async () => {
        // Write the EXACT post-dispatch value, not (current + turnValue).
        // syncManicurists may have already uploaded localCurrentTurns +
        // turnValue by the time this runs, so re-fetching and adding
        // turnValue again double-credits. The dispatch above and this
        // write must converge on the same value: localCurrentTurns +
        // turnValue. Idempotent if syncManicurists fires in between.
        //
        // ERROR HANDLING: if this write fails (network blip, RLS denial,
        // anything), the local dispatch above already credited the turn so
        // the UI shows it — but the DB does not. On next reload or realtime
        // echo the credit would vanish and the cashier would think the app
        // ate it. We compensate by dispatching a matching subtract back off
        // localCurrentTurns + turnValue → localCurrentTurns (the value we
        // captured before the dispatch), and surface a setError so the
        // cashier knows to retry. The setError is the same mechanism used
        // by the rest of handleSave for save-level errors.
        const { error: mUpErr } = await supabase
          .from('manicurists')
          .update({ total_turns: localCurrentTurns + turnValue })
          .eq('id', lStaffId);
        if (mUpErr) {
          console.error(
            '[ticket modal] manicurists turn write for added line failed:',
            mUpErr.message,
          );
          dispatch({
            type: 'UPDATE_MANICURIST',
            id: lStaffId,
            updates: { totalTurns: localCurrentTurns },
          });
          setError(
            `Couldn't credit ${l.staff1Name ?? 'manicurist'}'s turn — check connection and retry.`,
          );
        }
      })();
    }

    onChanged?.(saved);
    return saved;
  }

  // ─── Process Ticket ───────────────────────────────────────────────────────
  // Validates, then either processes immediately or — for a discounted
  // ticket — opens a receptionist PIN gate first (mirrors the void flow) so
  // the Sales report can show who applied the discount. The gate's onConfirm
  // calls runProcess with the captured receptionist id; the no-discount path
  // calls it directly with null.
  function handleProcess() {
    setError(null);
    if (lines.length === 0) { setError('Add at least one item.'); return; }
    if (isUnlinked) {
      const services = lines.filter((l) => l.kind === 'service');
      if (services.length > 0) {
        setMissingTech({ names: services.map((l) => l.name.trim()), action: 'queue' });
        return;
      }
    }
    // Block checkout if any service line is still unassigned. Cashier needs
    // to know who to credit before money changes hands.
    const unassignedServices = lines.filter((l) => l.kind === 'service' && !l.staff1Id);
    if (unassignedServices.length > 0) {
      setMissingTech({ names: unassignedServices.map((l) => l.name.trim()), action: 'pay' });
      return;
    }
    // Zero-balance tickets (fully discounted / comped) can be processed
    // without a payment row — skip the "add a payment" guard when the total
    // is $0. The amount-match check below naturally passes (0 === 0).
    if (totalCents > 0 && pending.length === 0) { setError('Add a payment first.'); return; }
    if (Math.abs(pendingPaidCents - totalCents) > 0) {
      setError(`Payments ${formatMoneyCents(pendingPaidCents)} ≠ total ${formatMoneyCents(totalCents)}.`);
      return;
    }
    if (hasAnyDiscount) {
      setShowDiscountGate(true);
      return;
    }
    void runProcess(null);
  }

  async function runProcess(discountedByReceptionistId: string | null) {
    setError(null);
    // Block an over-balance gift redemption before anything is committed.
    setBusy('processing');
    const giftErr = await giftOverdraftError();
    if (giftErr) { setBusy('idle'); setError(giftErr); return; }
    // Save edits first so payment is captured against current totals.
    const saved = await doSave({ closing: true });
    if (!saved) return;

    setBusy('processing');
    const shift = await fetchOpenShift();
    if (!shift) {
      setError('No shift is open. Open a shift before processing tickets.');
      setBusy('idle');
      return;
    }
    const closingPayments: ClosingPaymentInput[] = pending.map((p) => {
      const amt = parseDollarsToCents(p.amountInput);
      const tendered = p.tenderedInput ? parseDollarsToCents(p.tenderedInput) : undefined;
      return {
        method: p.method,
        amountCents: amt,
        tenderedCents: tendered,
        changeCents: tendered !== undefined && tendered > amt ? tendered - amt : 0,
        giftCardCode: p.giftCardCode,
      };
    });
    const closed = await closeTicket({
      ticketId: ticket.id,
      shiftId: shift.id,
      payments: closingPayments,
      discountedByReceptionistId,
    });
    setBusy('idle');
    if (!closed) {
      setError('Could not process ticket — try again.');
      return;
    }
    // ── The closed ticket is now the final authority on turn credit ─────────
    // Runs AFTER the close succeeds, so a failed payment never rewrites credit.
    // Only repoints rows it can pair by exact queue-entry id; anything it
    // cannot pair is reported, never guessed (see the long note on
    // reconcileTurnCreditToTicketLines — guessing is what forced the
    // 2026-06-19 revert). Not awaited into the payment path: a reconcile
    // failure must not block a completed sale.
    //
    // Rows completed by THIS checkout may not have synced yet and will simply
    // land in `unpaired`. That is harmless — they were just credited from the
    // queue entry's own assignedManicuristId moments ago, so they are already
    // correct. The case this exists for (a wrong DONE press earlier in the
    // day) has long since been persisted and pairs fine.
    void reconcileTurnCreditToTicketLines(lines).then((report) => {
      for (const c of report.corrected) {
        console.warn(
          `[ticket] turn credit corrected to the receipt: ${c.serviceName} ` +
          `(${c.queueEntryId}) ${c.fromStaffName} → ${c.toStaffName}, ${c.turnValue} turn(s)`,
        );
      }
      for (const u of report.unpaired) {
        console.warn(
          `[ticket] turn credit UNVERIFIED for ${u.serviceName} (${u.queueEntryId}, ` +
          `receipt says ${u.staffName}): no turn record at that id — left untouched, needs review`,
        );
      }
      if (report.corrected.length > 0 || report.unpaired.length > 0) {
        setCreditNotice({ corrected: report.corrected.length, unpaired: report.unpaired.length });
      }
    });
    // Flip the linked appointment (if any) to 'completed' so the appointment
    // book turns the block dark gray. Per user request 2026-05-22, this is
    // the ONLY place that flips appt → 'completed' — COMPLETE_SERVICE leaves
    // it alone so the block stays light gray until payment is processed.
    //
    // Lookup strategy (refresh-safe):
    //   1. Direct id link via state.completed[].originalAppointmentId. This
    //      only works in the same session before refresh because the field
    //      is not persisted to the DB.
    //   2. Fallback: name match against today's appts. Same defensive
    //      heuristic used by awaitingPaymentApptIds in AppointmentBookView.
    //      This is what makes self-darken survive page refreshes.
    {
      // Darken the linked appointment block by EXACT appointment id only —
      // never by client name. The authoritative path is now the DB trigger
      // `tickets_complete_appointment_on_close`, which flips the appointment by
      // its id when this ticket closes (works on every device, survives
      // refresh). This client dispatch is just instant local feedback on the
      // paying device. The ticket's appointment_id is kept reliably populated by
      // the continuous backfill in syncQueue.
      //
      // The old name-match fallback was removed deliberately: when two same-name
      // clients shared a tech (e.g. a mother and daughter booked under one name,
      // same service, same manicurist) it darkened BOTH blocks on a single
      // payment. Keying strictly by id darkens only the booking that was paid.
      const apptIdsToComplete = new Set<string>();
      if (ticket.appointmentId) {
        apptIdsToComplete.add(ticket.appointmentId);
      }
      if (ticket.queueEntryId) {
        const vId = ticket.queueEntryId;
        // Darken EVERY service block on this visit, not just the bare-visit
        // row. On a multi-tech / split visit each child completes under its own
        // id (`${visit}-mani-X`, `${visit}-waiting`, `${visit}-add-X`) and
        // carries its own originalAppointmentId; collecting only the bare-visit
        // row left the other techs' blocks light (Maddie/Sam #61). Sweep every
        // completed row belonging to this visit so all blocks darken together.
        for (const c of state.completed) {
          if ((c.id === vId || c.id.startsWith(`${vId}-`)) && c.originalAppointmentId) {
            apptIdsToComplete.add(c.originalAppointmentId);
          }
        }
      }
      for (const id of apptIdsToComplete) {
        dispatch({
          type: 'UPDATE_APPOINTMENT',
          id,
          updates: { status: 'completed' },
        });
      }
    }
    // Auto-finalize: any manicurist still pointing at this visit needs to be
    // FINALIZED (turn credit + completed_services row), not just cleared.
    //
    // Pre-2026-05-27 this branch only flipped state.manicurists to
    // available, which is why every closed ticket where the manicurist
    // never pressed DONE silently lost its history row + turn credit when
    // the auto-sync trigger recomputed total_turns from a history that was
    // missing the entry. That bug ate Brian/Christina/Joe/Katelyn/Macy/
    // Tammy/Tommy's numbers on 2026-05-27.
    //
    // Complete by TICKET LINE, not by walking manicurist.currentClient.
    // Each service line's queueEntryId is fixed at line-creation time and
    // is exactly what the receipt shows (see resolveApptId / ticket_items
    // above) — but currentClient is a single mutable pointer per manicurist
    // that reassignment (ASSIGN_CLIENT's orphan-prevention, re-assigning a
    // split child, etc.) can silently redirect onto a DIFFERENT split
    // child. Walking currentClient then completes/credits whatever it
    // happens to be pointing at instead of what's actually on the receipt.
    // Confirmed root cause of Maggie x Tommy/Kelly (2026-08-12): Tommy's
    // currentClient pointer drifted onto Kelly's split-child card, so
    // checkout completed and credited HER Gel Pedicure to him while his own
    // entry sat orphaned in the queue and never completed at all. Pinning
    // completion to each line's own queueEntryId (and crediting that
    // entry's own assignedManicuristId, via COMPLETE_SERVICE's existing
    // "credit follows the assigned tech" logic) makes checkout immune to
    // pointer drift — it always closes out exactly what's on the receipt.
    //
    // Two cases per distinct queueEntryId on the ticket's service lines:
    //   - a real queue entry (bare visit id or a split-and-assign child):
    //     dispatch COMPLETE_SERVICE with that entry's assignedManicuristId
    //     AND the queueEntryId itself, so the reducer resolves the entry
    //     directly instead of via currentClient. Idempotent at the PK
    //     layer, so if the manicurist already pressed DONE manually (entry
    //     no longer in state.queue) this is just a no-op.
    //   - `${visitId}-add-…` (cashier-added synthetic add-child): its
    //     completed_services row was already written by doSave (keyed
    //     `${visit}-add-${staff}`, priced from the bare-visit ticket line by
    //     add_child_price_cents), so a COMPLETE_SERVICE here would only add a
    //     duplicate. Free whichever manicurist card is still pointing at it,
    //     promote its book block to a completed placement (the sweep below),
    //     then REMOVE_CLIENT drops the queue row.
    if (ticket.queueEntryId) {
      const visitId = ticket.queueEntryId;
      const addChildPrefix = `${visitId}-add-`;
      // Strip the per-service `#svcN` / `#N` slot suffix: a multi-service
      // entry's lines are keyed `${entry.id}#svc0`, `${entry.id}#svc1`, but
      // the queue entry itself is just `${entry.id}`. Matching the raw line id
      // found no entry, so a tech doing 2+ services on one card was never
      // finalized at payment and stayed BUSY (Suzette x Kimberly, 2026-10-30).
      const lineQueueIds = new Set(
        lines
          .filter((l): l is typeof l & { queueEntryId: string } => l.kind === 'service' && !!l.queueEntryId)
          .map((l) => l.queueEntryId.split('#')[0])
      );
      for (const qid of lineQueueIds) {
        if (qid.startsWith(addChildPrefix)) {
          const m = state.manicurists.find((mm) => mm.currentClient === qid);
          if (m) {
            dispatch({
              type: 'UPDATE_MANICURIST',
              id: m.id,
              updates: { status: 'available', currentClient: null },
            });
          }
          continue;
        }
        const entry = state.queue.find((q) => q.id === qid);
        if (!entry || !entry.assignedManicuristId) continue;
        // Hand the receipt's R marks to the completion so the turn record and
        // History agree with what the ticket shows.
        const ticketRequestedServices = lines
          .filter((l) =>
            l.kind === 'service' &&
            l.isRequested &&
            !!l.queueEntryId &&
            l.queueEntryId.split('#')[0] === qid &&
            (!l.staff1Id || l.staff1Id === entry.assignedManicuristId))
          .map((l) => l.name.trim());
        dispatch({
          type: 'COMPLETE_SERVICE',
          manicuristId: entry.assignedManicuristId,
          queueEntryId: qid,
          ticketRequestedServices,
        });
      }
      // ── Turn-credit consistency heal: REMOVED 2026-06-19 ──────────────
      // This loop used to force every completed_services row's tech to match
      // the receipt line that shared its queueEntryId. It is now both
      // redundant AND the cause of the "credit flips at payment" bug:
      //   • COMPLETE_SERVICE credits the ASSIGNED tech at the source, so on a
      //     clean visit the completed row is already correct — no heal needed.
      //   • A genuine cashier staff-edit is reallocated reliably by
      //     reallocateTurnsForStaffChanges (it only fires for a line whose
      //     staff actually changed, repoints that row AND moves total_turns).
      // The removed heal matched lines → rows purely by queueEntryId, but
      // split-child ids get shuffled vs their actual staff, so on a multi-tech
      // ticket it paired the wrong line to a row and SWAPPED correct credits at
      // payment (A's turn → B and B's → A in a single close). That is exactly
      // the "nothing changed during service, but the credit moved after I hit
      // process" symptom. Do NOT re-add a blanket heal here — fix attribution
      // at assign/complete (and via reallocateTurnsForStaffChanges) instead.
      for (const q of state.queue) {
        if (!q.id.startsWith(addChildPrefix)) continue;
        // Does this add-child correspond to a real service line on the
        // ticket? (staff + service name match — the line itself carries the
        // bare visit id, never the `-add-` id, so we can't join by id.) If
        // so, the work genuinely happened: promote its synthetic book block
        // (`walkin:${q.id}`) to a completed placement so it stays on the
        // appointment book, matching the completed_services row doSave just
        // wrote. Clearing isWalkIn also stops REMOVE_CLIENT's reducer from
        // deleting the block on the next line. An add-child with no matching
        // line was added-then-removed by the cashier — leave the old
        // behavior (REMOVE_CLIENT drops the block too).
        const hasTicketLine = lines.some(
          (l) =>
            l.kind === 'service' &&
            !!l.staff1Id &&
            l.staff1Id === q.assignedManicuristId &&
            q.services.includes(l.name.trim() as ServiceType),
        );
        if (hasTicketLine) {
          dispatch({
            type: 'UPDATE_APPOINTMENT',
            id: `walkin:${q.id}`,
            updates: { isWalkIn: false, status: 'completed' },
          });
        }
        dispatch({ type: 'REMOVE_CLIENT', id: q.id });
      }
    } else {
      // No queueEntryId — this is a manual "+ NEW TICKET" ticket the cashier
      // created at the register without a queue linkage. Find any BUSY
      // manicurist whose currentClient is a queue entry matching THIS
      // ticket's client name AND whose own id matches one of the ticket's
      // service-line staff, then:
      //
      //   1. Stamp the closed ticket's queue_entry_id with that visit's id
      //      (parentQueueId if split, else the entry id). This is what
      //      lets a subsequent reconcileMissingTicketsForDate pass see the
      //      linkage and skip creating a phantom open duplicate — the
      //      Taylor #35→#36 / Addison #6→#27 bug, 2026-05-27.
      //
      //   2. Dispatch COMPLETE_SERVICE for each matching manicurist so
      //      they finalize like they would have on a manual DONE press:
      //      turn credit recorded, removed from queue, card back to
      //      AVAILABLE. The salon's "safety net for manicurists who
      //      forget to press DONE before checkout."
      //
      // Match conditions are intentionally narrow to avoid finalizing an
      // unrelated visit: the manicurist must currently be BUSY with a
      // queue entry whose clientName equals the ticket's clientName AND
      // whose manicurist appears as one of the staff on the ticket. A
      // BUSY manicurist on a different client is left alone.
      const normName = (v: string | null | undefined) =>
        (v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
      const ticketClient = normName(ticket.clientName);
      if (ticketClient) {
        const ticketStaffIds = new Set<string>();
        for (const it of ticket.items ?? []) {
          if (it.staff1Id) ticketStaffIds.add(it.staff1Id);
          if (it.staff2Id) ticketStaffIds.add(it.staff2Id);
        }
        // Walk the manicurist roster; for each BUSY one whose
        // currentClient is a queue entry matching the ticket's client,
        // gather them up so we can backfill once and dispatch once per
        // manicurist below.
        const matchedManicuristIds = new Set<string>();
        let backfillVisitId: string | null = null;
        let backfillStaff: { id: string; name: string; color: string } | null = null;
        for (const m of state.manicurists) {
          if (m.status !== 'busy' || !m.currentClient) continue;
          if (ticketStaffIds.size > 0 && !ticketStaffIds.has(m.id)) continue;
          const qe = state.queue.find((q) => q.id === m.currentClient);
          if (!qe) continue;
          if (normName(qe.clientName) !== ticketClient) continue;
          matchedManicuristIds.add(m.id);
          if (!backfillVisitId) {
            backfillVisitId = qe.parentQueueId ?? qe.id;
            backfillStaff = { id: m.id, name: m.name, color: m.color };
          }
        }
        if (backfillVisitId && backfillStaff) {
          // Fire-and-await the DB update so the next reconcile pass sees
          // the linkage. We don't bail on failure — the COMPLETE_SERVICE
          // dispatches still need to run so the manicurist's card resets
          // even if the DB link races with something else.
          await linkClosedTicketToVisit(ticket.id, backfillVisitId, backfillStaff);
        }
        for (const mid of matchedManicuristIds) {
          dispatch({ type: 'COMPLETE_SERVICE', manicuristId: mid });
        }
      }
    }
    onChanged?.(closed);
    onClose();
  }

  // ─── Void ─────────────────────────────────────────────────────────────────
  // The button just flips the gate flag open. The PIN gate captures the
  // receptionist + reason and calls handleVoidConfirmed below; we never
  // hit the DB until the PIN matches a real receptionist.
  function handleVoid() {
    setShowVoidGate(true);
  }
  async function handleVoidConfirmed(receptionistId: string, reason: string) {
    setShowVoidGate(false);
    setBusy('voiding');
    const ok = await voidTicket(ticket.id, reason, receptionistId);
    setBusy('idle');
    if (ok) {
      if (ticket.queueEntryId) {
        const visitId = ticket.queueEntryId;
        const addChildPrefix = `${visitId}-add-`;
        for (const m of state.manicurists) {
          if (
            m.currentClient === visitId ||
            (m.currentClient && m.currentClient.startsWith(addChildPrefix))
          ) {
            dispatch({
              type: 'UPDATE_MANICURIST',
              id: m.id,
              updates: { status: 'available', currentClient: null },
            });
          }
        }
        // Wipe EVERY queue entry tied to this visit so the manicurist's
        // card can't show a stale "in service" state and pressing DONE
        // later can't sneak a completed_services row past the void's
        // turn-refund pass. Three kinds of entries are linked to a visit:
        //   1. main visit entry: q.id === visitId
        //   2. SPLIT_AND_ASSIGN children: q.parentQueueId === visitId
        //   3. ad-hoc "add-line" synth children: q.id starts with
        //      `${visitId}-add-` (also covered by the addChildPrefix below)
        // Without this, voiding an open ticket while a service is still
        // in progress let the manicurist complete the service ~minutes
        // later, which created a new completed_services row that the
        // void's earlier rollback pass had already missed - the turn
        // credit was effectively un-refundable (see Victoria 2026-05-24).
        for (const q of state.queue) {
          if (
            q.id === visitId ||
            q.parentQueueId === visitId ||
            q.id.startsWith(addChildPrefix)
          ) {
            dispatch({ type: 'REMOVE_CLIENT', id: q.id });
          }
        }
        // Appointment cleanup: collect every appt id linked to this visit's
        // queue entries (in-progress) and completed_services entries
        // (completed), and delete ALL of them — walk-in blocks and real
        // pre-booked appointments alike (Tony, 2026-08-06: a voided ticket
        // was leaving its linked appointment stranded on the book — e.g. the
        // Lisa Kiel 8 AM card that outlived its own voided ticket — with no
        // way to clean it up short of a manual delete). A void means the
        // whole visit didn't happen; the appointment record shouldn't
        // survive it either.
        //
        // Deliberate trade-off, chosen over reverting a real appointment to
        // 'scheduled' instead of deleting it: if the client's appointment was
        // genuinely booked ahead and the ticket only got voided to fix a
        // mis-rung line, this now erases that booking from the book too, not
        // just the bad ticket — voiding is no longer safe to use as a
        // "just fix the money" action when a real appointment is attached.
        const linkedApptIds = new Set<string>();
        for (const q of state.queue) {
          if ((q.id === visitId || q.parentQueueId === visitId) && q.originalAppointment?.id) {
            linkedApptIds.add(q.originalAppointment.id);
          }
        }
        for (const c of state.completed) {
          if ((c.id === visitId || c.id.startsWith(`${visitId}-`)) && c.originalAppointmentId) {
            linkedApptIds.add(c.originalAppointmentId);
          }
        }
        if (ticket.appointmentId) linkedApptIds.add(ticket.appointmentId);
        for (const apptId of linkedApptIds) {
          if (state.appointments.some((a) => a.id === apptId)) {
            dispatch({ type: 'DELETE_APPOINTMENT', id: apptId });
          }
        }
      }
      onClose();
    }
  }

  // Esc to close
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Show the note inline only when there's content (or when the user explicitly
  // expands it). Keeps the default view compact so the whole ticket fits without
  // scrolling.
  const [showNote, setShowNote] = useState(() => Boolean(ticket.note));

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-3">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl max-h-[96vh] flex flex-col animate-modal-in">
        {/* Header */}
        <div className="px-5 py-2.5 border-b border-gray-200 flex items-center justify-between">
          <div className="flex items-baseline gap-3">
            <h2 className="font-bebas text-2xl tracking-widest text-gray-900">CHECK OUT TICKET</h2>
            <span className="font-mono text-xs text-gray-600">#{ticket.ticketNumber}</span>
            <span className="font-mono text-xs text-gray-600">{formatBusinessDate(ticket.businessDate)}</span>
            {ticket.status === 'closed' && (
              <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-mono text-xs font-bold tracking-wider">CLOSED</span>
            )}
            {unlockedForEdit && (
              <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 font-mono text-xs font-bold tracking-wider">EDITING</span>
            )}
            {isVoided && (
              <span className="flex items-center gap-1.5 min-w-0">
                <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 font-mono text-xs font-bold tracking-wider flex-shrink-0">VOID</span>
                {ticket.voidReason && (
                  <span className="font-mono text-xs text-gray-500 italic truncate">— {ticket.voidReason}</span>
                )}
              </span>
            )}
            {isOpen && (
              <span className="px-2 py-0.5 rounded-full bg-pink-100 text-pink-600 font-mono text-xs font-bold tracking-wider">OPEN</span>
            )}
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-600 hover:text-gray-900">
            <X size={18} />
          </button>
        </div>

        {/* Body — two column on lg, single column on sm.
            min-h-0 + the inner column's overflow rule lets only the line items
            scroll if there are a lot of them, keeping totals/payments visible. */}
        <div className="flex-1 min-h-0 px-5 py-3">
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_260px] gap-4 h-full">
            {/* Left column — header + items */}
            <div className="flex flex-col gap-2 min-h-0">
              {/* Client + manicurist — compact single row */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <Field label="First Name">
                  <input
                    type="text" value={clientFirstName} onChange={(e) => setClientFirstName(e.target.value)}
                    disabled={!canEdit}
                    className="w-full h-11 px-2.5 rounded-lg border-2 border-gray-500 font-mono text-base font-semibold text-gray-900 placeholder-gray-500 focus:outline-none focus:border-gray-800 disabled:bg-gray-100 disabled:text-gray-900"
                    placeholder="Walk-in"
                  />
                </Field>
                <Field label="Last Name">
                  <input
                    type="text" value={clientLastName} onChange={(e) => setClientLastName(e.target.value)}
                    disabled={!canEdit}
                    className="w-full h-11 px-2.5 rounded-lg border-2 border-gray-500 font-mono text-base font-semibold text-gray-900 placeholder-gray-500 focus:outline-none focus:border-gray-800 disabled:bg-gray-100 disabled:text-gray-900"
                    placeholder="—"
                  />
                </Field>
                <Field label="Phone">
                  <input
                    type="tel" value={clientPhone} onChange={(e) => setClientPhone(e.target.value)}
                    disabled={!canEdit}
                    className="w-full h-11 px-2.5 rounded-lg border-2 border-gray-500 font-mono text-base font-semibold text-gray-900 placeholder-gray-500 focus:outline-none focus:border-gray-800 disabled:bg-gray-100 disabled:text-gray-900"
                    placeholder="(555) 555-5555"
                  />
                </Field>
                <Field label="Primary Staff">
                  <select
                    value={primaryManicuristId ?? ''}
                    onChange={(e) => setPrimaryManicuristId(e.target.value || null)}
                    disabled={!canEdit}
                    className="w-full h-11 px-2.5 rounded-lg border-2 border-gray-500 font-mono text-base font-semibold text-gray-900 placeholder-gray-500 focus:outline-none focus:border-gray-800 disabled:bg-gray-100 disabled:text-gray-900"
                  >
                    <option value="">—</option>
                    {manicurists.map((m) => (
                      <option key={m.id} value={m.id}>{m.name}</option>
                    ))}
                  </select>
                </Field>
              </div>

              {/* Line items grid — scrolls inside if needed so the rest stays in view */}
              <div className="border border-gray-200 rounded-xl overflow-hidden flex flex-col min-h-0">
                <div className="grid grid-cols-[46px_60px_1fr_130px_90px_90px_36px_30px] gap-2 px-3 py-1.5 bg-gray-100 border-b border-gray-200 text-xs tracking-wider font-mono font-semibold text-gray-700 uppercase">
                  <span className="text-center">#</span>
                  <span className="text-center">Qty</span>
                  <span>Service</span>
                  <span>Staff</span>
                  <span className="text-right">Price</span>
                  <span className="text-right">Ext</span>
                  <span className="text-center">R</span>
                  <span></span>
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto">
                  {lines.length === 0 ? (
                    <div className="px-3 py-4 text-center font-mono text-base text-gray-600">
                      No line items yet.
                    </div>
                  ) : (
                    (() => {
                      // Sequential service-only counter for the left-edge
                      // red-circle badge. Retail / discount / gift_card_sale
                      // lines don't get numbered — only manicurist work counts.
                      let svcN = 0;
                      return lines.map((line, idx) => {
                      const ext = computeLineExt({
                        unitPriceCents: parseDollarsToCents(line.priceInput),
                        quantity: line.quantity,
                        discountCents: parseDollarsToCents(line.discountInput),
                        kind: line.kind,
                      });
                      const isRedo = line.kind === 'redo';
                      const isService = line.kind === 'service';
                      if (isService) svcN += 1;
                      const badgeNumber = isService ? svcN : null;
                      return (
                        <div
                          key={idx}
                          className={`grid grid-cols-[46px_60px_1fr_130px_90px_90px_36px_30px] gap-2 items-center px-3 py-1 border-b border-gray-100 last:border-b-0 ${isRedo ? 'bg-red-50' : ''}`}
                        >
                          {badgeNumber !== null ? (
                            <span className="justify-self-center w-7 h-7 rounded-full border-2 border-red-500 text-red-600 font-mono text-base font-bold flex items-center justify-center">
                              {badgeNumber}
                            </span>
                          ) : isRedo ? (
                            <span title="Refund / redo deduction" className="justify-self-center text-red-600">
                              <RotateCcw size={18} />
                            </span>
                          ) : (
                            <span />
                          )}
                          <input
                            type="number" min={1} step={1} value={line.quantity}
                            onChange={(e) => updateLine(idx, { quantity: Math.max(1, parseInt(e.target.value || '1', 10)) })}
                            disabled={!canEdit || isRedo}
                            className="h-11 px-1.5 rounded-md border border-transparent text-gray-900 hover:border-gray-300 focus:border-gray-500 font-mono text-base text-center focus:outline-none disabled:bg-gray-100 disabled:text-gray-700"
                          />
                          {/* Service name + per-line SWAP dropdown.
                              The dropdown is grouped by category via
                              <optgroup> so the long flat list of every salon
                              service is digestible. Picking a service here
                              UPDATEs the line in-place (no delete + insert),
                              so it's the safe way to swap an existing line's
                              service — the queue_entry name sync block in
                              doSave then mirrors the change to the queue
                              entry's services array. The "+ Add line" /
                              category-picker flow at the top of the modal
                              is for ADDING new lines, not swapping. */}
                          <div className="flex items-center gap-1 min-w-0">
                            <input
                              type="text" value={line.name}
                              onChange={(e) => updateLine(idx, { name: e.target.value })}
                              disabled={!canEdit}
                              placeholder="Service name"
                              className="flex-1 min-w-0 h-11 px-1.5 rounded-md border border-transparent text-gray-900 hover:border-gray-300 focus:border-gray-500 font-mono text-base focus:outline-none disabled:bg-gray-100 disabled:text-gray-700"
                            />
                            {line.kind === 'service' && (
                              <select
                                value=""
                                onChange={(e) => {
                                  const svc = sortedServices.find((s) => s.id === e.target.value);
                                  if (!svc) return;
                                  // A hand-set price is the cashier's decision and must not be
                                  // overwritten by a service swap. "Hand-set" means either edited
                                  // in this modal session, or already stored at something other
                                  // than the catalog price of the line's current service (an edit
                                  // from an earlier session, which `priceEdited` can't remember).
                                  const catalogNow = sortedServices.find(
                                    (s) => s.id === line.serviceId || s.name === line.name,
                                  );
                                  const currentCents = parseDollarsToCents(line.priceInput);
                                  const custom =
                                    line.priceEdited === true ||
                                    (catalogNow != null &&
                                      currentCents !== Math.round(catalogNow.price * 100));
                                  const newCents = Math.round(svc.price * 100);
                                  const replacePrice =
                                    !custom ||
                                    currentCents === newCents ||
                                    window.confirm(
                                      `This line's price is ${formatMoneyCents(currentCents)}, not the ` +
                                        `catalog price. Replace it with the ${svc.name} price of ` +
                                        `${formatMoneyCents(newCents)}?\n\n` +
                                        `Cancel keeps ${formatMoneyCents(currentCents)}.`,
                                    );
                                  updateLine(idx, {
                                    serviceId: svc.id,
                                    name: svc.name,
                                    ...(replacePrice
                                      ? { priceInput: svc.price.toFixed(2), priceEdited: false }
                                      : {}),
                                  });
                                }}
                                disabled={!canEdit}
                                title="Swap to a different service"
                                aria-label="Swap service"
                                className="w-6 h-11 px-0 rounded-md border border-transparent text-gray-400 hover:border-gray-300 hover:text-gray-700 font-mono text-xs focus:outline-none cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                              >
                                <option value=""></option>
                                {availableCategories.map((cat) => (
                                  <optgroup key={cat} label={cat}>
                                    {sortedServices
                                      .filter((s) => s.category === cat)
                                      .map((s) => (
                                        <option key={s.id} value={s.id}>{s.name}</option>
                                      ))}
                                  </optgroup>
                                ))}
                              </select>
                            )}
                          </div>
                          <select
                            value={line.staff1Id ?? ''}
                            onChange={(e) => {
                              const m = manicuristById(e.target.value || null);
                              const patch = {
                                staff1Id: m?.id ?? null,
                                staff1Name: m?.name ?? '',
                                staff1Color: m?.color ?? '#9ca3af',
                              };
                              // Switching the tech on a saved service line needs
                              // a PIN. Picking staff on a new line doesn't, and an
                              // unlocked closed ticket is already covered by the
                              // unlock PIN.
                              const needsPin =
                                line.kind === 'service' &&
                                !!line.existingId &&
                                !!line.staff1Id &&
                                patch.staff1Id !== line.staff1Id &&
                                !unlockedBy;
                              if (needsPin) {
                                setPendingTechChange({
                                  idx,
                                  patch,
                                  service: (line.name ?? '').trim() || 'service',
                                  fromName: line.staff1Name || 'no tech',
                                  toName: m?.name ?? 'no tech',
                                });
                                return;
                              }
                              updateLine(idx, patch);
                            }}
                            disabled={!canEdit}
                            className="h-11 px-1.5 rounded-md border border-transparent text-gray-900 hover:border-gray-300 focus:border-gray-500 font-mono text-base focus:outline-none disabled:bg-gray-100 disabled:text-gray-700"
                          >
                            <option value="">—</option>
                            {/* Keep the saved name visible when that person is
                                no longer on Staff (e.g. a receptionist who sold
                                a gift card and has since left) — otherwise the
                                select has no matching option and reads "—",
                                hiding who rang the sale up. */}
                            {line.staff1Id && !(isRedo ? redoStaffChoices : manicurists).some((m) => m.id === line.staff1Id) && (
                              <option value={line.staff1Id}>{line.staff1Name || 'Former staff'}</option>
                            )}
                            {(isRedo ? redoStaffChoices : manicurists).map((m) => (
                              <option key={m.id} value={m.id}>{m.name}</option>
                            ))}
                          </select>
                          <input
                            type="text" inputMode="decimal" value={line.priceInput}
                            onChange={(e) => updateLine(idx, { priceInput: e.target.value, priceEdited: true })}
                            onBlur={(e) => {
                              const c = parseDollarsToCents(e.target.value);
                              // A redo line is always a deduction: keep it negative
                              // even if the cashier types the amount without a minus.
                              updateLine(idx, { priceInput: ((isRedo ? -Math.abs(c) : c) / 100).toFixed(2) });
                            }}
                            disabled={!canEdit}
                            className={`h-11 px-1.5 rounded-md border border-transparent ${isRedo ? 'text-red-600' : 'text-gray-900'} hover:border-gray-300 focus:border-gray-500 font-mono text-base text-right focus:outline-none disabled:bg-gray-100 disabled:text-gray-700`}
                          />
                          <span className={`px-1.5 font-mono text-base font-semibold text-right ${isRedo ? 'text-red-600' : 'text-gray-900'}`}>
                            {formatMoneyCents(ext)}
                          </span>
                          {isService ? (
                            <button
                              type="button"
                              onClick={() => updateLine(idx, { isRequested: !line.isRequested })}
                              disabled={!canEdit}
                              title={line.isRequested ? 'Client request \u2014 click to clear' : 'Mark as client request'}
                              className={`justify-self-center w-7 h-7 rounded-full text-xs font-bold transition-colors ${
                                line.isRequested
                                  ? 'bg-red-500 text-white border-2 border-red-500 hover:bg-red-600'
                                  : 'bg-white text-gray-500 border-2 border-gray-300 hover:border-red-400 hover:text-red-500'
                              } disabled:opacity-50 disabled:cursor-not-allowed`}
                            >
                              R
                            </button>
                          ) : <span />}
                          {canEdit ? (
                            <button onClick={() => removeLine(idx)}
                              className="p-1 rounded-lg text-gray-500 hover:text-red-600 hover:bg-red-50 transition-colors">
                              <Trash2 size={16} />
                            </button>
                          ) : <span />}
                        </div>
                      );
                    });
                    })()
                  )}
                </div>

                {/* Add line */}
                {canEdit && (
                  <div className="grid grid-cols-4 gap-2 items-center px-3 py-2 bg-gray-100 border-t border-gray-200">
                    {isUnlinked ? (
                      // Empty cells keep GIFT in its usual right-hand slot and size.
                      <><span /><span /></>
                    ) : (<>
                    <select
                      value={pickerCategory}
                      onChange={(e) => {
                        setPickerCategory(e.target.value);
                        setPickerServiceId('');
                      }}
                      className="w-full h-11 px-2.5 rounded-lg border border-gray-300 font-mono text-base text-gray-900 bg-white focus:outline-none focus:border-gray-500"
                    >
                      <option value="">Category…</option>
                      {availableCategories.map((cat) => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                    </select>
                    <select
                      value={pickerServiceId}
                      disabled={!pickerCategory}
                      onChange={(e) => {
                        const svcId = e.target.value;
                        if (!svcId) return;
                        addCatalogService(svcId);
                        setPickerCategory('');
                        setPickerServiceId('');
                      }}
                      className="w-full h-11 px-2.5 rounded-lg border border-gray-300 font-mono text-base text-gray-900 bg-white focus:outline-none focus:border-gray-500 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed"
                    >
                      <option value="">Service…</option>
                      {servicesInCategory.map((s) => (
                        <option key={s.id} value={s.id}>{s.name} — ${s.price.toFixed(2)}</option>
                      ))}
                    </select>
                    </>)}
                    <button onClick={() => setShowRedoModal(true)}
                      title="Refund / redo — deduct from the manicurist whose work was redone"
                      className="w-full h-11 flex items-center justify-center gap-1.5 px-2.5 rounded-lg border border-red-300 bg-red-50 text-red-700 hover:bg-red-100 hover:border-red-400 font-mono text-base font-semibold transition-colors">
                      <Plus size={16} /> <RotateCcw size={18} /> REDO
                    </button>
                    <button onClick={() => { void openGiftModal(); }}
                      className="w-full h-11 flex items-center justify-center gap-1.5 px-2.5 rounded-lg border border-yellow-400 bg-yellow-50 text-yellow-700 hover:bg-yellow-100 hover:border-yellow-500 font-mono text-base font-semibold transition-colors">
                      <Plus size={16} /> <Gift size={18} /> GIFT
                    </button>
                  </div>
                )}
              </div>

              {/* Note — collapsed by default, expandable to keep the layout compact */}
              {showNote ? (
                <div className="flex items-start gap-2">
                  <input
                    type="text"
                    value={note} onChange={(e) => setNote(e.target.value)}
                    disabled={!canEdit}
                    className="flex-1 h-11 px-2.5 rounded-lg border border-gray-300 font-mono text-base text-gray-900 placeholder-gray-500 focus:outline-none focus:border-gray-500 disabled:bg-gray-100"
                    placeholder="Discount note…"
                  />
                  {canEdit && !note && (
                    <button onClick={() => setShowNote(false)}
                      className="h-11 px-3 rounded-lg text-gray-600 hover:text-gray-900 hover:bg-gray-100 font-mono text-base">
                      ×
                    </button>
                  )}
                </div>
              ) : (
canEdit && (
                  <button onClick={() => setShowNote(true)}
                    className="self-start h-11 px-3 rounded-lg text-gray-700 hover:text-gray-900 hover:bg-gray-100 font-mono text-base font-semibold">
                    + Discount Note
                  </button>
                )
              )}
            </div>

            {/* Right column — totals + payments */}
            <div className="flex flex-col gap-2 min-h-0 overflow-y-auto">
              <div className="bg-gray-100 rounded-xl p-3 flex flex-col gap-1.5">
                <Row label="Subtotal" value={formatMoneyCents(subtotalCents)} />
                <RowEdit label="Discount" value={ticketDiscountInput}
                  onChange={(v) => setTicketDiscountInput(v)}
                  onBlur={(v) => setTicketDiscountInput((parseDollarsToCents(v) / 100).toFixed(2))}
                  disabled={!canEdit || !note.trim()}
                  title={!canEdit ? undefined : (!note.trim() ? 'Add a note before applying a discount.' : undefined)} />
                <RowEdit label="Tax" value={taxInput}
                  onChange={(v) => setTaxInput(v)}
                  onBlur={(v) => setTaxInput((parseDollarsToCents(v) / 100).toFixed(2))}
                  disabled={!canEdit} />
                <RowEdit label="Tip" value={tipInput}
                  onChange={(v) => setTipInput(v)}
                  onBlur={(v) => setTipInput((parseDollarsToCents(v) / 100).toFixed(2))}
                  disabled={!canEdit} />
                <div className="border-t border-gray-300 my-0.5" />
                <Row label="Total" value={formatMoneyCents(totalCents)} bold />
              </div>

              {/* Payment method buttons — pulled up so the cashier can pick a
                  tender immediately after seeing Total. Each click adds a
                  pending row below, defaulting to the remaining due. */}
              {canEdit ? (
                <>
                  <div className="grid grid-cols-3 gap-1.5">
                    <PayBtn label="Cash" tone="cash" onClick={() => addPending('cash')} />
                    <PayBtn label="Card" tone="card" onClick={() => addPending('visa_mc')} />
                    <PayBtn label="Gift" tone="gift" onClick={() => setShowGiftRedeem(true)} />
                  </div>
                  {pending.length > 0 && (
                    <div className="border border-gray-200 rounded-xl divide-y divide-gray-100">
                      {pending.map((p, idx) => (
                        <div key={idx} className="px-2.5 py-2 flex items-center gap-1.5">
                          <span className="font-mono text-base font-bold text-gray-700 w-16">
                            {p.method === 'visa_mc' ? 'CARD' : p.method.toUpperCase()}
                          </span>
                          <span className="font-mono text-base text-gray-600">$</span>
                          <input
                            type="text" inputMode="decimal" value={p.amountInput}
                            onChange={(e) => {
                              // Hard cap gift redemptions at the looked-up
                              // balance. Other methods accept any amount.
                              const next = p.method === 'gift'
                                ? capGiftAmountToBalance(p.giftCardCode ?? '', e.target.value)
                                : e.target.value;
                              patchPending(idx, { amountInput: next });
                            }}
                            onBlur={(e) => {
                              const formatted = (parseDollarsToCents(e.target.value) / 100).toFixed(2);
                              const capped = p.method === 'gift'
                                ? capGiftAmountToBalance(p.giftCardCode ?? '', formatted)
                                : formatted;
                              patchPending(idx, { amountInput: capped });
                            }}
                            className="flex-1 min-w-0 h-11 px-2 rounded-md border border-gray-300 font-mono text-base text-right text-gray-900 focus:outline-none focus:border-gray-500"
                          />
                          <button onClick={() => removePending(idx)}
                            className="p-1 rounded-md text-gray-500 hover:text-red-600 hover:bg-red-50">
                            <Trash2 size={16} />
                          </button>
                        </div>
                      ))}
                      {pending.some((p) => p.method === 'gift') && (
                        <div className="px-2.5 py-2">
                          {pending.map((p, idx) => {
                            if (p.method !== 'gift') return null;
                            const norm = normalizeSerial(p.giftCardCode ?? '');
                            const lookup = norm ? giftBalances[norm] : undefined;
                            // Pink balance label: shows "Balance $X.XX" once we
                            // know the card exists, "Not found" if not, "..."
                            // while loading. Cashier sees it inline next to the
                            // GIFT CARD CODE header so they don't need to leave
                            // the field to check balance.
                            let pinkLabel = '';
                            if (lookup === 'loading') pinkLabel = '…';
                            else if (lookup === 'unknown') pinkLabel = '';
                            else if (lookup && !lookup.found) pinkLabel = 'Not found';
                            else if (lookup && lookup.found) pinkLabel = `Balance ${formatMoneyCents(lookup.balanceCents)}`;
                            return (
                              <div key={idx} className="mb-1 last:mb-0">
                                <div className="flex items-baseline gap-2">
                                  <label className="font-mono text-xs tracking-wider text-gray-700 uppercase font-semibold">Gift card code</label>
                                  {pinkLabel && (
                                    <span className="font-mono text-lg font-bold text-pink-600">{pinkLabel}</span>
                                  )}
                                </div>
                                <input
                                  type="text"
                                  value={p.giftCardCode ?? ''}
                                  onChange={(e) => patchPending(idx, { giftCardCode: e.target.value })}
                                  onBlur={(e) => { void refreshGiftBalance(e.target.value); }}
                                  className="mt-1 w-full h-11 px-2 rounded-md border border-gray-300 font-mono text-base text-gray-900 focus:outline-none focus:border-gray-500"
                                  placeholder="GC-####"
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                  <div className="bg-gray-100 rounded-xl p-3 flex flex-col gap-1.5">
                    <Row
                      label="Amount Paid"
                      value={formatMoneyCents(pendingPaidCents)}
                      bold
                    />
                    <Row
                      label="Due"
                      value={formatMoneyCents(dueCents)}
                      bold
                      highlight={dueCents !== 0}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="border border-gray-200 rounded-xl divide-y divide-gray-100">
                    {ticket.payments.length === 0 ? (
                      <div className="px-3 py-2.5 font-mono text-base text-gray-600 text-center">No payments captured.</div>
                    ) : (
                      ticket.payments.map((p) => (
                        <div key={p.id} className="px-2.5 py-2 flex items-center justify-between">
                          <span className="font-mono text-base font-bold text-gray-700 flex items-center gap-2">
                            {p.method === 'visa_mc' ? 'CARD' : p.method.toUpperCase()}
                            {p.method === 'gift' && (p.giftCardCode ?? '').trim() && (
                              <span className="font-mono text-[11px] font-semibold text-gray-500">#{(p.giftCardCode ?? '').trim()}</span>
                            )}
                          </span>
                          <span className="font-mono text-base text-gray-900">{formatMoneyCents(p.amountCents)}</span>
                        </div>
                      ))
                    )}
                  </div>
                  <div className="bg-gray-100 rounded-xl p-3 flex flex-col gap-1.5">
                    <Row label="Amount Paid" value={formatMoneyCents(ticket.paidCents)} bold />
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Footer — simplified action row. */}
        <div className="px-5 py-2.5 border-t border-gray-200 flex items-center justify-between gap-3 flex-wrap">
          {error && <p className="font-mono text-xs text-red-600 w-full sm:w-auto">{error}</p>}
          {creditNotice && (
            <p className="font-mono text-xs w-full sm:w-auto">
              {creditNotice.corrected > 0 && (
                <span className="text-emerald-700">
                  Turn credit matched to receipt ({creditNotice.corrected}).{' '}
                </span>
              )}
              {creditNotice.unpaired > 0 && (
                <span className="text-amber-700">
                  {creditNotice.unpaired} line(s) had no turn record — left unchanged, needs review.
                </span>
              )}
            </p>
          )}
          <div className="ml-auto flex items-center gap-2 flex-wrap">
            <FooterBtn
              label="HISTORY"
              onClick={() => setShowHistory(true)}
              disabled={busy !== 'idle'}
            />
            <FooterBtn
              label="BOOK APPT"
              onClick={() => {
                // Pre-fill the appointment draft with this customer's info,
                // then open the appointment modal. The AppointmentModal will
                // run its own customer-match flow on top so any existing
                // profile shows up automatically.
                const parts = clientName.trim().split(/\s+/);
                const first = parts.shift() ?? '';
                const last = parts.join(' ');
                dispatch({
                  type: 'SET_APPOINTMENT_DRAFT',
                  draft: {
                    date: ticket.businessDate,
                    clientFirstName: first,
                    clientLastName: last,
                    clientPhone,
                  },
                });
                dispatch({ type: 'SET_MODAL', modal: 'addAppointment' });
                onClose();
              }}
              disabled={busy !== 'idle'}
            />
            {isOpen && (
              <>
                <span className="w-px h-8 bg-gray-200 mx-1" />
                <button onClick={async () => {
                  // SAVE on an OPEN ticket: persist line items/header AND any
                  // entered payment (even a partial one), then leave the ticket
                  // OPEN. PROCESS is still what closes it. The close-shift drawer
                  // already counts payment rows on open (non-voided) tickets, so a
                  // saved payment shows as collected right away, and RegisterScreen's
                  // payments-table subscription refetches so the captured-payments
                  // panel updates. (Per Tony 2026-06-06.)
                  // Block an over-balance gift redemption before saving it.
                  const giftErr = await giftOverdraftError();
                  if (giftErr) { setError(giftErr); return; }
                  const s = await doSave();
                  if (!s) return;
                  const payRes = await replaceTicketPayments(ticket.id, pending.map((p) => ({
                    method: p.method,
                    amountCents: parseDollarsToCents(p.amountInput),
                    giftCardCode: p.giftCardCode,
                  })));
                  if (!payRes) { setError('Saved items but could not save the payment.'); return; }
                }} disabled={busy !== 'idle'}
                  className="px-5 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-gray-400 text-gray-800 hover:bg-gray-100 disabled:opacity-50">
                  {busy === 'saving' ? 'SAVING…' : 'SAVE'}
                </button>
                <button onClick={handleVoid} disabled={busy !== 'idle'}
                  className="px-5 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-50">
                  {busy === 'voiding' ? 'VOIDING…' : 'VOID'}
                </button>
                <button
                  onClick={handleProcess}
                  disabled={busy !== 'idle' || !canProcess}
                  title={
                    !canProcess
                      ? lines.length === 0
                        ? 'Add at least one item before processing.'
                        : pending.length === 0
                        ? 'Add a payment first.'
                        : `Payments ${formatMoneyCents(pendingPaidCents)} ≠ total ${formatMoneyCents(totalCents)}.`
                      : undefined
                  }
                  className="px-6 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-gray-900 bg-gray-900 text-white hover:bg-gray-800 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-gray-900"
                >
                  {busy === 'processing' ? 'PROCESSING…' : 'PROCESS'}
                </button>
              </>
            )}
            {!isOpen && !unlockedForEdit && (
              <>
                <button onClick={() => setShowEditGate(true)}
                  className="px-5 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-gray-400 text-gray-800 hover:bg-gray-100">
                  EDIT
                </button>
                <button onClick={onClose}
                  className="px-5 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-gray-900 bg-gray-900 text-white hover:bg-gray-800">
                  CLOSE
                </button>
              </>
            )}
            {!isOpen && unlockedForEdit && (
              <>
                <span className="w-px h-8 bg-gray-200 mx-1" />
                <button onClick={async () => {
                  // Persist items/header via doSave, then for closed tickets
                  // also replace the payments table so method/amount edits
                  // (e.g. gift → card) actually stick.
                  //
                  // A closed ticket is settled: what was collected has to equal
                  // what the ticket says it is owed. PROCESS enforces this on an
                  // open ticket (canProcess demands an exact match) but this
                  // path never did, so a $45 payment sat on a $40 ticket with no
                  // warning — Tonya Jahan #95 on 08/15, and Penny #20 on 08/18.
                  // Refuse the save and name both numbers instead.
                  if (pendingPaidCents !== totalCents) {
                    setError(
                      `Payments ${formatMoneyCents(pendingPaidCents)} don't match the ticket total ` +
                        `${formatMoneyCents(totalCents)}. Fix the line prices or the payment before saving.`,
                    );
                    return;
                  }
                  const s = await doSave();
                  if (!s) return;
                  const payRes = await replaceTicketPayments(ticket.id, pending.map((p) => ({
                    method: p.method,
                    amountCents: parseDollarsToCents(p.amountInput),
                    giftCardCode: p.giftCardCode,
                  })));
                  if (!payRes) { setError('Saved items but could not update payments.'); return; }
                  onClose();
                }} disabled={busy !== 'idle'}
                  className="px-5 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-gray-900 bg-gray-900 text-white hover:bg-gray-800 disabled:opacity-50">
                  {busy === 'saving' ? 'SAVING…' : 'SAVE'}
                </button>
                {/* VOID on a closed ticket — same PIN-gated flow as VOID on an
                    open ticket. voidTicket() now accepts a 'closed' source
                    state so the status flip + completed_services rollback both
                    run. Per user request 2026-05-22. */}
                <button onClick={handleVoid} disabled={busy !== 'idle'}
                  className="px-5 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-50">
                  {busy === 'voiding' ? 'VOIDING…' : 'VOID'}
                </button>
                <button onClick={onClose}
                  className="px-5 py-2.5 rounded-lg border-2 font-bebas text-lg tracking-widest border-gray-400 text-gray-800 hover:bg-gray-100">
                  CANCEL
                </button>
              </>
            )}
          </div>
        </div>
      </div>
      {showHistory && (
        <CustomerHistoryModal
          clientName={clientName}
          clientPhone={clientPhone}
          onClose={() => setShowHistory(false)}
        />
      )}
      {giftModalSerial !== null && (
        <GiftCardSaleModal
          serial={giftModalSerial}
          onClose={() => setGiftModalSerial(null)}
          onAdd={(serial, valueCents, staff) => addGiftLine(serial, valueCents, staff)}
          lockedStaff={(() => {
            // Same receptionist for every gift card on this ticket.
            const g = lines.find((l) => l.kind === 'gift_card_sale' && l.staff1Id);
            return g ? { id: g.staff1Id, name: g.staff1Name, color: g.staff1Color } : null;
          })()}
        />
      )}
      {showRedoModal && (
        <RedoModal
          onClose={() => setShowRedoModal(false)}
          onAdd={(input) => addRedoLine(input)}
        />
      )}
      {showGiftRedeem && (
        <GiftRedeemModal
          ticketId={ticket.id}
          dueCents={dueCents}
          onClose={() => setShowGiftRedeem(false)}
          onApply={(code, amountCents) => {
            setPending((prev) => [...prev, { method: 'gift', giftCardCode: code, amountInput: (amountCents / 100).toFixed(2) }]);
            void refreshGiftBalance(code);
            setShowGiftRedeem(false);
          }}
        />
      )}
      <ReceptionistPinGate
        open={showVoidGate}
        title="VOID TICKET"
        subtitle={`Voiding Ticket #${ticket.ticketNumber}. This can't be undone.`}
        showReason
        reasonPlaceholder="e.g. duplicate ticket, customer changed mind"
        reasonRequired
        confirmLabel="VOID"
        tone="danger"
        receptionists={state.manicurists.filter((m) => m.isReceptionist)}
        onCancel={() => setShowVoidGate(false)}
        onConfirm={handleVoidConfirmed}
      />
      <ReceptionistPinGate
        open={showDiscountGate}
        title="DISCOUNT APPLIED"
        subtitle={`Ticket #${ticket.ticketNumber} has a discount. Confirm your PIN to process it.`}
        confirmLabel="PROCESS"
        tone="primary"
        receptionists={state.manicurists.filter((m) => m.isReceptionist)}
        onCancel={() => setShowDiscountGate(false)}
        onConfirm={(receptionistId) => {
          setShowDiscountGate(false);
          void runProcess(receptionistId);
        }}
      />
      <ReceptionistPinGate
        open={showEditGate}
        title="EDIT CLOSED TICKET"
        subtitle={`Editing Ticket #${ticket.ticketNumber} after checkout. Receptionist PIN required.`}
        confirmLabel="UNLOCK"
        tone="primary"
        receptionists={state.manicurists.filter((m) => m.isReceptionist)}
        onCancel={() => setShowEditGate(false)}
        onConfirm={(receptionistId) => {
          setShowEditGate(false);
          setUnlockedForEdit(true);
          setUnlockedBy(receptionistId);
          recordEdit({
            kind: 'ticket:closed-edit-unlock',
            receptionistId,
            receptionistName: manicuristById(receptionistId)?.name ?? null,
            ticketId: ticket.id,
            ticketNumber: ticket.ticketNumber,
            businessDate: ticket.businessDate,
            clientName: ticket.clientName,
          });
        }}
      />
      <ReceptionistPinGate
        open={!!pendingTechChange}
        title="CHANGE TECH"
        subtitle={pendingTechChange
          ? `${ticket.clientName} · ${pendingTechChange.service}: ${pendingTechChange.fromName} → ${pendingTechChange.toName}`
          : undefined}
        showReason
        reasonPlaceholder="Reason (optional)"
        confirmLabel="CONFIRM"
        tone="primary"
        pinOnly
        receptionists={state.manicurists.filter((m) => m.isReceptionist)}
        onCancel={() => setPendingTechChange(null)}
        onConfirm={(receptionistId, reason) => {
          const pc = pendingTechChange;
          setPendingTechChange(null);
          if (!pc) return;
          const itemId = lines[pc.idx]?.existingId;
          updateLine(pc.idx, pc.patch);
          if (itemId) {
            setTechChangeBy((prev) => ({ ...prev, [itemId]: { id: receptionistId, reason } }));
          }
        }}
      />
      {missingTech && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="missing-tech-title"
          onClick={() => setMissingTech(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 text-center animate-modal-in"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="missing-tech-title" className="font-bebas text-3xl tracking-widest text-red-600">
              {missingTech.action === 'queue' ? 'USE THE QUEUE' : 'PICK A TECH'}
            </h3>
            <p className="mt-2 text-sm text-gray-600">
              {missingTech.action === 'queue'
                ? 'Services must go through the queue. Add the client to the queue instead.'
                : missingTech.action === 'pay'
                  ? 'Every service needs a tech before taking payment.'
                  : 'Every service needs a tech before saving.'}
            </p>
            <ul className="mt-3 space-y-1">
              {missingTech.names.map((n, i) => (
                <li key={`${n}-${i}`} className="font-semibold text-gray-900">{n || '(unnamed service)'}</li>
              ))}
            </ul>
            <button
              type="button"
              autoFocus
              onClick={() => setMissingTech(null)}
              className="mt-5 w-full rounded-xl bg-gray-900 hover:bg-gray-800 text-white py-2.5 font-bebas text-xl tracking-widest"
            >
              OK
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── helpers ────────────────────────────────────────────────────────────────

/**
 * Format a YYYY-MM-DD business-date string as "Month Day, Year"
 * (e.g. "2026-05-12" → "May 12, 2026"). Falls back to the raw input
 * if the string doesn't look like a date.
 */
function formatBusinessDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10) - 1;
  const day = parseInt(m[3], 10);
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  if (month < 0 || month > 11) return iso;
  return `${months[month]} ${day}, ${year}`;
}

// ── small row primitives for the totals column ────────────────────────────

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <label className="font-mono text-xs tracking-wider font-bold text-gray-800 uppercase">{label}</label>
      {children}
    </div>
  );
}

function Row({ label, value, bold, highlight }: { label: string; value: string; bold?: boolean; highlight?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className={`font-mono ${bold ? 'text-lg font-bold text-gray-900' : 'text-base text-gray-700'}`}>{label}</span>
      <span className={`font-mono ${bold ? 'text-xl font-bold' : 'text-base'} ${highlight ? 'text-pink-600' : 'text-gray-900'}`}>{value}</span>
    </div>
  );
}

function RowEdit({
  label, value, onChange, onBlur, disabled, title,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  onBlur: (v: string) => void;
  disabled?: boolean;
  /** Native tooltip shown on hover — used to explain why a row is disabled. */
  title?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2" title={title}>
      <span className="font-mono text-base text-gray-700">{label}</span>
      <div className="flex items-center gap-1">
        <span className="font-mono text-base text-gray-600">$</span>
        <input
          type="text" inputMode="decimal" value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={(e) => onBlur(e.target.value)}
          disabled={disabled}
          title={title}
          className="w-24 px-2 py-0.5 rounded-md border border-transparent hover:border-gray-300 focus:border-gray-500 font-mono text-base text-right text-gray-900 focus:outline-none disabled:bg-transparent bg-white disabled:text-gray-500 disabled:cursor-not-allowed"
        />
      </div>
    </div>
  );
}

function PayBtn({
  label,
  onClick,
  tone = 'neutral',
}: {
  label: string;
  onClick: () => void;
  tone?: 'cash' | 'card' | 'gift' | 'neutral';
}) {
  const toneClasses =
    tone === 'cash'
      ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 hover:border-emerald-400'
      : tone === 'card'
      ? 'border-sky-300 bg-sky-50 text-sky-800 hover:bg-sky-100 hover:border-sky-400'
      : tone === 'gift'
      ? 'border-pink-300 bg-pink-50 text-pink-800 hover:bg-pink-100 hover:border-pink-400'
      : 'border-gray-300 text-gray-800 hover:bg-gray-50 hover:border-gray-400';
  return (
    <button
      onClick={onClick}
      className={`px-2 py-2.5 rounded-lg border-2 ${toneClasses} font-bebas text-lg tracking-widest transition-colors`}
    >
      {label}
    </button>
  );
}

function FooterBtn({
  label,
  onClick,
  disabled,
  tone = 'neutral',
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: 'neutral' | 'danger';
}) {
  const toneClasses =
    tone === 'danger'
      ? 'border-red-300 text-red-600 hover:bg-red-50'
      : 'border-gray-300 text-gray-800 hover:bg-gray-100';
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`px-5 py-2.5 rounded-lg border-2 ${toneClasses} font-bebas text-lg tracking-widest disabled:opacity-40 disabled:cursor-not-allowed transition-colors`}
    >
      {label}
    </button>
  );
}


// ── Customer history modal ─────────────────────────────────────────────────
//
// Quick-look at the past closed tickets for the matched client. Fetched on
// demand from the tickets table, matching on phone (digits only) first then
// case-insensitive name fallback.

function CustomerHistoryModal({
  clientName,
  clientPhone,
  onClose,
}: {
  clientName: string;
  clientPhone: string;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<
    Array<{
      id: string;
      ticketNumber: number;
      businessDate: string;
      closedAt: string | null;
      totalCents: number;
      status: string;
      primaryStaff: string;
      services: string;
    }>
  >([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const phoneDigits = (clientPhone ?? '').replace(/\D/g, '');
      const nameLower = (clientName ?? '').trim().toLowerCase();
      if (!phoneDigits && !nameLower) {
        setRows([]); setLoading(false); return;
      }
      const { supabase } = await import('../../lib/supabase');
      // Pull the newest 200 tickets; filter locally.
      const { data, error } = await supabase
        .from('tickets')
        .select('id, ticket_number, business_date, closed_at, total_cents, status, primary_manicurist_name, client_name, client_phone, items:ticket_items(name, kind)')
        .order('opened_at', { ascending: false })
        .limit(200);
      if (cancelled) return;
      if (error) { console.warn('[CustomerHistory] fetch failed:', error.message); setRows([]); setLoading(false); return; }
      type Row = {
        id: string; ticket_number: number; business_date: string;
        closed_at: string | null; total_cents: number; status: string;
        primary_manicurist_name: string; client_name: string; client_phone: string;
        items?: Array<{ name: string; kind: string }>;
      };
      const filtered = ((data ?? []) as Row[]).filter((t) => {
        const p = (t.client_phone ?? '').replace(/\D/g, '');
        if (phoneDigits && p === phoneDigits) return true;
        if (nameLower && (t.client_name ?? '').trim().toLowerCase() === nameLower) return true;
        return false;
      });
      const out = filtered.map((t) => ({
        id: t.id,
        ticketNumber: t.ticket_number,
        businessDate: t.business_date,
        closedAt: t.closed_at,
        totalCents: t.total_cents,
        status: t.status,
        primaryStaff: t.primary_manicurist_name || '—',
        services: (t.items ?? [])
          .filter((it) => it.kind === 'service')
          .map((it) => it.name)
          .join(', ') || '—',
      }));
      setRows(out);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [clientName, clientPhone]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between">
          <div>
            <h3 className="font-bebas text-xl tracking-widest text-gray-900">CUSTOMER HISTORY</h3>
            <p className="font-mono text-xs text-gray-500 mt-0.5">{clientName || 'Walk-in'}{clientPhone ? ` · ${clientPhone}` : ''}</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-400 hover:text-gray-600">
            <X size={16} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {rows.length === 0 ? (
            <div className="px-5 py-10 text-center font-mono text-xs text-gray-400">
              {loading ? 'Loading…' : 'No previous tickets on file.'}
            </div>
          ) : (
            <div>
              <div className="grid grid-cols-[70px_110px_1fr_1fr_90px_90px] gap-2 px-5 py-2 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
                <span>Ticket</span>
                <span>Date</span>
                <span>Staff</span>
                <span>Services</span>
                <span className="text-right">Total</span>
                <span className="text-right">Status</span>
              </div>
              {rows.map((r) => (
                <div key={r.id} className="grid grid-cols-[70px_110px_1fr_1fr_90px_90px] gap-2 px-5 py-2.5 border-b border-gray-50 last:border-b-0 items-center">
                  <span className="font-mono text-sm font-bold text-gray-800">#{r.ticketNumber}</span>
                  <span className="font-mono text-xs text-gray-700">{r.businessDate}</span>
                  <span className="font-mono text-xs text-gray-800 truncate">{r.primaryStaff}</span>
                  <span className="font-mono text-xs text-gray-700 truncate" title={r.services}>{r.services}</span>
                  <span className="font-mono text-sm font-bold text-gray-900 text-right">{formatMoneyCents(r.totalCents)}</span>
                  <span className={`font-mono text-[10px] tracking-wider font-bold uppercase text-right ${
                    r.status === 'closed' ? 'text-gray-600' : r.status === 'voided' ? 'text-amber-600' : 'text-emerald-600'
                  }`}>{r.status}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
