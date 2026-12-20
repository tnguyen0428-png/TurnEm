// RedoModal — opened from the REDO button on TicketModal.
//
// Used when a customer comes back and another manicurist has to redo a
// service. The redo itself is rung up as a normal service on the ticket (the
// redoing manicurist is queued and gets their turn as usual). This modal adds
// the matching DEDUCTION line: a negative amount charged to the manicurist
// whose work was redone, with the receptionist's note on why.
//
// The line is kind='redo'. It never touches turns or the queue; it only comes
// off that manicurist's money total for the ticket's day.

import { useEffect, useMemo, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { parseDollarsToCents } from '../../lib/tickets';
import { useApp } from '../../state/AppContext';

export interface RedoLineInput {
  staff: { id: string; name: string; color: string };
  amountCents: number; // positive; the caller stores it as a negative price
  note: string;
}

interface Props {
  onClose: () => void;
  onAdd: (input: RedoLineInput) => void;
}

export default function RedoModal({ onClose, onAdd }: Props) {
  const { state } = useApp();
  const [staffId, setStaffId] = useState('');
  const [amountInput, setAmountInput] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Everyone who does services, clocked in or not: the manicurist whose work
  // is being redone is often off today. Desk-only receptionists are left out.
  const techs = useMemo(
    () =>
      [...state.manicurists]
        .filter((m) => !(m.isReceptionist && (m.skills?.length ?? 0) === 0))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [state.manicurists],
  );

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function handleAdd() {
    const m = techs.find((t) => t.id === staffId);
    if (!m) { setError('Pick the manicurist whose service is being redone.'); return; }
    const cents = Math.abs(parseDollarsToCents(amountInput));
    if (cents <= 0) { setError('Enter the amount to deduct.'); return; }
    if (!note.trim()) { setError('Add a note explaining the redo.'); return; }
    onAdd({ staff: { id: m.id, name: m.name, color: m.color }, amountCents: cents, note: note.trim() });
    onClose();
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md flex flex-col animate-modal-in">
        <div className="px-6 py-5 border-b border-gray-100 flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-red-50 border border-red-200 flex items-center justify-center text-red-600">
            <RotateCcw size={24} />
          </div>
          <div className="flex-1">
            <h2 className="font-bebas text-2xl tracking-widest text-gray-900">REFUND / REDO</h2>
            <p className="font-mono text-sm text-gray-500">Deduct from the manicurist whose work was redone</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100 text-gray-400 hover:text-gray-600">
            <X size={18} />
          </button>
        </div>

        <div className="px-6 py-5 flex flex-col gap-4">
          <div>
            <label className="font-mono text-sm tracking-wider font-semibold text-gray-400 uppercase">Manicurist to deduct</label>
            <select
              value={staffId}
              onChange={(e) => { setStaffId(e.target.value); setError(null); }}
              autoFocus
              className="mt-1 w-full px-3 py-2.5 rounded-lg border border-gray-200 font-mono text-base bg-white focus:outline-none focus:border-red-400"
            >
              <option value="">Select…</option>
              {techs.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="font-mono text-sm tracking-wider font-semibold text-gray-400 uppercase">Amount to deduct</label>
            <div className="mt-1 flex items-center gap-2">
              <span className="font-mono text-lg text-red-500">−$</span>
              <input
                type="text"
                inputMode="decimal"
                value={amountInput}
                onChange={(e) => { setAmountInput(e.target.value); setError(null); }}
                onBlur={(e) => {
                  const c = Math.abs(parseDollarsToCents(e.target.value));
                  setAmountInput(c > 0 ? (c / 100).toFixed(2) : '');
                }}
                className="flex-1 px-3 py-2.5 rounded-lg border border-gray-200 font-mono text-base focus:outline-none focus:border-red-400"
                placeholder="0.00"
              />
            </div>
          </div>

          <div>
            <label className="font-mono text-sm tracking-wider font-semibold text-gray-400 uppercase">Note</label>
            <textarea
              value={note}
              onChange={(e) => { setNote(e.target.value); setError(null); }}
              rows={3}
              className="mt-1 w-full px-3 py-2.5 rounded-lg border border-gray-200 font-mono text-base focus:outline-none focus:border-red-400 resize-none"
              placeholder="e.g. Gel mani from 12/16 chipped, redone by Christina"
            />
          </div>

          {error && <p className="font-mono text-sm text-red-500">{error}</p>}
        </div>

        <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-end gap-2">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 font-mono text-xs font-bold"
          >
            CANCEL
          </button>
          <button
            onClick={handleAdd}
            className="px-4 py-2 rounded-lg bg-red-600 text-white hover:bg-red-700 font-mono text-xs font-bold"
          >
            ADD REDO
          </button>
        </div>
      </div>
    </div>
  );
}
