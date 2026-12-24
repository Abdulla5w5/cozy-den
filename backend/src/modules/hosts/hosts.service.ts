import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../db/pool';
import { env } from '../../config/env';
import { ApiError } from '../../middleware/error';
import { mailer } from '../../notifications/mailer';
import { CLOSE_MIN, isLateStart, isValidStart, slotStartsAt, toMinutes } from '../../utils/slots';

/**
 * Private game hosts (migrations 049, 051). One group of people who join a
 * table to explain games and play along, or run D&D as Dungeon Master.
 *
 * Customers do not pick a person. They pick an option — a normal host or a
 * Blood on the Clocktower host — and a free host who offers it is assigned.
 * Each option has one price per hour, set by an admin, for the whole table.
 */

/** A host can only be booked this far ahead (the café's terms). */
export const HOST_NOTICE_MS = 24 * 60 * 60 * 1000;

export type HostKind = 'normal' | 'clocktower';

/** What a booking's host is there for: the two options, or a D&D session's
 *  Dungeon Master (dnd.service.ts). */
export type BookedHostKind = HostKind | 'dnd';

/** Blood on the Clocktower needs at least this many players (client, Nov 2026). */
export const CLOCKTOWER_MIN_PLAYERS = 5;

/** Which tick on a host's profile each option needs. Fixed identifiers only:
 *  these go straight into SQL. */
const KIND_COLUMN: Record<BookedHostKind, string> = {
  normal: 'offers_board_games',
  clocktower: 'offers_clocktower',
  dnd: 'offers_dnd',
};

export interface HostOption {
  kind: HostKind;
  hourlyCents: number;
}

export interface HostRates {
  normalHourlyCents: number | null;
  clocktowerHourlyCents: number | null;
}

export async function getHostRates(): Promise<HostRates> {
  const { rows } = await query<{
    host_normal_hourly_cents: number | null;
    host_clocktower_hourly_cents: number | null;
  }>('SELECT host_normal_hourly_cents, host_clocktower_hourly_cents FROM pricing_rates WHERE id');
  return {
    normalHourlyCents: rows[0].host_normal_hourly_cents,
    clocktowerHourlyCents: rows[0].host_clocktower_hourly_cents,
  };
}

export async function setHostRates(r: HostRates): Promise<void> {
  await query(
    `UPDATE pricing_rates
        SET host_normal_hourly_cents = $1, host_clocktower_hourly_cents = $2, updated_at = now()
      WHERE id`,
    [r.normalHourlyCents, r.clocktowerHourlyCents],
  );
}

/** The options with a price. An option with none is not on sale yet. */
function pricedOptions(r: HostRates): HostOption[] {
  const out: HostOption[] = [];
  if (r.normalHourlyCents !== null) out.push({ kind: 'normal', hourlyCents: r.normalHourlyCents });
  if (r.clocktowerHourlyCents !== null) {
    out.push({ kind: 'clocktower', hourlyCents: r.clocktowerHourlyCents });
  }
  return out;
}

export interface HostProfile {
  id: number;
  name: string;
  bio: string;
  photoUrl: string | null;
  hourlyCents: number;
  offersBoardGames: boolean;
  offersClocktower: boolean;
  offersDnd: boolean;
}

interface HostRow {
  user_id: number;
  display_name: string;
  bio: string;
  photo_url: string | null;
  hourly_cents: number;
  offers_board_games: boolean;
  offers_clocktower: boolean;
  offers_dnd: boolean;
}

const PROFILE_COLUMNS =
  'h.user_id, h.display_name, h.bio, h.photo_url, h.hourly_cents, h.offers_board_games, ' +
  'h.offers_clocktower, h.offers_dnd';

const toProfile = (r: HostRow): HostProfile => ({
  id: r.user_id,
  name: r.display_name,
  bio: r.bio,
  photoUrl: r.photo_url,
  hourlyCents: r.hourly_cents,
  offersBoardGames: r.offers_board_games,
  offersClocktower: r.offers_clocktower,
  offersDnd: r.offers_dnd,
});

/** What a host costs for a sitting of this length: per hour, whole group. */
export function hostFeeCents(hourlyCents: number, durationMin: number): number {
  return Math.round((hourlyCents * durationMin) / 60);
}

/** Any host, active or not: a removed host can still read their schedule, so
 *  they see the sessions customers have already paid for. */
export async function isHostAccount(userId: number): Promise<boolean> {
  const { rows } = await query('SELECT 1 FROM hosts WHERE user_id = $1', [userId]);
  return rows.length > 0;
}

export async function isActiveHost(userId: number): Promise<boolean> {
  const { rows } = await query('SELECT 1 FROM hosts WHERE user_id = $1 AND is_active', [userId]);
  return rows.length > 0;
}

/** Why a host cannot be added to a sitting at this time, or null. */
export function hostTimingRefusal(date: string, timeSlot: string, now = Date.now()): string | null {
  if (isLateStart(timeSlot)) return 'A game host is not available for late seatings.';
  if (slotStartsAt(date, timeSlot) - now < HOST_NOTICE_MS) {
    return 'A game host needs to be booked at least 24 hours ahead.';
  }
  return null;
}

// A window is free when one of the host's availability windows contains it
// and none of their live bookings overlaps it. Both in booking_window() terms,
// so a sitting past midnight is handled the same way as a table booking.
// $4 is the asker's checkout-token hash: their OWN unfinished checkout does not
// count against them, because checkout releases it when they try again.
export const FREE_FOR_WINDOW = `
  EXISTS (SELECT 1 FROM host_availability a
           WHERE a.host_id = h.user_id
             AND booking_window(a.avail_date, a.time_slot, a.duration_min)
                 @> booking_window($1::date, $2, $3))
  AND NOT EXISTS (SELECT 1 FROM bookings b
                   WHERE b.host_id = h.user_id AND b.status NOT IN ('cancelled', 'order_complete')
                     AND booking_window(b.booking_date, b.time_slot, b.duration_min)
                         && booking_window($1::date, $2, $3)
                     AND NOT (b.status = 'pending_payment'
                              AND COALESCE(b.retry_token_hash = $4::text, FALSE)))`;

/** The options the café can offer at all, for the home page: priced, with at
 *  least one active host. No names: customers do not choose a person. */
export async function listPublicOptions(): Promise<HostOption[]> {
  const out: HostOption[] = [];
  for (const option of pricedOptions(await getHostRates())) {
    const { rows } = await query(
      `SELECT 1 FROM hosts h WHERE h.is_active AND h.${KIND_COLUMN[option.kind]} LIMIT 1`,
    );
    if (rows.length) out.push(option);
  }
  return out;
}

/** The options with a host free for this whole sitting. */
export async function listAvailableOptions(
  date: string,
  timeSlot: string,
  durationMin: number,
  retryTokenHash: string | null = null,
): Promise<HostOption[]> {
  if (hostTimingRefusal(date, timeSlot)) return [];
  const out: HostOption[] = [];
  for (const option of pricedOptions(await getHostRates())) {
    const { rows } = await query(
      `SELECT 1 FROM hosts h
        WHERE h.is_active AND h.${KIND_COLUMN[option.kind]} AND ${FREE_FOR_WINDOW}
        LIMIT 1`,
      [date, timeSlot, durationMin, retryTokenHash],
    );
    if (rows.length) out.push(option);
  }
  return out;
}

// ---------- Staff: a host on a booking taken by phone ----------

export interface FreeHost {
  hostId: number;
  name: string;
  kind: BookedHostKind;
  /** Their fee for this sitting, whole group. */
  feeCents: number;
}

/**
 * Hosts free for this sitting, by option, for a booking staff enter. Staff may
 * add a host at short notice (they have just spoken to the host), so only the
 * host's own free times and their other bookings count. Not for late seatings.
 */
export async function listFreeHostsForStaff(
  date: string,
  timeSlot: string,
  durationMin: number,
  /** The lengths a D&D session can be; none while D&D is not on sale that day. */
  dndLengths: readonly number[] = [],
): Promise<FreeHost[]> {
  if (isLateStart(timeSlot)) return [];
  const out: FreeHost[] = [];
  for (const option of pricedOptions(await getHostRates())) {
    const { rows } = await query<{ user_id: number; display_name: string }>(
      `SELECT h.user_id, h.display_name FROM hosts h
        WHERE h.is_active AND h.${KIND_COLUMN[option.kind]} AND ${FREE_FOR_WINDOW}
        ORDER BY h.display_name`,
      [date, timeSlot, durationMin, null],
    );
    for (const r of rows) {
      out.push({ hostId: r.user_id, name: r.display_name, kind: option.kind, feeCents: hostFeeCents(option.hourlyCents, durationMin) });
    }
  }
  if (dndLengths.includes(durationMin)) {
    const { rows } = await query<{ user_id: number; display_name: string; fee: number }>(
      `SELECT h.user_id, h.display_name, h.dnd_session_cents AS fee FROM hosts h
        WHERE h.is_active AND h.offers_dnd AND h.dnd_session_cents IS NOT NULL AND ${FREE_FOR_WINDOW}
        ORDER BY h.display_name`,
      [date, timeSlot, durationMin, null],
    );
    for (const r of rows) out.push({ hostId: r.user_id, name: r.display_name, kind: 'dnd', feeCents: r.fee });
  }
  return out;
}

/** The staff form's choice, checked: that host, offering that option, free then. */
export async function hostForStaffBooking(
  kind: BookedHostKind,
  hostId: number,
  date: string,
  timeSlot: string,
  durationMin: number,
): Promise<{ hostId: number; feeCents: number }> {
  if (isLateStart(timeSlot)) throw new ApiError(400, 'A game host is not available for late seatings.');
  const option = pricedOptions(await getHostRates()).find((o) => o.kind === kind);
  if (!option && kind !== 'dnd') throw new ApiError(409, 'That host option is not available.');
  const { rows } = await query<{ dnd_fee: number | null }>(hostFreeSql(kind), [
    date,
    timeSlot,
    durationMin,
    null,
    hostId,
  ]);
  if (!rows[0]) throw new ApiError(409, HOST_NOT_FREE);
  if (option) return { hostId, feeCents: hostFeeCents(option.hourlyCents, durationMin) };
  if (rows[0].dnd_fee === null) {
    throw new ApiError(409, 'This Dungeon Master has no fee yet. An admin sets it in Hosts.');
  }
  return { hostId, feeCents: rows[0].dnd_fee };
}

/**
 * The same check again inside the booking's transaction, on that transaction's
 * own connection only, with the host's row held until the booking is saved, so
 * the host cannot be switched off or lose this free time meanwhile (those
 * changes take the same lock).
 */
export async function lockHostForStaffBooking(
  db: Pick<PoolClient, 'query'>,
  kind: BookedHostKind,
  hostId: number,
  date: string,
  timeSlot: string,
  durationMin: number,
): Promise<void> {
  const { rows } = await db.query(`${hostFreeSql(kind)} FOR SHARE OF h`, [
    date,
    timeSlot,
    durationMin,
    null,
    hostId,
  ]);
  if (!rows[0]) throw new ApiError(409, HOST_NOT_FREE);
}

const HOST_NOT_FREE = 'That host is not free for this time. Pick another host or time.';
const hostFreeSql = (kind: BookedHostKind) => `SELECT h.dnd_session_cents AS dnd_fee FROM hosts h
      WHERE h.user_id = $5 AND h.is_active AND h.${KIND_COLUMN[kind]} AND ${FREE_FOR_WINDOW}`;

export interface HostEarnings {
  hostId: number;
  name: string;
  sessions: number;
  minutes: number;
  /** Host fees paid online with the booking. */
  onlineCents: number;
  /** Host fees on bookings staff entered, collected at the counter. */
  counterCents: number;
}

/**
 * What each host earned in a month: their sessions that happened or are still
 * to come (not cancelled, not unpaid holds), by the night they belong to.
 */
export async function hostEarnings(month: string): Promise<HostEarnings[]> {
  const { rows } = await query<{
    host_id: number;
    name: string;
    sessions: number;
    minutes: number;
    online: number;
    counter: number;
  }>(
    `SELECT h.user_id AS host_id, h.display_name AS name,
            count(*)::int AS sessions, sum(b.duration_min)::int AS minutes,
            COALESCE(sum(b.host_fee_cents) FILTER (WHERE b.source <> 'staff_manual'), 0)::int AS online,
            COALESCE(sum(b.host_fee_cents) FILTER (WHERE b.source = 'staff_manual'), 0)::int AS counter
       FROM bookings b JOIN hosts h ON h.user_id = b.host_id
      -- A Wanted Board session counts once it is confirmed (the minimum have paid).
      WHERE b.status NOT IN ('cancelled', 'pending_payment')
        AND (b.source <> 'event'
             OR EXISTS (SELECT 1 FROM wanted_posts wp
                         WHERE wp.id = b.wanted_post_id AND wp.confirmed_at IS NOT NULL))
        AND b.booking_date >= ($1 || '-01')::date
        AND b.booking_date < ($1 || '-01')::date + interval '1 month'
      GROUP BY h.user_id, h.display_name
      ORDER BY h.display_name`,
    [month],
  );
  return rows.map((r) => ({
    hostId: r.host_id,
    name: r.name,
    sessions: r.sessions,
    minutes: r.minutes,
    onlineCents: r.online,
    counterCents: r.counter,
  }));
}

/**
 * Checked at checkout: pick a free host for this option, the one with the
 * fewest sessions to come, so work is shared out. Returns them and the option's
 * price. The database's bookings_host_no_overlap constraint is what finally
 * stops two checkouts taking the same host at once.
 */
export async function assignHost(
  kind: HostKind,
  date: string,
  timeSlot: string,
  durationMin: number,
): Promise<{ hostId: number; hourlyCents: number }> {
  const refusal = hostTimingRefusal(date, timeSlot);
  if (refusal) throw new ApiError(400, refusal);
  const option = pricedOptions(await getHostRates()).find((o) => o.kind === kind);
  if (!option) throw new ApiError(409, 'That host option is not available.');
  const { rows } = await query<{ user_id: number }>(
    `SELECT h.user_id FROM hosts h
      WHERE h.is_active AND h.${KIND_COLUMN[kind]} AND ${FREE_FOR_WINDOW}
      ORDER BY (SELECT count(*) FROM bookings s
                 WHERE s.host_id = h.user_id AND s.status <> 'cancelled'
                   AND s.booking_date >= current_date),
               h.display_name
      LIMIT 1`,
    [date, timeSlot, durationMin, null],
  );
  if (!rows[0]) {
    throw new ApiError(409, 'No host is free for this time any more. Please pick another time.');
  }
  return { hostId: rows[0].user_id, hourlyCents: option.hourlyCents };
}

// ---------- The host's own schedule ----------

export interface AvailabilityWindow {
  id: number;
  date: string;
  timeSlot: string;
  durationMin: number;
}

export interface HostSession {
  bookingId: number;
  date: string;
  timeSlot: string;
  durationMin: number;
  tableLabel: string;
  groupName: string;
  groupPhone: string | null;
  partySize: number;
  status: string;
  feeCents: number;
  /** A Wanted Board session: its players book seats, and no host fee is set yet. */
  wanted?: boolean;
}

export async function getMySchedule(hostId: number): Promise<{
  profile: HostProfile & { isActive: boolean };
  availability: AvailabilityWindow[];
  sessions: HostSession[];
}> {
  const { rows: prof } = await query<HostRow & { is_active: boolean }>(
    `SELECT ${PROFILE_COLUMNS}, h.is_active FROM hosts h WHERE h.user_id = $1`,
    [hostId],
  );
  if (!prof[0]) throw new ApiError(403, 'Hosts only.');
  const { rows: avail } = await query<{
    id: number;
    d: string;
    time_slot: string;
    duration_min: number;
  }>(
    `SELECT id, to_char(avail_date, 'YYYY-MM-DD') AS d, time_slot, duration_min
       FROM host_availability
      WHERE host_id = $1 AND avail_date >= current_date - 1
      ORDER BY avail_date, time_slot`,
    [hostId],
  );
  // Paid or arrived only: a checkout still at the payment page is not a
  // session yet, and its group's details are not the host's to see.
  const { rows: sess } = await query<{
    id: number;
    d: string;
    time_slot: string;
    duration_min: number;
    label: string;
    guest_name: string;
    guest_phone: string | null;
    party_size: number;
    status: string;
    host_fee_cents: number;
    wanted: boolean;
  }>(
    // A Wanted Board session's hold is not a group: its players are the seats taken.
    `SELECT b.id, to_char(b.booking_date, 'YYYY-MM-DD') AS d, b.time_slot, b.duration_min,
            t.label, b.guest_name, b.guest_phone,
            CASE WHEN b.wanted_post_id IS NULL THEN b.party_size
                 ELSE (SELECT COALESCE(sum(s.seats), 0)::int FROM wanted_post_seats s
                        WHERE s.post_id = b.wanted_post_id AND s.payment_state NOT IN ('released', 'withdrawn')) END
              AS party_size,
            b.status, b.host_fee_cents, b.wanted_post_id IS NOT NULL AS wanted
       FROM bookings b JOIN tables t ON t.id = b.table_id
      WHERE b.host_id = $1 AND b.status NOT IN ('cancelled', 'pending_payment')
        AND b.booking_date >= current_date - 1
      ORDER BY b.booking_date, b.time_slot`,
    [hostId],
  );
  return {
    profile: { ...toProfile(prof[0]), isActive: prof[0].is_active },
    availability: avail.map((a) => ({
      id: a.id,
      date: a.d,
      timeSlot: a.time_slot,
      durationMin: a.duration_min,
    })),
    sessions: sess.map((s) => ({
      bookingId: s.id,
      date: s.d,
      timeSlot: s.time_slot,
      durationMin: s.duration_min,
      tableLabel: s.label,
      groupName: s.guest_name,
      groupPhone: s.guest_phone,
      partySize: s.party_size,
      status: s.status,
      feeCents: s.host_fee_cents,
      wanted: s.wanted,
    })),
  };
}

export async function addAvailability(
  hostId: number,
  date: string,
  timeSlot: string,
  durationMin: number,
): Promise<void> {
  if (!isValidStart(timeSlot)) throw new ApiError(400, 'Pick a start time within opening hours.');
  if (toMinutes(timeSlot) + durationMin > CLOSE_MIN) {
    throw new ApiError(400, 'That runs past closing (3 AM). Pick a shorter window.');
  }
  if (slotStartsAt(date, timeSlot) <= Date.now()) {
    throw new ApiError(400, 'That time has already passed.');
  }
  // Own windows may not overlap: one clean window per stretch of free time.
  const { rows } = await query(
    `SELECT 1 FROM host_availability
      WHERE host_id = $1
        AND booking_window(avail_date, time_slot, duration_min)
            && booking_window($2::date, $3, $4)
      LIMIT 1`,
    [hostId, date, timeSlot, durationMin],
  );
  if (rows.length) throw new ApiError(409, 'That overlaps a time you have already added.');
  try {
    await query(
      `INSERT INTO host_availability (host_id, avail_date, time_slot, duration_min)
       VALUES ($1, $2::date, $3, $4)`,
      [hostId, date, timeSlot, durationMin],
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23503') throw new ApiError(404, 'No such host.');
    throw err;
  }
}

/**
 * Remove a window. Always allowed: a session already booked inside it stays
 * booked (the host is still expected), the time just stops taking new ones.
 */
export async function removeAvailability(hostId: number, id: number): Promise<void> {
  if (!(await deleteWindow(hostId, id))) throw new ApiError(404, 'Not found.');
}

/**
 * Delete a free time with the host's row locked: a staff booking checks the
 * host under the same lock, so it cannot land in a window being removed.
 */
async function deleteWindow(hostId: number, id: number): Promise<boolean> {
  return withTransaction(async (client) => {
    await client.query('SELECT 1 FROM hosts WHERE user_id = $1 FOR UPDATE', [hostId]);
    const { rowCount } = await client.query(
      'DELETE FROM host_availability WHERE id = $1 AND host_id = $2',
      [id, hostId],
    );
    return (rowCount ?? 0) > 0;
  });
}

// ---------- Admin ----------

export interface AdminHost extends HostProfile {
  /** Library games this host can run. */
  gameIds: number[];
  email: string;
  /** False until they have shown the inbox is theirs (a mistyped email never does). */
  emailConfirmed: boolean;
  isActive: boolean;
  /** Their D&D fee per session, whole group. Null until an admin sets it. */
  dndSessionCents: number | null;
}

export async function listHostsForAdmin(): Promise<AdminHost[]> {
  const { rows } = await query<
    HostRow & {
      email: string;
      email_verified: boolean;
      is_active: boolean;
      dnd_session_cents: number | null;
      game_ids: number[];
    }
  >(
    `SELECT ${PROFILE_COLUMNS}, u.email, u.email_verified, h.is_active, h.dnd_session_cents,
            ARRAY(SELECT hg.game_id FROM host_games hg WHERE hg.host_id = h.user_id
                   ORDER BY hg.game_id) AS game_ids
       FROM hosts h JOIN users u ON u.id = h.user_id
      ORDER BY h.is_active DESC, h.display_name`,
  );
  return rows.map((r) => ({
    ...toProfile(r),
    email: r.email,
    emailConfirmed: r.email_verified,
    isActive: r.is_active,
    dndSessionCents: r.dnd_session_cents,
    gameIds: r.game_ids,
  }));
}

export interface HostInput {
  displayName: string;
  bio: string;
  photoUrl: string | null;
  /** Left out when saving a board-game host: the option sets the price. */
  hourlyCents?: number;
  offersBoardGames: boolean;
  offersClocktower: boolean;
  offersDnd: boolean;
  isActive: boolean;
  /** Left out keeps the fee as it is; null clears it. Admins only (the route checks). */
  dndSessionCents?: number | null;
  /** Left out keeps the games as they are. */
  gameIds?: number[];
}

/**
 * An account made for a host that nobody has signed in to yet: no password, not
 * verified. It cannot be signed in to with a password, and registering with its
 * email is refused; only someone who controls the inbox can claim it (a reset
 * link, or Google), and claiming it verifies the email.
 */
export const UNCLAIMED_ACCOUNT =
  "(u.password_hash IS NULL AND u.provider = 'local' AND NOT u.email_verified)";

/**
 * Make an account a host (or update one), found by email. With no account yet,
 * one is made for them and they are emailed how to sign in (`invited`).
 * `create` refuses someone who is already a host rather than overwriting them;
 * without it, only an existing host is changed (one just deleted stays deleted).
 */
export async function saveHostByEmail(
  email: string,
  h: HostInput,
  create: boolean,
): Promise<{ id: number; invited: boolean }> {
  const address = email.trim().toLowerCase();
  const saved = await withTransaction(async (client) => {
    const { rows: made } = await client.query<{ id: number }>(
      `INSERT INTO users (email, name, provider)
       SELECT $1, $2, 'local'
        WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = $1)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [address, h.displayName],
    );
    const { rows } = made[0]
      ? { rows: made }
      : await client.query<{ id: number }>(
          'SELECT id FROM users WHERE lower(email) = $1 FOR UPDATE',
          [address],
        );
    // Removed by someone else this very moment.
    if (!rows[0]) throw new ApiError(409, 'That host was just removed. Please try again.');
    const userId = rows[0].id;
    if (!create) {
      // Rolls back the account made above, if any.
      const { rows: host } = await client.query('SELECT 1 FROM hosts WHERE user_id = $1', [userId]);
      if (!host[0]) throw new ApiError(404, 'That host was removed. Add them again if you still need them.');
    }
    const { rowCount } = await client.query(
      `INSERT INTO hosts (user_id, display_name, bio, photo_url, hourly_cents,
                          offers_board_games, offers_dnd, is_active, offers_clocktower)
       VALUES ($1, $2, $3, $4, COALESCE($5::int, 500), $6, $7, $8, $9)
       ON CONFLICT (user_id) DO UPDATE
         SET display_name = EXCLUDED.display_name, bio = EXCLUDED.bio,
             photo_url = EXCLUDED.photo_url,
             hourly_cents = COALESCE($5::int, hosts.hourly_cents),
             offers_board_games = EXCLUDED.offers_board_games,
             offers_clocktower = EXCLUDED.offers_clocktower,
             offers_dnd = EXCLUDED.offers_dnd, is_active = EXCLUDED.is_active,
             updated_at = now()
         WHERE NOT $10::boolean`,
      [
        userId,
        h.displayName,
        h.bio,
        h.photoUrl,
        h.hourlyCents ?? null,
        h.offersBoardGames,
        h.offersDnd,
        h.isActive,
        h.offersClocktower,
        create,
      ],
    );
    if (!rowCount) throw new ApiError(409, 'This person is already a host. Edit them instead.');
    if (h.dndSessionCents !== undefined) {
      await client.query('UPDATE hosts SET dnd_session_cents = $2 WHERE user_id = $1', [
        userId,
        h.dndSessionCents,
      ]);
    }
    if (h.gameIds) {
      await client.query('DELETE FROM host_games WHERE host_id = $1', [userId]);
      // Joined to games: one deleted since the page loaded is just left out.
      await client.query(
        `INSERT INTO host_games (host_id, game_id)
         SELECT $1, id FROM games WHERE id = ANY($2::int[])`,
        [userId, h.gameIds],
      );
    }
    return { id: userId, invited: made.length > 0 };
  });
  if (saved.invited) sendHostInvite(address, h.displayName);
  return saved;
}

/** Tells a new host how to get into the account made for them. */
function sendHostInvite(email: string, name: string): void {
  const text = [
    `Hi ${name},`,
    ``,
    `The Cozy Den team added you as a game host.`,
    ``,
    `To see your sessions and set the times you are free, choose a password here,`,
    `using this email address:`,
    ``,
    `${env.publicUrl}/forgot-password`,
    ``,
    `If this address is a Google account, you can use "Continue with Google" instead.`,
    `Then open "${env.publicUrl}/host".`,
    ``,
    `If you were not expecting this, you can ignore this email.`,
  ].join('\n');
  // Never holds up the save: the host exists whether or not the email arrives.
  mailer
    .send({ to: email, subject: 'You are a game host at Cozy Den', text })
    .catch((e) => console.error('[hosts] failed to send the host invite', e));
}

/** The host's account email for a booking, for the "you have been booked"
 *  message; null when the booking has no host. */
export async function hostEmailForBooking(
  bookingId: number,
): Promise<{ email: string; name: string; emailConfirmed: boolean } | null> {
  const { rows } = await query<{ email: string; display_name: string; email_verified: boolean }>(
    `SELECT u.email, u.email_verified, h.display_name
       FROM bookings b JOIN hosts h ON h.user_id = b.host_id JOIN users u ON u.id = h.user_id
      WHERE b.id = $1`,
    [bookingId],
  );
  return rows[0]
    ? { email: rows[0].email, name: rows[0].display_name, emailConfirmed: rows[0].email_verified }
    : null;
}

/**
 * A host's sessions still to come that customers have paid for. By service
 * night, which is the UTC date (the café closes at 03:00 Kuwait, 00:00 UTC), so
 * a removal at 00:30 still catches the 01:00 session.
 */
export async function upcomingSessions(userId: number): Promise<UpcomingSession[]> {
  const { rows } = await query<{
    d: string;
    time_slot: string;
    label: string;
    guest_name: string;
    guest_phone: string | null;
  }>(
    `SELECT to_char(b.booking_date, 'YYYY-MM-DD') AS d, b.time_slot, t.label,
            b.guest_name, b.guest_phone
       FROM bookings b JOIN tables t ON t.id = b.table_id
      WHERE b.host_id = $1 AND b.status NOT IN ('cancelled', 'pending_payment')
        AND b.booking_date >= (now() AT TIME ZONE 'UTC')::date
      ORDER BY b.booking_date, b.time_slot`,
    [userId],
  );
  return rows.map((u) => ({
    date: u.d,
    timeSlot: u.time_slot,
    tableLabel: u.label,
    groupName: u.guest_name,
    groupPhone: u.guest_phone,
  }));
}

export interface UpcomingSession {
  date: string;
  timeSlot: string;
  tableLabel: string;
  groupName: string;
  groupPhone: string | null;
}

/**
 * Remove a host. One who has never been booked is deleted outright, with
 * their free times. One with bookings is switched off instead: those bookings
 * keep the host's name and fee, so the row has to stay — but they disappear
 * from the site and from the booking page all the same.
 */
export async function removeHost(
  userId: number,
): Promise<{ outcome: 'deleted' | 'deactivated'; upcoming: UpcomingSession[] }> {
  const outcome = await withTransaction(async (client): Promise<'deleted' | 'deactivated'> => {
    // The account first, as a save does: the two cannot interleave.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
    // Then the host, so no booking can take them while we look.
    const { rows: host } = await client.query('SELECT 1 FROM hosts WHERE user_id = $1 FOR UPDATE', [userId]);
    if (!host[0]) throw new ApiError(404, 'No such host.');
    const { rows } = await client.query<{ booked: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM bookings WHERE host_id = $1) AS booked',
      [userId],
    );
    if (rows[0].booked) {
      await client.query(
        'UPDATE hosts SET is_active = FALSE, updated_at = now() WHERE user_id = $1',
        [userId],
      );
      // Their future free times go too, so nothing new can be booked.
      await client.query(
        'DELETE FROM host_availability WHERE host_id = $1 AND avail_date >= current_date',
        [userId],
      );
      return 'deactivated';
    }
    await client.query('DELETE FROM hosts WHERE user_id = $1', [userId]);
    // An account made only for them and never used goes too (a mistyped email).
    await client.query(
      `DELETE FROM users u WHERE u.id = $1 AND NOT u.is_staff AND ${UNCLAIMED_ACCOUNT}`,
      [userId],
    );
    return 'deleted';
  }).catch((err) => {
    // Crossed with someone approving this host's Wanted Board session.
    if ((err as { code?: string }).code === '40P01') {
      throw new ApiError(409, 'Someone else was changing this host. Please try again.');
    }
    throw err;
  });
  // Paid groups still expect this host: staff have to know, right now.
  return { outcome, upcoming: outcome === 'deactivated' ? await upcomingSessions(userId) : [] };
}

/** A host's upcoming free times for the dashboard, each marked if a group
 *  has booked them during it. */
export async function listHostAvailability(
  hostId: number,
): Promise<(AvailabilityWindow & { booked: boolean })[]> {
  const { rows } = await query<{
    id: number;
    d: string;
    time_slot: string;
    duration_min: number;
    booked: boolean;
  }>(
    `SELECT a.id, to_char(a.avail_date, 'YYYY-MM-DD') AS d, a.time_slot, a.duration_min,
            EXISTS (SELECT 1 FROM bookings b
                     WHERE b.host_id = a.host_id AND b.status NOT IN ('cancelled', 'order_complete')
                       AND booking_window(b.booking_date, b.time_slot, b.duration_min)
                           && booking_window(a.avail_date, a.time_slot, a.duration_min)) AS booked
       FROM host_availability a
      WHERE a.host_id = $1 AND a.avail_date >= current_date - 1
      ORDER BY a.avail_date, a.time_slot`,
    [hostId],
  );
  return rows.map((r) => ({
    id: r.id,
    date: r.d,
    timeSlot: r.time_slot,
    durationMin: r.duration_min,
    booked: r.booked,
  }));
}

/**
 * Staff delete a free time, always. A session already booked inside it stays
 * booked — the host keeps it — the time just stops taking new bookings.
 */
export async function deleteAvailabilityAsStaff(hostId: number, id: number): Promise<void> {
  if (!(await deleteWindow(hostId, id))) throw new ApiError(404, 'Not found.');
}
