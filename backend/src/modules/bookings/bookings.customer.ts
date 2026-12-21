import { query, withTransaction } from '../../db/pool';
import { ApiError } from '../../middleware/error';
import { notify, notifyStaff } from '../../notifications/notify';
import { paymentProvider } from '../../payment';
import { TAP_CHARGE_EXPIRY_MINUTES } from '../../payment/constants';
import { isRealDate } from '../../utils/dates';
import {
  isValidDuration,
  isValidStart,
  slotHasStarted,
  slotStartsAt,
  START_TIMES,
} from '../../utils/slots';
import { refundByTerms } from '../staff/staff.service';
import { quoteMove } from './bookings.service';

/**
 * A member's own table booking: cancel it, or move it once (client answers 15A,
 * 16A, 17A, Dec 2026). Only bookings made from the member's account, paid
 * online and not yet started. Refunds stay manual: a cancellation's refund is
 * recorded for staff, who refund it in Tap and tick it off. A move that costs
 * more is paid through the gateway before it happens; one that costs the same or
 * less happens straight away, and the price paid stands.
 */

/** A move needs at least this long before the booking starts (the Terms). */
export const MOVE_NOTICE_MS = 60 * 60 * 1000;

interface OwnRow {
  id: number;
  user_id: number | null;
  status: string;
  source: string;
  d: string;
  time_slot: string;
  duration_min: number;
  party_size: number;
  half: 1 | 2 | null;
  table_id: number;
  table_active: boolean;
  host_id: number | null;
  total_cents: number;
  rescheduled_at: Date | null;
  original_date: string | null;
  original_slot: string | null;
  verification_code: string;
  guest_name: string;
  guest_email: string | null;
  guest_phone: string | null;
  table_label: string;
}

const OWN_SELECT = `SELECT b.id, b.user_id, b.status, b.source, to_char(b.booking_date, 'YYYY-MM-DD') AS d,
       b.time_slot, b.duration_min, b.party_size, b.half, b.table_id, t.is_active AS table_active,
       b.host_id, b.total_cents, b.rescheduled_at,
       to_char(b.original_date, 'YYYY-MM-DD') AS original_date, b.original_slot,
       b.verification_code, b.guest_name, b.guest_email, b.guest_phone, t.label AS table_label
  FROM bookings b JOIN tables t ON t.id = b.table_id`;

/** The member's own booking; anyone else's reads as not found. */
async function loadOwn(id: number, userId: number): Promise<OwnRow> {
  const { rows } = await query<OwnRow>(`${OWN_SELECT} WHERE b.id = $1`, [id]);
  const b = rows[0];
  if (!b || b.user_id !== userId || b.source !== 'online') throw new ApiError(404, 'Booking not found.');
  return b;
}

const money = (cents: number) => `KD ${(cents / 100).toFixed(2)}`;

/** Minutes from 14:00 on the service night: 01:00 is after 23:00. */
function nightMinutes(slot: string): number {
  const [h, m] = slot.split(':').map(Number);
  return h * 60 + m + (h < 14 ? 24 * 60 : 0);
}

/** Why a member cannot cancel this booking online, or null. */
function cancelRefusal(b: Pick<OwnRow, 'status' | 'source' | 'd' | 'time_slot'>, now = Date.now()): string | null {
  if (b.source !== 'online') return 'This booking is handled by the café.';
  if (b.status === 'cancelled') return 'This booking is already cancelled.';
  if (b.status !== 'pending') {
    return b.status === 'pending_payment'
      ? 'This booking is still being paid for.'
      : 'This booking has already started. Please speak to the café.';
  }
  if (slotHasStarted(b.d, b.time_slot, now)) return 'This booking has already started. Please speak to the café.';
  return null;
}

/** Why a member cannot move this booking online, or null. */
function moveRefusal(
  b: Pick<OwnRow, 'status' | 'source' | 'd' | 'time_slot' | 'host_id' | 'rescheduled_at'>,
  now = Date.now(),
): string | null {
  const c = cancelRefusal(b, now);
  if (c) return c;
  if (b.rescheduled_at) return 'This booking has already been moved once. Please contact the café to change it again.';
  if (b.host_id !== null) return 'A booking with a game host is moved by the café. Please contact us.';
  if (slotStartsAt(b.d, b.time_slot) - now < MOVE_NOTICE_MS) {
    return 'A booking can be moved up to an hour before it starts.';
  }
  return null;
}

/** What a member's booking allows, for My Bookings. */
export function ownBookingActions(b: {
  status: string;
  source: string;
  date: string;
  timeSlot: string;
  hostKind: string | null;
  rescheduled: boolean;
}): { canCancel: boolean; canMove: boolean } {
  const row = {
    status: b.status,
    source: b.source,
    d: b.date,
    time_slot: b.timeSlot,
    host_id: b.hostKind ? 1 : null,
    rescheduled_at: b.rescheduled ? new Date() : null,
  };
  return { canCancel: cancelRefusal(row) === null, canMove: moveRefusal(row) === null };
}

// ---------- Cancel ----------

/**
 * The refund by the Terms. A moved booking is judged from the earlier of its
 * first start and its new one, so a move can never turn a half refund into a full
 * one. The host fee is part of what was paid and goes back by the same rule (16A).
 */
function ownRefund(b: OwnRow): { rule: 'full' | 'half' | 'none'; cents: number } {
  const now = refundByTerms(b.d, b.time_slot, b.total_cents);
  if (!b.original_date || !b.original_slot) return now;
  const first = refundByTerms(b.original_date, b.original_slot, b.total_cents);
  return first.cents < now.cents ? first : now;
}

export async function previewOwnCancel(
  id: number,
  userId: number,
): Promise<{ paidCents: number; refundCents: number; rule: 'full' | 'half' | 'none' }> {
  const b = await loadOwn(id, userId);
  const refusal = cancelRefusal(b);
  if (refusal) throw new ApiError(409, refusal);
  const s = ownRefund(b);
  return { paidCents: b.total_cents, refundCents: s.cents, rule: s.rule };
}

export async function cancelOwnBooking(
  id: number,
  user: { sub: number; email: string },
  /** The refund the member was shown; refused if it has changed since. */
  expectedRefundCents?: number,
): Promise<{ refundCents: number }> {
  const b = await loadOwn(id, user.sub);
  const refusal = cancelRefusal(b);
  if (refusal) throw new ApiError(409, refusal);
  // Worked out again at the moment of cancelling, never taken from the page.
  const refund = ownRefund(b).cents;
  if (expectedRefundCents !== undefined && expectedRefundCents !== refund) {
    throw new ApiError(409, `The refund for this booking is now ${money(refund)}. Please check it and confirm again.`);
  }
  const { rowCount } = await query(
    `UPDATE bookings
        SET status = 'cancelled', staff_cancelled_at = now(), cancelled_by_customer = TRUE,
            refund_due_cents = $2
      WHERE id = $1 AND status = 'pending' AND source = 'online'
        AND booking_date = $3::date AND time_slot = $4 AND total_cents = $5`,
    [id, refund, b.d, b.time_slot, b.total_cents],
  );
  if (!rowCount) throw new ApiError(409, 'This booking was just changed. Refresh and try again.');
  // A move waiting on its payment goes with it.
  await releaseOpenMove(id, 'cancelled');
  console.log(`[booking] ${id} cancelled by its member (paid ${b.total_cents}, refund ${refund})`);

  const when = `${b.d} ${b.time_slot}`;
  void notifyStaff({
    kind: 'staff_booking_cancelled',
    data: { name: b.guest_name, table: b.table_label, when, amount: money(refund) },
    link: '/staff/dashboard',
    dedupeKey: `staff_booking_cancelled:${id}`,
  });
  if (refund > 0) {
    void notifyStaff({
      kind: 'staff_refund_due',
      data: { name: b.guest_name, amount: money(refund) },
      link: '/staff/dashboard',
      dedupeKey: `staff_refund_due:${id}`,
    });
  }
  void notify({
    userId: user.sub,
    kind: refund > 0 ? 'booking_cancelled' : 'booking_cancelled_norefund',
    data: { code: b.verification_code, table: b.table_label, when, amount: money(refund) },
    link: '/account',
    dedupeKey: `booking_cancelled:${id}`,
    email: {
      to: b.guest_email ?? user.email,
      subject: `Your Cozy Den booking ${b.verification_code} is cancelled`,
      text:
        `Your booking ${b.verification_code} (${b.table_label}, ${when}) is cancelled.\n\n` +
        (refund > 0
          ? `We will refund ${money(refund)} to your card within 5 working days.\n`
          : `Under our Terms, this cancellation is not refunded.\n`) +
        `\nCozy Den`,
    },
  }).catch((err) => console.error('[booking] cancel notice failed', err));
  return { refundCents: refund };
}

// ---------- Move ----------

/** Same night, and the two windows overlap: only the booking itself is in the way. */
function overlapsOwn(b: OwnRow, date: string, slot: string): boolean {
  return date === b.d && Math.abs(nightMinutes(slot) - nightMinutes(b.time_slot)) < b.duration_min;
}

async function checkNewTime(b: OwnRow, date: string, slot: string): Promise<void> {
  if (!isRealDate(date)) throw new ApiError(400, 'Pick a real date.');
  if (!isValidStart(slot)) throw new ApiError(400, 'Pick a start time.');
  if (date === b.d && slot === b.time_slot) throw new ApiError(400, 'That is the time it is booked for already.');
  if (slotHasStarted(date, slot)) throw new ApiError(400, 'That time has already passed. Pick a later one.');
  if (slotStartsAt(date, slot) - Date.now() > 365 * 24 * 60 * 60 * 1000) {
    throw new ApiError(400, 'Pick a date within the next year.');
  }
  if (!isValidDuration(slot, b.duration_min)) {
    throw new ApiError(400, 'That start is too late for the length of this booking. Pick an earlier one.');
  }
  if (!b.table_active) throw new ApiError(409, 'This table is no longer in use. Please contact the café to move it.');
}

/**
 * The other bookings in the way on this table and part, that night (the
 * member's own booking and its own unpaid move left out).
 */
async function busyWindows(b: OwnRow, date: string): Promise<{ start: number; end: number }[]> {
  const { rows } = await query<{ time_slot: string; duration_min: number }>(
    `SELECT x.time_slot, x.duration_min
       FROM bookings x
      WHERE x.table_id = $1 AND x.booking_date = $2::date
        AND x.status NOT IN ('cancelled', 'order_complete')
        AND booking_parts(x.half) && booking_parts($3::smallint)
        AND x.id <> $4
        AND x.id NOT IN (SELECT hold_id FROM booking_reschedules
                          WHERE booking_id = $4 AND status = 'pending_payment' AND hold_id IS NOT NULL)`,
    [b.table_id, date, b.half, b.id],
  );
  return rows.map((r) => {
    const start = nightMinutes(r.time_slot);
    return { start, end: start + r.duration_min };
  });
}

function isFree(busy: { start: number; end: number }[], slot: string, durationMin: number): boolean {
  const s = nightMinutes(slot);
  const e = s + durationMin;
  return busy.every((w) => e <= w.start || s >= w.end);
}

/**
 * The starts this booking can move to that night: free on its own table and
 * part for its whole length. A start that only overlaps the booking itself is
 * offered when it costs nothing more (a paid move holds the new time separately,
 * which the booking itself would block).
 */
export async function ownMoveOptions(id: number, userId: number, date: string): Promise<string[]> {
  const b = await loadOwn(id, userId);
  const refusal = moveRefusal(b);
  if (refusal) throw new ApiError(409, refusal);
  if (!isRealDate(date)) throw new ApiError(400, 'Pick a real date.');
  if (!b.table_active) return [];
  const busy = await busyWindows(b, date);
  const out: string[] = [];
  for (const slot of START_TIMES) {
    if (date === b.d && slot === b.time_slot) continue;
    if (!isValidDuration(slot, b.duration_min) || slotHasStarted(date, slot)) continue;
    if (!isFree(busy, slot, b.duration_min)) continue;
    if (overlapsOwn(b, date, slot)) {
      const q = await quoteMove(id, date, slot);
      if (q.after > q.before) continue;
    }
    out.push(slot);
  }
  return out;
}

export async function previewOwnMove(
  id: number,
  userId: number,
  date: string,
  slot: string,
): Promise<{ priceCents: number; payCents: number }> {
  const b = await loadOwn(id, userId);
  const refusal = moveRefusal(b);
  if (refusal) throw new ApiError(409, refusal);
  await checkNewTime(b, date, slot);
  if (!isFree(await busyWindows(b, date), slot, b.duration_min)) throw new ApiError(409, TAKEN);
  const q = await quoteMove(id, date, slot);
  const payCents = Math.max(0, q.after - q.before);
  if (payCents > 0 && overlapsOwn(b, date, slot)) throw new ApiError(409, OVERLAP_PAID);
  return { priceCents: q.after, payCents };
}

const TAKEN = 'That time is not free on this table. Pick another time.';
const OVERLAP_PAID =
  'This time overlaps your current one and costs more, so it cannot be changed online. Please contact the café.';

function overlapToConflict(err: unknown): never {
  if (err instanceof ApiError) throw err;
  const e = err as { code?: string; constraint?: string };
  if (e.code === '23P01') throw new ApiError(409, TAKEN);
  // Two moves of the same booking at once: the other one is going ahead.
  if (e.code === '23505') throw new ApiError(409, 'This booking is already being moved. Refresh and try again.');
  if (e.code === '40P01' || e.code === '40001') throw new ApiError(409, 'Someone else was booking this table. Please try again.');
  throw err;
}

/**
 * Move the booking. Same price or cheaper: moved now. Dearer: the new time is
 * held and the difference paid through the gateway; the move happens once it is
 * paid. Returns where to send the browser in the second case.
 */
export async function moveOwnBooking(
  id: number,
  user: { sub: number; email: string },
  date: string,
  slot: string,
  urls: { returnUrl: string; webhookUrl: string },
  /** The extra the member was shown; refused if the price has changed since. */
  expectedPayCents?: number,
): Promise<{ moved: true } | { redirectUrl: string }> {
  const b = await loadOwn(id, user.sub);
  const refusal = moveRefusal(b);
  if (refusal) throw new ApiError(409, refusal);
  await checkNewTime(b, date, slot);
  const q = await quoteMove(id, date, slot);
  const extra = Math.max(0, q.after - q.before);
  if (expectedPayCents !== undefined && expectedPayCents !== extra) {
    throw new ApiError(409, 'The price for this time has just changed. Please check it and try again.');
  }

  if (extra === 0) {
    try {
      // The Change baseline starts again from the new time, and the first start
      // is kept for the Terms.
      const { rowCount } = await query(
        `UPDATE bookings
            SET booking_date = $2, time_slot = $3, rescheduled_at = now(), reminder_sent_at = NULL,
                first_quote_cents = NULL,
                original_date = COALESCE(original_date, booking_date),
                original_slot = COALESCE(original_slot, time_slot)
          WHERE id = $1 AND status = 'pending' AND rescheduled_at IS NULL AND user_id = $4
            AND booking_date = $5::date AND time_slot = $6 AND table_id = $7`,
        [id, date, slot, user.sub, b.d, b.time_slot, b.table_id],
      );
      if (!rowCount) throw new ApiError(409, 'This booking was just changed. Refresh and try again.');
    } catch (err) {
      overlapToConflict(err);
    }
    await releaseOpenMove(id, 'superseded');
    announceMoved(b, user.sub, b.guest_email ?? user.email, date, slot, 0);
    return { moved: true };
  }

  if (overlapsOwn(b, date, slot)) throw new ApiError(409, OVERLAP_PAID);
  // Dearer: hold the new time on the same table, then take the difference.
  if (!paymentProvider.createCharge) {
    throw new ApiError(503, 'Online payment is not available right now. Please contact the café to move it.');
  }
  // One move at a time: an earlier unpaid attempt gives way to this one.
  await releaseOpenMove(id, 'superseded');
  let moveId = 0;
  try {
    moveId = await withTransaction(async (client) => {
      const { rows: hold } = await client.query<{ id: number }>(
        `INSERT INTO bookings
           (table_id, booking_date, time_slot, guest_name, guest_email, verification_code,
            status, source, duration_min, party_size, half,
            table_fee_cents, items_total_cents, total_cents)
         VALUES ($1,$2,$3,$4,'events@cozyden.local',$5,'pending','event',$6,$7,$8,0,0,0)
         RETURNING id`,
        [
          b.table_id,
          date,
          slot,
          `Move held: ${b.verification_code}`,
          `MV${id}-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          b.duration_min,
          b.party_size,
          b.half,
        ],
      );
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO booking_reschedules
           (booking_id, hold_id, from_date, from_slot, from_table, from_duration, from_party, from_half,
            new_date, new_slot, amount_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [id, hold[0].id, b.d, b.time_slot, b.table_id, b.duration_min, b.party_size, b.half, date, slot, extra],
      );
      return rows[0].id;
    });
  } catch (err) {
    overlapToConflict(err);
  }

  try {
    const charge = await paymentProvider.createCharge({
      amountCents: extra,
      currency: 'KWD',
      description: `Cozy Den booking ${b.verification_code}: moved to ${date} ${slot}`,
      redirectUrl: urls.returnUrl,
      webhookUrl: urls.webhookUrl,
      customer: { name: b.guest_name, email: b.guest_email ?? user.email, phone: b.guest_phone ?? undefined },
      metadata: { rescheduleId: String(moveId), code: b.verification_code },
      expiryMinutes: TAP_CHARGE_EXPIRY_MINUTES,
    });
    await query('UPDATE booking_reschedules SET payment_ref = $2 WHERE id = $1', [moveId, charge.chargeId]);
    return { redirectUrl: charge.transactionUrl };
  } catch (err) {
    // Never hold the new time behind a charge that failed to open.
    await releaseMove(moveId, 'failed');
    throw err;
  }
}

function announceMoved(b: OwnRow, userId: number, email: string, date: string, slot: string, paid: number) {
  const from = `${b.d} ${b.time_slot}`;
  const to = `${date} ${slot}`;
  void notifyStaff({
    kind: 'staff_booking_moved',
    data: { name: b.guest_name, table: b.table_label, from, to, amount: paid ? money(paid) : null },
    link: '/staff/dashboard',
    dedupeKey: `staff_booking_moved:${b.id}`,
  });
  void notify({
    userId,
    kind: 'booking_moved',
    data: { code: b.verification_code, table: b.table_label, from, to },
    link: '/account',
    dedupeKey: `booking_moved:${b.id}`,
    email: {
      to: email || null,
      subject: `Your Cozy Den booking ${b.verification_code} has moved`,
      text:
        `Your booking ${b.verification_code} (${b.table_label}) has moved from ${from} to ${to}.\n` +
        (paid ? `You paid ${money(paid)} for the new time.\n` : '') +
        `Your QR pass and booking code stay the same.\n\nCozy Den`,
    },
  }).catch((err) => console.error('[booking] move notice failed', err));
}

type ReleaseStatus = 'failed' | 'expired' | 'superseded' | 'cancelled';

/** Free a move that is still waiting on its payment (and the time it holds). */
export async function releaseOpenMove(bookingId: number, status: ReleaseStatus): Promise<void> {
  const { rows } = await query<{ id: number }>(
    `SELECT id FROM booking_reschedules WHERE booking_id = $1 AND status = 'pending_payment'`,
    [bookingId],
  );
  for (const r of rows) await releaseMove(r.id, status);
}

async function releaseMove(moveId: number, status: ReleaseStatus): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ hold_id: number | null }>(
      `UPDATE booking_reschedules SET status = $2, settled_at = now()
        WHERE id = $1 AND status = 'pending_payment' RETURNING hold_id`,
      [moveId, status],
    );
    if (rows[0]?.hold_id) await client.query('DELETE FROM bookings WHERE id = $1', [rows[0].hold_id]);
  });
}

/** For the sweep: release an abandoned move once its payment can no longer land. */
export async function expireMove(moveId: number): Promise<void> {
  await releaseMove(moveId, 'expired');
}

/**
 * Money was taken for a move that cannot happen: on the staff refund list, for
 * what the gateway actually took. The move's own charge id is kept when it has
 * one; only a move that never recorded one takes this charge's.
 */
async function flagUnapplied(moveId: number, chargeId: string, why: string, takenCents?: number): Promise<void> {
  const { rows } = await query<{ amount_cents: number }>(
    `UPDATE booking_reschedules
        SET status = 'paid_unapplied', settled_at = now(),
            payment_ref = COALESCE(payment_ref, $2),
            taken_cents = COALESCE($3::int, taken_cents)
      WHERE id = $1 AND status <> 'paid_unapplied' AND status <> 'applied'
      RETURNING COALESCE(taken_cents, amount_cents) AS amount_cents`,
    [moveId, chargeId, takenCents ?? null],
  );
  await query(
    `DELETE FROM bookings WHERE id = (SELECT hold_id FROM booking_reschedules WHERE id = $1)`,
    [moveId],
  );
  if (rows[0]) {
    console.error(`[booking-move] move ${moveId} was paid but not applied (${why}): refund ${rows[0].amount_cents}`);
    void notifyStaff({
      kind: 'staff_move_refund',
      data: { amount: money(rows[0].amount_cents), charge: chargeId },
      link: '/staff/dashboard',
      dedupeKey: `staff_move_refund:${moveId}`,
    });
  }
}

class MoveLost extends Error {}

/**
 * Settle a move's payment from the gateway's own answer (return, webhook or
 * sweep). Paid: the booking moves onto the held time and its price grows by
 * what was paid. If the move can no longer happen (cancelled, changed by staff,
 * or the time taken after the hold lapsed), or the amount is wrong, the money
 * goes on the staff refund list.
 */
export async function finalizeMoveCharge(
  chargeId: string,
): Promise<'paid' | 'failed' | 'pending' | 'review'> {
  if (!paymentProvider.retrieveCharge) return 'failed';
  const charge = await paymentProvider.retrieveCharge(chargeId);
  const moveId = Number(charge.metadata?.rescheduleId ?? 0);
  if (!moveId) return 'failed';
  await query('UPDATE booking_reschedules SET last_checked_at = now() WHERE id = $1', [moveId]);

  if (!charge.paid) {
    if (charge.failed) {
      await releaseMove(moveId, 'failed');
      return 'failed';
    }
    return 'pending';
  }

  const { rows: mv } = await query<{ amount_cents: number; payment_ref: string | null; status: string }>(
    'SELECT amount_cents, payment_ref, status FROM booking_reschedules WHERE id = $1',
    [moveId],
  );
  const m = mv[0];
  if (!m) return 'review';
  if (m.status === 'applied') return 'paid';
  if (m.status === 'paid_unapplied') return 'review';
  if (m.payment_ref && m.payment_ref !== chargeId) {
    // Not this move's charge: the move stays as it is, and staff look into it.
    console.error(`[booking-move] paid charge ${chargeId} names move ${moveId}, whose charge is ${m.payment_ref}`);
    void notifyStaff({
      kind: 'staff_move_refund',
      data: { amount: money(Math.round((charge.amountMillis ?? 0) / 10)), charge: chargeId },
      link: '/staff/dashboard',
      dedupeKey: `staff_move_refund:${chargeId}`,
    });
    return 'review';
  }
  if (charge.amountMillis !== m.amount_cents * 10 || (charge.currency && charge.currency !== 'KWD')) {
    await flagUnapplied(
      moveId,
      chargeId,
      `amount ${charge.amountMillis} ${charge.currency ?? ''} does not match`,
      charge.amountMillis !== undefined && charge.currency === 'KWD' ? Math.round(charge.amountMillis / 10) : undefined,
    );
    return 'review';
  }

  let applied: { b: OwnRow; email: string; newDate: string; newSlot: string } | 'done' | null = null;
  try {
    applied = await withTransaction(async (client) => {
      const { rows } = await client.query<{
        booking_id: number;
        hold_id: number | null;
        from_date: string;
        from_slot: string;
        from_table: number;
        from_duration: number;
        from_party: number;
        from_half: 1 | 2 | null;
        new_date: string;
        new_slot: string;
        amount_cents: number;
        status: string;
      }>(
        `SELECT booking_id, hold_id, to_char(from_date, 'YYYY-MM-DD') AS from_date, from_slot, from_table,
                from_duration, from_party, from_half,
                to_char(new_date, 'YYYY-MM-DD') AS new_date, new_slot, amount_cents, status
           FROM booking_reschedules WHERE id = $1 FOR UPDATE`,
        [moveId],
      );
      const r = rows[0];
      if (!r || r.status === 'applied' || r.status === 'paid_unapplied') return 'done';
      if (r.hold_id) await client.query('DELETE FROM bookings WHERE id = $1', [r.hold_id]);
      const { rows: bk } = await client.query<OwnRow>(`${OWN_SELECT} WHERE b.id = $1 FOR UPDATE OF b`, [
        r.booking_id,
      ]);
      const b = bk[0];
      // Gone, used, already moved, or changed by staff since the member asked.
      if (
        !b ||
        b.status !== 'pending' ||
        b.rescheduled_at ||
        b.d !== r.from_date ||
        b.time_slot !== r.from_slot ||
        b.table_id !== r.from_table ||
        b.duration_min !== r.from_duration ||
        b.party_size !== r.from_party ||
        b.half !== r.from_half
      ) {
        throw new MoveLost();
      }
      try {
        await client.query(
          `UPDATE bookings
              SET booking_date = $2, time_slot = $3, rescheduled_at = now(), reminder_sent_at = NULL,
                  total_cents = total_cents + $4, table_fee_cents = table_fee_cents + $4,
                  first_quote_cents = NULL,
                  original_date = COALESCE(original_date, booking_date),
                  original_slot = COALESCE(original_slot, time_slot)
            WHERE id = $1`,
          [b.id, r.new_date, r.new_slot, r.amount_cents],
        );
      } catch (err) {
        // The time was taken after the hold lapsed.
        if ((err as { code?: string }).code === '23P01') throw new MoveLost();
        throw err;
      }
      await client.query(
        `UPDATE booking_reschedules SET status = 'applied', settled_at = now(), payment_ref = $2 WHERE id = $1`,
        [moveId, chargeId],
      );
      const { rows: u } = await client.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [b.user_id]);
      return { b, email: b.guest_email ?? u[0]?.email ?? '', newDate: r.new_date, newSlot: r.new_slot };
    });
  } catch (err) {
    if (!(err instanceof MoveLost)) throw err;
    await flagUnapplied(moveId, chargeId, 'the booking can no longer move there');
    return 'review';
  }
  if (applied === 'done') {
    const { rows } = await query<{ status: string }>('SELECT status FROM booking_reschedules WHERE id = $1', [moveId]);
    return rows[0]?.status === 'applied' ? 'paid' : 'review';
  }
  if (applied) {
    console.log(`[booking-move] booking ${applied.b.id} moved after paying ${m.amount_cents}`);
    announceMoved(applied.b, applied.b.user_id!, applied.email, applied.newDate, applied.newSlot, m.amount_cents);
  }
  return 'paid';
}

/** Moves waiting on payment that are old enough to re-check, for the sweep. */
export async function listStaleMoves(
  staleAfterMin: number,
  expiryMin: number,
  limit: number,
): Promise<{ id: number; paymentRef: string | null; expirable: boolean }[]> {
  const { rows } = await query<{ id: number; payment_ref: string | null; expirable: boolean }>(
    `SELECT id, payment_ref, created_at < now() - ($2 || ' minutes')::interval AS expirable
       FROM booking_reschedules
      WHERE status = 'pending_payment' AND created_at < now() - ($1 || ' minutes')::interval
      ORDER BY created_at
      LIMIT ${limit}`,
    [String(staleAfterMin), String(expiryMin)],
  );
  return rows.map((r) => ({ id: r.id, paymentRef: r.payment_ref, expirable: r.expirable }));
}

/**
 * Late captures: a move released before its payment landed (slow KNET, a lost
 * webhook). Re-asked every 30 minutes for six hours, like table bookings; a
 * capture then moves the booking if it still can, or goes on the refund list.
 */
export async function recheckReleasedMoves(): Promise<number> {
  if (!paymentProvider.retrieveCharge) return 0;
  const { rows } = await query<{ id: number; payment_ref: string }>(
    `SELECT id, payment_ref FROM booking_reschedules
      WHERE status IN ('expired', 'failed', 'superseded', 'cancelled') AND payment_ref LIKE 'chg_%'
        AND created_at > now() - interval '6 hours'
        AND (last_checked_at IS NULL OR last_checked_at < now() - interval '30 minutes')
      ORDER BY last_checked_at NULLS FIRST
      LIMIT 20`,
  );
  for (const r of rows) {
    try {
      await finalizeMoveCharge(r.payment_ref);
    } catch (err) {
      console.error('[reconcile] move late-capture check failed', err);
      await query('UPDATE booking_reschedules SET last_checked_at = now() WHERE id = $1', [r.id]);
    }
  }
  return rows.length;
}
