import type { AppState, Appointment, CompletedEntry, Manicurist, QueueEntry, ServiceRequest, ServiceType } from '../types';
import type { AppAction } from './actions';
import { clientHasAnyWaxService } from '../utils/salonRules';
import { isFourthPositionSpecialService } from '../utils/priority';
import { getLocalDateStr } from '../utils/time';
import { categoryNameProblem } from '../utils/serviceCategories';
import { anchorManicuristId, reconcileServiceRequests, relocateServiceRequests } from '../lib/serviceRequests';

// ─── totalTurns convergence ──────────────────────────────────────────────
//
// `totalTurns` on a manicurist is a DERIVED value: the sum of today's non-
// voided completed_services credit, plus the in-progress queue entry credit
// for the staff. It is NOT independent state.
//
// Before this wrapper landed, every action that touched a queue entry or a
// completed_services row also tried to update `totalTurns` directly via a
// delta computation (ASSIGN_CLIENT adds turns, UPDATE_COMPLETED applies a
// delta, TOGGLE_VOID_COMPLETED subtracts, etc.). That worked when the
// editing tab owned the change end-to-end, but two seams kept producing
// silent drift:
//
//   1. **Closure-captured `state` in TicketModal.doSave.** When the cashier
//      edits a completed-service line (toggle R, swap service), the bucket
//      recompute reads `localCur = state.manicurists.find(...).totalTurns`
//      from the closure state captured at doSave start, computes
//      `localCur + turnDelta`, and dispatches `UPDATE_MANICURIST`. If any
//      other action mutated `totalTurns` between the closure capture and the
//      dispatch (another tab's edit echoed in, a fresh ASSIGN, a CANCEL),
//      the dispatch overwrites the newer value with `oldSnapshot + delta`.
//      Macy 2.5/2.0 (2026-05-29 AM) and 8.5/7.5 (PM) were two instances.
//
//   2. **REMOTE_COMPLETED_UPSERT doesn't recompute.** When tab A edits a
//      completed row and updates its own `totalTurns` via UPDATE_MANICURIST,
//      tab B only sees the row update via realtime — its
//      `manicurists.totalTurns` stays at the pre-edit value forever (until
//      a refresh or a manual DB write).
//
// Both seams disappear if we derive `totalTurns` from the source-of-truth
// arrays (state.completed + state.queue) after every action, regardless of
// what the case body did. The convergence is a single O(N) pass that costs
// nothing on the salon's scale (~30 staff, dozens of clients) and only
// allocates a fresh manicurists array when at least one value actually
// changed (cheap reference-equality short-circuit for unaffected manicurists).
//
// Per-staff formula:
//   totalTurns = SUM(c.turnValue for c in state.completed if c.manicuristId == staff.id and !c.voided)
//              + SUM(q.turnValue for q in state.queue
//                                if q.assignedManicuristId == staff.id
//                                AND q.status == 'inProgress'
//                                AND q.id NOT IN {c.id for c in state.completed})
//
// The dedup-by-id clause handles a transient race: when REMOTE_COMPLETED_UPSERT
// echoes before the matching REMOTE_QUEUE_DELETE, the same logical visit
// would otherwise double-count (queue.turnValue + completed.turnValue). The
// completed row wins; the queue entry is treated as already-completed for
// crediting purposes until it's actually removed.
function recomputeTotalTurns(
  manicurists: Manicurist[],
  completed: CompletedEntry[],
  queue: QueueEntry[],
): Manicurist[] {
  const credits = new Map<string, number>();
  const completedIds = new Set<string>();
  for (const c of completed) {
    completedIds.add(c.id);
    if (c.voided) continue;
    if (!c.manicuristId) continue;
    const v = Number(c.turnValue);
    if (!Number.isFinite(v) || v === 0) continue;
    credits.set(c.manicuristId, (credits.get(c.manicuristId) ?? 0) + v);
  }
  for (const q of queue) {
    if (!q.assignedManicuristId) continue;
    if (q.status !== 'inProgress') continue;
    if (completedIds.has(q.id)) continue;
    const v = Number(q.turnValue);
    if (!Number.isFinite(v) || v === 0) continue;
    credits.set(q.assignedManicuristId, (credits.get(q.assignedManicuristId) ?? 0) + v);
  }
  let changed = false;
  const next = manicurists.map((m) => {
    const expected = credits.get(m.id) ?? 0;
    if (Math.abs((m.totalTurns ?? 0) - expected) < 0.0001) return m;
    changed = true;
    return { ...m, totalTurns: expected };
  });
  return changed ? next : manicurists;
}

function convergeTotalTurns(state: AppState): AppState {
  const next = recomputeTotalTurns(state.manicurists, state.completed, state.queue);
  return next === state.manicurists ? state : { ...state, manicurists: next };
}

function nextWaxSlot(m: Manicurist): 'hasWax' | 'hasWax2' | 'hasWax3' | null {
  if (!m.hasWax)  return 'hasWax';
  if (!m.hasWax2) return 'hasWax2';
  if (!m.hasWax3) return 'hasWax3';
  return null;
}

function nextCheckSlot(m: Manicurist): 'hasFourthPositionSpecial' | 'hasCheck2' | 'hasCheck3' | null {
  if (!m.hasFourthPositionSpecial) return 'hasFourthPositionSpecial';
  if (!m.hasCheck2)                return 'hasCheck2';
  if (!m.hasCheck3)                return 'hasCheck3';
  return null;
}

// === Walk-in auto-appt-slot helpers ─────────────────────────────────────
// When a queue entry without a linked appointment gets assigned to a
// manicurist, we synthesize a corresponding appointment-book block so the
// walk-in flows through the same in-service → checked-out lifecycle as
// Q'd-from-book appointments. The block lands in the assigned manicurist's
// column at the current LA wall-clock time rounded to the nearest 15 min;
// if that slot is already occupied (another booking starts at that exact
// time in this column), we walk forward in 15-min steps until a free slot
// is found, capping at 4 hours to avoid spinning.

function roundLATimeToQuarter(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const total = h * 60 + m;
  const safe = Math.min(Math.round(total / 15) * 15, 23 * 60 + 45);
  const hh = Math.floor(safe / 60);
  const mm = safe % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function pickNextOpenSlot(
  date: string,
  manicuristId: string,
  startHHMM: string,
  appts: Appointment[],
): string {
  const taken = new Set(
    appts
      .filter(
        (a) =>
          a.date === date &&
          a.manicuristId === manicuristId &&
          a.status !== 'cancelled' &&
          a.status !== 'no-show',
      )
      .map((a) => a.time),
  );
  const [sh, sm] = startHHMM.split(':').map(Number);
  let total = sh * 60 + sm;
  for (let i = 0; i < 16; i++) {
    const hh = Math.floor(total / 60);
    if (hh >= 24) break;
    const mm = total % 60;
    const candidate = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    if (!taken.has(candidate)) return candidate;
    total += 15;
  }
  // No free slot in the next 4 hours — drop to the 8 AM anchor slot, which
  // is reliably empty (salon opens at 8). The receptionist drags it to the
  // right place when convenient.
  return '08:00';
}

// Same-minute buddy alignment window. Two non-request walk-ins assigned to
// different manicurists within this many ms of each other are placed on the
// same time row in the appt book so the receptionist sees them as a visual
// group (they typically arrive together — e.g., a mom + daughter splitting
// to two open techs). 60s matches the "same minute" UX phrasing.
const WALK_IN_BUDDY_WINDOW_MS = 60_000;

function findBuddyWalkInTime(
  manicuristId: string,
  date: string,
  appts: Appointment[],
  nowMs: number,
): string | null {
  let bestTime: string | null = null;
  let bestCreatedAt = -Infinity;
  for (const a of appts) {
    if (!a.isWalkIn) continue;
    if (a.date !== date) continue;
    if (a.manicuristId === manicuristId) continue;
    if (typeof a.createdAt !== 'number') continue;
    if (nowMs - a.createdAt > WALK_IN_BUDDY_WINDOW_MS) continue;
    if (a.createdAt > bestCreatedAt) {
      bestCreatedAt = a.createdAt;
      bestTime = a.time;
    }
  }
  return bestTime;
}

// Mirrors AppointmentBookView's `durFor`: a service's base catalog duration
// plus the assigned staff's per-service time adjustment, floored at 5 min.
// Kept in sync so the reducer's overlap math matches what the book renders.
function svcDurationMins(
  svcName: string,
  manId: string | null,
  salonServices: ReadonlyArray<{ name: string; duration: number }>,
  manicurists: ReadonlyArray<Manicurist>,
): number {
  const base = salonServices.find((s) => s.name === svcName)?.duration ?? 60;
  const staffAdj = manId
    ? (manicurists.find((mm) => mm.id === manId)?.timeAdjustments?.[svcName] || 0)
    : 0;
  return Math.max(base + staffAdj, 5);
}

// Coarse total span (summed service durations) for an appointment/walk-in,
// used only for overlap detection. Floored at 5 min so a block always has
// a non-zero footprint.
function servicesSpanMins(
  services: readonly string[],
  manId: string | null,
  salonServices: ReadonlyArray<{ name: string; duration: number }>,
  manicurists: ReadonlyArray<Manicurist>,
): number {
  let total = 0;
  for (const s of services) if (s) total += svcDurationMins(s, manId, salonServices, manicurists);
  return Math.max(total, 5);
}

// True if a REAL (non-walk-in) appointment in this manicurist's column on
// `date` overlaps the half-open interval [atMin, atMin + durMin) — i.e. a
// genuine time-range conflict, not just a same-start-time match. Other
// unplaced walk-ins are intentionally NOT treated as blockers: they're the
// parked items themselves, and the buddy/stack logic already handles them.
function columnHasApptOverlap(
  date: string,
  manicuristId: string,
  atMin: number,
  durMin: number,
  appts: Appointment[],
  salonServices: ReadonlyArray<{ name: string; duration: number }>,
  manicurists: ReadonlyArray<Manicurist>,
): boolean {
  const endMin = atMin + durMin;
  for (const a of appts) {
    if (a.date !== date) continue;
    if (a.manicuristId !== manicuristId) continue;
    if (a.isWalkIn) continue;
    if (a.status === 'cancelled' || a.status === 'no-show') continue;
    const [sh, sm] = a.time.split(':').map(Number);
    const aStart = sh * 60 + sm;
    const svcs = (a.services && a.services.length ? a.services : (a.service ? [a.service] : []))
      .filter(Boolean) as string[];
    const aEnd = aStart + servicesSpanMins(svcs, a.manicuristId ?? null, salonServices, manicurists);
    if (aStart < endMin && aEnd > atMin) return true;
  }
  return false;
}

// Shared "walk-in style" placement for a client landing in a manicurist's
// column. Returns the time slot the block should occupy plus whether it ended
// up buddy-aligned. Used by both synthWalkInAppt (true walk-ins) AND the
// appointment-assignment path so an assigned appt drops into the tech's column
// at the current time and parks at the 8 AM column top when its slot is taken
// — i.e. it's handled "the way a walk-in is handled" (per Tony, 2026-06-06).
function pickWalkInStyleTime(
  client: QueueEntry,
  manicuristId: string,
  appts: Appointment[],
  salonServices: ReadonlyArray<{ name: string; duration: number }>,
  manicurists: ReadonlyArray<Manicurist>,
  now: Date,
): { time: string; alignedWithBuddy: boolean } {
  const date = getLocalDateStr(now);
  // Floor the search to 08:00 — the salon doesn't open before then and the
  // appt book grid doesn't render slots earlier in the day. Without this,
  // any client added pre-open (or pre-rounded-08:00) lands at e.g. 06:15
  // and is invisible above the book's first visible slot.
  const rounded = roundLATimeToQuarter(now);
  // Non-request walk-ins prefer to align with a "buddy" walk-in placed on
  // another manicurist within the last minute, so the receptionist sees the
  // pair as a single horizontal group in the appt book. Request walk-ins
  // skip this — those are intentionally individual requests, not a group.
  const isRequest = !!client.isRequested;
  const buddyTime =
    !isRequest ? findBuddyWalkInTime(manicuristId, date, appts, now.getTime()) : null;
  const preferred = buddyTime ?? rounded;
  const start = preferred < '08:00' ? '08:00' : preferred;

  // If the now-slot would land on top of an existing appointment in this
  // manicurist's column (a real [start, end) overlap — e.g. a 1:30–2:30
  // booking when the client is assigned at 2:00), park the block at the 8 AM
  // column top instead of dropping it onto the appointment. The block keeps
  // its parked flag, so it renders with the flashing "W" badge; when the
  // receptionist drags it to the right slot, executeDrop clears the flag.
  // This replaces the old "walk forward to the next open slot" behavior for
  // the overlap case, which is what caused the walk-in/appointment pile-up.
  const [sH, sM] = start.split(':').map(Number);
  const startMin = sH * 60 + sM;
  const dur = servicesSpanMins(client.services ?? [], manicuristId, salonServices, manicurists);
  const overlapsAppt = columnHasApptOverlap(
    date, manicuristId, startMin, dur, appts, salonServices, manicurists,
  );

  const time = overlapsAppt ? '08:00' : pickNextOpenSlot(date, manicuristId, start, appts);
  // alignedWithBuddy feeds the appt's sameTime flag: intentionally on the same
  // time row as another appt (visual stacking instead of "conflict?" warnings).
  // True only when the buddy alignment actually landed us on the buddy's row —
  // never when we've parked at 8 AM to dodge an overlap.
  const alignedWithBuddy = !overlapsAppt && buddyTime !== null && time === buddyTime;
  return { time, alignedWithBuddy };
}

function synthWalkInAppt(
  client: QueueEntry,
  manicuristId: string,
  appts: Appointment[],
  salonServices: ReadonlyArray<{ name: string; duration: number }>,
  manicurists: ReadonlyArray<Manicurist>,
  now: Date = new Date(),
): Appointment {
  const date = getLocalDateStr(now);
  const { time, alignedWithBuddy } = pickWalkInStyleTime(
    client, manicuristId, appts, salonServices, manicurists, now,
  );
  // Drop any serviceRequests whose service isn't in the entry's CURRENT
  // services[]. Without this, a ticket-side service edit (e.g. Manicure →
  // Gel Manicure) that renames services[] but only appends a new entry to
  // serviceRequests leaves the stale entry behind — synthWalkInAppt copies
  // both, and the appt book renders one block per request (Connie 2026-07-29:
  // ghost Manicure/08:00 block appeared on TOMMY's column alongside the real
  // 16:45 Gel Manicure). Filtering by current services[] keeps the block
  // faithful to the queue entry's real state.
  const filteredRequests = (client.serviceRequests || []).filter((r) =>
    client.services.includes(r.service),
  );
  return {
    // Stable, deterministic id derived from the queue entry instead of a fresh
    // random uuid. The walk-in block is a *synthesized* placeholder, and several
    // paths (re-assign, SPLIT_AND_ASSIGN, CANCEL_SERVICE-then-reassign, and the
    // AppContext queue re-synch effect) can re-run synth for the SAME logical
    // walk-in. With a random id each re-run produced a NEW row the id-based
    // dedup couldn't recognize -> phantom duplicate blocks (false "!" double-
    // booking flags, false "slot taken" drag blocks, and downstream the
    // content-based guard silently dropping real bookings). Keying on the queue
    // entry id makes every re-synth collapse onto the same row by id, while two
    // genuinely different walk-ins (distinct queue ids, incl. each split child)
    // still get distinct blocks. `id` is a text column, so the prefix is safe
    // and never collides with a real booking's uuid.
    id: `walkin:${client.id}`,
    clientName: client.clientName,
    clientPhone: '',
    service: client.services[0] || '',
    services: client.services,
    serviceRequests: filteredRequests,
    manicuristId,
    date,
    time,
    notes: '',
    status: 'checked-in',
    createdAt: now.getTime(),
    sameTime: alignedWithBuddy,
    partyId: null,
    isWalkIn: true,
  };
}


export const INITIAL_STATE: AppState = {
  manicurists: [],
  queue: [],
  completed: [],
  appointments: [],
  salonServices: [],
  serviceCategories: [],
  turnCriteria: [],
  calendarDays: [],
  dailyHistory: [],
  staffSchedules: [],
  staffScheduleOverrides: [],
  staffTimeOff: [],
  view: 'queue',
  modal: null,
  selectedClient: null,
  editingClientId: null,
  editingStaffId: null,
  editingAppointmentId: null,
  editingServiceId: null,
  appointmentDraft: null,
  pendingAppointmentPreview: null,
  categoryPriority: [],
  servicePriority: {},
  loaded: false,
};

// A queue sub-entry id must never carry a repeated "-waiting" suffix
// (`${visit}-waiting-waiting`, or worse on a third round). That pattern
// means a caller re-ran assignment on an already-"-waiting" leftover bucket
// and appended a fresh "-waiting" instead of reusing the bucket's own id —
// confirmed in production (ticket_items.queue_entry_id LIKE
// '%waiting-waiting%', ticket #28 2026-07-26): the malformed id orphaned a
// newly-added tech's line from turn crediting. MultiServiceAssign is the
// only caller that appends "-waiting", and it now reuses the existing
// bucket id instead of stacking — this is a last-resort tripwire so any
// other/future caller that reintroduces the pattern is caught loudly and
// self-heals (collapsed to a single suffix) rather than silently writing
// corrupt data to Supabase.
function sanitizeQueueEntryId(id: string): string {
  const collapsed = id.replace(/(-waiting){2,}$/, '-waiting');
  if (collapsed !== id) {
    console.error(
      `[reducer] refusing to persist malformed queue entry id "${id}" ` +
      `(repeated "-waiting" suffix) — collapsed to "${collapsed}". This ` +
      `means a caller re-ran assignment on an already-"-waiting" bucket ` +
      `without reusing its id.`,
    );
  }
  return collapsed;
}

// Appointments carry TWO parallel service lists — services[] (flat names)
// and serviceRequests[] (per-slot placement/staff/time) — that must stay in
// lockstep or AppointmentBookView's getApptSvcs() renders a phantom block
// forever: it deliberately trusts any serviceRequests entry not covered by
// services[] (added 2026-06-30 so slots stop vanishing when services[]
// wrongly shrinks), so a stale entry left behind by an asymmetric write is
// never pruned back out on its own. Several independent call sites write to
// one array without the other — ticket-line renames, drag/drop, the
// appt/queue sync effect, manual service removal — so patching one call site
// at a time is whack-a-mole (Connie 2026-07-29, Debbie Ma x Brian 2026-08-05:
// same symptom, two different write paths). UPDATE_APPOINTMENT is the single
// choke point every one of those writes passes through, so enforcing the
// invariant here closes the whole bug class instead of waiting for the next
// call site to forget. reconcileServiceRequests itself now lives in
// ../lib/serviceRequests.ts alongside the other serviceRequests-matching
// helpers (relocateServiceRequests, addMissingServiceRequests) so every write
// site shares one implementation instead of re-deriving its own.

// A cashier "+ Add line" credit lives on a SYNTHETIC add-child whose id is
// `${visit}-add-${staffId}` and whose booking block is `walkin:${that}`. It is
// a different appointment id from the visit's other blocks, so an exact
// `originalAppointmentId === apptId` test never sees it — and deleting the
// service from a SIBLING block on the same visit then dropped it with no
// warning, leaving the tech credited for work no ticket ever carried.
// CHRISTINA × Nail Art × Jenifer, 2026-08-31: removed from LEO's block at
// 09:49, credit survived into the archive, portal $455 vs blueprint $450.
//
// Matched on the visit root, and ONLY for add-children. A plain split sibling
// (`${visit}-mani-N`) is deliberately still excluded: MACY's completed
// Pedicure must not pin "Pedicure" on LEO's block just because they share a
// visit. Add-children are the only rows with no block of their own that a
// receptionist would think to edit.
// Regex duplicated from lib/tickets.getVisitId rather than imported: that
// module pulls in the Supabase client, and the reducer must stay pure.
const VISIT_ROOT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function visitRootOf(id: string | null | undefined): string | null {
  if (!id) return null;
  const bare = id.startsWith('walkin:') ? id.slice('walkin:'.length) : id;
  const m = bare.match(VISIT_ROOT_RE);
  return m ? m[0].toLowerCase() : null;
}

function backsSameVisitAsAddChild(c: CompletedEntry, apptId: string): boolean {
  if (!c.id.includes('-add-')) return false;
  const apptRoot = visitRootOf(apptId);
  return apptRoot !== null && apptRoot === visitRootOf(c.id);
}

// Work already on the floor, or already credited, is authority over services[].
// A write that SHRINKS services[] must not silently drop a service that has a
// live queue entry or a completed_services row attached to this appointment:
// that is real work, and losing it takes the block off the book mid-service.
// (Desiree Reyna x SAM, 2026-08-13: Gel Fill was removed from the booking at
// 23:58:09 while Sam was performing it — he completed it 30 minutes later at
// 00:28:26, but the block had already vanished from his column, and the loss
// was invisible because that service had no serviceRequests entry to fall
// back on. Same principle as "the closed ticket is final authority on turn
// credit".)
//
// Deliberately gated on a genuine SHRINK, never a rename. A checkout rename
// (Manicure -> Gel Manicure) keeps services[] the same length, and a stale
// queue entry still carrying the OLD name would otherwise get re-added here,
// resurrecting exactly the phantom block the Debbie Ma x Brian fix removed
// (2026-08-05). Length is the discriminator: a 1->1 rename never engages, a
// 2->1 removal does.
//
// The equal-length SWAP used to be uncovered here, on the reasoning that a
// swap is structurally identical to a rename — same length, one name out and
// one in — and that the AppointmentModal dialog covered the human case. That
// held only while every swap came through that modal. Measured 2026-08-29:
// 20 tickets since 07/01 lost a block to a silent equal-length swap, against
// 27 to the never-added case. Ruthie Samson 08/29 was one — her booking went
// [Gel Full Set, Gel Pedicure] -> [Gel Full Set, Nail Art] as a Nail Art was
// added, and TOMMY's finished Gel Pedicure lost its block while keeping its
// ticket line and 1.5 turn.
//
// So the length gate is gone and intent is explicit instead: a caller that
// really is renaming sets `allowDroppingBackedServices` (TicketModal's
// rename sync, AppointmentModal's confirmed removal). Everything else gets
// checked, swaps included. Without the flag a rename would keep the old name
// alongside the new one, which is the Debbie Ma phantom — so any NEW rename
// path must set it.
//
// Order is preserved by walking the previous list, so a retained service
// keeps its original position (and therefore its stacking start time in
// AppointmentBookView) instead of being appended at the end.
//
// `deliberatelyDropped` names services whose backing must be IGNORED: the
// caller has declared, for those names only, that it means to drop them (a
// checkout rename is the one real case). Their backing is precisely the
// stale evidence the rename is in the middle of clearing — the queue entry
// and completed_services row that still carry the OLD name — so counting it
// here keeps the old name alive beside the new one. Scoping the opt-out to
// those names, instead of switching the whole guard off, is what keeps a
// SIBLING service (another tech's work on the same booking) protected while
// the rename lands.
function retainBackedServices(
  nextServices: ServiceType[],
  prevServices: ServiceType[],
  apptId: string,
  queue: QueueEntry[],
  completed: CompletedEntry[],
  deliberatelyDropped?: ReadonlySet<string>,
): ServiceType[] {
  // No length short-circuit at all. `>=` missed the equal-length swap, and a
  // LONGER list can drop a backed service just as easily ([A,B] -> [A,C,D]
  // loses B). The walk below already appends anything the caller added, so a
  // pure add is a no-op through it and the scan costs one pass over the
  // queue + completed rows for this appointment.
  const backed = new Map<string, number>();
  for (const q of queue) {
    if (q.originalAppointment?.id !== apptId) continue;
    for (const s of q.services ?? []) {
      if (deliberatelyDropped?.has(s)) continue;
      backed.set(s, (backed.get(s) ?? 0) + 1);
    }
  }
  for (const c of completed) {
    // A voided row is work that was explicitly undone — it must NOT pin a
    // service in place, or a void followed by a correction could never remove
    // the mistaken service.
    if (c.voided) continue;
    if (c.originalAppointmentId !== apptId && !backsSameVisitAsAddChild(c, apptId)) continue;
    for (const s of c.services ?? []) {
      if (deliberatelyDropped?.has(s)) continue;
      backed.set(s, (backed.get(s) ?? 0) + 1);
    }
  }
  if (backed.size === 0) return nextServices;

  const wanted = new Map<string, number>();
  for (const s of nextServices) wanted.set(s, (wanted.get(s) ?? 0) + 1);

  const result: ServiceType[] = [];
  const kept: string[] = [];
  for (const s of prevServices) {
    const want = wanted.get(s) ?? 0;
    if (want > 0) {
      wanted.set(s, want - 1);
      result.push(s);
      continue;
    }
    const back = backed.get(s) ?? 0;
    if (back > 0) {
      backed.set(s, back - 1);
      result.push(s);
      kept.push(s);
      continue;
    }
    // Genuinely removed: nothing left wants it and no live/completed work
    // backs it. Drop as the caller asked.
  }
  // Anything still pending in `wanted` is a service the caller ADDED that the
  // previous list didn't have — append it so adds still work.
  for (const [s, n] of wanted) {
    for (let i = 0; i < n; i++) result.push(s as ServiceType);
  }

  if (kept.length > 0) {
    console.warn(
      `[reducer] appointment ${apptId}: refused to drop [${kept.join(', ')}] — ` +
      `that service has a live queue entry or a completed_services row on this ` +
      `appointment. If this fires routinely, the caller shrinking services[] is the bug.`,
    );
  }
  return result;
}

// Anchor preservation, the second half of the same invariant.
//
// retainBackedServices keeps a worked service in `services[]`, but a service
// with NO serviceRequests entry renders in the appointment book purely off
// the appointment's top-level `manicuristId` fallback (see getServiceBlocks
// in AppointmentBookView). So a write that keeps the service but moves that
// pointer leaves the block with nothing to render from — it disappears while
// services[] still lists it, which is exactly how Sam's in-progress Gel Fill
// fell off Jennifer Logan's 10:45 block on 2026-08-15 (the pedicure child's
// queue→appt mirror moved manicuristId mani-4 → mani-3).
//
// Before such a write lands, pin every service that (a) is still in
// services[], (b) has no serviceRequests entry covering that occurrence
// (count-aware), and (c) has live queue or non-voided completed work on this
// appointment, to the manicurist ACTUALLY doing that work. Services with no
// work behind them are untouched — an ordinary booking's slots should keep
// following the primary column the way they always have.
// Who is actually working each service on this appointment, in first-seen
// order, deduped by manicurist — a service that is BOTH in the queue and
// already has a completed row (the DONE-but-ticket-open window) must not
// count as two separate workers and mint two anchors.
//
// Shared by pinBackedServiceAnchors (which needs the `requested` flag) and by
// the serviceRequests reconcile at the UPDATE_APPOINTMENT choke point (which
// needs just the ids, to know which entries represent real work).
//
// `deliberatelyDropped` has the same meaning as in retainBackedServices: for
// those names only, the stale queue/completed evidence is ignored. A rename
// otherwise re-pins its own old name here — see the note at the
// UPDATE_APPOINTMENT call site.
function backedWorkersByService(
  apptId: string,
  queue: QueueEntry[],
  completed: CompletedEntry[],
  deliberatelyDropped?: ReadonlySet<string>,
): Map<string, { manicuristId: string; requested: boolean }[]> {
  const workers = new Map<string, { manicuristId: string; requested: boolean }[]>();
  const addWorker = (svc: string, manicuristId: string | null, requested: boolean) => {
    if (!manicuristId) return;
    if (deliberatelyDropped?.has(svc)) return;
    const list = workers.get(svc) ?? [];
    const seen = list.find((w) => w.manicuristId === manicuristId);
    if (seen) { seen.requested = seen.requested || requested; return; }
    list.push({ manicuristId, requested });
    workers.set(svc, list);
  };
  for (const q of queue) {
    if (q.originalAppointment?.id !== apptId) continue;
    for (const s of q.services ?? []) addWorker(s, q.assignedManicuristId, q.isRequested === true);
  }
  for (const c of completed) {
    if (c.originalAppointmentId !== apptId || c.voided) continue;
    for (const s of c.services ?? []) {
      addWorker(s, c.manicuristId, (c.requestedServices ?? []).includes(s));
    }
  }
  return workers;
}

function pinBackedServiceAnchors(
  services: ServiceType[],
  requests: ServiceRequest[],
  workers: Map<string, { manicuristId: string; requested: boolean }[]>,
): ServiceRequest[] {
  if (workers.size === 0) return requests;

  const count = (items: ReadonlyArray<string>) => {
    const m = new Map<string, number>();
    for (const s of items) m.set(s, (m.get(s) ?? 0) + 1);
    return m;
  };
  const wanted = count(services);
  const covered = count(requests.map((r) => r.service));

  const next = [...requests];
  let changed = false;
  for (const [svc, workerList] of workers) {
    const want = wanted.get(svc) ?? 0;
    const have = covered.get(svc) ?? 0;
    if (want <= have) continue; // every occurrence already has an entry
    // A worker already named in an existing entry for this service is the
    // one that entry represents — only the unrepresented workers need an
    // anchor of their own.
    const alreadyAnchored = new Set(
      next.filter((r) => r.service === svc).flatMap((r) => r.manicuristIds ?? []),
    );
    const free = workerList.filter((w) => !alreadyAnchored.has(w.manicuristId));
    for (let i = 0; i < Math.min(want - have, free.length); i++) {
      next.push({
        service: svc as ServiceType,
        manicuristIds: [free[i].manicuristId],
        clientRequest: free[i].requested,
      });
      changed = true;
    }
  }
  return changed ? next : requests;
}

// Which service names does a write retire ENTIRELY? Used to scope
// `allowDroppingBackedServices` to the names the caller actually dropped
// instead of letting the flag switch the whole backed-work guard off. A rename
// [Dip Only] -> [Hard Gel Fill] returns {Dip Only}; a pure add returns nothing.
//
// Deliberately name-level, NOT count-aware, and that distinction is the whole
// point: one manicurist doing the SAME service twice for one client on one
// ticket is normal here (two Gel Fills for Karen, a redo, a second set of
// hands), and it shows up as services[] = [Gel Fill, Gel Fill]. Retiring one
// occurrence of a repeated name — renaming one of the two lines, or removing
// one — must NOT strip the backed-work floor from the occurrence that is still
// being worked, or the surviving slot loses its protection and can be pruned
// off the book. A count-aware diff did exactly that: [Gel Fill, Gel Fill] ->
// [Gel Fill, Gel Full Set] reported "Gel Fill" as dropped while a Gel Fill was
// still on the booking and still under the tech's hands.
//
// So only a name gone from the booking completely counts as retired — the same
// rule, for the same reason, as recordDeliberateServiceDrops in AppContext.
// Dropping one of two occurrences still shrinks services[], and the ordinary
// count-aware reconcile prunes the extra slot; it just no longer does so with
// the floor switched off.
function droppedServiceNames(
  prev: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): Set<string> {
  const kept = new Set(next);
  const dropped = new Set<string>();
  for (const s of prev) {
    if (!kept.has(s)) dropped.add(s);
  }
  return dropped;
}

export function appReducer(state: AppState, action: AppAction): AppState {
  // Run the per-action case, then converge totalTurns from the source-of-
  // truth arrays. The wrapper means individual cases no longer have to be
  // perfect about delta math — drift just cleans itself up on the next
  // action. See the recomputeTotalTurns header for the rationale.
  return convergeTotalTurns(coreAppReducer(state, action));
}

function coreAppReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'SET_VIEW':
      return { ...state, view: action.view };

    case 'SET_MODAL':
      return { ...state, modal: action.modal };

    case 'LOAD_STATE': {
      // Reconcile manicurists whose currentClient pointer references a queue
      // entry that no longer exists (or never did, after a server-side prune).
      // This catches phantom pointers carried over from prior sessions that
      // exited an open TicketModal without the add-child sweep running, or
      // any other historical bug that left a manicurist stuck "busy" on a
      // dead client. New REMOVE_CLIENT logic prevents future occurrences, but
      // this pass cleans up legacy state on every boot.
      const incoming = action.state;
      const manicuristsIn = incoming.manicurists ?? state.manicurists;
      const queueIn = incoming.queue ?? state.queue;
      const queueIds = new Set(queueIn.map((q) => q.id));
      const reconciledManicurists = manicuristsIn.some(
        (m) => m.currentClient && !queueIds.has(m.currentClient),
      )
        ? manicuristsIn.map((m) =>
            m.currentClient && !queueIds.has(m.currentClient)
              ? { ...m, status: 'available' as const, currentClient: null }
              : m,
          )
        : manicuristsIn;
      return {
        ...state,
        ...incoming,
        manicurists: reconciledManicurists,
        loaded: true,
      };
    }

    case 'ADD_MANICURIST':
      return { ...state, manicurists: [...state.manicurists, action.manicurist] };

    case 'UPDATE_MANICURIST':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, ...action.updates } : m
        ),
      };

    case 'DELETE_MANICURIST':
      return {
        ...state,
        manicurists: state.manicurists.filter((m) => m.id !== action.id),
      };

    case 'CLOCK_IN':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id
            ? { ...m, clockedIn: true, clockInTime: Date.now(), status: 'available' as const }
            : m
        ),
      };

    case 'CLOCK_OUT': {
      const clockingOut = state.manicurists.find((m) => m.id === action.id);
      const clientToReturn = clockingOut?.currentClient ?? null;
      // Preserve clockInTime across CLOCK_OUT so the History "Turns per
      // manicurist" line-up keeps its row order when someone clocks out
      // mid-day. The `clockedIn` boolean is the source of truth for "is
      // this person currently here" — clockInTime is just "when did they
      // clock in today" and is reset to null by the daily end-of-day
      // reset, so it can't leak across days.
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id
            ? { ...m, clockedIn: false, status: 'available' as const, currentClient: null }
            : m
        ),
        queue: clientToReturn
          ? state.queue.map((c) =>
              c.id === clientToReturn
                ? { ...c, status: 'waiting' as const, assignedManicuristId: null, startedAt: null }
                : c
            )
          : state.queue,
      };
    }

    case 'SET_BREAK':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, status: 'break' as const, breakStartTime: Date.now() } : m
        ),
      };

    case 'END_BREAK':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, status: 'available' as const, breakStartTime: null } : m
        ),
      };

    case 'ADD_CLIENT': {
      // One queue entry per id. A check-in now reuses the visit id when a
      // client comes back from the appointment book, so a double-tap on
      // check-in would otherwise put the same id on the board twice.
      if (state.queue.some((q) => q.id === action.client.id)) return state;
      const nextQueue = [...state.queue, action.client];
      // When a cashier adds a service line to an OPEN ticket and assigns a
      // tech, TicketModal.ensureManicuristBusyForAddedLine creates an
      // "add-child" queue entry (id `${visit}-add-${staff}`, inProgress,
      // assigned) to flip that tech's card to BUSY. Give that added service a
      // visible slot in the appointment book too — a synth walk-in block in
      // the assigned tech's column — so it shows up the way a freshly-assigned
      // walk-in does (per Tony, 2026-06-08). The block id is `walkin:${id}`,
      // so the destructive delete guards (which only ever drop `walkin:`-
      // prefixed blocks) clean it up when the add-child is removed. Idempotent
      // by appt id: a re-fired ADD_CLIENT for the same add-child won't stack.
      const c = action.client;
      const isAddChild =
        !!c.parentQueueId &&
        typeof c.id === 'string' && c.id.includes('-add-') &&
        c.status === 'inProgress' &&
        !!c.assignedManicuristId &&
        !c.originalAppointment;
      if (isAddChild && !state.appointments.some((a) => a.id === `walkin:${c.id}`)) {
        const synth = synthWalkInAppt(
          c, c.assignedManicuristId!, state.appointments,
          state.salonServices, state.manicurists,
        );
        return { ...state, queue: nextQueue, appointments: [...state.appointments, synth] };
      }
      // The add-child id is deterministic per (visit, tech), so a slot left by
      // an earlier add for this tech that was removed still holds the OLD
      // service. Re-adding kept it as-is, and the book showed Manicure for a
      // Gel Manicure card (Z-TEST 2026-12-12). Bring its services in line with
      // the new card; time and placement stay where they are.
      if (isAddChild) {
        const slotId = `walkin:${c.id}`;
        return {
          ...state,
          queue: nextQueue,
          appointments: state.appointments.map((a) =>
            a.id === slotId
              ? { ...a, service: c.services[0] || '', services: c.services, serviceRequests: [] }
              : a,
          ),
        };
      }
      return { ...state, queue: nextQueue };
    }

    case 'UPDATE_CLIENT': {
      const existing = state.queue.find((c) => c.id === action.id);
      const updatedQueue = state.queue.map((c) =>
        c.id === action.id ? { ...c, ...action.updates } : c
      );
      // Turn-counter maintenance on an assigned-client edit. Two cases:
      //
      // 1) Reassignment (assignedManicuristId changed from A to B):
      //    Move the FULL turn value off A and onto B. Use whichever turnValue
      //    is supplied in updates (falling back to existing) so a combined
      //    "change staff + tweak services" edit nets out correctly. Also
      //    clear A's currentClient / status, and mark B busy with this client.
      //
      // 2) Turn-value-only edit (same staff, services or requests changed):
      //    Apply the delta to the manicurist's totalTurns so the staff-
      //    portal counter stays accurate without a CANCEL+ASSIGN round-trip.
      let updatedManicurists = state.manicurists;
      if (existing) {
        const beforeStaffId = existing.assignedManicuristId ?? null;
        const afterStaffId = action.updates.assignedManicuristId !== undefined
          ? (action.updates.assignedManicuristId ?? null)
          : beforeStaffId;
        const beforeTurns = Number(existing.turnValue) || 0;
        const afterTurns =
          action.updates.turnValue !== undefined && action.updates.turnValue !== null
            ? Number(action.updates.turnValue)
            : beforeTurns;
        const staffChanged = beforeStaffId !== afterStaffId;

        if (staffChanged) {
          updatedManicurists = state.manicurists.map((m) => {
            if (beforeStaffId && m.id === beforeStaffId) {
              return {
                ...m,
                totalTurns: Math.max(0, m.totalTurns - beforeTurns),
                status: m.currentClient === action.id ? ('available' as const) : m.status,
                currentClient: m.currentClient === action.id ? null : m.currentClient,
              };
            }
            if (afterStaffId && m.id === afterStaffId) {
              return {
                ...m,
                totalTurns: Math.max(0, m.totalTurns + afterTurns),
                status: 'busy' as const,
                currentClient: action.id,
              };
            }
            return m;
          });
        } else if (
          beforeStaffId &&
          action.updates.turnValue !== undefined &&
          afterTurns !== beforeTurns
        ) {
          const delta = afterTurns - beforeTurns;
          updatedManicurists = state.manicurists.map((m) =>
            m.id === beforeStaffId
              ? { ...m, totalTurns: Math.max(0, m.totalTurns + delta) }
              : m,
          );
        }
      }
      // Mirror relevant queue-side changes back onto the linked appt block
      // so the appointment book stays accurate. We sync services (string
      // array), serviceRequests (the per-service request list), and
      // manicuristId (on reassign). Only fires when the entry actually has
      // a linked appt (`originalAppointment.id` exists in state.appointments).
      //
      // CRITICAL: a queue entry is only ever ONE SLICE of the booking. A
      // SPLIT_AND_ASSIGN child inherits the PARENT's `originalAppointment`
      // but carries only its own services[], so copying that slice onto the
      // booking verbatim wipes every SIBLING service off the block. This
      // mirror writes straight into the appointments array — it does not go
      // through UPDATE_APPOINTMENT — so until 2026-08-15 it was the one
      // appointment write in the app with no retainBackedServices behind it.
      // (Jennifer Logan 2026-08-15: the pedicure child's mirror shrank
      // services[] to ["Gel Pedicure"] and moved manicuristId off SAM while
      // he was mid Gel Fill; his block vanished from the book, his ticket
      // line and turn credit survived.)
      let updatedAppointments = state.appointments;
      const linkedApptIdForUpdate = existing?.originalAppointment?.id;
      if (linkedApptIdForUpdate) {
        const linkedAppt = state.appointments.find((a) => a.id === linkedApptIdForUpdate);
        if (linkedAppt) {
          const apptPatch: Partial<typeof linkedAppt> = {};
          const prevServices = linkedAppt.services ?? [];
          let nextServices = prevServices;
          if (action.updates.services !== undefined) {
            // Backing is measured against the POST-edit queue, so genuinely
            // removing a service from THIS entry still works — only a
            // SIBLING entry's live work, or a non-voided completed row,
            // pins a service the caller didn't mean to touch.
            //
            // `allowDroppingBackedServices` used to hand `updates.services`
            // straight through here, which is wrong in a way the flag was
            // never meant to cover: this array is ONE QUEUE ENTRY'S SLICE of
            // the booking, so passing it through wrote the slice over the
            // whole services[] and took every SIBLING service off the block
            // (the Jennifer Logan failure above, with the one guard that
            // catches it switched off). TicketModal's rename sets the flag to
            // drop the OLD NAME, not the siblings.
            //
            // So the guard now always runs, and the flag only excuses the
            // names this entry itself dropped — for a rename that is exactly
            // the old name, whose "backing" is the stale queue/completed row
            // the same rename is in the middle of updating. Siblings stay
            // protected, and the old name stops surviving beside the new one
            // as a second slot on the book.
            const droppedFromEntry = action.allowDroppingBackedServices
              ? droppedServiceNames(existing?.services ?? [], action.updates.services)
              : undefined;
            nextServices = retainBackedServices(
              action.updates.services,
              prevServices,
              linkedAppt.id,
              updatedQueue,
              state.completed,
              droppedFromEntry,
            );
            apptPatch.services = nextServices;
            apptPatch.service = nextServices[0] ?? linkedAppt.service;
          }
          const prevRequests = linkedAppt.serviceRequests ?? [];
          let nextRequests = action.updates.serviceRequests ?? prevRequests;
          if (action.updates.serviceRequests !== undefined) {
            apptPatch.serviceRequests = nextRequests;
          }
          if (action.updates.assignedManicuristId !== undefined) {
            apptPatch.manicuristId = action.updates.assignedManicuristId ?? null;
          }
          if (Object.keys(apptPatch).length > 0) {
            // Same reconcile the UPDATE_APPOINTMENT choke point runs: any
            // request beyond what services[] wants is a phantom slot.
            if (apptPatch.services !== undefined) {
              nextRequests = reconcileServiceRequests(nextServices, nextRequests);
            }
            // Then re-anchor anything the patch would have left rendering off
            // a manicuristId that is about to move (see pinBackedServiceAnchors).
            nextRequests = pinBackedServiceAnchors(
              nextServices,
              nextRequests,
              backedWorkersByService(
                linkedAppt.id,
                updatedQueue,
                state.completed,
                action.allowDroppingBackedServices && action.updates.services !== undefined
                  ? droppedServiceNames(existing?.services ?? [], action.updates.services)
                  : undefined,
              ),
            );
            if (nextRequests !== prevRequests) {
              apptPatch.serviceRequests = nextRequests;
            }
            updatedAppointments = state.appointments.map((a) =>
              a.id === linkedApptIdForUpdate ? { ...a, ...apptPatch } : a,
            );
          }
        }
      }
      return {
        ...state,
        queue: updatedQueue,
        manicurists: updatedManicurists,
        appointments: updatedAppointments,
      };
    }

    case 'SET_EDITING_CLIENT':
      return { ...state, editingClientId: action.clientId };

    case 'REMOVE_CLIENT': {
      const removed = state.queue.find((c) => c.id === action.id);
      // If the removed entry has a linked walk-in appt block that the
      // receptionist hasn't drag-confirmed yet (appt.isWalkIn still true),
      // delete it from the book too — there's no client to serve anymore.
      // Drag-confirmed appts (isWalkIn cleared) stay.
      const linkedApptId = removed?.originalAppointment?.id;
      const linkedAppt = linkedApptId
        ? state.appointments.find((a) => a.id === linkedApptId)
        : null;
      // Only ever delete *synthetic* walk-in blocks (id prefixed `walkin:`).
      // A real booking can now carry isWalkIn=true while parked after an
      // appointment assignment (per Tony, 2026-06-06); the id-prefix guard
      // makes sure that flag can never cause a genuine appt to be destroyed.
      const shouldDeleteAppt = !!(linkedAppt && linkedAppt.isWalkIn && linkedAppt.id.startsWith('walkin:'));
      // An add-child carries no originalAppointment pointer, so the synth
      // walk-in slot we created for it in ADD_CLIENT (id `walkin:${entryId}`)
      // isn't caught by the linkedApptId path above. Drop it here by its
      // deterministic id — but only while it's still an unconfirmed walk-in
      // block (isWalkIn true); if the receptionist drag-confirmed it,
      // executeDrop cleared the flag and it stays as a real placement.
      const addChildSynthId = `walkin:${action.id}`;
      // Phantom-pointer prevention: any manicurist whose currentClient was
      // pointing at this entry must be freed up. Without this, removing a
      // queue entry via REMOVE_CLIENT (e.g. TicketModal's add-child sweep
      // after a modal close, or QueueCard's manual remove) can leave the
      // manicurist stuck "busy" forever with no client — surfaced as the
      // Z-TEST 4 phantom on 2026-05-25. We do NOT touch totalTurns here:
      // - add-children carry turnValue=0, so no refund is owed
      // - real entries should be retired via CANCEL_SERVICE (refunds turns)
      //   or COMPLETE_SERVICE (keeps the earned credit) — REMOVE_CLIENT is
      //   the cleanup-only path
      const manicurists = state.manicurists.some((m) => m.currentClient === action.id)
        ? state.manicurists.map((m) =>
            m.currentClient === action.id
              ? { ...m, status: 'available' as const, currentClient: null }
              : m,
          )
        : state.manicurists;
      return {
        ...state,
        queue: state.queue.filter((c) => c.id !== action.id),
        appointments: state.appointments.filter((a) => {
          if (shouldDeleteAppt && a.id === linkedApptId) return false;
          if (a.id === addChildSynthId && a.isWalkIn) return false;
          return true;
        }),
        manicurists,
      };
    }

    case 'ASSIGN_CLIENT': {
      const client = state.queue.find((c) => c.id === action.clientId);
      if (!client) return state;
      const now = Date.now();
      const turns = Number(client.turnValue) || 0;
      const isWax = clientHasAnyWaxService(client.services, state.salonServices);
      const is4thPosition = isFourthPositionSpecialService(client.services, state.salonServices);
      // Reassignment case: if the client was ALREADY assigned to a different
      // manicurist, deduct turns from the old manicurist and clear their
      // currentClient / busy status. Without this the old manicurist keeps
      // the turn credit and stays stuck with a stale currentClient pointer
      // even though the work moved to someone else. Skip when reassigning
      // to the same manicurist (idempotent re-fires from the assign modal).
      const previousManicuristId =
        client.assignedManicuristId && client.assignedManicuristId !== action.manicuristId
          ? client.assignedManicuristId
          : null;
      // Orphan-prevention case: when the NEW assignee was ALREADY busy
      // with a DIFFERENT in-progress queue entry, that entry would
      // otherwise stay pinned to them (assigned_manicurist_id unchanged,
      // status 'inProgress', turn credit kept) even though the manicurist's
      // currentClient pointer moves to the new client and the prior card
      // disappears from the UI. We unwind the prior assignment: drop the
      // entry back to 'waiting' so a receptionist can re-assign it, and
      // deduct the prior turn credit from the manicurist's totalTurns.
      // Skip split/add-children (parentQueueId set) — those have their own
      // dedicated cleanup paths in TicketModal (handleProcess /
      // handleVoidConfirmed) and aren't real top-level queue entries.
      // Symptom of the old behavior: Joe shows total_turns=4 but History
      // only lists 1 service; 2 in-progress orphan queue entries
      // (Cynthia, Reese) sit assigned to him forever — 2026-05-21.
      const newAssignee = state.manicurists.find((m) => m.id === action.manicuristId);
      const orphanCandidateId =
        newAssignee && newAssignee.currentClient && newAssignee.currentClient !== action.clientId
          ? newAssignee.currentClient
          : null;
      const orphanedEntry = orphanCandidateId
        ? state.queue.find((c) => c.id === orphanCandidateId && !c.parentQueueId)
        : null;
      const orphanedTurns = orphanedEntry ? Number(orphanedEntry.turnValue) || 0 : 0;
      // Walk-in flow: if this entry isn't linked to an appointment yet,
      // synthesize one in the assigned manicurist's column so the walk-in
      // lives in the appt book and can be checked out from there. On
      // re-assign (originalAppointment already exists in state.appointments),
      // update the existing block's manicuristId so it moves to the new
      // column instead of duplicating.
      const existingAppt = client.originalAppointment
        ? state.appointments.find((a) => a.id === client.originalAppointment!.id)
        : null;
      // Re-synth case: after CANCEL_SERVICE on a walk-in the synth appt is
      // dropped from state.appointments but the queue entry still carries an
      // originalAppointment pointer to the deleted id. Without this branch,
      // reassigning from the waiting panel would skip both synth AND
      // appointments.map (existingAppt is undefined), leaving the new
      // assignee's column empty — the "test reassigned Ztest1 → Ztest3,
      // disappears" symptom from 2026-05-25.
      const needsReSynth = !!client.originalAppointment && !existingAppt;
      const synthAppt = !client.originalAppointment || needsReSynth
        ? synthWalkInAppt(client, action.manicuristId, state.appointments, state.salonServices, state.manicurists)
        : null;
      // Appointment-assignment placement (per Tony, 2026-06-20, refined later
      // same day): when a receptionist ACTIVELY assigns a NON-REQUEST appt off
      // the book, the block relocates into the ASSIGNED tech's column at the
      // current time, parking at that tech's 8 AM column top if the now-slot
      // overlaps an existing booking. Rationale: a parked/non-request booking's
      // time+column is just a tentative placement, so once the client is seated
      // staff need the live placement in the assignee's column.
      // CUSTOMER REQUESTS are LEFT IN THEIR BOOKED SLOT, untouched (per Tony
      // 2026-06-20: "do NOT move the request appt slots when assigned"). The
      // reserved time/column is meaningful for a request and must stay put even
      // after assignment — only non-requests move. We do NOT set the isWalkIn
      // flag here (the flashing "A" badge doesn't matter).
      const assignedApptPlacement = existingAppt && !client.isRequested
        ? pickWalkInStyleTime(
            client, action.manicuristId, state.appointments,
            state.salonServices, state.manicurists, new Date(now),
          )
        : null;
      const nextAppointments = synthAppt
        ? [...state.appointments, synthAppt]
        : existingAppt && assignedApptPlacement
          ? state.appointments.map((a) => {
              if (a.id !== existingAppt.id) return a;
              const relocatedReqs = relocateServiceRequests(
                a.serviceRequests ?? [],
                (() => {
                  const pending = new Map<string, string[]>();
                  for (const s of client.services) {
                    const q = pending.get(s) ?? [];
                    q.push(action.manicuristId);
                    pending.set(s, q);
                  }
                  return pending;
                })(),
                // Protect slots held by a tech already working that service —
                // state.queue is still pre-assignment here, so the tech being
                // assigned NOW is correctly not backed and stays free to take
                // a slot.
                backedWorkersByService(a.id, state.queue, state.completed),
              ).next;
              return {
                    ...a,
                    // The anchor names the column the booking SITS in, which
                    // after this relocate is the tech on its first placed
                    // service — not necessarily this assignee, because
                    // relocateServiceRequests deliberately moves only the
                    // service(s) THIS queue entry covers and leaves a
                    // multi-tech booking's other slots where they are.
                    manicuristId: anchorManicuristId(relocatedReqs, action.manicuristId),
                    time: assignedApptPlacement.time,
                    sameTime: assignedApptPlacement.alignedWithBuddy,
                    // CRITICAL for the block to actually relocate: the appt-book
                    // renderer resolves each block's column from
                    // serviceRequests[].manicuristIds[0] BEFORE falling back to
                    // the top-level manicuristId. A non-request appt parked in a
                    // column (dragged for visual scheduling) carries per-service
                    // manicuristIds pointing at that parked column, so updating
                    // only manicuristId above left the block sitting in the old
                    // column — the receptionist had to drag it by hand
                    // (Tony 2026-06-20). Re-point every request to the assignee
                    // and clear the parked startTime so the services stack from
                    // the new appt.time. clientRequest is preserved untouched, so
                    // a customer request keeps its R badge.
                    // BUT leave every OTHER service on this appt alone (keep its
                    // manicuristIds AND startTime) — only relocate the service(s)
                    // this queue entry actually covers (client.services). A multi-
                    // tech booking has serviceRequests pointing at several
                    // different techs; blindly mapping every one onto
                    // action.manicuristId collapsed them all onto the single
                    // assigned tech, clumped at one time (Carrie 2026-06-30: Gel
                    // Mani/Gel Pedi/Gel Mani/Pedicure spread across mani-3/5/6/8
                    // all jumped to the last-assigned tech when the final slot
                    // was assigned from the queue).
                    //
                    // The first fix for that (comparing the request's tech against
                    // the appt's top-level primaryCol, moving it only when they
                    // matched) broke whenever the FIRST-assigned service's tech
                    // happened to equal primaryCol too — e.g. a client-requested
                    // service becomes the appt's primary column at booking.
                    // Assigning a LATER, still-unassigned service then swept the
                    // first (already-worked, sometimes already-completed) request
                    // onto the new tech as well (Megan Smith 2026-07-30: assigning
                    // Gel Pedicure to Brian moved her already-completed Gel
                    // Fill/Sam request onto Brian too). Scoping the relocation to
                    // client.services — the exact service(s) THIS assignment
                    // covers — instead of an indirect column-matching guess fixes
                    // both bugs at once.
                    // relocateServiceRequests (../lib/serviceRequests.ts) does the
                    // name+count matching AND skips clientRequest entries — see its
                    // header for why that skip matters (Linda Platten x Macy→Brian,
                    // 2026-08-07: without it, matching by name alone grabbed
                    // whichever occurrence came first in the array, which can be
                    // the customer's requested slot instead of the one actually
                    // being reassigned).
                    serviceRequests: relocatedReqs,
                  };
            })
          // No linked appt (assignedApptPlacement === null and no synth) →
          // nothing to move; leave appointments untouched.
          : state.appointments;
      return {
        ...state,
        appointments: nextAppointments,
        queue: state.queue.map((c) => {
          if (c.id === action.clientId) {
            return {
              ...c,
              status: 'inProgress' as const,
              assignedManicuristId: action.manicuristId,
              startedAt: now,
              turnValue: turns,
              originalAppointment: synthAppt ?? c.originalAppointment,
            };
          }
          if (orphanedEntry && c.id === orphanedEntry.id) {
            return { ...c, status: 'waiting' as const, assignedManicuristId: null, startedAt: null };
          }
          return c;
        }),
        manicurists: state.manicurists.map((m) => {
          if (m.id === previousManicuristId) {
            // Old assignee: deduct turns and free them up. Conservative on
            // the wax/check slots — only clear those that were set FOR this
            // client (we can't reverse-map deterministically here, so leave
            // them alone; CANCEL_SERVICE is the explicit "free this tech"
            // path that wipes them).
            return {
              ...m,
              status: m.currentClient === action.clientId ? ('available' as const) : m.status,
              currentClient: m.currentClient === action.clientId ? null : m.currentClient,
              totalTurns: Math.max(0, m.totalTurns - turns),
            };
          }
          if (m.id !== action.manicuristId) return m;
          const waxSlot   = isWax ? nextWaxSlot(m)   : null;
          const checkSlot = is4thPosition ? nextCheckSlot(m) : null;
          // Net turn delta: credit the new client's turns, refund the
          // orphan-unwound prior client's turns (zero when there wasn't one).
          return {
            ...m,
            status: 'busy' as const,
            currentClient: action.clientId,
            totalTurns: Math.max(0, m.totalTurns - orphanedTurns + turns),
            ...(checkSlot ? { [checkSlot]: true } : {}),
            ...(waxSlot   ? { [waxSlot]:   true } : {}),
          };
        }),
        selectedClient: null,
        modal: null,
      };
    }

    case 'REQUEST_ASSIGN': {
      const now = Date.now();
      const requestTurns = Number(action.client.turnValue) || 0;
      const isWax = clientHasAnyWaxService(action.client.services, state.salonServices);
      const is4thPosition = isFourthPositionSpecialService(action.client.services, state.salonServices);
      // Same orphan-prevention as ASSIGN_CLIENT — if the requested
      // manicurist was already busy with a different top-level queue
      // entry, drop that entry back to waiting and refund its turn credit.
      const requestAssignee = state.manicurists.find((m) => m.id === action.manicuristId);
      const requestOrphanCandidateId =
        requestAssignee && requestAssignee.currentClient && requestAssignee.currentClient !== action.client.id
          ? requestAssignee.currentClient
          : null;
      const requestOrphanedEntry = requestOrphanCandidateId
        ? state.queue.find((c) => c.id === requestOrphanCandidateId && !c.parentQueueId)
        : null;
      const requestOrphanedTurns = requestOrphanedEntry ? Number(requestOrphanedEntry.turnValue) || 0 : 0;
      // Walk-in flow: synthesize an appt-book block for this freshly-
      // requested client (REQUEST_ASSIGN always seeds a brand-new queue
      // entry, so originalAppointment is never set here).
      const requestSynthAppt = !action.client.originalAppointment
        ? synthWalkInAppt(action.client, action.manicuristId, state.appointments, state.salonServices, state.manicurists)
        : null;
      return {
        ...state,
        appointments: requestSynthAppt
          ? [...state.appointments, requestSynthAppt]
          : state.appointments,
        queue: [
          ...state.queue.map((c) =>
            requestOrphanedEntry && c.id === requestOrphanedEntry.id
              ? { ...c, status: 'waiting' as const, assignedManicuristId: null, startedAt: null }
              : c
          ),
          {
            ...action.client,
            status: 'inProgress' as const,
            assignedManicuristId: action.manicuristId,
            startedAt: now,
            turnValue: requestTurns,
            originalAppointment: requestSynthAppt ?? action.client.originalAppointment,
          },
        ],
        manicurists: state.manicurists.map((m) => {
          if (m.id !== action.manicuristId) return m;
          const waxSlot   = isWax ? nextWaxSlot(m)   : null;
          const checkSlot = is4thPosition ? nextCheckSlot(m) : null;
          return {
            ...m,
            status: 'busy' as const,
            currentClient: action.client.id,
            totalTurns: Math.max(0, m.totalTurns - requestOrphanedTurns + requestTurns),
            ...(checkSlot ? { [checkSlot]: true } : {}),
            ...(waxSlot   ? { [waxSlot]:   true } : {}),
          };
        }),
      };
    }

    case 'SPLIT_AND_ASSIGN': {
      const now = Date.now();
      // Inherit the parent's appointment-book linkage so split children
      // don't get mistaken for fresh walk-ins (which would trigger a synth
      // appt per child and duplicate the block already in the book).
      // MultiServiceAssign / TicketModal / StaffPortalScreen build the
      // child entries without copying `originalAppointment`, so we do it
      // here in the reducer — one place, every caller.
      const splitParent = state.queue.find((c) => c.id === action.originalId);
      const parentOriginalAppt = splitParent?.originalAppointment;
      // All split children share parentQueueId = action.originalId so they
      // map to a single ticket at checkout.
      const newEntries = action.entries.map(({ client, manicuristId }) => {
        const base = {
          ...client,
          id: sanitizeQueueEntryId(client.id),
          parentQueueId: action.originalId,
          // Children inherit parent's originalAppointment unless the caller
          // explicitly supplied one on the child entry.
          originalAppointment: client.originalAppointment ?? parentOriginalAppt,
        };
        if (manicuristId) {
          return { ...base, status: 'inProgress' as const, assignedManicuristId: manicuristId, startedAt: now, turnValue: client.turnValue };
        }
        return base;
      });
      // ── Turn-credit reconciliation across re-fires ─────────────────────
      // A re-run of MultiServiceAssign on a parent that's already been split
      // can move a sibling's services from manicurist A → B. Without
      // reversing A's credit, A keeps the original turns AND B gets credited
      // too — the totals visibly drift on the staff portal. Compute the
      // BEFORE state by id (any existing queue entry with the same child id
      // OR the original parent) and the AFTER state from the new entries,
      // then net out each manicurist's turn delta.
      type Slot = { staffId: string; turns: number; clientId: string };
      const beforeByChildId = new Map<string, Slot>();
      const originalEntry = state.queue.find((c) => c.id === action.originalId);
      if (originalEntry && originalEntry.assignedManicuristId) {
        beforeByChildId.set(action.originalId, {
          staffId: originalEntry.assignedManicuristId,
          turns: Number(originalEntry.turnValue) || 0,
          clientId: action.originalId,
        });
      }
      // Match the preservation rule in the queue-filter below: prior-round
      // inProgress siblings under a `-waiting` bucket roll survive this
      // dispatch, so they must NOT be entered into beforeByChildId — otherwise
      // the delta loop reverses their credit and marks their staff as
      // stalePointerStaff, clearing currentClient / status on staff who are
      // actually still busy. The queue-filter guard alone isn't enough.
      const preRollIsWaitingBucket = action.originalId.endsWith('-waiting');
      const preRollNewEntryIds = new Set(action.entries.map((e) => e.client.id));
      for (const c of state.queue) {
        if (c.id === action.originalId) continue;
        if (c.parentQueueId === action.originalId && c.assignedManicuristId) {
          if (
            preRollIsWaitingBucket &&
            c.status === 'inProgress' &&
            !preRollNewEntryIds.has(c.id)
          ) {
            continue;
          }
          beforeByChildId.set(c.id, {
            staffId: c.assignedManicuristId,
            turns: Number(c.turnValue) || 0,
            clientId: c.id,
          });
        }
      }
      const afterByChildId = new Map<string, Slot>();
      for (const { client, manicuristId } of action.entries) {
        if (manicuristId) {
          afterByChildId.set(client.id, {
            staffId: manicuristId,
            turns: Number(client.turnValue) || 0,
            clientId: client.id,
          });
        }
      }
      // Build per-manicurist net turn deltas + currentClient updates.
      const turnDeltaByStaff = new Map<string, number>();
      const newCurrentClientByStaff = new Map<string, string>();
      const stalePointerStaff = new Set<string>(); // staff whose currentClient pointed at a now-removed child
      for (const [childId, before] of beforeByChildId) {
        const after = afterByChildId.get(childId);
        if (after && after.staffId === before.staffId && after.turns === before.turns) continue;
        // Reverse the before-credit fully.
        turnDeltaByStaff.set(
          before.staffId,
          (turnDeltaByStaff.get(before.staffId) ?? 0) - before.turns,
        );
        if (!after) stalePointerStaff.add(before.staffId);
      }
      for (const [childId, after] of afterByChildId) {
        const before = beforeByChildId.get(childId);
        if (before && before.staffId === after.staffId && before.turns === after.turns) continue;
        turnDeltaByStaff.set(
          after.staffId,
          (turnDeltaByStaff.get(after.staffId) ?? 0) + after.turns,
        );
        newCurrentClientByStaff.set(after.staffId, after.clientId);
      }
      const newAssignmentMeta = new Map<string, { isWax: boolean; is4thPosition: boolean }>();
      for (const { client, manicuristId } of action.entries) {
        if (manicuristId) {
          newAssignmentMeta.set(manicuristId, {
            isWax: clientHasAnyWaxService(client.services, state.salonServices),
            is4thPosition: isFourthPositionSpecialService(client.services, state.salonServices),
          });
        }
      }
      // Idempotent merge by id — combined with deterministic child ids in
      // MultiServiceAssign, re-dispatching the same SPLIT_AND_ASSIGN settles
      // to the same queue state instead of duplicating children.
      //
      // ALSO drop any EXISTING child of this parent that isn't in the new
      // entries. Without this, a re-run of MultiServiceAssign that moves a
      // service from manicurist A → B leaves the old `${parent}-${A}` child
      // in the queue (its id differs from `${parent}-${B}`, so it isn't
      // overwritten by the merge below). The orphan's ticket line then sits
      // on the open ticket alongside B's freshly-appended line, which is
      // exactly the "shows BOTH manicurists" symptom seen on ticket #16.
      // syncQueue's orphan-cleanup pass picks up these removed children and
      // strips their lines off the ticket.
      //
      // EXCEPTION: a self-parented `-waiting` bucket accumulates siblings
      // across multiple assignment rounds — each round of MultiServiceAssign
      // on the bucket pulls one or more services out to a tech via
      // `${bucket}-mani-N` and reuses the bucket id for the remaining
      // services (see MultiServiceAssign line 252). Those prior-round
      // sibling children are inProgress with a real manicurist but are
      // INVISIBLE to the current round's modal (which only sees the
      // bucket's current services[]). If we drop them here they lose their
      // queue row, their ticket line, and their turn credit — the exact
      // symptom seen on Pat (2026-07-29) and Chloe (2026-07-29): TOMMY /
      // DANNY / KELLY / MACY silently disappeared when a later round
      // assigned a different bucket service. Confirmed root cause: the
      // bucket flow's split children share `parentQueueId === bucket` with
      // siblings from earlier rounds, so this filter caught them.
      const isWaitingBucketRoll = action.originalId.endsWith('-waiting');
      const newEntryIds = new Set(newEntries.map((e) => e.id));
      const filteredQueue = state.queue.filter((c) => {
        if (c.id === action.originalId) return false;
        if (c.parentQueueId === action.originalId && !newEntryIds.has(c.id)) {
          if (isWaitingBucketRoll && c.status === 'inProgress' && c.assignedManicuristId) {
            return true;
          }
          return false;
        }
        return true;
      });
      // Walk-in flow: synthesize one appt-book block per assigned split
      // child. Accumulate into apptAcc as we go so siblings don't get
      // dropped on the same time slot in the same manicurist's column.
      // Skip children that already have an originalAppointment (e.g. the
      // parent was Q'd from the book) and children with no manicuristId.
      const apptAcc: Appointment[] = [...state.appointments];
      const synthApptByChildId = new Map<string, Appointment>();
      for (const e of newEntries) {
        if (!e.assignedManicuristId) continue;
        if (e.originalAppointment) continue;
        const appt = synthWalkInAppt(e, e.assignedManicuristId, apptAcc, state.salonServices, state.manicurists);
        synthApptByChildId.set(e.id, appt);
        apptAcc.push(appt);
      }
      // ── On-the-book split: fan the existing block across both columns ──
      // When the parent client was booked as an appointment, the split
      // children inherit originalAppointment, so NO synth block is made above
      // (the `if (e.originalAppointment) continue;` skip). That left the one
      // existing block sitting in its originally-booked column — staff had to
      // drag it by hand when 2 services went to 2 techs (Tony 2026-06-29).
      // The appt-book renderer resolves each service's column from
      // serviceRequests[].manicuristIds[0] BEFORE falling back to the
      // top-level manicuristId, so we re-point every assigned service's
      // manicuristIds to its child's tech and clear the parked startTime.
      // Mirrors the ASSIGN_CLIENT relocate branch, but per-service across
      // multiple techs instead of moving the whole block to one column.
      const svcTechByAppt = new Map<string, { service: string; tech: string }[]>();
      for (const e of newEntries) {
        if (!e.assignedManicuristId) continue;
        if (synthApptByChildId.has(e.id)) continue; // walk-in child got its own block
        const apptId = e.originalAppointment?.id;
        if (!apptId) continue;
        const list = svcTechByAppt.get(apptId) ?? [];
        for (const svc of e.services) list.push({ service: svc, tech: e.assignedManicuristId });
        svcTechByAppt.set(apptId, list);
      }
      const relocatedAppts = svcTechByAppt.size > 0
        ? apptAcc.map((a) => {
            const assigns = svcTechByAppt.get(a.id);
            if (!assigns) return a;
            // Per service name, a FIFO queue of techs to apply (handles the
            // rare duplicate-service case deterministically).
            const pending = new Map<string, string[]>();
            for (const { service, tech } of assigns) {
              const q = pending.get(service) ?? [];
              q.push(tech);
              pending.set(service, q);
            }
            // relocateServiceRequests (../lib/serviceRequests.ts) re-points
            // existing per-service requests first (in order), preserving
            // clientRequest / durationAdjustment, and skips clientRequest
            // entries — a customer's requested slot must never be consumed by
            // this FIFO just because a split sibling shares its service name
            // (same failure class as the ASSIGN_CLIENT relocate branch;
            // Linda Platten x Macy→Brian, 2026-08-07).
            const { next: relocated, remaining } = relocateServiceRequests(
              a.serviceRequests ?? [],
              pending,
              // Same protection as the ASSIGN_CLIENT branch: a sibling already
              // mid-service keeps its slot instead of being overwritten by the
              // tech this split is fanning out to. state.queue is pre-action,
              // so the children being assigned right now are not yet backed.
              backedWorkersByService(a.id, state.queue, state.completed),
            );
            const nextReqs: ServiceRequest[] = [...relocated];
            // Any service whose tech is still pending had no existing request
            // entry — append one so the block fans into that tech's column.
            for (const [service, techs] of remaining) {
              for (const tech of techs) {
                nextReqs.push({ service: service as ServiceType, manicuristIds: [tech], startTime: undefined });
              }
            }
            // Anchor follows the fan-out: after a split the booking sits in
            // the column of its first placed service, not wherever it was
            // booked.
            return {
              ...a,
              serviceRequests: nextReqs,
              manicuristId: anchorManicuristId(nextReqs, a.manicuristId),
            };
          })
        : apptAcc;
      const queueById = new Map(filteredQueue.map((c) => [c.id, c]));
      for (const e of newEntries) {
        const synth = synthApptByChildId.get(e.id);
        queueById.set(e.id, synth ? { ...e, originalAppointment: synth } : e);
      }
      return {
        ...state,
        appointments: relocatedAppts,
        queue: Array.from(queueById.values()),
        manicurists: state.manicurists.map((m) => {
          const delta = turnDeltaByStaff.get(m.id) ?? 0;
          const newCurrent = newCurrentClientByStaff.get(m.id);
          const meta = newAssignmentMeta.get(m.id);
          // Default: no change.
          let next = m;
          if (delta !== 0) {
            next = { ...next, totalTurns: Math.max(0, next.totalTurns + delta) };
          }
          if (newCurrent) {
            const waxSlot   = meta?.isWax ? nextWaxSlot(next)   : null;
            const checkSlot = meta?.is4thPosition ? nextCheckSlot(next) : null;
            next = {
              ...next,
              status: 'busy' as const,
              currentClient: newCurrent,
              ...(checkSlot ? { [checkSlot]: true } : {}),
              ...(waxSlot   ? { [waxSlot]:   true } : {}),
            };
          } else if (stalePointerStaff.has(m.id) && !newCurrent) {
            // Old assignee whose work moved away and they got NO new client.
            // Clear their currentClient if it pointed at a now-removed child
            // and free them up.
            const oldChildIds = new Set(
              Array.from(beforeByChildId.values())
                .filter((s) => s.staffId === m.id)
                .map((s) => s.clientId),
            );
            if (next.currentClient && oldChildIds.has(next.currentClient)) {
              next = { ...next, status: 'available' as const, currentClient: null };
            }
          }
          return next;
        }),
        selectedClient: null,
        modal: null,
      };
    }

    case 'CANCEL_SERVICE': {
      const manicurist = state.manicurists.find((m) => m.id === action.manicuristId);
      if (!manicurist) return state;
      // Same dropped-write fallback as COMPLETE_SERVICE: a manicurist row can
      // be 'available'/currentClient=null while their queue entry is still
      // inProgress (ManicuristPanel.reconcileBusy repaints the card busy, so
      // CANCEL is visible). Derive the client from the queue so CANCEL never
      // no-ops. Prefer a real entry over an `-add-` child, mirroring reconcileBusy.
      let currentClientId = manicurist.currentClient;
      if (!currentClientId) {
        const assigned = state.queue.filter(
          (c) => c.status === 'inProgress' && c.assignedManicuristId === action.manicuristId
        );
        const qc = assigned.find((c) => !/-add-/.test(c.id)) ?? assigned[0];
        currentClientId = qc?.id ?? null;
      }
      if (!currentClientId) return state;
      const client = state.queue.find((c) => c.id === currentClientId);

      // Add-child detection: synthetic queue entries created by the ticket
      // modal carry an id of `${visitId}-add-${staffId}`. They aren't real
      // walk-in queue rows — they exist only to surface the service on the
      // staff card. Cancelling one should REMOVE the entry outright (not
      // mark it waiting), and NOT deduct turn credit (those entries always
      // carry turnValue=0; turn rollback for added lines is handled by
      // reallocateTurnsForStaffChanges on ticket save).
      const isAddChild = /-add-/.test(currentClientId);

      // Split-child discard: the receptionist opened MultiServiceAssign, split
      // the visit, then decided the child shouldn't exist (a mis-split, or the
      // service is being re-entered as its own walk-in instead). Returning it
      // to `waiting` leaves an orphan card that duplicates the visit, so the
      // only exit anyone could find on the floor was to park it on a spare
      // tech and press DONE — which mints a completed_services row with a null
      // price for work nobody did. That is exactly the Z-TEMPS husk from
      // 2026-08-21 (Lisa / Gel Manicure, re-billed correctly as "Lisa 2").
      //
      // `discard` is only honoured for a SPLIT child (carries parentQueueId,
      // and is not an `-add-` child, which already deletes on cancel). A plain
      // walk-in keeps the old behaviour: cancel returns it to the queue, where
      // WaitingPanel's remove button is the intended exit.
      const isSplitChild = !isAddChild && !!client?.parentQueueId;
      const discardChild = action.discard === true && isSplitChild;

      // Phantom-pointer recovery: if the manicurist's currentClient points
      // at an id that doesn't exist in the local queue (e.g. the queue
      // entry was deleted server-side, or the realtime DELETE arrived
      // before this dispatch), just free the manicurist. Without this
      // branch the reducer early-returns and the manicurist stays stuck
      // BUSY on a dead pointer with no way to reset short of an app
      // refresh — exactly the symptom Z-TEST 4 hit on ticket #2.
      if (!client) {
        return {
          ...state,
          manicurists: state.manicurists.map((m) =>
            m.id === action.manicuristId
              ? { ...m, status: 'available' as const, currentClient: null, hasFourthPositionSpecial: false, hasCheck2: false, hasCheck3: false }
              : m
          ),
        };
      }

      // A discarded split child still refunds its turn credit — the tech was
      // credited at assign time and did not do the work. Only `-add-` children
      // refund nothing, because they always carry turnValue=0.
      const turnDeduction = isAddChild ? 0 : client.turnValue;
      const updatedQueue = isAddChild || discardChild
        ? state.queue.filter((c) => c.id !== client.id)
        : state.queue.map((c) =>
            c.id === client.id
              ? { ...c, status: 'waiting' as const, assignedManicuristId: null, startedAt: null }
              : c
          );
      // If the cancelled service was an auto-placed walk-in (still flagged
      // isWalkIn=true on the appt — meaning the receptionist hasn't drag-
      // confirmed it yet), drop the appt block from the book. The client
      // is going back to waiting OR being removed entirely; either way the
      // synth block has no reason to keep occupying a slot.
      const cancelApptId = client.originalAppointment?.id;
      const cancelApptStill = cancelApptId
        ? state.appointments.find((a) => a.id === cancelApptId)
        : null;
      // Synthetic walk-ins only (see REMOVE_CLIENT). A real appt parked via
      // assignment keeps its block on cancel instead of being deleted.
      const cancelDeleteAppt = !!(cancelApptStill && cancelApptStill.isWalkIn && cancelApptStill.id.startsWith('walkin:'));

      // A discarded split child owns exactly ONE block: `walkin:${childId}`.
      // synthWalkInAppt keys blocks on the queue entry id precisely so that
      // each split child gets a distinct one (see its id comment). Drop that
      // block and only that block.
      //
      // Do NOT follow `originalAppointment` here: a split child INHERITS that
      // pointer from its parent (see SPLIT_AND_ASSIGN), so on a discard it can
      // name the block belonging to the sibling who is still mid-service.
      // Deleting by an inherited/visit-level pointer is the same collateral
      // shape as the void-by-visit-prefix bug — match the exact id instead.
      const discardOwnBlockId = discardChild ? `walkin:${client.id}` : null;
      const discardOwnBlock = discardOwnBlockId
        ? state.appointments.find((a) => a.id === discardOwnBlockId && a.isWalkIn)
        : null;
      const removeApptIds = new Set<string>();
      if (discardChild) {
        if (discardOwnBlock) removeApptIds.add(discardOwnBlock.id);
      } else if (cancelDeleteAppt && cancelApptId) {
        removeApptIds.add(cancelApptId);
      }
      return {
        ...state,
        queue: updatedQueue,
        appointments: removeApptIds.size > 0
          ? state.appointments.filter((a) => !removeApptIds.has(a.id))
          : state.appointments,
        manicurists: state.manicurists.map((m) =>
          m.id === action.manicuristId
            ? { ...m, status: 'available' as const, currentClient: null, totalTurns: Math.max(0, m.totalTurns - turnDeduction), hasFourthPositionSpecial: false, hasCheck2: false, hasCheck3: false }
            : m
        ),
      };
    }

    case 'COMPLETE_SERVICE': {
      const manicurist = state.manicurists.find((m) => m.id === action.manicuristId);
      if (!manicurist) return state;
      // Resolve the in-service client id. Normally it's manicurist.currentClient,
      // but a dropped status/currentClient write can leave the manicurist row
      // 'available'/null while their queue entry is still inProgress. In that
      // case ManicuristPanel.reconcileBusy still paints the card busy (so the
      // DONE button is visible), yet the old guard `!manicurist.currentClient`
      // bailed and DONE silently no-op'd (Kelly×Ally, 2026-06-16). Fall back to
      // the queue entry assigned to this manicurist so DONE always completes.
      // Prefer a real entry over an add-child, mirroring reconcileBusy.
      //
      // Checkout (TicketModal) passes queueEntryId explicitly, pinned to a
      // specific ticket line, so completion doesn't depend on
      // manicurist.currentClient at all — that pointer can only hold one
      // queue entry per manicurist and drifts whenever a card gets
      // reassigned, silently completing/crediting whatever it happens to
      // be pointing at instead of the entry actually assigned to this
      // manicurist (Maggie x Tommy/Kelly, 2026-08-12: Tommy's pointer
      // drifted onto Kelly's split-child card, so checkout completed and
      // credited HER Gel Pedicure to him while his own entry sat orphaned).
      // The manual DONE button still calls this without queueEntryId, so
      // the currentClient / assignedManicuristId fallbacks below are unchanged
      // for that caller.
      let clientId = action.queueEntryId ?? manicurist.currentClient;
      if (!clientId) {
        const assigned = state.queue.filter(
          (c) => c.status === 'inProgress' && c.assignedManicuristId === action.manicuristId
        );
        const qc = assigned.find((c) => !/-add-/.test(c.id)) ?? assigned[0];
        clientId = qc?.id ?? null;
      }
      if (!clientId) return state;
      const client = state.queue.find((c) => c.id === clientId);

      // ── Never complete a client nobody is working on ──
      // A WAITING entry with no assigned tech is back on the waiting list —
      // typically because CANCEL just took it off this tech. A card that still
      // points at it is stale (another device's CANCEL had not reached this
      // screen yet), and pressing DONE on it used to complete the waiting
      // client under this tech: zero-minute service, turn credited, and the
      // ticket-on-completion trigger then minted a receipt line in this tech's
      // name for work they never did. Ramona, 2026-11-23: JOE was cancelled off
      // her Gel Builder Manicure at 12:22:26 on the queue PC, her card was
      // edited to Gel Fill, and DONE on a second PC's stale JOE card at
      // 12:24:03 completed her Gel Fill as JOE's — a service he does not offer.
      // Free the stale card and leave the client waiting for a real tech.
      if (client && client.status === 'waiting' && !client.assignedManicuristId) {
        console.warn(
          `[reducer] COMPLETE_SERVICE refused: ${client.id} (${client.clientName}) is waiting ` +
          `with no tech assigned — freeing ${manicurist.name}'s stale card instead of crediting it.`,
        );
        return {
          ...state,
          manicurists: state.manicurists.map((m) =>
            m.id === action.manicuristId && (m.currentClient === clientId || m.currentClient === null)
              ? { ...m, status: 'available' as const, currentClient: null }
              : m,
          ),
        };
      }

      const now = Date.now();
      const clientHadWax = client ? clientHasAnyWaxService(client.services, state.salonServices) : false;
      // Only clear the manicurist's card if it's still pointing at THIS entry
      // (or already empty). If it's pointing at newer work of their OWN, leave
      // it alone instead of clobbering it.
      //
      // Exception — a pointer aimed at an entry assigned to a DIFFERENT tech is
      // drift, not newer work. Now that the DONE button pins queueEntryId to the
      // entry the card is displaying, completing via a drift-corrected id would
      // otherwise leave the bad pointer untouched: the entry gets completed
      // correctly, but the card stays busy still aimed at the other tech's
      // client, which is how the drift stayed invisible in the first place
      // (Maggie x Tommy/Kelly, 2026-08-12). A pointer into someone else's entry
      // is never legitimate, so clear it.
      const updatedManicurists = state.manicurists.map((m) => {
        if (m.id !== action.manicuristId) return m;
        if (m.currentClient && m.currentClient !== clientId) {
          const pointed = state.queue.find((c) => c.id === m.currentClient);
          const drifted = !!pointed?.assignedManicuristId && pointed.assignedManicuristId !== m.id;
          if (!drifted) return m;
        }
        return { ...m, status: 'available' as const, currentClient: null, hasWax: clientHadWax ? true : m.hasWax };
      });
      const updatedQueue = state.queue.filter((c) => c.id !== clientId);
      if (!client) {
        return { ...state, manicurists: updatedManicurists, queue: updatedQueue };
      }
      // ── Turn credit follows the ASSIGNED tech, not the completing card ──
      // The receipt line (ticket_items.staff1_id) is built from the queue
      // entry's assignedManicuristId (see lib/tickets.ts). Stamping the
      // completed_services row with `manicurist` — whoever's card pressed DONE
      // — mis-credits split / deferred services to the wrong tech whenever the
      // completing card isn't the assigned one (Leo/Jennifer #14, Kim Goodman
      // #39, Megan #6, Saeah #24, …). Credit the assigned tech instead so the
      // history row matches the receipt by construction. The completing card is
      // still freed above (updatedManicurists keys off action.manicuristId).
      // Falls back to the completer when there's no/unknown assignedManicuristId.
      const resolvedAssignee = client.assignedManicuristId
        ? state.manicurists.find((m) => m.id === client.assignedManicuristId)
        : null;
      // A SET but UNRESOLVABLE assignedManicuristId (as opposed to a queue
      // entry that legitimately has none yet) means the entry's assignment
      // went stale between being assigned and being completed — the exact
      // mechanism behind a completed_services row silently crediting the
      // wrong (often placeholder) tech at turn_value 0 instead of who
      // actually did the work (ticket #28, 2026-07-26: DANNY's line credited
      // to "TEMPS"). Log loudly so this is traceable instead of a silent
      // misattribution.
      if (client.assignedManicuristId && !resolvedAssignee) {
        console.error(
          `[reducer] COMPLETE_SERVICE: queue entry ${client.id} has ` +
          `assignedManicuristId "${client.assignedManicuristId}" which doesn't ` +
          `match any known manicurist — falling back to crediting the ` +
          `completing card (${manicurist.id}/${manicurist.name}) instead. ` +
          `Turn credit for this service may be misattributed.`,
        );
      }
      const creditMani = resolvedAssignee ?? manicurist;
      const creditId = creditMani.id;
      // Only mark a service as requested if the credited manicurist was specifically
      // the one requested for it. Without this check, a request for Manicurist X on
      // Service A would incorrectly show an R badge on Manicurist Y's Service B entry.
      // A service is a REQUEST only when the booking says clientRequest: true.
      // `manicuristIds` alone is not enough: a booked appointment parked in a
      // tech's column carries that tech in manicuristIds with
      // clientRequest: false, and reading that as a request stamps a false R
      // in History and halves the turn. This filter used to check only
      // manicuristIds and relied on check-in stripping them off non-requests —
      // an invariant that lives in a different file and stopped holding
      // (Allison x CHRISTINA, Gel Fill, 2026-08-22: a non-request booking in
      // CHRISTINA's column came through DONE as a request, 1.0 turn -> 0.5).
      // Ask the same question the appointment book asks, which has been right
      // every time.
      const requestedServices = (client.serviceRequests || [])
        .filter((r) =>
          r.clientRequest === true &&
          r.manicuristIds && r.manicuristIds.includes(creditId))
        .map((r) => r.service);
      // Whole-entry request flag: set when the client was requested AND the credited
      // manicurist is the requested one. Covers the SingleServiceAssign path where
      // isRequested is set but serviceRequests isn't populated per-service.
      const wholeEntryRequested = !!client.isRequested &&
        client.requestedManicuristId === creditId;
      // Fallback when a split-and-assign child ended up with no services in
      // its services[] (e.g. the multi-service assign distributed all services
      // to siblings and left this child empty, or a later edit cleared it).
      // Without this, History shows a blank service line for the completing
      // staff — see Candace × Tammy 2026-05-13 ticket #70. Prefer the explicit
      // services array, then fall back to the serviceRequests entries that
      // target this manicurist.
      const fallbackServicesFromRequests = (client.serviceRequests || [])
        .filter((r) => r.manicuristIds && r.manicuristIds.includes(creditId))
        .map((r) => r.service);
      const recordedServices =
        client.services && client.services.length > 0
          ? client.services
          : fallbackServicesFromRequests;
      // The closed ticket is the authority on requests. If the receipt shows
      // an R on a service this entry doesn't count as requested (a register
      // service swap re-summed the entry at the full catalog turn — Maureen x
      // BRIAN, Dip Only, 2026-10-30), record it as a request and take the
      // request rate (Combo 1 / anything else 0.5) instead of the full turn.
      let completedTurnValue = Number(client.turnValue) || 0;
      let ticketAddedRequest = false;
      if (action.ticketRequestedServices && !wholeEntryRequested) {
        for (const name of action.ticketRequestedServices) {
          if (!recordedServices.includes(name as ServiceType)) continue;
          if (requestedServices.includes(name as ServiceType)) continue;
          requestedServices.push(name as ServiceType);
          ticketAddedRequest = true;
          const svc = state.salonServices.find((s) => s.name === name);
          const base = Number(svc?.turnValue ?? 0);
          if (base > 0) {
            const reqRate = svc?.category === 'Combo' ? 1 : 0.5;
            completedTurnValue = Math.max(0, completedTurnValue - base + reqRate);
          }
        }
      }
      // Deterministic ID — the queue entry's own id. A queue entry can only be
      // completed once (it's removed from the queue below), so using its id as
      // the completed_services row id makes COMPLETE_SERVICE idempotent at the
      // PRIMARY KEY layer. If two devices both fire COMPLETE_SERVICE for the
      // same queue entry, both produce the same id and the second upsert is a
      // no-op instead of a duplicate row.
      const completedEntry = {
        id: client.id,
        clientName: client.clientName,
        services: recordedServices,
        turnValue: completedTurnValue,
        manicuristId: creditMani.id,
        manicuristName: creditMani.name,
        manicuristColor: creditMani.color,
        startedAt: client.startedAt ?? now,
        completedAt: now,
        requestedServices: requestedServices.length > 0 ? requestedServices : undefined,
        isAppointment: !!client.isAppointment,
        // Same rule as the register's save-time recompute (is_requested =
        // any service requested) when the ticket supplied the request.
        isRequested: wholeEntryRequested || ticketAddedRequest,
        // Link back to the appointment book entry so the register can flip the
        // appt to 'completed' (black) when the ticket is closed.
        originalAppointmentId: client.originalAppointment?.id,
        // Freeze the crediting manicurist's clock-in time onto the entry so the
        // History "Turns per Manicurist" line-up can be replayed in clock-in
        // order on past days. saveTodayHistory refreshes this from the live
        // clock-in at save (capturing any drag-reorders); this completion-time
        // stamp is the baseline that survives even if the device never saves
        // and the nightly archive picks the entry up after a daily reset.
        manicuristClockInTime: creditMani.clockInTime ?? null,
      };
      // Idempotent merge: if a row with this id already exists in completed
      // (e.g. a remote echo or a duplicate dispatch), replace it in place
      // instead of appending a second copy. Combined with the deterministic
      // id above, this makes COMPLETE_SERVICE safe to fire any number of
      // times for the same queue entry.
      const completedAlreadyExists = state.completed.some((c) => c.id === completedEntry.id);
      const nextCompleted = completedAlreadyExists
        ? state.completed.map((c) => (c.id === completedEntry.id ? completedEntry : c))
        : [...state.completed, completedEntry];
      // DO NOT flip the linked appointment to 'completed' here. Per user
      // request 2026-05-22, the appt should stay light gray (in-service color)
      // until the register ticket is actually closed. The 'completed' flip now
      // lives in TicketModal.handleProcess after closeTicket() succeeds, which
      // looks up the linked appt via state.completed[].originalAppointmentId.
      return {
        ...state,
        queue: updatedQueue,
        manicurists: updatedManicurists,
        completed: nextCompleted,
      };
    }

    case 'SET_SELECTED_CLIENT':
      return { ...state, selectedClient: action.clientId };

    case 'SET_EDITING_STAFF':
      return { ...state, editingStaffId: action.staffId };

    case 'CLEAR_HISTORY':
      return { ...state, completed: [] };

    case 'UPDATE_COMPLETED': {
      // Edit a completed-services row in today's in-memory list. If the
      // edited entry has already been archived into dailyHistory (e.g. the
      // day was saved before the edit), update that copy too so re-opens of
      // the saved-day view reflect the change.
      // Auto-stamp `edited: true` so the row gets the EDIT badge — unless
      // the caller explicitly asked us to skip it (skipEditFlag) for
      // mechanical updates that aren't user-initiated content edits.
      const stampedUpdates = action.skipEditFlag
        ? action.updates
        : { ...action.updates, edited: true };
      const updatedCompleted = state.completed.map((c) =>
        c.id === action.id ? { ...c, ...stampedUpdates } : c
      );
      const updatedDailyHistory = state.dailyHistory.map((d) => ({
        ...d,
        entries: d.entries.map((e) =>
          e.id === action.id ? { ...e, ...stampedUpdates } : e
        ),
      }));

      // Recompute totalTurns on the affected manicurist(s). Voided entries
      // don't contribute, so reassignment, turn-value changes, and void
      // toggles all flow through the same delta math.
      const original = state.completed.find((c) => c.id === action.id);
      let updatedManicurists = state.manicurists;
      if (original) {
        const wasVoided = !!original.voided;
        const willBeVoided = action.updates.voided !== undefined ? !!action.updates.voided : wasVoided;
        const oldTurnContribution = wasVoided ? 0 : original.turnValue;
        const newTurnValue = action.updates.turnValue ?? original.turnValue;
        const newTurnContribution = willBeVoided ? 0 : newTurnValue;
        const newManicuristId = action.updates.manicuristId ?? original.manicuristId;

        if (newManicuristId !== original.manicuristId) {
          updatedManicurists = state.manicurists.map((m) => {
            if (m.id === original.manicuristId) {
              return { ...m, totalTurns: Math.max(0, m.totalTurns - oldTurnContribution) };
            }
            if (m.id === newManicuristId) {
              return { ...m, totalTurns: m.totalTurns + newTurnContribution };
            }
            return m;
          });
        } else if (newTurnContribution !== oldTurnContribution) {
          const delta = newTurnContribution - oldTurnContribution;
          updatedManicurists = state.manicurists.map((m) =>
            m.id === original.manicuristId
              ? { ...m, totalTurns: Math.max(0, m.totalTurns + delta) }
              : m
          );
        }
      }

      return {
        ...state,
        completed: updatedCompleted,
        dailyHistory: updatedDailyHistory,
        manicurists: updatedManicurists,
      };
    }

    case 'TOGGLE_VOID_COMPLETED': {
      // Soft-delete: flip voided flag, keep the row visible, and adjust
      // totalTurns since voided rows don't count toward a manicurist's total.
      const original = state.completed.find((c) => c.id === action.id)
        ?? state.dailyHistory.flatMap((d) => d.entries).find((e) => e.id === action.id);
      if (!original) return state;
      const willBeVoided = !original.voided;
      const delta = willBeVoided ? -original.turnValue : original.turnValue;
      const updatedManicurists = state.manicurists.map((m) =>
        m.id === original.manicuristId
          ? { ...m, totalTurns: Math.max(0, m.totalTurns + delta) }
          : m
      );
      // Stamp who/when/why on a void; CLEAR it on an un-void, so the columns
      // always describe the row's current state rather than the last person who
      // touched it. This is a toggle, so both directions matter — the full
      // history of flips lives in completed_services_void_log.
      const voidStamp = willBeVoided
        ? {
            voided: true,
            voidedByReceptionistId: action.receptionistId ?? null,
            voidedAt: Date.now(),
            voidReason: action.reason?.trim() ? action.reason.trim() : null,
          }
        : { voided: false, voidedByReceptionistId: null, voidedAt: null, voidReason: null };
      return {
        ...state,
        completed: state.completed.map((c) =>
          c.id === action.id ? { ...c, ...voidStamp } : c
        ),
        dailyHistory: state.dailyHistory.map((d) => ({
          ...d,
          entries: d.entries.map((e) =>
            e.id === action.id ? { ...e, ...voidStamp } : e
          ),
        })),
        manicurists: updatedManicurists,
      };
    }

    case 'DELETE_COMPLETED': {
      const original = state.completed.find((c) => c.id === action.id);
      // Voided entries already had their turns subtracted, so don't double-subtract.
      const updatedManicurists = original && !original.voided
        ? state.manicurists.map((m) =>
            m.id === original.manicuristId
              ? { ...m, totalTurns: Math.max(0, m.totalTurns - original.turnValue) }
              : m
          )
        : state.manicurists;
      return {
        ...state,
        completed: state.completed.filter((c) => c.id !== action.id),
        dailyHistory: state.dailyHistory.map((d) => ({
          ...d,
          entries: d.entries.filter((e) => e.id !== action.id),
        })),
        manicurists: updatedManicurists,
      };
    }

    case 'ADD_APPOINTMENT': {
      const incoming = action.appointment;
      // Idempotency is by id ONLY. The queue re-synch effect and synthWalkInAppt
      // can dispatch ADD_APPOINTMENT more than once for the same logical walk-in;
      // now that synth blocks carry a stable `walkin:<queueId>` id (and re-synch
      // re-adds with that same id), a re-run collapses onto the existing row here.
      //
      // We deliberately NO LONGER dedupe on content
      // (date/manicurist/time/client/service). A client can legitimately have the
      // same service twice in the same slot, and content dedup was silently
      // dropping those real bookings — the "disappearing slots" report. Two
      // genuinely distinct bookings always get distinct ids, so id-based dedup is
      // sufficient and safe.
      const isDup = state.appointments.some((a) => a.id === incoming.id);
      if (isDup) return state;
      return { ...state, appointments: [...state.appointments, incoming] };
    }

    case 'UPDATE_APPOINTMENT':
      // Every UPDATE bumps lastEditedAt. lastEditedByReceptionistId is set
      // by callers that already gathered the receptionist id via the PIN
      // gate; we pass it through verbatim. If the caller didn't supply it
      // (legacy code paths) the field stays as-is.
      return {
        ...state,
        appointments: state.appointments.map((a) => {
          if (a.id !== action.id) return a;
          const { updates } = action;
          // Guard services[] against losing work that's already on the floor
          // or already credited — see retainBackedServices above. Runs BEFORE
          // the serviceRequests reconcile so requests are matched against the
          // list we actually intend to keep.
          const nextServices = updates.services
            ? (action.allowDroppingBackedServices
                ? updates.services
                : retainBackedServices(updates.services, a.services ?? [], a.id, state.queue, state.completed))
            : undefined;
          // Any write that touches placement gets serviceRequests[] reconciled
          // — see reconcileServiceRequests above. This used to run ONLY when
          // the write carried a new services[], which meant a duplicate that
          // got in via some other route was never pruned back out: nothing
          // else in the app removes a serviceRequests entry, so it rendered as
          // a phantom block forever (Dee Dee 2026-08-22, a duplicate KATELYN
          // pedicure that survived every later write because none of them
          // happened to include services[]).
          //
          // Widening it is only safe because the prune is now work-aware:
          // `backedWorkers` gives it a floor of the techs actually on the
          // floor, so a stale short services[] can't take a live block off the
          // book, and real slots outrank stale twins when something has to go.
          // Call sites that already pass a correctly-scrubbed serviceRequests
          // (e.g. removeSvcFromAppt) are unaffected: this is idempotent on an
          // already-consistent pair.
          //
          // Retaining a service in services[] isn't enough on its own: if the
          // caller's serviceRequests don't cover it and this same write moves
          // `manicuristId`, the block loses its only column and vanishes
          // anyway. Re-anchor backed work whenever a write touches any of the
          // three fields that decide where a block renders. Status-only
          // writes (check-in, complete, cancel — the common case) skip both
          // passes entirely. A confirmed allowDroppingBackedServices removal
          // is unaffected: the dropped service is no longer in nextServices,
          // so nothing gets pinned or floored for it.
          const touchesPlacement =
            updates.services !== undefined ||
            updates.serviceRequests !== undefined ||
            updates.manicuristId !== undefined;
          //
          // The backed-work floor must not outlive the write that retires a
          // name. `allowDroppingBackedServices` says this write deliberately
          // takes a service off services[] — a checkout rename, or a removal
          // a human confirmed — but until now the flag only reached
          // services[]. serviceRequests[] still got a floor built from the
          // queue entry and completed_services row that STILL CARRY THE OLD
          // NAME (the queue rename is a separate dispatch, and the completed
          // row is renamed over the network), so reconcileServiceRequests
          // read the old name as live work and refused to prune its request.
          // services[] said "Hard Gel Fill", serviceRequests[] kept "Dip
          // Only", and getApptSvcs() renders any request services[] doesn't
          // cover — so the retired service came straight back as a second
          // slot on the same tech, and the next write baked it back into
          // services[] for good. (Maddie x JOE and Karen x SAM, 2026-08-30:
          // the service was changed on an open ticket, the queue and the turn
          // were right, and the old slot reappeared next to the new one.)
          //
          // Scoped to the dropped names only: every service the write KEEPS
          // still gets its full floor, so a tech mid-service can't lose a
          // block (Sara Feaver / Desiree Reyna / Dee Dee all still hold).
          const deliberatelyDropped =
            action.allowDroppingBackedServices && nextServices !== undefined
              ? droppedServiceNames(a.services ?? [], nextServices)
              : undefined;
          const workers = touchesPlacement
            ? backedWorkersByService(a.id, state.queue, state.completed, deliberatelyDropped)
            : new Map<string, { manicuristId: string; requested: boolean }[]>();
          const backedWorkers = new Map(
            Array.from(workers, ([svc, ws]) => [svc, new Set(ws.map((w) => w.manicuristId))]),
          );
          const reconciled = touchesPlacement
            ? reconcileServiceRequests(
                nextServices ?? a.services ?? [],
                updates.serviceRequests ?? a.serviceRequests ?? [],
                backedWorkers,
              )
            : updates.serviceRequests;
          const serviceRequests = touchesPlacement
            ? pinBackedServiceAnchors(
                nextServices ?? a.services ?? [],
                reconciled ?? a.serviceRequests ?? [],
                workers,
              )
            : reconciled;
          // Re-anchor manicuristId to the column the booking now SITS in.
          // Only when this write actually moved placement — a status-only
          // write (check-in, complete, cancel) leaves the anchor alone, and so
          // does a write that sets manicuristId by itself with no services or
          // requests to derive from. See anchorManicuristId for why the header
          // used to go stale and what it broke.
          const rewriteAnchor =
            updates.services !== undefined || updates.serviceRequests !== undefined;
          const nextManicuristId = rewriteAnchor
            ? anchorManicuristId(
                serviceRequests ?? a.serviceRequests,
                updates.manicuristId !== undefined ? updates.manicuristId : a.manicuristId,
              )
            : undefined;
          return {
            ...a,
            ...updates,
            ...(nextServices !== undefined
              ? { services: nextServices, service: (nextServices[0] ?? a.service) }
              : {}),
            ...(serviceRequests !== undefined ? { serviceRequests } : {}),
            ...(nextManicuristId !== undefined ? { manicuristId: nextManicuristId } : {}),
            lastEditedAt: Date.now(),
          };
        }),
        // Keep the live queue entry's `originalAppointment` snapshot in sync.
        // That snapshot is captured once at check-in time and otherwise never
        // refreshed, so a receptionist correcting a mis-placed block (e.g. the
        // ASSIGN_CLIENT 8 AM conflict fallback) left every reader of the
        // snapshot — the queue card's time badge, the appt-book's
        // dangling-reference re-synth path — permanently showing the stale
        // pre-correction time/placement instead of the fix. (Dolly 2026-07-30:
        // corrected to 11:00 in the book, but her queue card kept showing 8:00
        // forever because nothing wrote the correction back here.)
        queue: state.queue.map((q) =>
          q.originalAppointment?.id === action.id
            ? { ...q, originalAppointment: { ...q.originalAppointment, ...action.updates } }
            : q
        ),
      };

    case 'DELETE_APPOINTMENT':
      return {
        ...state,
        appointments: state.appointments.filter((a) => a.id !== action.id),
        // Clear the snapshot on any live queue entry pointing at the deleted
        // appointment. Without this, the appt-book's dangling-reference
        // re-synth effect (AppContext.tsx) reads the now-stale
        // originalAppointment on the next queue/appointments change and
        // recreates the very appointment the user just deleted — that path
        // exists to repair appointments a *code* path dropped as a side
        // effect (e.g. SPLIT_AND_ASSIGN forking ids), not to undo an
        // intentional delete. Confirmed on Sydney 2026-07-30: deleting her
        // appt (meant to drop a cancelled Nail Art line) while her ticket
        // was still open resurrected the whole original booking — 2 Full
        // Set + Nail Art/Panda — the moment Sam and Kimberly's services
        // were added to the still-open ticket.
        queue: state.queue.map((q) =>
          q.originalAppointment?.id === action.id
            ? { ...q, originalAppointment: undefined }
            : q
        ),
      };

    case 'SET_EDITING_APPOINTMENT':
      return { ...state, editingAppointmentId: action.appointmentId };

    case 'SET_APPOINTMENT_DRAFT':
      return { ...state, appointmentDraft: action.draft };

    // Purely visual: ghost blocks for a staged booking awaiting confirmation.
    // Deliberately NOT written into state.appointments, so nothing reaches the
    // sync pipeline until CONFIRM dispatches the real ADD_APPOINTMENTs.
    case 'SET_PENDING_APPOINTMENT_PREVIEW':
      return { ...state, pendingAppointmentPreview: action.appointments };

    case 'ADD_SALON_SERVICE':
      return { ...state, salonServices: [...state.salonServices, action.service] };

    case 'UPDATE_SALON_SERVICE':
      return {
        ...state,
        salonServices: state.salonServices.map((s) =>
          s.id === action.id ? { ...s, ...action.updates } : s
        ),
      };

    case 'DELETE_SALON_SERVICE':
      return {
        ...state,
        salonServices: state.salonServices.filter((s) => s.id !== action.id),
      };

    case 'SET_EDITING_SERVICE':
      return { ...state, editingServiceId: action.serviceId };

    case 'UPDATE_TURN_CRITERIA':
      return {
        ...state,
        turnCriteria: state.turnCriteria.map((c) =>
          c.id === action.criteria.id ? action.criteria : c
        ),
      };

    case 'SET_TURN_CRITERIA':
      return { ...state, turnCriteria: action.criteria };

    case 'SET_CALENDAR_DAY': {
      const existing = state.calendarDays.findIndex((d) => d.date === action.day.date);
      if (existing >= 0) {
        return {
          ...state,
          calendarDays: state.calendarDays.map((d) =>
            d.date === action.day.date ? action.day : d
          ),
        };
      }
      return { ...state, calendarDays: [...state.calendarDays, action.day] };
    }

    case 'REMOVE_CALENDAR_DAY':
      return {
        ...state,
        calendarDays: state.calendarDays.filter((d) => d.date !== action.date),
      };

    case 'REORDER_MANICURIST': {
      const list = [...state.manicurists];
      const idx = list.findIndex((m) => m.id === action.id);
      if (idx < 0) return state;
      const swapIdx = action.direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= list.length) return state;
      [list[idx], list[swapIdx]] = [list[swapIdx], list[idx]];
      return { ...state, manicurists: list };
    }

    case 'SET_MANICURIST_ORDER': {
      const ordered = action.ids
        .map((id) => state.manicurists.find((m) => m.id === id))
        .filter(Boolean) as typeof state.manicurists;
      const rest = state.manicurists.filter((m) => !action.ids.includes(m.id));
      return { ...state, manicurists: [...ordered, ...rest] };
    }

    case 'TOGGLE_FOURTH_POSITION_SPECIAL':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, hasFourthPositionSpecial: !m.hasFourthPositionSpecial } : m
        ),
      };

    case 'TOGGLE_CHECK2':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, hasCheck2: !m.hasCheck2 } : m
        ),
      };

    case 'TOGGLE_CHECK3':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, hasCheck3: !m.hasCheck3 } : m
        ),
      };

    case 'TOGGLE_WAX':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, hasWax: !m.hasWax } : m
        ),
      };

    case 'TOGGLE_WAX2':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, hasWax2: !m.hasWax2 } : m
        ),
      };

    case 'TOGGLE_WAX3':
      return {
        ...state,
        manicurists: state.manicurists.map((m) =>
          m.id === action.id ? { ...m, hasWax3: !m.hasWax3 } : m
        ),
      };

    case 'REORDER_SALON_SERVICE': {
      const target = state.salonServices.find((s) => s.id === action.id);
      if (!target) return state;
      const catList = [...state.salonServices]
        .filter((s) => s.category === target.category)
        .sort((a, b) => a.sortOrder - b.sortOrder);
      const idx = catList.findIndex((s) => s.id === action.id);
      if (idx < 0) return state;
      const swapIdx = action.direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= catList.length) return state;
      const tempOrder = catList[idx].sortOrder;
      const swapOrder = catList[swapIdx].sortOrder;
      return {
        ...state,
        salonServices: state.salonServices.map((s) => {
          if (s.id === catList[idx].id) return { ...s, sortOrder: swapOrder };
          if (s.id === catList[swapIdx].id) return { ...s, sortOrder: tempOrder };
          return s;
        }),
      };
    }

    case 'SET_SALON_SERVICE_ORDER': {
      // Bulk reorder used by drag-and-drop. The action carries the new ID
      // ordering for a single category; we preserve the existing sortOrder
      // numeric values (keeping spacing relative to other categories) and
      // permute which service holds which value.
      const ids = action.ids;
      const services = ids
        .map((id) => state.salonServices.find((s) => s.id === id))
        .filter(Boolean) as typeof state.salonServices;
      if (services.length !== ids.length || services.length === 0) return state;
      const sortValues = services.map((s) => s.sortOrder).slice().sort((a, b) => a - b);
      const newOrderById = new Map<string, number>();
      ids.forEach((id, i) => newOrderById.set(id, sortValues[i]));
      return {
        ...state,
        salonServices: state.salonServices.map((s) =>
          newOrderById.has(s.id) ? { ...s, sortOrder: newOrderById.get(s.id)! } : s,
        ),
      };
    }

    case 'SET_SERVICE_CATEGORIES':
      return { ...state, serviceCategories: action.categories };

    case 'ADD_SERVICE_CATEGORY': {
      if (state.serviceCategories.some((c) => c.id === action.category.id)) return state;
      if (categoryNameProblem(state.serviceCategories, action.category.name)) return state;
      return { ...state, serviceCategories: [...state.serviceCategories, action.category] };
    }

    case 'UPDATE_SERVICE_CATEGORY': {
      const target = state.serviceCategories.find((c) => c.id === action.id);
      if (!target) return state;
      const updates = { ...action.updates };
      // Locked categories (Combo, Wax Services): recolor/reorder only. The lock
      // itself can't be toggled from the client either.
      if (target.isLocked) {
        delete updates.name;
        delete updates.isLocked;
      }
      if (updates.name !== undefined && categoryNameProblem(state.serviceCategories, updates.name, action.id)) return state;
      if (Object.keys(updates).length === 0) return state;
      return {
        ...state,
        serviceCategories: state.serviceCategories.map((c) => c.id === action.id ? { ...c, ...updates } : c),
      };
    }

    case 'RENAME_SERVICE_CATEGORY': {
      // Services store their category by NAME, so the rename carries every
      // service (active or not) along in the same state update — otherwise
      // they'd be orphaned under the old name. Priority lists are keyed by
      // name too; renameServiceCategory in AppContext remaps those.
      const target = state.serviceCategories.find((c) => c.id === action.id);
      if (!target || target.isLocked) return state;
      if (categoryNameProblem(state.serviceCategories, action.name, action.id)) return state;
      const oldName = target.name;
      const newName = action.name.trim();
      if (newName === oldName) return state;
      return {
        ...state,
        serviceCategories: state.serviceCategories.map((c) => c.id === action.id ? { ...c, name: newName } : c),
        salonServices: state.salonServices.some((s) => s.category === oldName)
          ? state.salonServices.map((s) => s.category === oldName ? { ...s, category: newName } : s)
          : state.salonServices,
      };
    }

    case 'DELETE_SERVICE_CATEGORY': {
      const target = state.serviceCategories.find((c) => c.id === action.id);
      if (!target || target.isLocked) return state;
      return { ...state, serviceCategories: state.serviceCategories.filter((c) => c.id !== action.id) };
    }

    case 'REORDER_SERVICE_CATEGORY': {
      // Carries the full new ID ordering; sortOrder becomes the index.
      const order = new Map(action.ids.map((id, i) => [id, i]));
      if (order.size !== state.serviceCategories.length || state.serviceCategories.some((c) => !order.has(c.id))) return state;
      return {
        ...state,
        serviceCategories: state.serviceCategories.map((c) =>
          c.sortOrder === order.get(c.id) ? c : { ...c, sortOrder: order.get(c.id)! },
        ),
      };
    }

    case 'DAILY_RESET':
      return {
        ...state,
        queue: [],
        completed: [],
        manicurists: state.manicurists.map((m) => ({
          ...m,
          totalTurns: 0,
          clockedIn: false,
          clockInTime: null,
          currentClient: null,
          status: 'available' as const,
          hasFourthPositionSpecial: false,
          hasCheck2: false,
          hasCheck3: false,
          hasWax: false,
          hasWax2: false,
          hasWax3: false,
        })),
      };

    case 'SAVE_DAILY_HISTORY': {
      const existing = state.dailyHistory.findIndex((d) => d.date === action.entry.date)
      if (existing >= 0) {
        return {
          ...state,
          dailyHistory: state.dailyHistory.map((d) => d.date === action.entry.date ? action.entry : d),
        };
      }
      return {
        ...state,
        dailyHistory: [...state.dailyHistory, action.entry],
      };
    }

    // Days another device saved after this one loaded. Only ADDS dates this
    // device does not have yet — a day already in memory is left alone so a
    // refresh can never overwrite local edits to it.
    case 'REMOTE_DAILY_HISTORY_ADD': {
      const have = new Set(state.dailyHistory.map((d) => d.date));
      const fresh = action.entries.filter((d) => !have.has(d.date));
      // Always return a NEW state object, even with nothing fresh: the caller
      // set isApplyingRemoteRef, and only a re-render consumes that flag. A
      // bare `return state` would leave it set and silently skip the next
      // LOCAL change's DB sync.
      if (fresh.length === 0) return { ...state };
      return { ...state, dailyHistory: [...state.dailyHistory, ...fresh] };
    }

    // --- Remote-sync handlers ---
    // Each replaces-or-inserts by id. Idempotent: if the row hasn't materially changed,
    // the merge still produces a fresh state reference, but the AppContext sync effect
    // will skip its DB flush because the `isApplyingRemoteRef` flag is set by the caller.
    case 'REMOTE_MANICURIST_UPSERT': {
      const idx = state.manicurists.findIndex((m) => m.id === action.manicurist.id);
      if (idx === -1) return { ...state, manicurists: [...state.manicurists, action.manicurist] };
      return { ...state, manicurists: state.manicurists.map((m, i) => i === idx ? action.manicurist : m) };
    }

    case 'REMOTE_MANICURIST_DELETE':
      return { ...state, manicurists: state.manicurists.filter((m) => m.id !== action.id) };

    case 'REMOTE_QUEUE_UPSERT': {
      const idx = state.queue.findIndex((c) => c.id === action.entry.id);
      if (idx === -1) return { ...state, queue: [...state.queue, action.entry] };
      return { ...state, queue: state.queue.map((c, i) => i === idx ? action.entry : c) };
    }

    case 'REMOTE_QUEUE_DELETE':
      return { ...state, queue: state.queue.filter((c) => c.id !== action.id) };

    case 'REMOTE_COMPLETED_UPSERT': {
      const idx = state.completed.findIndex((c) => c.id === action.entry.id);
      if (idx === -1) return { ...state, completed: [...state.completed, action.entry] };
      return { ...state, completed: state.completed.map((c, i) => i === idx ? action.entry : c) };
    }

    case 'REMOTE_COMPLETED_DELETE':
      return { ...state, completed: state.completed.filter((c) => c.id !== action.id) };

    case 'REMOTE_COMPLETED_ADD_MISSING': {
      // Add-only: a row this device already holds is never touched, so a
      // catch-up fetch can't roll back a void or edit still in flight. The
      // presence check lives here (not at the call site) so a realtime echo
      // that lands between the fetch and this dispatch still wins.
      const have = new Set(state.completed.map((c) => c.id));
      const missing = action.entries.filter((e) => !have.has(e.id));
      // Always return a NEW state object, even when nothing is missing. The
      // caller set isApplyingRemoteRef; if we returned `state` React would skip
      // the render, the sync effect would never clear the flag, and the next
      // LOCAL change would be mistaken for a remote one and never saved (same
      // trap as the system_state channel).
      return { ...state, completed: missing.length > 0 ? [...state.completed, ...missing] : state.completed };
    }

    case 'REMOTE_APPOINTMENT_UPSERT': {
      const idx = state.appointments.findIndex((a) => a.id === action.appointment.id);
      if (idx === -1) return { ...state, appointments: [...state.appointments, action.appointment] };
      return { ...state, appointments: state.appointments.map((a, i) => i === idx ? action.appointment : a) };
    }

    case 'REMOTE_APPOINTMENT_DELETE':
      return { ...state, appointments: state.appointments.filter((a) => a.id !== action.id) };

    case 'REMOTE_SALON_SERVICE_UPSERT': {
      const idx = state.salonServices.findIndex((s) => s.id === action.service.id);
      if (idx === -1) return { ...state, salonServices: [...state.salonServices, action.service] };
      return { ...state, salonServices: state.salonServices.map((s, i) => i === idx ? action.service : s) };
    }

    case 'REMOTE_SALON_SERVICE_DELETE':
      return { ...state, salonServices: state.salonServices.filter((s) => s.id !== action.id) };

    case 'REMOTE_SERVICE_CATEGORY_UPSERT': {
      const idx = state.serviceCategories.findIndex((c) => c.id === action.category.id);
      if (idx === -1) return { ...state, serviceCategories: [...state.serviceCategories, action.category] };
      return { ...state, serviceCategories: state.serviceCategories.map((c, i) => i === idx ? action.category : c) };
    }

    case 'REMOTE_SERVICE_CATEGORY_DELETE':
      return { ...state, serviceCategories: state.serviceCategories.filter((c) => c.id !== action.id) };

    case 'REMOTE_TURN_CRITERIA_UPSERT': {
      const idx = state.turnCriteria.findIndex((c) => c.id === action.criteria.id);
      if (idx === -1) return { ...state, turnCriteria: [...state.turnCriteria, action.criteria] };
      return { ...state, turnCriteria: state.turnCriteria.map((c, i) => i === idx ? action.criteria : c) };
    }

    case 'REMOTE_TURN_CRITERIA_DELETE':
      return { ...state, turnCriteria: state.turnCriteria.filter((c) => c.id !== action.id) };

    case 'REMOTE_CALENDAR_DAY_UPSERT': {
      const idx = state.calendarDays.findIndex((d) => d.date === action.day.date);
      if (idx === -1) return { ...state, calendarDays: [...state.calendarDays, action.day] };
      return { ...state, calendarDays: state.calendarDays.map((d, i) => i === idx ? action.day : d) };
    }

    case 'REMOTE_CALENDAR_DAY_DELETE':
      return { ...state, calendarDays: state.calendarDays.filter((d) => d.date !== action.date) };

    case 'REMOTE_SYSTEM_STATE_UPDATE':
      // system_state is a singleton whose only field the app reads (last_archive_date) is
      // consulted on startup directly from the DB. There's no local state to update here;
      // we keep the case so the subscription handler can dispatch uniformly for every table.
      return state;

    case 'SET_PRIORITY': {
      const next: AppState = { ...state };
      if (action.categoryPriority !== undefined) next.categoryPriority = action.categoryPriority;
      if (action.servicePriority !== undefined) next.servicePriority = action.servicePriority;
      return next;
    }

    // ─── Staff schedules / time off ───────────────────────────────────────
    case 'SET_STAFF_SCHEDULE_DAY': {
      const e = action.entry;
      const idx = state.staffSchedules.findIndex(
        (s) => s.manicuristId === e.manicuristId && s.weekday === e.weekday
      );
      if (idx >= 0) {
        const next = state.staffSchedules.slice();
        next[idx] = e;
        return { ...state, staffSchedules: next };
      }
      return { ...state, staffSchedules: [...state.staffSchedules, e] };
    }

    case 'CLEAR_STAFF_SCHEDULE_DAY':
      return {
        ...state,
        staffSchedules: state.staffSchedules.filter(
          (s) => !(s.manicuristId === action.manicuristId && s.weekday === action.weekday)
        ),
      };

    case 'ADD_STAFF_TIME_OFF':
      return { ...state, staffTimeOff: [...state.staffTimeOff, action.entry] };

    case 'UPDATE_STAFF_TIME_OFF':
      return {
        ...state,
        staffTimeOff: state.staffTimeOff.map((t) =>
          t.id === action.id ? { ...t, ...action.updates } : t
        ),
      };

    case 'DELETE_STAFF_TIME_OFF':
      return {
        ...state,
        staffTimeOff: state.staffTimeOff.filter((t) => t.id !== action.id),
      };

    case 'REMOTE_STAFF_SCHEDULE_UPSERT': {
      const e = action.entry;
      const idx = state.staffSchedules.findIndex((s) => s.id === e.id);
      if (idx >= 0) {
        const next = state.staffSchedules.slice();
        next[idx] = e;
        return { ...state, staffSchedules: next };
      }
      // Also dedupe on (manicuristId, weekday) since UNIQUE constraint may have rebuilt id
      const dupIdx = state.staffSchedules.findIndex(
        (s) => s.manicuristId === e.manicuristId && s.weekday === e.weekday
      );
      if (dupIdx >= 0) {
        const next = state.staffSchedules.slice();
        next[dupIdx] = e;
        return { ...state, staffSchedules: next };
      }
      return { ...state, staffSchedules: [...state.staffSchedules, e] };
    }

    case 'REMOTE_STAFF_SCHEDULE_DELETE':
      return {
        ...state,
        staffSchedules: state.staffSchedules.filter((s) => s.id !== action.id),
      };

    case 'REMOTE_STAFF_TIME_OFF_UPSERT': {
      const e = action.entry;
      const idx = state.staffTimeOff.findIndex((t) => t.id === e.id);
      if (idx >= 0) {
        const next = state.staffTimeOff.slice();
        next[idx] = e;
        return { ...state, staffTimeOff: next };
      }
      return { ...state, staffTimeOff: [...state.staffTimeOff, e] };
    }

    case 'REMOTE_STAFF_TIME_OFF_DELETE':
      return {
        ...state,
        staffTimeOff: state.staffTimeOff.filter((t) => t.id !== action.id),
      };

    // ─── Per-date schedule overrides ──────────────────────────────────────
    case 'SET_STAFF_SCHEDULE_OVERRIDE': {
      const e = action.entry;
      // Upsert keyed by (manicuristId, date). Two paths because the entry
      // arriving from the local UI uses a freshly-minted id, while a
      // re-save of an existing override comes through with the prior id —
      // either way we collapse onto the single per-date row.
      const byId = state.staffScheduleOverrides.findIndex((o) => o.id === e.id);
      if (byId >= 0) {
        const next = state.staffScheduleOverrides.slice();
        next[byId] = e;
        return { ...state, staffScheduleOverrides: next };
      }
      const byPair = state.staffScheduleOverrides.findIndex(
        (o) => o.manicuristId === e.manicuristId && o.date === e.date,
      );
      if (byPair >= 0) {
        const next = state.staffScheduleOverrides.slice();
        next[byPair] = e;
        return { ...state, staffScheduleOverrides: next };
      }
      return { ...state, staffScheduleOverrides: [...state.staffScheduleOverrides, e] };
    }

    case 'CLEAR_STAFF_SCHEDULE_OVERRIDE':
      return {
        ...state,
        staffScheduleOverrides: state.staffScheduleOverrides.filter(
          (o) => !(o.manicuristId === action.manicuristId && o.date === action.date),
        ),
      };

    case 'REMOTE_STAFF_SCHEDULE_OVERRIDE_UPSERT': {
      const e = action.entry;
      const idx = state.staffScheduleOverrides.findIndex((o) => o.id === e.id);
      if (idx >= 0) {
        const next = state.staffScheduleOverrides.slice();
        next[idx] = e;
        return { ...state, staffScheduleOverrides: next };
      }
      // Same dedup-by-(mid,date) as the local SET case so realtime echoes
      // from another tab don't double-insert when the UNIQUE constraint
      // assigned a different id than what we minted locally.
      const dupIdx = state.staffScheduleOverrides.findIndex(
        (o) => o.manicuristId === e.manicuristId && o.date === e.date,
      );
      if (dupIdx >= 0) {
        const next = state.staffScheduleOverrides.slice();
        next[dupIdx] = e;
        return { ...state, staffScheduleOverrides: next };
      }
      return { ...state, staffScheduleOverrides: [...state.staffScheduleOverrides, e] };
    }

    case 'REMOTE_STAFF_SCHEDULE_OVERRIDE_DELETE':
      return {
        ...state,
        staffScheduleOverrides: state.staffScheduleOverrides.filter((o) => o.id !== action.id),
      };

    default:
      return state;
  }
}
