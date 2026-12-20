// SalesReport — Blueprint → Reports → Sales
//
// Closed tickets only (voided / open are excluded — they show in their own
// report). Aggregates totals, payment-method breakdown, and a per-day
// breakdown table.

import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import type { Shift, ShiftMovement, Ticket } from '../../types';
import { fetchTicketsForRange, fetchVoidedTicketsForRange } from '../../lib/tickets';
import { fetchShiftsForRange, fetchShiftMovements } from '../../lib/shifts';
import {
  BILL_DENOMINATIONS_CENTS, COIN_DENOMINATIONS_CENTS, totalFromCount,
} from '../register/MoneyCountTable';
import { useApp } from '../../state/AppContext';
import { getLocalDateStr } from '../../utils/time';
import {
  ReportRangeHeader, useReportRange, formatMoney, formatLongDate, formatTime, eachDateInRange,
} from './reportShared';

// Local shape for the void / cancellation detail rows. Built from both voided
// tickets and cancelled/no-show appointments, but rendered as TWO separate
// panels (Tony 2026-09-09) — see the split below.
interface CancelRow {
  id: string;
  date: string;
  whenMs: number;
  source: 'ticket' | 'appointment';
  status: 'voided' | 'cancelled' | 'no-show';
  clientName: string;
  reason: string;
  amountCents: number;
  byReceptionistName: string;
}

/**
 * Summary line built from the non-empty categories only.
 *
 * Naming a category that has nothing in it ("0 voided") reads as a thing to go
 * find rather than as an absence — that's what sent Tony to the Register
 * looking for voids on a day that had none.
 */
function countLine(parts: Array<[number, string]>): string {
  const said = parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`);
  return said.length > 0 ? said.join(' · ') : 'none';
}

export default function SalesReport() {
  const [range, setRange] = useReportRange();
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [voidedTickets, setVoidedTickets] = useState<Ticket[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedTicketId, setExpandedTicketId] = useState<string | null>(null);
  const [selectedShift, setSelectedShift] = useState<Shift | null>(null);
  const { state, ensureAppointmentsFrom } = useApp();
  // The tablets only hold a week of appointments at boot (see
  // APPT_WINDOW_DAYS_BACK). This report scans them for cancellations and
  // no-shows across a range the user picks, so pull that range in first or it
  // silently under-reports the further back you look.
  useEffect(() => { void ensureAppointmentsFrom(range.from); }, [range.from, ensureAppointmentsFrom]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      // Tickets + shifts in parallel — the Shifts section needs the drawer
      // sessions across the same date range. voidedTickets is a SEPARATE
      // fetch scoped by when the void actually happened (not business_date)
      // — see fetchVoidedTicketsForRange for why.
      const [allTickets, allShifts, allVoided] = await Promise.all([
        fetchTicketsForRange(range.from, range.to),
        fetchShiftsForRange(range.from, range.to),
        fetchVoidedTicketsForRange(range.from, range.to),
      ]);
      if (!cancelled) {
        setTickets(allTickets);
        setShifts(allShifts);
        setVoidedTickets(allVoided);
        setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [range.from, range.to]);

  // Map manicurist id → display name so the shifts table can render the
  // human name beside each opened_by / closed_by id without re-fetching.
  const manicuristNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of state.manicurists) m.set(r.id, r.name);
    return m;
  }, [state.manicurists]);

  // Only closed tickets count toward "sales" — open tickets are still in
  // progress and voided tickets are tracked in the Cancellation report.
  const closed = useMemo(() => tickets.filter((t) => t.status === 'closed'), [tickets]);

  // Per-ticket discount total = ticket-level discount + sum of line-level
  // discounts. Captures both "20% off the manicure" (line) and "loyalty
  // $5 off the whole ticket" (header).
  function ticketDiscountTotalCents(t: Ticket): number {
    let lineDiscount = 0;
    for (const it of t.items) lineDiscount += it.discountCents || 0;
    return (t.discountCents || 0) + lineDiscount;
  }

  const summary = useMemo(() => {
    let count = 0;
    let grossCents = 0;
    let tipCents = 0;
    let taxCents = 0;
    let discountCents = 0;
    // Per-line breakdown: ext of every service line vs gift_card_sale line.
    // Lines with kind='retail' or 'discount' don't count toward either of
    // these two and stay in Gross via t.totalCents.
    let serviceSalesCents = 0;
    let giftSalesCents = 0;
    for (const t of closed) {
      count += 1;
      grossCents += t.totalCents;
      tipCents += t.tipCents;
      taxCents += t.taxCents;
      discountCents += ticketDiscountTotalCents(t);
      for (const it of t.items) {
        // A redo deduction takes back service money, so it nets against it.
        if (it.kind === 'service' || it.kind === 'redo') serviceSalesCents += it.extPriceCents;
        else if (it.kind === 'gift_card_sale') giftSalesCents += it.extPriceCents;
      }
    }
    return { count, grossCents, tipCents, taxCents, discountCents, serviceSalesCents, giftSalesCents };
  }, [closed]);

  const discountTickets = useMemo(() => {
    return closed
      .map((t) => ({ ...t, totalDiscountCents: ticketDiscountTotalCents(t) }))
      .filter((t) => t.totalDiscountCents > 0)
      .sort((a, b) => b.totalDiscountCents - a.totalDiscountCents);
  }, [closed]);

  // Voids and cancellations: voided tickets in range + cancelled/no-show
  // appointments in range. Same logic as the legacy CancellationReport,
  // inlined here so everything for the date range is on one page.
  const receptionistNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of state.manicurists) m.set(r.id, r.name);
    return m;
  }, [state.manicurists]);

  const cancelRows = useMemo<CancelRow[]>(() => {
    const out: CancelRow[] = [];
    // voidedTickets is already scoped to the void date (not business_date) —
    // see fetchVoidedTicketsForRange. Use closedAt (stamped at void time) as
    // the row's timestamp; fall back to updatedAt for the rare legacy row.
    for (const t of voidedTickets) {
      const whenMs = t.closedAt ?? t.updatedAt;
      const byName = t.voidedByReceptionistId
        ? receptionistNameById.get(t.voidedByReceptionistId) ?? '(removed)'
        : '—';
      out.push({
        id: `t:${t.id}`,
        date: getLocalDateStr(new Date(whenMs)),
        whenMs,
        source: 'ticket',
        status: 'voided',
        clientName: t.clientName || 'Walk-in',
        reason: t.voidReason || '',
        amountCents: t.totalCents,
        byReceptionistName: byName,
      });
    }
    // Appointments have no dedicated "cancelled at" column, but every
    // UPDATE_APPOINTMENT (including the status flip to cancelled/no-show)
    // bumps lastEditedAt — use that as the actual cancellation date instead
    // of the appointment's scheduled date, which can be in the future (the
    // Kerri 7/30 10am case: cancelled well before the slot itself). Legacy
    // rows cancelled before lastEditedAt existed fall back to the scheduled
    // date/time.
    for (const a of state.appointments) {
      if (a.status !== 'cancelled' && a.status !== 'no-show') continue;
      const [hh, mm] = (a.time || '00:00').split(':').map((s) => parseInt(s, 10));
      const scheduled = new Date(a.date + 'T12:00:00');
      scheduled.setHours(Number.isFinite(hh) ? hh : 12, Number.isFinite(mm) ? mm : 0, 0, 0);
      const whenMs = a.lastEditedAt ?? scheduled.getTime();
      const date = a.lastEditedAt ? getLocalDateStr(new Date(whenMs)) : a.date;
      if (date < range.from || date > range.to) continue;
      // Best-effort only: lastEditedByReceptionistId is "who made the most
      // recent edit," which is usually the cancel/no-show action itself
      // (appointments rarely get touched again after) but isn't guaranteed —
      // there's no PIN gate on the cancel/no-show actions themselves to
      // confirm it. Shows the name when known, '—' otherwise.
      const apptByName = a.lastEditedByReceptionistId
        ? receptionistNameById.get(a.lastEditedByReceptionistId) ?? '(removed)'
        : '—';
      out.push({
        id: `a:${a.id}`,
        date,
        whenMs,
        source: 'appointment',
        status: a.status as 'cancelled' | 'no-show',
        clientName: a.clientName || 'Walk-in',
        reason: a.notes || '',
        amountCents: 0,
        byReceptionistName: apptByName,
      });
    }
    return out.sort((a, b) => b.whenMs - a.whenMs);
  }, [voidedTickets, state.appointments, range.from, range.to, receptionistNameById]);

  const cancelSummary = useMemo(() => {
    let voided = 0;
    let cancelled = 0;
    let noShow = 0;
    let lostCents = 0;
    for (const r of cancelRows) {
      if (r.status === 'voided') { voided += 1; lostCents += r.amountCents; }
      else if (r.status === 'cancelled') cancelled += 1;
      else if (r.status === 'no-show') noShow += 1;
    }
    return { voided, cancelled, noShow, lostCents };
  }, [cancelRows]);

  // The two panels. They were one merged list titled "CANCELLATIONS & VOID",
  // which read as if every row were a void: on 9/08 it showed three cancelled
  // APPOINTMENTS and sent Tony to the Register hunting for voided tickets that
  // never existed (there were none — 68 tickets, all closed). A cancelled
  // appointment never creates a ticket, so it can never appear on the
  // Register; the two belong in separate sections with separate counts.
  const voidRows = useMemo(() => cancelRows.filter((r) => r.source === 'ticket'), [cancelRows]);
  const apptCancelRows = useMemo(
    () => cancelRows.filter((r) => r.source === 'appointment'),
    [cancelRows],
  );

  const byPaymentMethod = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of closed) {
      for (const p of t.payments) {
        const k = p.method;
        map.set(k, (map.get(k) ?? 0) + p.amountCents);
      }
    }
    return Array.from(map.entries())
      .map(([method, cents]) => ({ method, cents }))
      .sort((a, b) => b.cents - a.cents);
  }, [closed]);

  // Payment totals + variance summary. Variance is the sum of
  // (declared_cash_cents - expected_cash_cents) across every CLOSED shift in
  // the range — positive = over, negative = short. Open shifts have no
  // variance yet so they don't count.
  const paymentSummary = useMemo(() => {
    const totalPaymentsCents = byPaymentMethod.reduce((s, p) => s + p.cents, 0);
    let varianceCents = 0;
    let reconciledShifts = 0;
    let openShifts = 0;
    for (const sh of shifts) {
      if (sh.status === 'closed') {
        varianceCents += sh.varianceCents ?? 0;
        reconciledShifts += 1;
      } else if (sh.status === 'open') {
        openShifts += 1;
      }
    }
    return { totalPaymentsCents, varianceCents, reconciledShifts, openShifts };
  }, [byPaymentMethod, shifts]);

  const byDay = useMemo(() => {
    const dates = eachDateInRange(range);
    const map = new Map<string, { count: number; grossCents: number; tipCents: number }>();
    for (const d of dates) map.set(d, { count: 0, grossCents: 0, tipCents: 0 });
    for (const t of closed) {
      const cur = map.get(t.businessDate);
      if (!cur) continue;
      cur.count += 1;
      cur.grossCents += t.totalCents;
      cur.tipCents += t.tipCents;
    }
    return dates.map((d) => ({ date: d, ...map.get(d)! }));
  }, [closed, range]);

  return (
    <div className="p-6 overflow-y-auto h-full space-y-5">
      <ReportRangeHeader title="SALES" range={range} onRangeChange={setRange} />

      {/* Shifts — who opened/closed each drawer session in this range */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100">
          <h3 className="font-bebas text-lg tracking-[2px] text-gray-800">SHIFTS</h3>
        </div>
        {shifts.length === 0 ? (
          <div className="px-4 py-6 text-center font-mono text-xs text-gray-400">
            {loading ? 'Loading…' : 'No shifts opened in this range.'}
          </div>
        ) : (
          <div>
            <div className="grid grid-cols-[110px_120px_1fr_120px_1fr_90px_100px] gap-2 px-4 py-2 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
              <span>Date</span>
              <span>Opened</span>
              <span>Opened by</span>
              <span>Closed</span>
              <span>Closed by</span>
              <span className="text-right">Variance</span>
              <span className="text-right">Status</span>
            </div>
            {shifts.map((s, idx) => {
              const openedName = s.openedByReceptionistId
                ? manicuristNameById.get(s.openedByReceptionistId) ?? '(removed)'
                : '—';
              const closedName = s.closedByReceptionistId
                ? manicuristNameById.get(s.closedByReceptionistId) ?? '(removed)'
                : '—';
              const variance = s.varianceCents ?? null;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSelectedShift(s)}
                  title="View closing details"
                  className={`w-full text-left grid grid-cols-[110px_120px_1fr_120px_1fr_90px_100px] gap-2 px-4 py-2.5 border-b border-gray-50 last:border-b-0 items-center transition-colors cursor-pointer hover:bg-gray-100 focus:outline-none focus:bg-gray-100 ${
                    idx % 2 === 1 ? 'bg-gray-50' : 'bg-white'
                  }`}
                >
                  <span className="font-mono text-sm text-gray-800 underline decoration-dotted decoration-gray-300 underline-offset-2">{formatLongDate(s.businessDate)}</span>
                  <span className="font-mono text-sm text-gray-700">
                    {new Date(s.openedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                  </span>
                  <span className="font-mono text-sm text-gray-800 truncate" title={openedName}>{openedName}</span>
                  <span className="font-mono text-sm text-gray-700">
                    {s.closedAt
                      ? new Date(s.closedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
                      : '—'}
                  </span>
                  <span className="font-mono text-sm text-gray-800 truncate" title={closedName}>{closedName}</span>
                  <span
                    className={`font-mono text-sm text-right ${
                      variance === null
                        ? 'text-gray-400'
                        : variance === 0
                          ? 'text-gray-700'
                          : variance > 0
                            ? 'text-emerald-600'
                            : 'text-red-600'
                    }`}
                  >
                    {variance === null ? '—' : formatMoney(variance)}
                  </span>
                  <span
                    className={`font-mono text-[10px] font-bold tracking-wider text-right uppercase ${
                      s.status === 'open' ? 'text-emerald-600' : 'text-gray-500'
                    }`}
                  >
                    {s.status}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* KPI row — Gross plus the service vs gift-certificate breakdown */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <Kpi label="Gross Sales" value={formatMoney(summary.grossCents)} accent="emerald" loading={loading} />
        <Kpi label="Service Sales" value={formatMoney(summary.serviceSalesCents)} loading={loading} />
        <Kpi label="Gift Cert Sales" value={formatMoney(summary.giftSalesCents)} loading={loading} />
        <Kpi label="Tickets" value={summary.count.toString()} loading={loading} />
        <Kpi label="Discounts" value={formatMoney(summary.discountCents)} loading={loading} />
      </div>

      {/* Payment method breakdown */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100">
          <h3 className="font-bebas text-lg tracking-[2px] text-gray-800">PAYMENT METHODS</h3>
        </div>
        {byPaymentMethod.length === 0 ? (
          <div className="px-4 py-6 text-center font-mono text-xs text-gray-400">
            {loading ? 'Loading…' : 'No payments captured in this range.'}
          </div>
        ) : (
          <div className="divide-y divide-gray-50">
            {byPaymentMethod.map((p) => (
              <div key={p.method} className="flex items-center justify-between px-4 py-2.5">
                <span className="font-mono text-sm font-semibold text-gray-700 uppercase">
                  {p.method === 'visa_mc' ? 'Credit Card' : p.method}
                </span>
                <span className="font-mono text-sm font-bold text-gray-900">{formatMoney(p.cents)}</span>
              </div>
            ))}
            {/* TOTAL of all tendered payments */}
            <div className="flex items-center justify-between px-4 py-2.5 bg-gray-50/60">
              <span className="font-mono text-sm font-bold text-gray-900 uppercase tracking-wider">Total</span>
              <span className="font-mono text-sm font-bold text-gray-900">{formatMoney(paymentSummary.totalPaymentsCents)}</span>
            </div>
            {/* VARIANCE — sum of (declared - expected) across closed shifts in
                range. Color-coded: red = short, emerald = over, gray = balanced. */}
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="font-mono text-sm font-semibold text-gray-700 uppercase tracking-wider flex items-center gap-2">
                Variance
                <span className="font-mono text-[10px] text-gray-400 normal-case tracking-normal">
                  {paymentSummary.reconciledShifts === 0
                    ? 'no closed shifts'
                    : `${paymentSummary.reconciledShifts} closed shift${paymentSummary.reconciledShifts === 1 ? '' : 's'}`}
                  {paymentSummary.openShifts > 0
                    ? ` · ${paymentSummary.openShifts} still open`
                    : ''}
                </span>
              </span>
              <span
                className={`font-mono text-sm font-bold ${
                  paymentSummary.reconciledShifts === 0
                    ? 'text-gray-400'
                    : paymentSummary.varianceCents === 0
                      ? 'text-gray-700'
                      : paymentSummary.varianceCents > 0
                        ? 'text-emerald-600'
                        : 'text-red-600'
                }`}
              >
                {paymentSummary.reconciledShifts === 0
                  ? '—'
                  : paymentSummary.varianceCents === 0
                    ? formatMoney(0)
                    : paymentSummary.varianceCents > 0
                      ? `+${formatMoney(paymentSummary.varianceCents)} OVER`
                      : `${formatMoney(paymentSummary.varianceCents)} SHORT`}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Discounts — every ticket where money was taken off (line or ticket-level) */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-3">
          <h3 className="font-bebas text-lg tracking-[2px] text-gray-800">DISCOUNTS</h3>
          <span className="font-mono text-[10px] text-gray-400">
            {discountTickets.length} ticket{discountTickets.length === 1 ? '' : 's'} · {formatMoney(summary.discountCents)} total
          </span>
        </div>
        {discountTickets.length === 0 ? (
          <div className="px-4 py-6 text-center font-mono text-xs text-gray-400">
            {loading ? 'Loading…' : 'No discounts applied in this range.'}
          </div>
        ) : (
          <div>
            <div className="grid grid-cols-[70px_100px_1fr_100px_100px_1fr_100px_110px] gap-2 px-4 py-2 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
              <span>Ticket</span>
              <span>Date</span>
              <span>Client</span>
              <span>Primary Staff</span>
              <span>Discount by</span>
              <span>Reason</span>
              <span className="text-right">Discount</span>
              <span className="text-right">Net Total</span>
            </div>
            {discountTickets.map((t, idx) => (
              <div key={t.id} className={`grid grid-cols-[70px_100px_1fr_100px_100px_1fr_100px_110px] gap-2 px-4 py-2.5 border-b border-gray-50 last:border-b-0 items-center ${idx % 2 === 1 ? 'bg-gray-50' : ''}`}>
                <span className="font-mono text-sm font-bold text-gray-800">#{t.ticketNumber}</span>
                <span className="font-mono text-xs text-gray-700">{formatLongDate(t.businessDate)}</span>
                <span className="font-mono text-sm font-semibold text-gray-900 truncate">{t.clientName || 'Walk-in'}</span>
                <span className="font-mono text-sm text-gray-700 truncate">{t.primaryManicuristName || '—'}</span>
                <span className="font-mono text-xs text-gray-700 truncate">
                  {t.discountedByReceptionistId
                    ? receptionistNameById.get(t.discountedByReceptionistId) ?? '(removed)'
                    : '—'}
                </span>
                <span className="font-mono text-xs text-gray-500 truncate" title={t.note}>{t.note || '—'}</span>
                <span className="font-mono text-sm text-red-600 text-right">-{formatMoney(t.totalDiscountCents)}</span>
                <span className="font-mono text-sm font-bold text-gray-900 text-right">{formatMoney(t.totalCents)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Voided tickets. Hidden entirely when there are none — a section
          headed VOIDS with nothing under it reads as a void to go find. */}
      {voidRows.length > 0 && (
        <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-3">
            <h3 className="font-bebas text-lg tracking-[2px] text-gray-800">VOIDED TICKETS</h3>
            <span className="font-mono text-[10px] text-gray-400">
              {cancelSummary.voided} voided · {formatMoney(cancelSummary.lostCents)} lost
            </span>
          </div>
          <div>
            <div className="grid grid-cols-[120px_70px_1fr_120px_1fr_90px] gap-2 px-4 py-2 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
              <span>Voided</span>
              <span>Time</span>
              <span>Client</span>
              <span>Voided by</span>
              <span>Reason</span>
              <span className="text-right">Amount</span>
            </div>
            {voidRows.map((r, idx) => (
              <div key={r.id} className={`grid grid-cols-[120px_70px_1fr_120px_1fr_90px] gap-2 px-4 py-2.5 border-b border-gray-50 last:border-b-0 items-center transition-colors hover:bg-pink-100 ${idx % 2 === 1 ? 'bg-gray-50' : ''}`}>
                <span className="font-mono text-xs text-gray-700">{formatLongDate(r.date)}</span>
                <span className="font-mono text-xs text-gray-500">{formatTime(r.whenMs)}</span>
                <span className="font-mono text-sm font-semibold text-gray-900 truncate">{r.clientName}</span>
                <span
                  className="font-mono text-xs text-gray-700 truncate"
                  title={r.byReceptionistName}
                >
                  {r.byReceptionistName}
                </span>
                <span className="font-mono text-xs text-gray-500 truncate">{r.reason || '—'}</span>
                <span className="font-mono text-sm text-gray-900 text-right">
                  {r.amountCents > 0 ? formatMoney(r.amountCents) : '—'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Cancelled / no-show appointments. These never became tickets, so they
          will NOT appear anywhere on the Register — kept apart from the voids
          above so the two are never read as the same event. */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-3">
          <h3 className="font-bebas text-lg tracking-[2px] text-gray-800">CANCELLED APPOINTMENTS</h3>
          <span className="font-mono text-[10px] text-gray-400">
            {countLine([
              [cancelSummary.cancelled, 'cancelled'],
              [cancelSummary.noShow, 'no-show'],
            ])}
          </span>
        </div>
        {apptCancelRows.length === 0 ? (
          <div className="px-4 py-6 text-center font-mono text-xs text-gray-400">
            {loading ? 'Loading…' : 'No cancellations in this range.'}
          </div>
        ) : (
          <div>
            <div className="grid grid-cols-[120px_70px_90px_1fr_120px_1fr] gap-2 px-4 py-2 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
              <span>Cancelled</span>
              <span>Time</span>
              <span>Status</span>
              <span>Client</span>
              <span>Cancelled by</span>
              <span>Reason</span>
            </div>
            {apptCancelRows.map((r, idx) => (
              <div key={r.id} className={`grid grid-cols-[120px_70px_90px_1fr_120px_1fr] gap-2 px-4 py-2.5 border-b border-gray-50 last:border-b-0 items-center transition-colors hover:bg-pink-100 ${idx % 2 === 1 ? 'bg-gray-50' : ''}`}>
                <span className="font-mono text-xs text-gray-700">{formatLongDate(r.date)}</span>
                <span className="font-mono text-xs text-gray-500">{formatTime(r.whenMs)}</span>
                <span>
                  <CancelStatusPill status={r.status} />
                </span>
                <span className="font-mono text-sm font-semibold text-gray-900 truncate">{r.clientName}</span>
                <span
                  className="font-mono text-xs text-gray-700 truncate"
                  title={r.byReceptionistName}
                >
                  {r.byReceptionistName}
                </span>
                <span className="font-mono text-xs text-gray-500 truncate">{r.reason || '—'}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Ticket detail — every processed (closed) ticket in the range. Click a
          row to expand its line items + payment breakdown so the day's
          archive is reviewable from one place after close-out. */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-3">
          <h3 className="font-bebas text-lg tracking-[2px] text-gray-800">TICKETS</h3>
          <span className="font-mono text-[10px] text-gray-400">
            {closed.length} processed · {formatMoney(summary.grossCents)} total
          </span>
        </div>
        {closed.length === 0 ? (
          <div className="px-4 py-6 text-center font-mono text-xs text-gray-400">
            {loading ? 'Loading…' : 'No processed tickets in this range.'}
          </div>
        ) : (
          <div>
            <div className="grid grid-cols-[70px_110px_70px_1fr_1fr_80px_80px_90px_100px] gap-2 px-4 py-2 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
              <span>Ticket</span>
              <span>Date</span>
              <span>Time</span>
              <span>Client</span>
              <span>Primary Staff</span>
              <span className="text-right">Items</span>
              <span className="text-right">Tip</span>
              <span className="text-right">Discount</span>
              <span className="text-right">Total</span>
            </div>
            {[...closed]
              .sort((a, b) => (b.closedAt ?? b.openedAt) - (a.closedAt ?? a.openedAt))
              .map((t, idx) => {
                const expanded = expandedTicketId === t.id;
                const lineDiscount = t.items.reduce((s, it) => s + (it.discountCents || 0), 0);
                const totalDiscount = (t.discountCents || 0) + lineDiscount;
                const whenMs = t.closedAt ?? t.openedAt;
                return (
                  <div
                    key={t.id}
                    className={`border-b border-gray-50 last:border-b-0 transition-colors ${
                      expanded ? 'bg-pink-50/50 ring-1 ring-pink-200 rounded-lg my-1 shadow-sm' : ''
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedTicketId(expanded ? null : t.id)}
                      className={`w-full grid grid-cols-[70px_110px_70px_1fr_1fr_80px_80px_90px_100px] gap-2 px-4 py-2.5 items-center transition-colors text-left ${
                        expanded
                          ? 'bg-pink-100/60'
                          : idx % 2 === 1 ? 'bg-gray-50 hover:bg-pink-100' : 'bg-white hover:bg-pink-100'
                      }`}
                    >
                      <span className="font-mono text-sm font-bold text-gray-800 flex items-center gap-1">
                        {expanded
                          ? <ChevronDown size={12} className="text-gray-400" />
                          : <ChevronRight size={12} className="text-gray-400" />}
                        #{t.ticketNumber}
                      </span>
                      <span className="font-mono text-xs text-gray-700">{formatLongDate(t.businessDate)}</span>
                      <span className="font-mono text-xs text-gray-500">{formatTime(whenMs)}</span>
                      <span className="font-mono text-sm font-semibold text-gray-900 truncate">{t.clientName || 'Walk-in'}</span>
                      <span className="font-mono text-sm text-gray-700 truncate">{t.primaryManicuristName || '—'}</span>
                      <span className="font-mono text-sm text-gray-700 text-right">{t.items.length}</span>
                      <span className="font-mono text-sm text-gray-700 text-right">{t.tipCents > 0 ? formatMoney(t.tipCents) : '—'}</span>
                      <span className="font-mono text-sm text-red-600 text-right">{totalDiscount > 0 ? `-${formatMoney(totalDiscount)}` : '—'}</span>
                      <span className="font-mono text-sm font-bold text-gray-900 text-right">{formatMoney(t.totalCents)}</span>
                    </button>
                    {expanded && (
                      <div className="bg-pink-50/40 border-l-4 border-pink-300 px-4 pt-3 pb-3 flex flex-col gap-2">
                        {/* Line items */}
                        <div className="rounded-lg bg-white border border-pink-100 overflow-hidden shadow-sm">
                          <div className="grid grid-cols-[40px_1fr_1fr_70px_90px_90px_100px] gap-2 px-3 py-1.5 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
                            <span className="text-right">Qty</span>
                            <span>Service</span>
                            <span>Staff</span>
                            <span className="text-right">Price</span>
                            <span className="text-right">Disc.</span>
                            <span className="text-right">Ext.</span>
                            <span className="text-right">Kind</span>
                          </div>
                          {t.items.length === 0 ? (
                            <p className="font-mono text-xs text-gray-400 px-3 py-2 text-center">No line items.</p>
                          ) : (
                            t.items.map((it, idx) => (
                              <div
                                key={it.id}
                                className={`grid grid-cols-[40px_1fr_1fr_70px_90px_90px_100px] gap-2 px-3 py-2 border-b border-gray-50 last:border-b-0 items-center ${
                                  it.kind === 'redo' ? 'bg-red-50 border-l-4 border-l-red-500' : idx % 2 === 1 ? 'bg-gray-50' : ''
                                }`}
                              >
                                <span className="font-mono text-xs text-gray-700 text-right">{it.quantity}</span>
                                <span className={`font-mono text-xs truncate ${it.kind === 'redo' ? 'text-red-700 font-semibold' : 'text-gray-800'}`}>{it.name}</span>
                                <span className={`font-mono text-xs truncate ${it.kind === 'redo' ? 'text-red-700' : 'text-gray-700'}`}>{it.staff1Name || '—'}</span>
                                <span className={`font-mono text-xs text-right ${it.kind === 'redo' ? 'text-red-600' : 'text-gray-700'}`}>{formatMoney(it.unitPriceCents)}</span>
                                <span className="font-mono text-xs text-red-600 text-right">{it.discountCents > 0 ? `-${formatMoney(it.discountCents)}` : '—'}</span>
                                <span className={`font-mono text-xs font-semibold text-right ${it.kind === 'redo' ? 'text-red-600' : 'text-gray-900'}`}>{formatMoney(it.extPriceCents)}</span>
                                <span className={`font-mono text-[10px] tracking-wider text-right uppercase ${it.kind === 'redo' ? 'text-red-600 font-bold' : 'text-gray-400'}`}>{it.kind}</span>
                              </div>
                            ))
                          )}
                        </div>
                        {/* Totals + payments */}
                        <div className="grid grid-cols-2 gap-3">
                          <div className="rounded-lg bg-white border border-pink-100 px-3 py-2 flex flex-col gap-0.5 text-xs font-mono shadow-sm">
                            <SummaryLine label="Subtotal" value={formatMoney(t.subtotalCents)} />
                            {totalDiscount > 0 && <SummaryLine label="Discount" value={`-${formatMoney(totalDiscount)}`} />}
                            {t.taxCents > 0 && <SummaryLine label="Tax" value={formatMoney(t.taxCents)} />}
                            {t.tipCents > 0 && <SummaryLine label="Tip" value={formatMoney(t.tipCents)} />}
                            <SummaryLine label="Total" value={formatMoney(t.totalCents)} bold />
                          </div>
                          <div className="rounded-lg bg-white border border-pink-100 px-3 py-2 flex flex-col gap-1 shadow-sm">
                            <span className="font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">Payments</span>
                            {t.payments.length === 0 ? (
                              <span className="font-mono text-xs text-gray-400">No payments captured.</span>
                            ) : (
                              t.payments.map((p) => (
                                <div key={p.id} className="flex items-center justify-between">
                                  <span className="font-mono text-xs text-gray-700 uppercase">
                                    {p.method === 'visa_mc' ? 'Credit Card' : p.method}
                                  </span>
                                  <span className="font-mono text-xs font-semibold text-gray-900">{formatMoney(p.amountCents)}</span>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        )}
      </div>


      {/* Per-day breakdown — useful for weekly/custom views */}
      {(range.kind === 'weekly' || range.kind === 'custom') && (
        <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100">
            <h3 className="font-bebas text-lg tracking-[2px] text-gray-800">BY DAY</h3>
          </div>
          <div>
            <div className="grid grid-cols-[1fr_90px_120px_100px] gap-2 px-4 py-2 bg-gray-50 border-b border-gray-100 font-mono text-[10px] tracking-wider font-semibold text-gray-400 uppercase">
              <span>Date</span>
              <span className="text-right">Tickets</span>
              <span className="text-right">Gross</span>
              <span className="text-right">Tips</span>
            </div>
            {byDay.map((d, idx) => (
              <div key={d.date} className={`grid grid-cols-[1fr_90px_120px_100px] gap-2 px-4 py-2.5 border-b border-gray-50 last:border-b-0 items-center ${idx % 2 === 1 ? 'bg-gray-50' : ''}`}>
                <span className="font-mono text-sm text-gray-800">{formatLongDate(d.date)}</span>
                <span className="font-mono text-sm text-gray-700 text-right">{d.count}</span>
                <span className="font-mono text-sm font-semibold text-gray-900 text-right">{formatMoney(d.grossCents)}</span>
                <span className="font-mono text-sm text-gray-700 text-right">{formatMoney(d.tipCents)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {selectedShift && (
        <ShiftClosingModal
          shift={selectedShift}
          nameById={manicuristNameById}
          onClose={() => setSelectedShift(null)}
        />
      )}
    </div>
  );
}

function Kpi({
  label, value, accent, loading,
}: {
  label: string;
  value: string;
  accent?: 'emerald';
  loading?: boolean;
}) {
  return (
    <div className="bg-white rounded-2xl border border-gray-100 px-4 py-4">
      <div className="font-mono text-[10px] font-bold text-gray-400 tracking-wider uppercase">{label}</div>
      <div className={`font-mono text-2xl font-bold mt-1 ${accent === 'emerald' ? 'text-emerald-600' : 'text-gray-900'}`}>
        {loading ? '…' : value}
      </div>
    </div>
  );
}

function SummaryLine({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className={`font-mono text-xs ${bold ? 'text-gray-700 font-bold' : 'text-gray-500'}`}>{label}</span>
      <span className={`font-mono text-xs ${bold ? 'text-gray-900 font-bold' : 'text-gray-900'}`}>{value}</span>
    </div>
  );
}

// Denomination label, e.g. 10000 → "$100", 25 → "25¢". Mirrors MoneyCountTable.
function denomLabel(cents: number): string {
  return cents >= 100 ? `$${cents / 100}` : `${cents}¢`;
}

function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// ShiftClosingModal — the drawer-session close-out detail for one shift.
// Opened when a manager clicks a row in the SHIFTS table. Shows who opened /
// closed and when, the cash reconciliation (opening → expected → declared →
// variance + note), the closing denomination count, and any pay-in/out
// movements during the shift. Open (not-yet-closed) shifts show what's known
// so far with the close-out fields marked pending.
function ShiftClosingModal({
  shift, nameById, onClose,
}: {
  shift: Shift;
  nameById: Map<string, string>;
  onClose: () => void;
}) {
  const [movements, setMovements] = useState<ShiftMovement[] | null>(null);

  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    fetchShiftMovements(shift.id).then((rows) => { if (!cancelled) setMovements(rows); });
    return () => { cancelled = true; };
  }, [shift.id]);

  const isClosed = shift.status === 'closed';
  const openedName = shift.openedByReceptionistId
    ? nameById.get(shift.openedByReceptionistId) ?? '(removed)'
    : '—';
  const closedName = shift.closedByReceptionistId
    ? nameById.get(shift.closedByReceptionistId) ?? '(removed)'
    : '—';

  const variance = shift.varianceCents;
  const varianceCls =
    variance == null ? 'text-gray-400'
      : variance === 0 ? 'text-gray-700'
        : variance > 0 ? 'text-emerald-600'
          : 'text-red-600';

  const denoms = [...BILL_DENOMINATIONS_CENTS, ...COIN_DENOMINATIONS_CENTS]
    .filter((c) => (shift.closingCount?.[String(c)] ?? 0) > 0);
  const closingTotal = totalFromCount(shift.closingCount ?? {});

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-6"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between mb-4">
          <div>
            <h2 className="font-bebas text-2xl tracking-[1.5px] text-gray-900 leading-none">SHIFT CLOSE-OUT</h2>
            <p className="font-mono text-xs text-gray-500 mt-1">
              {formatLongDate(shift.businessDate)} · Drawer {shift.drawerNumber}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`font-mono text-[10px] font-bold tracking-wider uppercase px-2 py-0.5 rounded-full ${
                isClosed ? 'bg-gray-100 text-gray-500' : 'bg-emerald-50 text-emerald-600'
              }`}
            >
              {shift.status}
            </span>
            <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Open / close meta */}
        <div className="grid grid-cols-2 gap-3 mb-4">
          <div className="rounded-xl border border-gray-100 bg-gray-50 px-3 py-2">
            <div className="font-mono text-[10px] font-bold text-gray-400 tracking-wider uppercase">Opened</div>
            <div className="font-mono text-sm font-semibold text-gray-900 mt-0.5">{clockTime(shift.openedAt)}</div>
            <div className="font-mono text-xs text-gray-600 truncate" title={openedName}>{openedName}</div>
          </div>
          <div className="rounded-xl border border-gray-100 bg-gray-50 px-3 py-2">
            <div className="font-mono text-[10px] font-bold text-gray-400 tracking-wider uppercase">Closed</div>
            <div className="font-mono text-sm font-semibold text-gray-900 mt-0.5">
              {shift.closedAt ? clockTime(shift.closedAt) : '—'}
            </div>
            <div className="font-mono text-xs text-gray-600 truncate" title={closedName}>
              {isClosed ? closedName : 'still open'}
            </div>
          </div>
        </div>

        {/* Cash reconciliation */}
        <div className="rounded-xl border border-gray-100 overflow-hidden mb-4">
          <div className="px-3 py-2 bg-gray-50 border-b border-gray-100">
            <h3 className="font-bebas text-base tracking-[2px] text-gray-700">CASH RECONCILIATION</h3>
          </div>
          <div className="px-3 py-3 space-y-1.5">
            <SummaryLine label="Opening float" value={formatMoney(shift.openingCashCents)} />
            <SummaryLine
              label="Expected in drawer"
              value={shift.expectedCashCents == null ? '—' : formatMoney(shift.expectedCashCents)}
            />
            <SummaryLine
              label="Declared (counted)"
              value={shift.declaredCashCents == null ? '—' : formatMoney(shift.declaredCashCents)}
              bold
            />
            <div className="flex items-center justify-between pt-1.5 mt-1.5 border-t border-gray-100">
              <span className="font-mono text-xs font-bold text-gray-700">Variance</span>
              <span className={`font-mono text-xs font-bold ${varianceCls}`}>
                {variance == null ? '—' : `${variance > 0 ? '+' : ''}${formatMoney(variance)}`}
              </span>
            </div>
            {variance != null && variance !== 0 && (
              <div className="font-mono text-[10px] text-gray-400">
                {variance > 0 ? 'drawer over' : 'drawer short'}
              </div>
            )}
            {shift.varianceNote?.trim() && (
              <div className="mt-2 rounded-lg bg-amber-50 border border-amber-100 px-2.5 py-2">
                <div className="font-mono text-[10px] font-bold text-amber-700 tracking-wider uppercase mb-0.5">Note</div>
                <div className="font-mono text-xs text-amber-900 whitespace-pre-wrap">{shift.varianceNote}</div>
              </div>
            )}
          </div>
        </div>

        {/* Closing denomination count */}
        <div className="rounded-xl border border-gray-100 overflow-hidden mb-4">
          <div className="px-3 py-2 bg-gray-50 border-b border-gray-100 flex items-center justify-between">
            <h3 className="font-bebas text-base tracking-[2px] text-gray-700">CLOSING COUNT</h3>
            <span className="font-mono text-xs font-bold text-gray-900">{formatMoney(closingTotal)}</span>
          </div>
          {denoms.length === 0 ? (
            <div className="px-3 py-4 text-center font-mono text-xs text-gray-400">
              {isClosed ? 'No denomination count recorded.' : 'Not counted yet — shift still open.'}
            </div>
          ) : (
            <div className="px-3 py-2 grid grid-cols-2 gap-x-6 gap-y-1">
              {denoms.map((c) => {
                const qty = shift.closingCount[String(c)] ?? 0;
                return (
                  <div key={c} className="flex items-center justify-between">
                    <span className="font-mono text-xs text-gray-600">{denomLabel(c)} × {qty}</span>
                    <span className="font-mono text-xs text-gray-900">{formatMoney(c * qty)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Drawer pay-ins / pay-outs */}
        <div className="rounded-xl border border-gray-100 overflow-hidden">
          <div className="px-3 py-2 bg-gray-50 border-b border-gray-100">
            <h3 className="font-bebas text-base tracking-[2px] text-gray-700">PAY-IN / PAY-OUT</h3>
          </div>
          {movements == null ? (
            <div className="px-3 py-4 text-center font-mono text-xs text-gray-400">Loading…</div>
          ) : movements.length === 0 ? (
            <div className="px-3 py-4 text-center font-mono text-xs text-gray-400">No drawer movements.</div>
          ) : (
            <div className="divide-y divide-gray-50">
              {movements.map((m) => {
                const isIn = m.kind === 'pay_in';
                return (
                  <div key={m.id} className="flex items-center justify-between px-3 py-2">
                    <div className="min-w-0">
                      <span className={`font-mono text-[10px] font-bold tracking-wider uppercase ${isIn ? 'text-emerald-600' : 'text-red-600'}`}>
                        {isIn ? 'Pay-in' : 'Pay-out'}
                      </span>
                      <span className="font-mono text-xs text-gray-600 ml-2 truncate" title={m.reason}>{m.reason || '—'}</span>
                    </div>
                    <span className={`font-mono text-xs font-semibold ${isIn ? 'text-emerald-600' : 'text-red-600'}`}>
                      {isIn ? '+' : '−'}{formatMoney(m.amountCents)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function CancelStatusPill({ status }: { status: 'voided' | 'cancelled' | 'no-show' }) {
  const cls =
    status === 'voided'
      ? 'bg-amber-50 text-amber-700'
      : 'bg-red-50 text-red-700';
  return (
    <span className={`inline-block px-2 py-0.5 rounded-full font-mono text-[10px] font-bold tracking-wider uppercase ${cls}`}>
      {status}
    </span>
  );
}
