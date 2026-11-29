// RegisterScreen — the SalonBiz-mirrored register tab.
// (Closed-shift viewing wired in.)

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Receipt, ChevronLeft, ChevronRight, Calendar, Lock, AlertTriangle, Unlock, RefreshCw, Sun, Moon, ArrowUp, ArrowDown, Printer, CalendarPlus, X, Gift } from 'lucide-react';
import { useApp } from '../../state/AppContext';
import { supabase } from '../../lib/supabase';
import {
  fetchTicketsForDate,
  formatMoneyCents,
  createTicketAtCheckin,
  reconcileMissingTicketsForDate,
  mergeOpenTicketsByClient,
  fetchUnbilledDroppedLines,
  resolveDroppedLine,
  type DroppedLine,
} from '../../lib/tickets';
import { fetchShiftsForDate } from '../../lib/shifts';
import { findTicketHistoryMismatches, type TicketHistoryMismatch } from '../../lib/ticketHistoryCheck';
import { getTodayLA, getLocalDateStr } from '../../utils/time';
import type { Shift, Ticket } from '../../types';
import TicketModal from './TicketModal';
import OpenShiftModal from './OpenShiftModal';
import CloseShiftScreen from './CloseShiftScreen';
import ReceptionistClockModal from './ReceptionistClockModal';
import GiftCertLookupModal from './GiftCertLookupModal';
import { printReceipt } from './printReceipt';
import DatePickerPopover from '../shared/DatePickerPopover';
import { PinVerifyModal } from '../shared/AdminPinGate';

// Sort dimensions applied across all three ticket lists.
type SortKey = 'time' | 'total' | 'number' | 'client' | 'staff';
type SortDir = 'asc' | 'desc';

function formatTimeShort(ms: number): string {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(ms));
}

export default function RegisterScreen() {
  const { state, dispatch } = useApp();

  const [dateLA, setDateLA] = useState<string>(getTodayLA());
  const isToday = dateLA === getTodayLA();
  const [datePickerOpen, setDatePickerOpen] = useState(false);

  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [loading, setLoading] = useState(true);

  // `silent=true` skips the loading-flag flip so background refetches
  // (realtime events, interval, focus, modal close) don't blank the list
  // to "Loading…" between each event. Only the initial mount, date change,
  // and explicit user actions show the loading state.
  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const rows = await fetchTicketsForDate(dateLA, 'all');
      setTickets(rows);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [dateLA]);

  useEffect(() => { void refresh(); }, [refresh]);

  // Work the guards threw away: a service performed after its ticket was
  // settled never reaches ticket_items, and the insert returns 200 anyway. The
  // database now records each drop, so the cashier finds out on the day instead
  // of the owner finding out from a reconciler three days later.
  const [droppedLines, setDroppedLines] = useState<DroppedLine[]>([]);
  const refreshDropped = useCallback(async () => {
    setDroppedLines(await fetchUnbilledDroppedLines(dateLA));
  }, [dateLA]);
  useEffect(() => { void refreshDropped(); }, [refreshDropped, tickets]);

  // Live ticket ↔ History check (see lib/ticketHistoryCheck). Turn order is
  // decided during the day, so a closed ticket whose turn records disagree
  // with it is surfaced here immediately, not in a nightly report. Today only:
  // state.completed holds just the current day. The 15s tick re-evaluates
  // tickets once their post-payment grace period has passed.
  const [checkTick, setCheckTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setCheckTick((n) => n + 1), 15000);
    return () => window.clearInterval(id);
  }, []);
  const historyMismatches = useMemo<TicketHistoryMismatch[]>(() => {
    void checkTick;
    if (dateLA !== getTodayLA()) return [];
    const names = new Map(state.manicurists.map((m) => [m.id, m.name]));
    return findTicketHistoryMismatches(tickets, state.completed, state.appointments, state.salonServices, names);
  }, [checkTick, dateLA, tickets, state.completed, state.appointments, state.salonServices, state.manicurists]);

  // Realtime: any insert / update / delete on tickets, ticket_items, or
  // payments for any ticket on this business date should trigger a refetch
  // so the cashier always sees the latest state. Without this, edits made
  // upstream — queue→ticket reconciliation when a service is added in the
  // queue, another tab reassigning staff, etc. — leave the Register list
  // and the currently-open ticket modal stale until the cashier closes/
  // reopens or hits the manual refresh button.
  //
  // Defensive: a 30s interval refetch + visibilitychange + focus listener
  // handle the case where the WebSocket dropped (mobile background, sleep,
  // flaky wifi). These mirror what the staff portal already does.
  useEffect(() => {
    let cancelled = false;
    let healthy = false;
    const channel = supabase
      .channel('register-tickets-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets' },      () => { if (!cancelled) void refresh(true); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'ticket_items' }, () => { if (!cancelled) void refresh(true); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payments' },     () => { if (!cancelled) void refresh(true); })
      .subscribe((status) => {
        healthy = status === 'SUBSCRIBED';
        if (healthy && !cancelled) void refresh(true);
      });

    function onVisible() {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (cancelled) return;
      void refresh(true);
      if (!healthy) {
        try {
          channel.subscribe((status) => {
            healthy = status === 'SUBSCRIBED';
            if (healthy && !cancelled) void refresh(true);
          });
        } catch (e) {
          console.warn('[register] resubscribe failed:', e);
        }
      }
    }
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    const intervalId = window.setInterval(() => {
      if (!cancelled) void refresh(true);
    }, 30000);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.clearInterval(intervalId);
      supabase.removeChannel(channel);
    };
  }, [refresh]);

  useEffect(() => {
    // In-progress entries have completedAt = null; fall back to startedAt
    // so today's in-progress work still shows in today's register view.
    // Normalize completedAt to the effective timestamp so downstream
    // (reconcileMissingTicketsForDate) gets a non-null number to sort by.
    const completedForDate = state.completed.flatMap((c) => {
      const ts = c.completedAt ?? c.startedAt;
      if (!ts || getLocalDateStr(new Date(ts)) !== dateLA) return [];
      return [{ ...c, completedAt: ts }];
    });
    if (completedForDate.length === 0) return;

    let cancelled = false;
    (async () => {
      try {
        const { created, appendedTo } = await reconcileMissingTicketsForDate(
          dateLA,
          completedForDate,
          state.salonServices,
        );
        if (cancelled) return;
        const merged = await mergeOpenTicketsByClient(dateLA);
        if (cancelled) return;
        const changed = created > 0 || appendedTo > 0 || merged > 0;
        if (changed) {
          console.info(
            `[register] reconciled — created ${created}, appended ${appendedTo}, ` +
            `merged ${merged} pre-existing split ticket(s)`,
          );
          const rows = await fetchTicketsForDate(dateLA, 'all');
          if (!cancelled) setTickets(rows);
        }
      } catch (err) {
        if (!cancelled) console.warn('[register] reconcile failed:', err);
      }
    })();
    return () => { cancelled = true; };
  }, [dateLA, state.completed, state.salonServices]);

  const [shifts, setShifts] = useState<Shift[]>([]);
  // Gate the "start the day" overlay on the FIRST shift fetch completing.
  // `shifts` starts empty on every mount, so without this flag, switching back
  // to the Register tab flashes the START THE DAY prompt for a frame before
  // fetchShiftsForDate resolves and the real open shift appears.
  const [shiftsLoaded, setShiftsLoaded] = useState(false);
  const refreshShift = useCallback(async () => {
    const rows = await fetchShiftsForDate(dateLA);
    setShifts(rows);
    setShiftsLoaded(true);
  }, [dateLA]);
  useEffect(() => { void refreshShift(); }, [refreshShift]);
  const shift = useMemo(() => shifts.find((s) => s.status === 'open') ?? null, [shifts]);
  const closedShifts = useMemo(
    () => shifts.filter((s) => s.status === 'closed')
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)),
    [shifts],
  );

  // The day hasn't been started until a drawer is opened. When viewing TODAY
  // and there's no shift at all yet (none open AND none already closed), block
  // the register behind a "start the day" prompt so tickets can't be rung up
  // against an uncounted/uninitialized drawer. A previously-closed shift means
  // the day was run, so we don't block (header OPEN SHIFT button still works).
  const needsShiftOpen = shiftsLoaded && isToday && !shift && closedShifts.length === 0;

  const [openTicket, setOpenTicket] = useState<Ticket | null>(null);

  // Keep the currently-open ticket modal in sync with the freshly-fetched
  // tickets list. If the cashier has the modal open and another part of
  // the app updates this ticket (e.g. queue→ticket reconciliation adds a
  // new line, another tab edits payments), find the matching row in the
  // refreshed `tickets` list and rebind it so the modal re-renders with
  // the new line items + totals.
  useEffect(() => {
    if (!openTicket) return;
    const fresh = tickets.find((t) => t.id === openTicket.id);
    if (!fresh) return;
    if (fresh.updatedAt !== openTicket.updatedAt) {
      setOpenTicket(fresh);
    }
  }, [tickets, openTicket]);
  const [showOpenShift, setShowOpenShift] = useState(false);
  // "START THE DAY" is a full-screen overlay, so it also covers the date
  // navigation — with no shift open there was no way to reach an earlier day
  // and read past tickets. Dismissing it lets the register be browsed;
  // `needsShiftOpen` is today-only, so stepping back a day keeps it away on
  // its own. Resets on remount, so the prompt still greets the next open of
  // the Register rather than being permanently silenced.
  const [shiftPromptDismissed, setShiftPromptDismissed] = useState(false);
  const [showCloseShift, setShowCloseShift] = useState(false);
  const [viewShift, setViewShift] = useState<Shift | null>(null);
  // Opening a CLOSED shift is gated behind the master PIN (Tony 2026-08-31).
  // A closed shift is the day's finished cash count; it is a record, not a
  // working screen. Gated per open rather than unlocked for the session —
  // there are only one or two a day, so a prompt each time costs nothing and
  // keeps the gate meaningful.
  const [pendingViewShift, setPendingViewShift] = useState<Shift | null>(null);
  const [showClockModal, setShowClockModal] = useState(false);
  const [showGiftLookup, setShowGiftLookup] = useState(false);

  const [sortKey, setSortKey] = useState<SortKey>('time');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  function handleSortChange(k: SortKey) {
    if (k === sortKey) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(k);
      setSortDir(k === 'time' || k === 'total' || k === 'number' ? 'desc' : 'asc');
    }
  }

  const receptionists = useMemo(
    () => state.manicurists.filter((m) => m.isReceptionist),
    [state.manicurists],
  );

  // Every receptionist code, passed to the gate on EVERY date — not because
  // they all open it, but so the alert can name whoever typed one. A code
  // refused on a previous day still tells Tony who tried; before this, his
  // 9/09 test on the 9/08 drawer pushed "Admin PIN failed" with no name.
  const receptionistPins = useMemo(
    () => receptionists
      .filter((r) => r.pinCode)
      .map((r) => ({ pin: r.pinCode as string, name: r.name })),
    [receptionists],
  );

  // ...but a personal code only UNLOCKS today's drawer (Tony 2026-09-09).
  // Reopening the day she just closed is ordinary receptionist work (a missed
  // ticket, a mis-keyed payment); reaching back into a previous day is not, and
  // stays master-PIN-only.
  const canUseOwnPin =
    pendingViewShift !== null && pendingViewShift.businessDate === getTodayLA();
  const openTickets = useMemo(() => tickets.filter((t) => t.status === 'open'), [tickets]);
  const closedTickets = useMemo(() => tickets.filter((t) => t.status === 'closed'), [tickets]);
  const voidedTickets = useMemo(() => tickets.filter((t) => t.status === 'voided'), [tickets]);

  async function handleNewBlank() {
    const created = await createTicketAtCheckin({
      queueEntryId: null,
      appointmentId: null,
      clientName: 'Walk-in',
      primaryManicuristId: null,
      primaryManicuristName: '',
      primaryManicuristColor: '#9ca3af',
      items: [],
    });
    if (created) {
      await refresh();
      setOpenTicket(created);
    }
  }

  function shiftDate(days: number) {
    const d = new Date(dateLA + 'T12:00:00');
    d.setDate(d.getDate() + days);
    const next = getLocalDateStr(d);
    if (next <= getTodayLA()) setDateLA(next);
  }

  return (
    <div className="h-full overflow-y-auto bg-[#fafafa]">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 flex flex-col gap-6">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-bebas text-3xl tracking-widest text-gray-900">REGISTER</h1>
          <div className="flex items-center gap-1 ml-2">
            <button onClick={() => shiftDate(-1)}
              className="p-1.5 rounded-lg border border-gray-200 text-gray-500 hover:bg-white">
              <ChevronLeft size={14} />
            </button>
            <span className="font-mono text-xs font-semibold px-3 py-1.5 border border-gray-200 rounded-lg bg-white">
              {isToday ? 'TODAY' : dateLA}
            </span>
            <button onClick={() => shiftDate(1)}
              disabled={isToday}
              className="p-1.5 rounded-lg border border-gray-200 text-gray-500 hover:bg-white disabled:opacity-30">
              <ChevronRight size={14} />
            </button>
            <div className="relative">
              <button onClick={() => setDatePickerOpen((v) => !v)} title="Pick a date"
                className="p-1.5 rounded-lg border border-gray-200 text-pink-500 hover:bg-white">
                <Calendar size={14} />
              </button>
              {datePickerOpen && (
                <DatePickerPopover
                  value={dateLA}
                  today={getTodayLA()}
                  onChange={(d) => { if (d <= getTodayLA()) setDateLA(d); }}
                  onClose={() => setDatePickerOpen(false)}
                />
              )}
            </div>
          </div>
          <button onClick={() => void refresh()}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 text-gray-500 hover:bg-white font-mono text-[10px] font-semibold tracking-wider"
            title="Refresh">
            <RefreshCw size={12} />
          </button>

          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() => setShowClockModal(true)}
              title="Clock in / Clock out"
              className="relative flex items-center justify-center h-12 w-[72px] rounded-lg border border-gray-200 bg-gradient-to-br from-amber-50 to-indigo-50 hover:from-amber-100 hover:to-indigo-100 text-gray-700"
            >
              <Sun size={30} strokeWidth={2.25} className="text-amber-500 -mr-2" />
              <Moon size={26} strokeWidth={2.25} className="text-indigo-500" />
            </button>
            {closedShifts.map((cs) => (
              <button
                key={cs.id}
                onClick={() => setPendingViewShift(cs)}
                title={`${cs.closedAt ? `Closed ${new Date(cs.closedAt).toLocaleString()} — ` : ''}${
                  cs.businessDate === getTodayLA()
                    ? 'enter your PIN to open'
                    : 'admin PIN required to open'
                }`}
                className="h-12 px-4 rounded-lg bg-gray-100 text-gray-600 hover:bg-gray-200 hover:text-gray-800 font-mono text-sm font-bold tracking-wider border border-gray-200 transition-colors flex items-center"
              >
                SHIFT CLOSED
              </button>
            ))}
            {shift ? (
              <>
                <span className="h-12 px-4 rounded-lg bg-emerald-50 text-emerald-700 font-mono text-sm font-bold tracking-wider border border-emerald-200 flex items-center gap-2">
                  <Unlock size={16} /> SHIFT OPEN
                </span>
                <button onClick={() => setShowCloseShift(true)}
                  className="h-12 px-4 flex items-center gap-2 rounded-lg border border-red-300 bg-red-50 text-red-600 hover:bg-red-100 hover:border-red-400 font-mono text-sm font-bold transition-colors">
                  <Lock size={16} /> CLOSE SHIFT
                </button>
              </>
            ) : (
              <button onClick={() => setShowOpenShift(true)}
                className="h-12 px-4 flex items-center gap-2 rounded-lg bg-gray-900 text-white hover:bg-gray-800 font-mono text-sm font-bold">
                <Unlock size={16} /> OPEN SHIFT
              </button>
            )}
            {/* Dismissing the START THE DAY overlay is for BROWSING, not for
                ringing up. handleNewBlank never referenced the shift, so
                without this the X would quietly hand back the exact thing the
                overlay exists to prevent: a ticket against an uncounted
                drawer. Today-only (needsShiftOpen), so past dates are
                unaffected. */}
            <button onClick={handleNewBlank}
              disabled={needsShiftOpen}
              title={needsShiftOpen ? 'Open the shift before ringing up a ticket' : undefined}
              className="h-12 px-4 flex items-center gap-2 rounded-lg border border-yellow-400 bg-yellow-50 text-yellow-700 hover:bg-yellow-100 hover:border-yellow-500 font-mono text-sm font-bold transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-yellow-50 disabled:hover:border-yellow-400">
              + NEW TICKET
            </button>
            <button
              onClick={() => setShowGiftLookup(true)}
              title="Gift certificate lookup"
              aria-label="Gift certificate lookup"
              className="h-12 w-12 flex items-center justify-center rounded-lg border border-pink-300 bg-pink-50 text-pink-600 hover:bg-pink-100 hover:border-pink-400 transition-colors"
            >
              <Gift size={24} strokeWidth={2.25} />
            </button>
          </div>
        </div>

        {droppedLines.length > 0 && (
          <div className="rounded-2xl border border-red-300 bg-red-50 px-4 py-3 flex flex-col gap-2">
            <div className="flex items-center gap-2 font-mono text-sm font-bold text-red-700">
              <Lock size={16} />
              {droppedLines.length === 1
                ? '1 SERVICE PERFORMED AFTER CLOSE — NOT BILLED'
                : `${droppedLines.length} SERVICES PERFORMED AFTER CLOSE — NOT BILLED`}
            </div>
            {droppedLines.map((d) => {
              const t = tickets.find((x) => x.ticketNumber === d.ticketNumber);
              return (
                <div key={d.id} className="flex flex-wrap items-center gap-2 font-mono text-xs text-red-800">
                  <span className="font-bold">#{d.ticketNumber ?? '?'}</span>
                  {t && <span>{t.clientName}</span>}
                  <span className="text-red-600">·</span>
                  <span>{d.manicuristName ?? 'unknown staff'}</span>
                  <span className="text-red-600">·</span>
                  <span>{d.service ?? 'service'}</span>
                  {d.priceCents != null && <span className="font-bold">{formatMoneyCents(d.priceCents)}</span>}
                  <span className="text-red-600">— the ticket was already {d.ticketStatus ?? 'closed'}</span>
                  <button
                    onClick={async () => { if (await resolveDroppedLine(d.id)) void refreshDropped(); }}
                    className="ml-auto px-2.5 py-1 rounded-lg border border-red-400 text-red-700 hover:bg-red-100 font-mono text-[11px] font-bold"
                  >
                    MARK HANDLED
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {historyMismatches.length > 0 && (
          <div className="rounded-2xl border border-amber-400 bg-amber-50 px-4 py-3 flex flex-col gap-2">
            <div className="flex items-center gap-2 font-mono text-sm font-bold text-amber-800">
              <AlertTriangle size={16} />
              {historyMismatches.length === 1
                ? 'TURNS / HISTORY DON\'T MATCH 1 TICKET LINE — FIX IN HISTORY'
                : `TURNS / HISTORY DON'T MATCH ${historyMismatches.length} TICKET LINES — FIX IN HISTORY`}
            </div>
            {historyMismatches.map((m, i) => {
              const t = tickets.find((x) => x.id === m.ticketId);
              const what =
                m.kind === 'missing_in_history' ? `on the ticket but missing from ${m.staffName}'s History`
                : m.kind === 'extra_in_history' ? `in ${m.staffName}'s History but not on the ticket for ${m.staffName}`
                : m.kind === 'request_not_recorded' ? `booked as a request (R) but History doesn't show it as one`
                : `History credits ${m.recordedTurn} turn${m.recordedTurn === 1 ? '' : 's'}, should be ${m.expectedTurn}`;
              return (
                <button
                  key={`${m.ticketId}-${m.kind}-${m.staffName}-${m.service}-${i}`}
                  onClick={() => { if (t) setOpenTicket(t); }}
                  className="flex flex-wrap items-center gap-2 font-mono text-xs text-amber-900 text-left hover:underline"
                >
                  <span className="font-bold">#{m.ticketNumber}</span>
                  <span>{m.clientName}</span>
                  <span className="text-amber-600">·</span>
                  <span className="font-bold">{m.staffName}</span>
                  <span className="text-amber-600">·</span>
                  <span>{m.service}</span>
                  <span className="text-amber-700">— {what}</span>
                </button>
              );
            })}
          </div>
        )}

        <Section
          title="OPEN TICKETS"
          count={openTickets.length}
          empty="No open tickets."
          loading={loading}
        >
          <TicketList tickets={openTickets} onClick={setOpenTicket} sortKey={sortKey} sortDir={sortDir} onSortChange={handleSortChange} />
        </Section>

        <Section
          title="CLOSED TICKETS"
          count={closedTickets.length}
          empty="No closed tickets yet."
          loading={loading}
        >
          <TicketList tickets={closedTickets} onClick={setOpenTicket} sortKey={sortKey} sortDir={sortDir} onSortChange={handleSortChange} />
        </Section>

        {voidedTickets.length > 0 && (
          <Section
            title="VOIDED"
            count={voidedTickets.length}
            empty=""
            loading={false}
            muted
          >
            <TicketList tickets={voidedTickets} onClick={setOpenTicket} sortKey={sortKey} sortDir={sortDir} onSortChange={handleSortChange} />
          </Section>
        )}
      </div>

      {openTicket && (
        <TicketModal
          ticket={openTicket}
          onClose={() => { setOpenTicket(null); void refresh(true); void refreshShift(); }}
          onChanged={(saved) => setOpenTicket(saved)}
        />
      )}
      {needsShiftOpen && !showOpenShift && !shiftPromptDismissed && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 flex flex-col items-center text-center gap-4 animate-modal-in">
            <button
              onClick={() => setShiftPromptDismissed(true)}
              title="Close — browse tickets without opening the shift"
              aria-label="Close"
              className="absolute top-3 right-3 p-2 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
            >
              <X size={18} />
            </button>
            <div className="h-14 w-14 rounded-full bg-gray-900 text-white flex items-center justify-center">
              <Unlock size={26} />
            </div>
            <h2 className="font-bebas text-3xl tracking-widest text-gray-900">START THE DAY</h2>
            <p className="font-mono text-sm text-gray-500">
              No shift is open yet. Count the drawer and open the shift before
              ringing up any tickets.
            </p>
            <button onClick={() => setShowOpenShift(true)}
              className="mt-2 h-12 px-6 flex items-center gap-2 rounded-lg bg-gray-900 text-white hover:bg-gray-800 font-mono text-sm font-bold">
              <Unlock size={16} /> OPEN SHIFT
            </button>
            <p className="font-mono text-[11px] text-gray-400">
              or close this to look back at past tickets
            </p>
          </div>
        </div>
      )}
      {showOpenShift && (
        <OpenShiftModal
          receptionists={receptionists}
          onClose={() => setShowOpenShift(false)}
          onOpened={() => { setShowOpenShift(false); void refreshShift(); }}
          onClockIn={(id) => dispatch({ type: 'CLOCK_IN', id })}
        />
      )}
      {showCloseShift && shift && (
        <CloseShiftScreen
          shift={shift}
          receptionists={receptionists}
          onClose={() => setShowCloseShift(false)}
          onClosed={() => { setShowCloseShift(false); void refreshShift(); }}
        />
      )}
      <PinVerifyModal
        isOpen={pendingViewShift !== null}
        gate="register:closed-shift"
        detail={pendingViewShift ? `drawer #${pendingViewShift.drawerNumber} · ${pendingViewShift.businessDate}` : undefined}
        staffPins={receptionistPins}
        staffPinsUnlock={canUseOwnPin}
        staffPinDeniedMessage="Your PIN opens today's shift only — a previous day needs the Admin PIN."
        title={
          canUseOwnPin
            ? 'Enter your PIN to open the closed shift'
            : 'Enter Admin PIN to open a closed shift'
        }
        onSuccess={() => { setViewShift(pendingViewShift); setPendingViewShift(null); }}
        onCancel={() => setPendingViewShift(null)}
      />
      {viewShift && (
        <CloseShiftScreen
          shift={viewShift}
          receptionists={receptionists}
          onClose={() => setViewShift(null)}
          onClosed={() => setViewShift(null)}
        />
      )}
      {showGiftLookup && <GiftCertLookupModal onClose={() => setShowGiftLookup(false)} />}
      {showClockModal && (
        <ReceptionistClockModal
          receptionists={state.manicurists.filter((m) => m.isReceptionist)}
          onClose={() => setShowClockModal(false)}
          onClockIn={(id) => dispatch({ type: 'CLOCK_IN', id })}
          onClockOut={(id) => dispatch({ type: 'CLOCK_OUT', id })}
        />
      )}
    </div>
  );
}

function Section({
  title, count, totalCents, empty, loading, muted, children,
}: {
  title: string;
  count: number;
  totalCents?: number;
  empty: string;
  loading: boolean;
  muted?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`bg-white rounded-xl border border-gray-100 overflow-hidden ${muted ? 'opacity-70' : ''}`}>
      <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-3">
        <h2 className="font-bebas text-xl tracking-widest text-gray-900">{title}</h2>
        <span className="font-mono text-[10px] text-gray-400">{count}</span>
        {totalCents !== undefined && count > 0 && (
          <span className="ml-auto font-mono text-xs font-bold text-gray-700">
            {formatMoneyCents(totalCents)}
          </span>
        )}
      </div>
      <div>
        {loading ? (
          <div className="px-4 py-8 text-center font-mono text-xs text-gray-400">Loading…</div>
        ) : count === 0 ? (
          empty ? (
            <div className="px-4 py-8 text-center font-mono text-xs text-gray-400">{empty}</div>
          ) : null
        ) : (
          children
        )}
      </div>
    </div>
  );
}

function TicketList({
  tickets, onClick, sortKey, sortDir, onSortChange,
}: {
  tickets: Ticket[];
  onClick: (t: Ticket) => void;
  sortKey: SortKey;
  sortDir: SortDir;
  onSortChange: (k: SortKey) => void;
}) {
  const { dispatch } = useApp();
  // Book this client's next visit straight from a closed ticket — same
  // pre-fill as the ticket's own BOOK APPT button, so the receptionist
  // doesn't re-pick the client. Dated today (a closed ticket may be from a
  // past day; the next booking is from now on).
  function bookNextAppt(t: Ticket) {
    const parts = (t.clientName ?? '').trim().split(/\s+/);
    const first = parts.shift() ?? '';
    const last = parts.join(' ');
    dispatch({
      type: 'SET_APPOINTMENT_DRAFT',
      draft: {
        date: getTodayLA(),
        clientFirstName: first,
        clientLastName: last,
        clientPhone: t.clientPhone ?? '',
      },
    });
    dispatch({ type: 'SET_MODAL', modal: 'addAppointment' });
  }
  const sorted = useMemo(() => {
    const dirMul = sortDir === 'asc' ? 1 : -1;
    return [...tickets].sort((a, b) => {
      switch (sortKey) {
        case 'number': return (a.ticketNumber - b.ticketNumber) * dirMul;
        case 'total':  return (a.totalCents - b.totalCents) * dirMul;
        case 'client': return a.clientName.localeCompare(b.clientName) * dirMul;
        case 'staff':  return (a.primaryManicuristName ?? '').localeCompare(b.primaryManicuristName ?? '') * dirMul;
        case 'time':
        default:       return (a.openedAt - b.openedAt) * dirMul;
      }
    });
  }, [tickets, sortKey, sortDir]);

  return (
    <div>
      <div className="grid grid-cols-[60px_80px_180px_minmax(160px,1.2fr)_minmax(220px,2fr)_150px] gap-3 px-4 py-2 border-b border-gray-100 font-mono text-base tracking-wider font-normal text-gray-400 uppercase">
        <SortHdr label="#"      keyId="number" sortKey={sortKey} sortDir={sortDir} onClick={onSortChange} />
        <SortHdr label="Time"   keyId="time"   sortKey={sortKey} sortDir={sortDir} onClick={onSortChange} />
        <SortHdr label="Client" keyId="client" sortKey={sortKey} sortDir={sortDir} onClick={onSortChange} />
        <SortHdr label="Staff"  keyId="staff"  sortKey={sortKey} sortDir={sortDir} onClick={onSortChange} />
        <span>Services</span>
        <SortHdr label="Total"  keyId="total"  sortKey={sortKey} sortDir={sortDir} onClick={onSortChange} align="right" />
      </div>
      {sorted.map((t) => (
        // Row is a div+role rather than a button element so the per-row
        // Print icon can be a real nested button (nested buttons are
        // invalid HTML and React will warn). Keyboard activation
        // (Enter/Space) is restored explicitly.
        <div
          key={t.id}
          role="button"
          tabIndex={0}
          onClick={() => onClick(t)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onClick(t);
            }
          }}
          className="w-full grid grid-cols-[60px_80px_180px_minmax(160px,1.2fr)_minmax(220px,2fr)_150px] gap-3 px-4 py-3 border-b border-gray-50 last:border-b-0 hover:bg-pink-100 transition-colors text-left items-center cursor-pointer focus:outline-none focus:bg-pink-100"
        >
          <span className="font-mono text-base font-bold text-gray-900">#{t.ticketNumber}</span>
          <span className="font-mono text-base text-gray-700">{formatTimeShort(t.openedAt)}</span>
          <span className="font-mono text-base font-semibold text-gray-900 truncate">{t.clientName}</span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-base text-gray-700 min-w-0">
            {(() => {
              const seen = new Set<string>();
              const list: { id: string; name: string; color: string }[] = [];
              for (const it of t.items) {
                // Service lines credit the manicurist who did the work; gift
                // certificate lines credit the receptionist who sold the
                // card (GiftCardSaleModal stamps staff1 for exactly this).
                // A ticket that's ONLY a gift card sale has no service line
                // at all, so excluding gift_card_sale here left the Staff
                // column blank even though the seller is right there on the
                // line — Tony 2026-07-28.
                if (it.kind !== 'service' && it.kind !== 'gift_card_sale') continue;
                // One name per assignment, matching the count badge: a tech
                // assigned again later (new queue entry) is listed again, in
                // service order. Services from one assignment share the queue
                // entry before `#svcN`, so they list the name once.
                const assignment = it.kind === 'service' && it.queueEntryId ? it.queueEntryId.split('#')[0] : '';
                const key = (it.staff1Id ?? '') + '|' + (it.staff1Name ?? '') + '|' + assignment;
                if (seen.has(key) || !it.staff1Name) continue;
                seen.add(key);
                list.push({ id: it.staff1Id ?? '', name: it.staff1Name, color: it.staff1Color });
              }
              if (list.length === 0 && t.primaryManicuristName) {
                list.push({ id: t.primaryManicuristId ?? '', name: t.primaryManicuristName, color: t.primaryManicuristColor });
              }
              if (list.length === 0) return <span className="text-gray-300">—</span>;
              return list.map((s, i) => (
                <span key={(s.id || s.name) + '-' + i} className="inline-flex items-center gap-1 min-w-0">
                  <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: s.color }} />
                  <span className="truncate">{s.name}</span>
                </span>
              ));
            })()}
          </span>
          <span className="font-mono text-base text-gray-700 flex items-start gap-2 min-w-0">
            {t.items.length > 0 ? (
              <>
                <span className="flex-shrink-0 w-7 h-7 rounded-full border-2 border-red-500 text-red-600 font-mono text-base font-bold flex items-center justify-center">
                  {(() => {
                    // One ticket per assignment. Services a tech was given in
                    // one assignment share a queue entry (`<id>#svc0`,
                    // `<id>#svc1`) and count once; a tech assigned again later
                    // for another service (new queue entry) counts again.
                    // Lines with no queue entry fall back to one per tech, and
                    // lines with no staff yet count on their own.
                    const svc = t.items.filter((i) => i.kind === 'service');
                    const keys = new Set(svc.map((i, idx) => {
                      const tech = i.staff1Id || i.staff1Name || `line-${idx}`;
                      const assignment = i.queueEntryId ? i.queueEntryId.split('#')[0] : '';
                      return `${tech}|${assignment}`;
                    }));
                    return keys.size;
                  })()}
                </span>
                <span className="text-gray-700 leading-snug break-words self-center">{t.items.map((i) => i.name).join(', ')}</span>
              </>
            ) : (
              <span>—</span>
            )}
          </span>
          <span className="font-mono text-base font-bold text-gray-900 text-right flex items-center justify-end gap-3">
            {formatMoneyCents(t.totalCents)}
            {t.status === 'closed' && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); bookNextAppt(t); }}
                title="Book appointment"
                aria-label={'Book appointment for ' + (t.clientName || 'client')}
                className="p-1 -m-1 rounded text-gray-400 hover:text-pink-600 hover:bg-pink-50 transition-colors"
              >
                <CalendarPlus size={20} />
              </button>
            )}
            {t.status === 'closed' ? (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); printReceipt(t); }}
                title="Print receipt"
                aria-label={'Print receipt for ticket #' + t.ticketNumber}
                className="p-1 -m-1 rounded text-gray-400 hover:text-pink-600 hover:bg-pink-50 transition-colors"
              >
                <Printer size={20} />
              </button>
            ) : (
              <Receipt size={12} className="text-gray-300" />
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

function SortHdr({
  label, keyId, sortKey, sortDir, onClick, align = 'left',
}: {
  label: string;
  keyId: SortKey;
  sortKey: SortKey;
  sortDir: SortDir;
  onClick: (k: SortKey) => void;
  align?: 'left' | 'right';
}) {
  const active = sortKey === keyId;
  return (
    <button
      onClick={() => onClick(keyId)}
      className={`flex items-center gap-1 font-mono text-base tracking-wider font-normal uppercase hover:text-gray-700 transition-colors ${
        align === 'right' ? 'justify-end' : ''
      } ${active ? 'text-gray-700' : 'text-gray-400'}`}
    >
      <span>{label}</span>
      {active && (sortDir === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />)}
    </button>
  );
}
