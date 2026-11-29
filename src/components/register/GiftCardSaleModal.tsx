// GiftCardSaleModal — opened from the ADD GIFT button on TicketModal.
//
// Shows the next sequential serial number (pre-computed by the parent
// TicketModal before mount — see openGiftModal() there), a receptionist
// code input (the code identifies who sold the card — no name picking), and
// a Gift Value input. Once one gift line on a ticket has a seller, later
// gift cards on that ticket reuse that receptionist without asking again. On Add, the
// parent ticket gets a new gift_card_sale line item named
// "Gift Certificate #XXXXX" with the entered value as its price and the
// chosen staff on staff1 so the sale gets credited correctly.
//
// Serial allocation is OWNED BY THE PARENT — this modal does NOT query the
// DB on mount and has no async race with subsequent gift adds on the same
// ticket. The parent passes a different serial each time the modal opens.

import { useEffect, useMemo, useState } from 'react';
import { Gift, X } from 'lucide-react';
import { parseDollarsToCents } from '../../lib/tickets';
import { useApp } from '../../state/AppContext';

export interface GiftSaleStaff {
  id: string | null;
  name: string;
  color: string;
}

interface Props {
  /** Pre-computed next serial (zero-padded, e.g. "00042"). Parent
   *  TicketModal calculates this as
   *  max(dbMaxSerial, ...pendingSerialsFromCurrentLines) + 1 before
   *  mounting this modal, so the second / third / Nth gift on the same
   *  ticket gets a unique number every time. */
  serial: string;
  onClose: () => void;
  onAdd: (serial: string, valueCents: number, staff: GiftSaleStaff) => void;
  /** Receptionist already credited on an earlier gift line of this ticket.
   *  When set, no code is asked — every gift card on one ticket is sold by
   *  the same receptionist. */
  lockedStaff?: GiftSaleStaff | null;
}

export default function GiftCardSaleModal({ serial, onClose, onAdd, lockedStaff }: Props) {
  const { state } = useApp();

  const [valueInput, setValueInput] = useState<string>('0.00');
  const [error, setError] = useState<string | null>(null);

  // Only receptionists can sell a gift card — they're the only role that
  // processes tickets at the front desk.
  const receptionists = useMemo(
    () =>
      [...state.manicurists]
        .filter((m) => m.isReceptionist)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [state.manicurists],
  );

  // The receptionist identifies themself by typing their code (PIN). The
  // matched receptionist is credited — no name picking needed.
  const [codeInput, setCodeInput] = useState<string>('');
  const codeMatch = useMemo(
    () => (codeInput ? receptionists.find((r) => r.pinCode && r.pinCode === codeInput) ?? null : null),
    [codeInput, receptionists],
  );

  // Esc closes
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function handleAdd() {
    const cents = parseDollarsToCents(valueInput);
    if (cents <= 0) {
      setError('Enter a gift value greater than $0.');
      return;
    }
    if (lockedStaff) {
      onAdd(serial, cents, lockedStaff);
      onClose();
      return;
    }
    if (!codeInput) {
      setError('Receptionist: enter your code.');
      return;
    }
    const m = codeMatch;
    if (!m) {
      setError('Incorrect code.');
      setCodeInput('');
      return;
    }
    onAdd(serial, cents, {
      id: m?.id ?? null,
      name: m?.name ?? '',
      color: m?.color ?? '#9ca3af',
    });
    onClose();
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md flex flex-col animate-modal-in">
        {/* Header */}
        <div className="px-6 py-5 border-b border-gray-100 flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-pink-50 border border-pink-200 flex items-center justify-center text-pink-600">
            <Gift size={24} />
          </div>
          <div className="flex-1">
            <h2 className="font-bebas text-2xl tracking-widest text-gray-900">GIFT CERTIFICATE</h2>
            <p className="font-mono text-sm text-gray-500">Sell a new gift card to this client</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100 text-gray-400 hover:text-gray-600">
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div className="px-6 py-5 flex flex-col gap-4">
          <div>
            <label className="font-mono text-sm tracking-wider font-semibold text-gray-400 uppercase">Serial Number</label>
            <div className="mt-1 px-3 py-2.5 rounded-lg border border-gray-200 bg-gray-50 font-mono text-base text-gray-700 select-all">
              #{serial}
            </div>
            <p className="mt-1 font-mono text-sm text-gray-400">
              Auto-generated, sequential. Write this on the physical certificate.
            </p>
          </div>

          <div>
            <label className="font-mono text-sm tracking-wider font-semibold text-gray-400 uppercase">{lockedStaff ? 'Sold By' : 'Sold By — Receptionist Code'}</label>
            {lockedStaff ? (
              <div className="mt-1 px-3 py-2.5 rounded-lg border border-gray-200 bg-gray-50 font-mono text-base text-gray-700">
                {lockedStaff.name || 'Receptionist'}
                <span className="ml-2 text-sm text-gray-400">(same as other gift cards on this ticket)</span>
              </div>
            ) : receptionists.length === 0 ? (
              <p className="mt-1 px-3 py-2.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-700 font-mono text-sm">
                No receptionist set up. Mark a staff member as a receptionist in Blueprint to sell gift cards.
              </p>
            ) : (
              <div className="mt-1 flex items-center gap-3">
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  value={codeInput}
                  onChange={(e) => { setCodeInput(e.target.value); setError(null); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleAdd(); }}
                  placeholder="Receptionist code"
                  className="flex-1 px-3 py-2.5 rounded-lg border border-gray-200 font-mono text-base tracking-widest focus:outline-none focus:border-pink-400"
                />
                {codeMatch && (
                  <span className="font-mono text-base font-semibold text-pink-600">{codeMatch.name}</span>
                )}
              </div>
            )}
          </div>

          <div>
            <label className="font-mono text-sm tracking-wider font-semibold text-gray-400 uppercase">Gift Value</label>
            <div className="mt-1 flex items-center gap-2">
              <span className="font-mono text-lg text-gray-400">$</span>
              <input
                type="text"
                inputMode="decimal"
                value={valueInput}
                onChange={(e) => { setValueInput(e.target.value); setError(null); }}
                onBlur={(e) => setValueInput((parseDollarsToCents(e.target.value) / 100).toFixed(2))}
                autoFocus
                className="flex-1 px-3 py-2.5 rounded-lg border border-gray-200 font-mono text-base focus:outline-none focus:border-pink-400"
                placeholder="0.00"
              />
            </div>
          </div>

          {error && (
            <p className="font-mono text-sm text-red-500">{error}</p>
          )}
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
            className="px-4 py-2 rounded-lg bg-pink-600 text-white hover:bg-pink-700 font-mono text-xs font-bold"
          >
            ADD GIFT CARD
          </button>
        </div>
      </div>
    </div>
  );
}
