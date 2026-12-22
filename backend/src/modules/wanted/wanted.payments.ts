import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../db/pool';
import { ApiError } from '../../middleware/error';
import { notifyStaff } from '../../notifications/notify';
import { slotStartsAt } from '../../utils/slots';
import { PAYMENT_HOLD_EXPIRY_MINUTES } from '../../payment/constants';
import {
  announceConfirmed,
  announcePaymentOpen,
  announcePayReminder,
  announceSeatCancelled,
  announceWaitlistSpot,
  announceCancelled,
  announcePlaceReleased,
} from './wanted.notices';

/**
 * The Wanted Board's payment phase (client brief items 4-13 and 19, answered in
 * Dec 2026). A post in 'group' mode works like this:
 *
 *  1. Registering is free. The poster counts as a player (unless they are the
 *     Game Master hosting it), and registrations stop at the maximum; after
 *     that, people join a waiting list.
 *  2. Once the minimum have registered (and staff have put it on a table),
 *     payment opens and everyone registered is told. Each player pays their own
 *     seat: the normal table price per person for that day and length, plus,
 *     for the first players up to the minimum, an even share of the Game
 *     Master's fee. Shares are rounded to the nearest 10 fils; the café takes
 *     the difference.
 *  3. The session is confirmed once the minimum have paid. Places left can then
 *     be taken and paid for directly, seat price only, until it starts.
 *  4. One deadline for everything: 4 hours before the start. A session not
 *     confirmed by then is cancelled and every payment refunded by hand.
 *  5. A player who paid can cancel up to 24 hours before the start and get it
 *     all back, Game Master share included, as long as a confirmed session
 *     keeps its minimum. Otherwise they need someone to take their place.
 *
 * Posts that already had paid seats when this started stay in 'legacy' mode and
 * finish the old way (seats bought individually, no minimum).
 */

/** Everything must be paid this long before the session starts. */
export const PAY_DEADLINE_MS = 4 * 60 * 60 * 1000;
/** A paid seat can be cancelled for a refund up to this long before the start. */
export const SEAT_CANCEL_MS = 24 * 60 * 60 * 1000;

export function payDeadline(date: string, start: string): number {
  return slotStartsAt(date, start) - PAY_DEADLINE_MS;
}

/**
 * New payments stop a little before the deadline, so any payment page opened
 * has finished (or expired) by the time the deadline is judged, and nobody pays
 * for a session that is then cancelled under them.
 */
export const PAY_CUTOFF_MS = (PAYMENT_HOLD_EXPIRY_MINUTES + 2) * 60 * 1000;
export function payCutoff(date: string, start: string): number {
  return payDeadline(date, start) - PAY_CUTOFF_MS;
}

/** One player's share of the Game Master's fee, rounded to 10 fils. */
export function gmShare(hostFeeCents: number, minPlayers: number): number {
  return hostFeeCents > 0 && minPlayers > 0 ? Math.round(hostFeeCents / minPlayers) : 0;
}

/**
 * The Game Master's fee for the session, set on the post: the hourly rate for
 * the kind of game times its length, when the session has a host it pays for
 * (requested by the poster, hosting their own post, or a game that must have
 * one). Not changed once payment has opened: players are already paying it.
 */
export async function refreshHostFee(db: Pick<PoolClient, 'query'>, postId: number): Promise<void> {
  await db.query(
    `UPDATE wanted_posts p
        SET host_fee_cents = CASE
              WHEN p.host_id IS NOT NULL
                   AND (p.gm_requested OR p.hosted_by_poster OR COALESCE(g.title ILIKE '%clocktower%', FALSE))
              THEN round(COALESCE(CASE WHEN g.title ILIKE '%clocktower%' THEN r.host_clocktower_hourly_cents END,
                                  r.host_normal_hourly_cents, 0) * p.duration_min / 60.0)::int
              ELSE 0 END
       FROM pricing_rates r, wanted_posts q LEFT JOIN games g ON g.id = q.game_id
      WHERE p.id = $1 AND q.id = p.id AND r.id AND p.payment_opened_at IS NULL`,
    [postId],
  );
}

/** The fee a Game Master would cost for this game and length, for the post form. */
export async function quoteHostFee(
  gameId: number,
  durationMin: number,
): Promise<{ available: boolean; feeCents: number }> {
  const { rows } = await query<{ fee: number | null; hosts: number }>(
    `SELECT round(COALESCE(CASE WHEN g.title ILIKE '%clocktower%' THEN r.host_clocktower_hourly_cents END,
                           r.host_normal_hourly_cents)
                  * $2 / 60.0)::int AS fee,
            (SELECT count(*)::int FROM host_games hg JOIN hosts h ON h.user_id = hg.host_id
              WHERE hg.game_id = g.id AND h.is_active) AS hosts
       FROM games g, pricing_rates r WHERE g.id = $1 AND r.id`,
    [gameId, durationMin],
  );
  const r = rows[0];
  if (!r || r.fee === null || r.hosts === 0) return { available: false, feeCents: 0 };
  return { available: true, feeCents: r.fee };
}

/** Registered players: everyone with a registration, plus the poster unless they host it. */
export const REGISTERED = (p: string) =>
  `((SELECT count(*) FROM wanted_post_interests i WHERE i.post_id = ${p}.id)
    + CASE WHEN ${p}.hosted_by_poster THEN 0 ELSE 1 END)`;

/** Seats paid for (one per player in group mode). */
export const PAID_SEATS = (p: string) =>
  `(SELECT COALESCE(sum(s.seats), 0) FROM wanted_post_seats s
     WHERE s.post_id = ${p}.id AND s.payment_state = 'paid')`;

/**
 * Seats carrying a Game Master share, paid or being paid. The share is charged
 * until the minimum of these exist, so a share-carrying seat that is released
 * or cancelled is replaced by another that carries one.
 */
export const SHARE_SEATS = (p: string) =>
  `(SELECT count(*) FROM wanted_post_seats s
     WHERE s.post_id = ${p}.id AND s.payment_state IN ('paid', 'pending_payment') AND s.gm_share_cents > 0)`;

interface PhaseRow {
  id: number;
  status: string;
  pay_mode: string;
  table_id: number | null;
  start_time: string | null;
  d: string;
  min_players: number;
  max_players: number;
  payment_opened_at: Date | null;
  confirmed_at: Date | null;
  registered: number;
  paid: number;
}

/**
 * The post's phase. With `lock`, the row is locked first and the counts read in
 * a second statement: counts read in the locking statement would come from a
 * snapshot taken before the wait, missing what the previous holder just did.
 */
async function phaseRow(db: Pick<PoolClient, 'query'>, postId: number, lock = false): Promise<PhaseRow | null> {
  if (lock) await db.query('SELECT 1 FROM wanted_posts WHERE id = $1 FOR UPDATE', [postId]);
  const { rows } = await db.query<PhaseRow>(
    `SELECT p.id, p.status, p.pay_mode, p.table_id, p.start_time, to_char(p.session_date, 'YYYY-MM-DD') AS d,
            p.min_players, p.max_players, p.payment_opened_at, p.confirmed_at,
            ${REGISTERED('p')}::int AS registered, ${PAID_SEATS('p')}::int AS paid
       FROM wanted_posts p WHERE p.id = $1`,
    [postId],
  );
  return rows[0] ?? null;
}

export interface OpenOutcome {
  opened: boolean;
  /** The minimum is in but staff have not chosen a table: payment waits for one. */
  needsTable: boolean;
}

/**
 * Open payment once the minimum have registered, inside the caller's
 * transaction (the post row is theirs, locked). What happened is returned, so
 * the caller tells people only once it has committed.
 */
export async function openPaymentIfReady(db: Pick<PoolClient, 'query'>, postId: number): Promise<OpenOutcome> {
  const none = { opened: false, needsTable: false };
  const p = await phaseRow(db, postId);
  if (!p || p.pay_mode !== 'group' || p.status !== 'open' || p.payment_opened_at || !p.start_time) return none;
  if (p.registered < p.min_players) return none;
  if (Date.now() >= payCutoff(p.d, p.start_time)) return none;
  if (p.table_id === null) return { opened: false, needsTable: true };
  const { rowCount } = await db.query(
    `UPDATE wanted_posts SET payment_opened_at = now() WHERE id = $1 AND payment_opened_at IS NULL`,
    [postId],
  );
  return { opened: (rowCount ?? 0) > 0, needsTable: false };
}

/** After a commit that may have opened payment: tell everyone registered, or ask staff for a table. */
export function afterOpened(postId: number, outcome: OpenOutcome | null | undefined): void {
  if (outcome?.opened) void announcePaymentOpen(postId);
  if (outcome?.needsTable) {
    void notifyStaff({
      kind: 'staff_wanted_needs_table',
      data: { postId },
      link: '/staff/dashboard',
      dedupeKey: `staff_wanted_needs_table:${postId}`,
    });
  }
}

/**
 * A payment landed: confirm the session the moment the minimum have paid.
 * Never throws (the payment itself is already recorded).
 */
export async function confirmIfReady(postId: number): Promise<void> {
  try {
    const confirmed = await withTransaction(async (client) => {
      const p = await phaseRow(client, postId, true);
      if (!p || p.pay_mode !== 'group' || p.confirmed_at || p.status === 'cancelled') return false;
      if (p.paid < p.min_players) return false;
      await client.query('UPDATE wanted_posts SET confirmed_at = now() WHERE id = $1', [postId]);
      return true;
    });
    if (confirmed) {
      console.log(`[wanted] session ${postId} confirmed: the minimum have paid`);
      void announceConfirmed(postId);
    }
  } catch (err) {
    console.error(`[wanted] could not confirm session ${postId}`, err);
  }
}

/** Move people off the waiting list while there are places. Inside the caller's transaction. */
export async function promoteWaitlist(db: Pick<PoolClient, 'query'>, postId: number): Promise<number[]> {
  const promoted: number[] = [];
  for (;;) {
    const p = await phaseRow(db, postId);
    if (!p || p.pay_mode !== 'group' || p.status === 'cancelled' || p.registered >= p.max_players) break;
    const { rows } = await db.query<{ member_id: number; contact_snapshot: string }>(
      `DELETE FROM wanted_post_waitlist
        WHERE (post_id, member_id) = (SELECT post_id, member_id FROM wanted_post_waitlist
                                       WHERE post_id = $1 ORDER BY created_at LIMIT 1)
        RETURNING member_id, contact_snapshot`,
      [postId],
    );
    if (!rows[0]) break;
    await db.query(
      `INSERT INTO wanted_post_interests (post_id, member_id, contact_snapshot)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [postId, rows[0].member_id, rows[0].contact_snapshot],
    );
    promoted.push(rows[0].member_id);
  }
  return promoted;
}

export function afterPromoted(postId: number, members: number[]): void {
  for (const m of members) void announceWaitlistSpot(postId, m);
}

// ---------- Waiting list ----------

export async function joinWaitlist(
  postId: number,
  member: { id: number; name: string; email: string },
): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{
      status: string;
      pay_mode: string;
      member_id: number;
      host_id: number | null;
      max_players: number;
      registered: number;
      started: boolean;
    }>(
      `SELECT p.status, p.pay_mode, p.member_id, p.host_id, p.max_players, 0 AS registered,
              COALESCE((lower(booking_window(p.session_date, p.start_time, p.duration_min))
                        AT TIME ZONE 'Asia/Kuwait') <= now(), FALSE) AS started
         FROM wanted_posts p WHERE p.id = $1 FOR UPDATE`,
      [postId],
    );
    // Counted after the lock, so a place freed a moment ago is seen.
    if (rows[0]) rows[0].registered = (await phaseRow(client, postId))?.registered ?? 0;
    const p = rows[0];
    if (!p) throw new ApiError(404, 'Post not found.');
    if (p.pay_mode !== 'group' || !['open', 'completed'].includes(p.status) || p.started) {
      throw new ApiError(409, 'This session has no waiting list.');
    }
    if (p.member_id === member.id || p.host_id === member.id) throw new ApiError(409, 'You are already in this session.');
    const { rows: mine } = await client.query(
      'SELECT 1 FROM wanted_post_interests WHERE post_id = $1 AND member_id = $2',
      [postId, member.id],
    );
    if (mine[0]) throw new ApiError(409, 'You are already registered for this session.');
    if (p.registered < p.max_players) throw new ApiError(409, 'There is still a place: register instead.');
    await client.query(
      `INSERT INTO wanted_post_waitlist (post_id, member_id, contact_snapshot) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [postId, member.id, `${member.name} <${member.email}>`],
    );
  });
}

export async function leaveWaitlist(postId: number, memberId: number): Promise<void> {
  const { rowCount } = await query('DELETE FROM wanted_post_waitlist WHERE post_id = $1 AND member_id = $2', [
    postId,
    memberId,
  ]);
  if (!rowCount) throw new ApiError(404, 'You are not on the waiting list.');
}

// ---------- A player cancels a paid seat ----------

/**
 * Cancel one's own paid seat for a full refund (Game Master share included):
 * at least 24 hours before the start, and, once the session is confirmed, only
 * if the paid players stay at the minimum. The refund is made by hand in Tap
 * and ticked off by staff.
 */
export async function cancelPaidSeat(postId: number, memberId: number): Promise<{ refundCents: number }> {
  const result = await withTransaction(async (client) => {
    const { rows } = await client.query<{
      pay_mode: string;
      status: string;
      d: string;
      start_time: string | null;
      min_players: number;
      confirmed: boolean;
      paid: number;
    }>(
      `SELECT p.pay_mode, p.status, to_char(p.session_date, 'YYYY-MM-DD') AS d, p.start_time, p.min_players,
              p.confirmed_at IS NOT NULL AS confirmed, 0 AS paid, p.member_id = $2 AS poster
         FROM wanted_posts p WHERE p.id = $1 FOR UPDATE`,
      [postId, memberId],
    );
    const p = rows[0];
    if (!p) throw new ApiError(404, 'Post not found.');
    // Counted after the lock: two cancels at once must both see the other.
    p.paid = (await phaseRow(client, postId))?.paid ?? 0;
    // The poster's place is the session itself.
    if ((p as { poster?: boolean }).poster) {
      throw new ApiError(409, 'As the poster, please contact the café to cancel your seat.');
    }
    if (p.pay_mode !== 'group') throw new ApiError(409, 'Please contact the café to cancel this seat.');
    if (p.status === 'cancelled') throw new ApiError(409, 'This session is cancelled; your refund is on its way.');
    if (!p.start_time || slotStartsAt(p.d, p.start_time) - Date.now() < SEAT_CANCEL_MS) {
      throw new ApiError(409, 'A paid seat can be cancelled up to 24 hours before the session. Please contact the café.');
    }
    const { rows: seat } = await client.query<{ id: number; amount_cents: number; seats: number }>(
      `SELECT id, amount_cents, seats FROM wanted_post_seats
        WHERE post_id = $1 AND member_id = $2 AND payment_state = 'paid'
        ORDER BY created_at LIMIT 1 FOR UPDATE`,
      [postId, memberId],
    );
    if (!seat[0]) throw new ApiError(404, 'You have no paid seat on this session.');
    if (p.confirmed && p.paid - seat[0].seats < p.min_players) {
      throw new ApiError(
        409,
        'Cancelling would leave fewer than the minimum paid players. Find someone to take your place, or contact the café.',
      );
    }
    await client.query(
      `UPDATE wanted_post_seats SET payment_state = 'withdrawn', withdrawn_at = now() WHERE id = $1`,
      [seat[0].id],
    );
    await client.query('DELETE FROM wanted_post_interests WHERE post_id = $1 AND member_id = $2', [postId, memberId]);
    // A full session has a place again.
    await client.query(`UPDATE wanted_posts SET status = 'open' WHERE id = $1 AND status = 'completed'`, [postId]);
    const promoted = await promoteWaitlist(client, postId);
    return { seatId: seat[0].id, refundCents: seat[0].amount_cents, promoted };
  });
  console.log(`[wanted] member ${memberId} cancelled paid seat ${result.seatId} on post ${postId}`);
  void announceSeatCancelled(result.seatId);
  afterPromoted(postId, result.promoted);
  return { refundCents: result.refundCents };
}

// ---------- The deadline ----------

/**
 * Every few minutes:
 *  - open payment on posts that reached their minimum some other way (posts on
 *    the board when this started, a table chosen later);
 *  - remind unpaid players halfway to the deadline;
 *  - at the deadline, confirm a session whose minimum has paid, or cancel one
 *    that has not (refunds by hand, staff told);
 *  - once a confirmed session is past the deadline, free the places of players
 *    who never paid, for the waiting list or anyone joining and paying.
 */
export async function sweepWantedPayments(): Promise<{ reminded: number; cancelled: number }> {
  let reminded = 0;
  let cancelled = 0;
  const { rows } = await query<{
    id: number;
    d: string;
    start_time: string;
    opened: Date | null;
    confirmed: boolean;
    reminded: boolean;
  }>(
    `SELECT p.id, to_char(p.session_date, 'YYYY-MM-DD') AS d, p.start_time, p.payment_opened_at AS opened,
            p.confirmed_at IS NOT NULL AS confirmed, p.pay_reminder_sent_at IS NOT NULL AS reminded
       FROM wanted_posts p
      WHERE p.pay_mode = 'group' AND p.status IN ('open', 'completed') AND p.start_time IS NOT NULL
        AND p.session_date BETWEEN current_date - 1 AND current_date + 400
        AND (p.confirmed_at IS NULL
             OR EXISTS (SELECT 1 FROM wanted_post_interests i WHERE i.post_id = p.id
                         AND NOT EXISTS (SELECT 1 FROM wanted_post_seats s WHERE s.post_id = p.id
                                          AND s.member_id = i.member_id AND s.payment_state = 'paid')))
      ORDER BY p.session_date, p.start_time
      LIMIT 500`,
  );
  const now = Date.now();
  for (const r of rows) {
    const deadline = payDeadline(r.d, r.start_time);
    try {
      if (r.confirmed) {
        if (now < deadline) continue;
        // Past the deadline: unpaid registrations give way.
        const promoted = await withTransaction(async (client) => {
          await client.query('SELECT 1 FROM wanted_posts WHERE id = $1 FOR UPDATE', [r.id]);
          const { rows: gone } = await client.query<{ member_id: number }>(
            `DELETE FROM wanted_post_interests i
              WHERE i.post_id = $1
                AND NOT EXISTS (SELECT 1 FROM wanted_post_seats s WHERE s.post_id = i.post_id
                                 AND s.member_id = i.member_id
                                 AND s.payment_state IN ('paid', 'pending_payment'))
              RETURNING i.member_id`,
            [r.id],
          );
          return { promoted: await promoteWaitlist(client, r.id), released: gone.map((g) => g.member_id) };
        });
        void announcePlaceReleased(r.id, promoted.released);
        afterPromoted(r.id, promoted.promoted);
        continue;
      }
      if (now >= deadline) {
        const outcome = await withTransaction(async (client) => {
          const p = await phaseRow(client, r.id, true);
          if (!p || p.confirmed_at || !['open', 'completed'].includes(p.status)) return 'skip' as const;
          // The minimum paid in the last moments: confirmed, not cancelled.
          if (p.paid >= p.min_players) {
            await client.query('UPDATE wanted_posts SET confirmed_at = now() WHERE id = $1', [r.id]);
            return 'confirmed' as const;
          }
          await client.query(
            `UPDATE wanted_posts
                SET status = 'cancelled', cancelled_at = now(),
                    cancel_note = 'Not enough players paid in time, so the session is cancelled. Anyone who paid gets a full refund.'
              WHERE id = $1`,
            [r.id],
          );
          await client.query('DELETE FROM bookings WHERE wanted_post_id = $1', [r.id]);
          return 'cancelled' as const;
        });
        if (outcome === 'confirmed') void announceConfirmed(r.id);
        if (outcome === 'cancelled') {
          cancelled++;
          console.log(`[wanted] session ${r.id} cancelled: the minimum had not paid by the deadline`);
          void announceCancelled(r.id);
          void tellStaffRefunds(r.id);
        }
        continue;
      }
      if (!r.opened) {
        // Reached its minimum some other way: open now.
        const opened = await withTransaction(async (client) => {
          await client.query('SELECT 1 FROM wanted_posts WHERE id = $1 FOR UPDATE', [r.id]);
          return openPaymentIfReady(client, r.id);
        });
        afterOpened(r.id, opened);
        continue;
      }
      if (!r.reminded && now >= r.opened.getTime() + (deadline - r.opened.getTime()) / 2) {
        const { rowCount } = await query(
          `UPDATE wanted_posts SET pay_reminder_sent_at = now() WHERE id = $1 AND pay_reminder_sent_at IS NULL`,
          [r.id],
        );
        if (rowCount) {
          reminded++;
          void announcePayReminder(r.id);
        }
      }
    } catch (err) {
      console.error(`[wanted] payment sweep failed for post ${r.id}`, err);
    }
  }
  return { reminded, cancelled };
}

/** A session cancelled at the deadline: a staff bell for each payment to refund. */
async function tellStaffRefunds(postId: number): Promise<void> {
  try {
    const { rows } = await query<{ id: number; name: string; amount_cents: number; game: string }>(
      `SELECT s.id, u.name, s.amount_cents, COALESCE(g.title, p.game_name) AS game
         FROM wanted_post_seats s
         JOIN users u ON u.id = s.member_id
         JOIN wanted_posts p ON p.id = s.post_id
         LEFT JOIN games g ON g.id = p.game_id
        WHERE s.post_id = $1 AND s.payment_state = 'paid' AND s.amount_cents > 0 AND s.refunded_at IS NULL`,
      [postId],
    );
    for (const r of rows) {
      await notifyStaff({
        kind: 'staff_wanted_refund',
        data: { postId, game: r.game, name: r.name, amount: `KD ${(r.amount_cents / 100).toFixed(2)}` },
        link: '/staff/dashboard',
        dedupeKey: `staff_wanted_refund:${r.id}`,
      });
    }
  } catch (err) {
    console.error(`[wanted] refund bells for post ${postId} failed`, err);
  }
}
