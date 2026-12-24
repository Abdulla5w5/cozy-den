import { query, withTransaction, TABLE_LOCK } from '../../db/pool';
import { ApiError } from '../../middleware/error';
import { slotStartsAt } from '../../utils/slots';
import { notifyStaff } from '../../notifications/notify';
import { hasPrice } from '../../utils/hasPrice';

export interface TodayBooking {
  id: number;
  verificationCode: string;
  timeSlot: string;
  guestName: string;
  guestContact: string;
  tableId: number;
  tableLabel: string;
  status: string;
  source: string;
  /** Staff entered it after it had started (migration 059). */
  enteredLate: boolean;
  totalCents: number;
  /** False only for a staff booking entered before prices existed. */
  priced: boolean;
  durationMin: number;
  partySize: number;
  notes: string;
  counterCents: number;
  /** 1 or 2 for half of a shared table; null for the whole table. */
  half: 1 | 2 | null;
  items: { name: string; quantity: number }[];
}

/** Record what has been taken by hand for a booking, as a running total. */
export async function setCounterMoney(
  id: number,
  counterCents: number,
  expectedCents: number,
  staffId: number,
): Promise<void> {
  const { rowCount } = await query(
    `UPDATE bookings SET counter_cents = $2
      WHERE id = $1 AND counter_cents = $3 AND source <> 'event'
        AND status IN ('pending', 'arrived', 'order_complete')`,
    [id, counterCents, expectedCents],
  );
  if (rowCount) {
    console.log(`[counter-money] booking=${id} staff=${staffId} ${expectedCents}->${counterCents}`);
    return;
  }
  const { rows } = await query<{ counter_cents: number; status: string; source: string }>(
    'SELECT counter_cents, status, source FROM bookings WHERE id = $1',
    [id],
  );
  if (!rows[0]) throw new ApiError(404, 'No booking matches.');
  const { status, source } = rows[0];
  if (source === 'event' || !['pending', 'arrived', 'order_complete'].includes(status)) {
    throw new ApiError(409, 'Money cannot be recorded on this booking.');
  }
  throw new ApiError(409, 'Someone else just updated this amount. Check it and try again.');
}

/**
 * Change the price of a booking staff entered (a discount, or a mistake). It is
 * what the booking counts for in revenue; online bookings keep what was paid.
 */
export async function setBookingPrice(
  id: number,
  priceCents: number,
  expectedCents: number,
  staffId: number,
): Promise<void> {
  // Only a booking that has a price: older ones, entered before prices, keep
  // their months as they were.
  const { rowCount } = await query(
    `UPDATE bookings
        SET total_cents = $2, table_fee_cents = $2, price_edited_at = now(), price_edited_by = $4
      WHERE id = $1 AND total_cents = $3 AND source = 'staff_manual'
        AND (total_cents > 0 OR price_edited_at IS NOT NULL)
        AND status IN ('pending', 'arrived', 'order_complete')`,
    [id, priceCents, expectedCents, staffId],
  );
  if (rowCount) {
    console.log(`[staff-price] booking=${id} staff=${staffId} ${expectedCents}->${priceCents}`);
    return;
  }
  const { rows } = await query<{ status: string; source: string; priced: boolean }>(
    `SELECT status, source, (total_cents > 0 OR price_edited_at IS NOT NULL) AS priced
       FROM bookings WHERE id = $1`,
    [id],
  );
  if (!rows[0]) throw new ApiError(404, 'No booking matches.');
  if (rows[0].source === 'event') throw new ApiError(409, 'This is an event hold, not a booking.');
  if (rows[0].source !== 'staff_manual') {
    throw new ApiError(409, 'Only a booking staff entered has a price to change. An online booking keeps what was paid.');
  }
  if (rows[0].status === 'cancelled') {
    throw new ApiError(409, 'This booking is cancelled, so its price cannot change.');
  }
  if (!['pending', 'arrived', 'order_complete'].includes(rows[0].status)) {
    throw new ApiError(409, 'This booking cannot be priced right now.');
  }
  if (!rows[0].priced) {
    throw new ApiError(409, 'This booking was entered before bookings had prices, so it keeps what was taken by hand.');
  }
  throw new ApiError(409, 'Someone else just changed this price. Check it and try again.');
}

/** Set a booking's staff notes; empty clears them. False if there is no such booking. */
export async function setBookingNotes(id: number, notes: string): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE bookings SET staff_notes = $2 WHERE id = $1 AND source <> 'event'`,
    [id, notes || null],
  );
  return (rowCount ?? 0) > 0;
}

export async function getBookingsForDate(date: string): Promise<TodayBooking[]> {
  const { rows } = await query<{
    id: number;
    verification_code: string;
    time_slot: string;
    guest_name: string;
    guest_email: string | null;
    guest_phone: string | null;
    table_id: number;
    table_label: string;
    status: string;
    source: string;
    total_cents: number;
    price_edited_at: Date | null;
    duration_min: number;
    party_size: number;
    staff_notes: string | null;
    counter_cents: number;
    half: 1 | 2 | null;
    host_fee_cents: number;
    host_kind: string | null;
    host_name: string | null;
    entered_late: boolean;
  }>(
    `SELECT b.id, b.verification_code, b.time_slot, b.guest_name, b.guest_email, b.guest_phone,
            b.table_id, t.label AS table_label, b.status, b.source, b.total_cents, b.price_edited_at,
            b.duration_min, b.party_size, b.staff_notes, b.counter_cents, b.half, b.host_fee_cents, b.host_kind, h.display_name AS host_name,
            b.entered_late
       FROM bookings b
       JOIN tables t ON t.id = b.table_id
       LEFT JOIN hosts h ON h.user_id = b.host_id
      WHERE b.booking_date = $1
        AND b.status <> 'cancelled'
        -- Event table holds live in this table so the exclusion constraint can
        -- police them, but they are not customers: nobody arrives, pays or
        -- needs a receipt. Listing them gave staff rows to "confirm" and print.
        AND b.source <> 'event'
      ORDER BY CASE WHEN b.time_slot::time < TIME '03:00' THEN 1 ELSE 0 END,
               b.time_slot,
               t.label`,
    [date]
  );

  if (rows.length === 0) return [];

  // Legacy line items (pre-overhaul bookings) in one query, grouped in memory.
  const ids = rows.map((r) => r.id);
  const { rows: itemRows } = await query<{
    booking_id: number;
    name: string;
    quantity: number;
  }>(
    `SELECT bi.booking_id, m.name, bi.quantity
       FROM booking_items bi
       JOIN menu_items m ON m.id = bi.menu_item_id
      WHERE bi.booking_id = ANY($1::int[])
      ORDER BY m.name`,
    [ids]
  );
  const itemsByBooking = new Map<number, { name: string; quantity: number }[]>();
  for (const it of itemRows) {
    if (!itemsByBooking.has(it.booking_id)) itemsByBooking.set(it.booking_id, []);
    itemsByBooking.get(it.booking_id)!.push({ name: it.name, quantity: it.quantity });
  }

  return rows.map((r) => ({
    id: r.id,
    verificationCode: r.verification_code,
    timeSlot: r.time_slot,
    guestName: r.guest_name,
    // The phone first: it is how the counter reaches a customer.
    guestContact: r.guest_phone ?? r.guest_email ?? '',
    tableId: r.table_id,
    tableLabel: r.table_label,
    status: r.status,
    source: r.source,
    enteredLate: r.entered_late,
    totalCents: r.total_cents,
    priced: hasPrice(r.source, r.total_cents, r.price_edited_at),
    durationMin: r.duration_min,
    partySize: r.party_size,
    notes: r.staff_notes ?? '',
    counterCents: r.counter_cents,
    half: r.half,
    hostKind: r.host_kind,
    hostName: r.host_name,
    hostFeeCents: r.host_fee_cents,
    items: itemsByBooking.get(r.id) ?? [],
  }));
}

/**
 * Status workflow: pending -> (staff confirms the guest arrived) -> arrived ->
 * (staff marks the session finished) -> order_complete.
 *
 * Printing a receipt is deliberately absent from this. It used to be a stage —
 * the order could not complete until someone printed, and the browser's
 * `afterprint` event advanced it — which meant cancelling the print dialog
 * finished the order and nothing could ever be reprinted. Printing is now a
 * capability available on any confirmed, paid booking and changes no state.
 */
async function transition(
  where: { id?: number; code?: string },
  from: string,
  to: string,
  fromLabel: string
): Promise<number> {
  const byId = where.id != null;
  const { rows } = await query<{ id: number; status: string }>(
    `SELECT id, status FROM bookings
      WHERE ${byId ? 'id = $1' : 'verification_code = $1'} AND source <> 'event'`,
    [byId ? where.id : where.code!.toUpperCase()]
  );
  const booking = rows[0];
  if (!booking) throw new ApiError(404, 'No booking matches.');
  if (booking.status !== from) {
    throw new ApiError(409, `Booking is '${booking.status}', expected '${fromLabel}'.`);
  }
  // Guarded on the status just read: a Cancel landing between the two
  // statements must not be undone by a Confirm or Mark done.
  // Marking done records when, so past times keep the span the group held.
  const update = `UPDATE bookings
        SET status = $1,
            done_at = CASE WHEN $1 = 'order_complete' THEN now() ELSE done_at END
      WHERE id = $2 AND status = $3`;
  // Done frees the table, so it waits for the table's lock: a late entry or
  // correction checking for done groups there finishes its save first.
  const { rowCount } =
    to === 'order_complete'
      ? await withTransaction(async (client) => {
          const { rows: locked } = await client.query<{ table_id: number }>(
            'SELECT table_id, pg_advisory_xact_lock($1, table_id) FROM bookings WHERE id = $2',
            [TABLE_LOCK, booking.id],
          );
          // A Change may have moved it to another table meanwhile: then the
          // lock held is the wrong one, and staff try again.
          return client.query(`${update} AND table_id = $4`, [to, booking.id, from, locked[0]?.table_id]);
        })
      : await query(update, [to, booking.id, from]);
  if (!rowCount) {
    throw new ApiError(409, 'This booking was just changed by someone else. Refresh and try again.');
  }
  return booking.id;
}

/** Staff confirms the guest turned up. */
export async function confirmBooking(where: { id?: number; code?: string }): Promise<number> {
  return transition(where, 'pending', 'arrived', 'pending');
}

/**
 * What goes back to the customer, by the café's Terms: a full refund when the
 * booking is cancelled more than 2 hours before it starts, half within 2 hours,
 * and nothing once the group is more than an hour late (a no-show). Only a
 * starting point: staff may change the amount, for a host fee for instance.
 */
export function refundByTerms(
  date: string,
  timeSlot: string,
  paidCents: number,
  now: number = Date.now(),
): { rule: 'full' | 'half' | 'none'; cents: number } {
  const minutesToStart = (slotStartsAt(date, timeSlot) - now) / 60_000;
  if (minutesToStart > 120) return { rule: 'full', cents: paidCents };
  if (minutesToStart >= -60) return { rule: 'half', cents: Math.floor(paidCents / 2) };
  return { rule: 'none', cents: 0 };
}

interface Cancellable {
  status: string;
  source: string;
  total_cents: number;
  counter_cents: number;
  d: string;
  time_slot: string;
  guest_name: string;
}

async function loadCancellable(id: number): Promise<Cancellable> {
  const { rows } = await query<Cancellable>(
    `SELECT status, source, total_cents, counter_cents, to_char(booking_date, 'YYYY-MM-DD') AS d,
            time_slot, guest_name
       FROM bookings WHERE id = $1`,
    [id],
  );
  const b = rows[0];
  if (!b) throw new ApiError(404, 'No such booking.');
  if (b.source === 'event') throw new ApiError(409, 'This is an event hold. Change it from the Events tab.');
  if (b.status === 'cancelled') throw new ApiError(409, 'This booking is already cancelled.');
  if (b.status === 'order_complete') {
    throw new ApiError(409, 'This booking is already done, so it cannot be cancelled.');
  }
  if (b.status === 'pending_payment') {
    throw new ApiError(409, 'This booking is still being paid for, so it cannot be cancelled yet.');
  }
  return b;
}

/** What cancelling would owe, before staff confirm. Changes nothing. */
export async function previewCancel(id: number): Promise<{
  guestName: string;
  paidCents: number;
  counterCents: number;
  rule: 'full' | 'half' | 'none';
  suggestedCents: number;
}> {
  const b = await loadCancellable(id);
  // Only money that came through the site goes back through Tap.
  const paid = b.source === 'staff_manual' ? 0 : b.total_cents;
  const s = refundByTerms(b.d, b.time_slot, paid);
  return {
    guestName: b.guest_name,
    paidCents: paid,
    counterCents: b.counter_cents,
    rule: s.rule,
    suggestedCents: s.cents,
  };
}

/**
 * Staff cancels a booking that is waiting for its guests or already seated.
 * The table (and any host) frees straight away. Nothing is refunded or sent
 * automatically: the amount owed is recorded, staff refund it by hand in Tap and
 * tick it off, and tell the customer. What the café keeps still counts as
 * revenue. One conditional UPDATE, so two staff pressing at once cancel it once.
 */
export async function cancelBooking(
  id: number,
  staffId: number,
  refundCents?: number,
): Promise<{ refundDueCents: number }> {
  const preview = await previewCancel(id);
  const refund = refundCents ?? preview.suggestedCents;
  if (refund > preview.paidCents) {
    throw new ApiError(400, 'The refund cannot be more than what was paid online.');
  }
  const { rows } = await query<{ source: string; total_cents: number; counter_cents: number }>(
    `UPDATE bookings
        SET status = 'cancelled', staff_cancelled_at = now(), staff_cancelled_by = $2,
            refund_due_cents = $3
      WHERE id = $1 AND status IN ('pending', 'arrived') AND source <> 'event'
      RETURNING source, total_cents, counter_cents`,
    [id, staffId, refund],
  );
  if (!rows[0]) throw new ApiError(409, 'Someone else just changed this booking. Refresh and try again.');
  // A move the member was still paying for goes with it, freeing the time it held.
  await query(
    `WITH m AS (
       UPDATE booking_reschedules SET status = 'cancelled', settled_at = now()
        WHERE booking_id = $1 AND status = 'pending_payment' RETURNING hold_id)
     DELETE FROM bookings WHERE id IN (SELECT hold_id FROM m WHERE hold_id IS NOT NULL)`,
    [id],
  );
  console.log(
    `[staff] booking ${id} cancelled by user ${staffId} ` +
      `(paid online ${rows[0].source === 'online' ? rows[0].total_cents : 0}, refund ${refund}, ` +
      `by hand ${rows[0].counter_cents})`,
  );
  if (refund > 0) {
    void notifyStaff({
      kind: 'staff_refund_due',
      data: { name: preview.guestName, amount: `KD ${(refund / 100).toFixed(2)}` },
      link: '/staff/dashboard',
      dedupeKey: `staff_refund_due:${id}`,
    });
  }
  return { refundDueCents: refund };
}

export interface RefundRow {
  /** 'move': a member paid to move a booking and the move could not happen. */
  kind: 'booking' | 'move';
  id: number;
  code: string;
  guestName: string;
  contact: string;
  tableLabel: string;
  date: string;
  timeSlot: string;
  paidCents: number;
  refundDueCents: number;
  /** What the café keeps. */
  keptCents: number;
  refunded: boolean;
  cancelledAt: string;
}

/** Refunds still to make, then those made in the last two weeks. */
export async function listRefunds(): Promise<RefundRow[]> {
  const { rows } = await query<{
    id: number;
    verification_code: string;
    guest_name: string;
    guest_phone: string | null;
    guest_email: string | null;
    label: string;
    d: string;
    time_slot: string;
    total_cents: number;
    refund_due_cents: number;
    refunded: boolean;
    staff_cancelled_at: Date;
  }>(
    `SELECT b.id, b.verification_code, b.guest_name, b.guest_phone, b.guest_email, t.label,
            to_char(b.booking_date, 'YYYY-MM-DD') AS d, b.time_slot, b.total_cents,
            b.refund_due_cents, b.refunded_at IS NOT NULL AS refunded, b.staff_cancelled_at
       FROM bookings b JOIN tables t ON t.id = b.table_id
      WHERE b.status = 'cancelled' AND b.refund_due_cents > 0
        AND (b.refunded_at IS NULL OR b.refunded_at > now() - interval '14 days')
      ORDER BY (b.refunded_at IS NOT NULL), b.staff_cancelled_at
      LIMIT 200`,
  );
  const bookings: RefundRow[] = rows.map((r) => ({
    kind: 'booking',
    id: r.id,
    code: r.verification_code,
    guestName: r.guest_name,
    contact: r.guest_phone ?? r.guest_email ?? '',
    tableLabel: r.label,
    date: r.d,
    timeSlot: r.time_slot,
    paidCents: r.total_cents,
    refundDueCents: r.refund_due_cents,
    keptCents: r.total_cents - r.refund_due_cents,
    refunded: r.refunded,
    cancelledAt: r.staff_cancelled_at.toISOString(),
  }));
  // Money paid for a move that could not happen: all of it goes back.
  const { rows: moves } = await query<{
    id: number;
    verification_code: string;
    guest_name: string;
    guest_phone: string | null;
    guest_email: string | null;
    label: string;
    d: string;
    new_slot: string;
    amount_cents: number;
    refunded: boolean;
    settled_at: Date;
  }>(
    `SELECT m.id, b.verification_code, b.guest_name, b.guest_phone, b.guest_email, t.label,
            to_char(m.new_date, 'YYYY-MM-DD') AS d, m.new_slot,
            COALESCE(m.taken_cents, m.amount_cents) AS amount_cents,
            m.refunded_at IS NOT NULL AS refunded, COALESCE(m.settled_at, m.created_at) AS settled_at
       FROM booking_reschedules m
       JOIN bookings b ON b.id = m.booking_id
       JOIN tables t ON t.id = b.table_id
      WHERE m.status = 'paid_unapplied'
        AND (m.refunded_at IS NULL OR m.refunded_at > now() - interval '14 days')
      ORDER BY (m.refunded_at IS NOT NULL), m.settled_at
      LIMIT 100`,
  );
  const moveRows: RefundRow[] = moves.map((r) => ({
    kind: 'move',
    id: r.id,
    code: r.verification_code,
    guestName: r.guest_name,
    contact: r.guest_phone ?? r.guest_email ?? '',
    tableLabel: r.label,
    date: r.d,
    timeSlot: r.new_slot,
    paidCents: r.amount_cents,
    refundDueCents: r.amount_cents,
    keptCents: 0,
    refunded: r.refunded,
    cancelledAt: r.settled_at.toISOString(),
  }));
  return [...bookings, ...moveRows].sort(
    (a, b) => Number(a.refunded) - Number(b.refunded) || a.cancelledAt.localeCompare(b.cancelledAt),
  );
}

/** "I have refunded this in Tap" for a move's money, or undo a wrong tick. */
export async function setMoveRefunded(id: number, refunded: boolean, staffId: number): Promise<void> {
  const { rowCount } = await query(
    `UPDATE booking_reschedules
        SET refunded_at = CASE WHEN $2 THEN COALESCE(refunded_at, now()) END,
            refunded_by = CASE WHEN $2 THEN COALESCE(refunded_by, $3) END
      WHERE id = $1 AND status = 'paid_unapplied'`,
    [id, refunded, staffId],
  );
  if (!rowCount) throw new ApiError(409, 'There is no refund to make here.');
  console.log(`[staff] move ${id} refund marked ${refunded ? 'made' : 'not made'} by user ${staffId}`);
}

/** "I have refunded this in Tap", or undo a wrong tick. */
export async function setBookingRefunded(id: number, refunded: boolean, staffId: number): Promise<void> {
  const { rowCount } = await query(
    `UPDATE bookings
        SET refunded_at = CASE WHEN $2 THEN COALESCE(refunded_at, now()) END,
            refunded_by = CASE WHEN $2 THEN COALESCE(refunded_by, $3) END
      WHERE id = $1 AND status = 'cancelled' AND refund_due_cents > 0`,
    [id, refunded, staffId],
  );
  if (!rowCount) throw new ApiError(409, 'There is no refund to make here.');
  console.log(`[staff] booking ${id} refund marked ${refunded ? 'made' : 'not made'} by user ${staffId}`);
}

/** Staff marks the session finished. */
export async function completeBooking(id: number): Promise<number> {
  // Done frees the table, and cannot be undone: never for a day still to come.
  const { rows } = await query<{ upcoming: boolean }>(
    `SELECT to_char(booking_date, 'YYYY-MM-DD') > $2 AS upcoming FROM bookings WHERE id = $1`,
    [id, new Date().toISOString().slice(0, 10)],
  );
  if (rows[0]?.upcoming) {
    throw new ApiError(409, 'This booking is on a later day, so it cannot be marked done yet.');
  }
  return transition({ id }, 'arrived', 'order_complete', 'arrived');
}
