import { query } from '../../db/pool';
import { ApiError } from '../../middleware/error';
import { isPeakDate } from '../../utils/pricing';
import { overlaps, slotStartsAt, START_TIMES, toMinutes, CLOSE_MIN } from '../../utils/slots';
import { FREE_FOR_WINDOW, HOST_NOTICE_MS } from './hosts.service';

/**
 * D&D sessions (migrations 068, 069). A group books the D&D table with a
 * Dungeon Master they choose. Each seat has one price for the session, 3 or 4
 * hours alike, by the day; the Dungeon Master's own fee is added once, for the
 * whole group.
 */

export const DND_LENGTHS: readonly number[] = [180, 240];
export const DND_MIN_PLAYERS = 3;
export const DND_MAX_PLAYERS = 6;
/** How far ahead openings are listed. */
const DAYS_AHEAD = 90;

export interface DndSeatPrices {
  /** Sunday to Wednesday, and Thursday to Saturday. Null: not on sale those days. */
  dndOffPeakCents: number | null;
  dndPeakCents: number | null;
}

export async function getDndSeatPrices(): Promise<DndSeatPrices> {
  const { rows } = await query<{ dnd_offpeak_cents: number | null; dnd_peak_cents: number | null }>(
    'SELECT dnd_offpeak_cents, dnd_peak_cents FROM pricing_rates WHERE id',
  );
  return { dndOffPeakCents: rows[0].dnd_offpeak_cents, dndPeakCents: rows[0].dnd_peak_cents };
}

export async function setDndSeatPrices(p: DndSeatPrices): Promise<void> {
  await query(
    `UPDATE pricing_rates SET dnd_offpeak_cents = $1, dnd_peak_cents = $2, updated_at = now() WHERE id`,
    [p.dndOffPeakCents, p.dndPeakCents],
  );
}

const seatOn = (p: DndSeatPrices, date: string): number | null =>
  isPeakDate(date) ? p.dndPeakCents : p.dndOffPeakCents;

/** One seat at a D&D session that evening, or null when not on sale. */
export async function dndSeatCents(date: string): Promise<number | null> {
  return seatOn(await getDndSeatPrices(), date);
}

/** Why this group or length cannot be a D&D session, or null. */
export function dndRefusal(durationMin: number, partySize: number): string | null {
  if (!DND_LENGTHS.includes(durationMin)) return 'A D&D session is 3 or 4 hours.';
  if (partySize < DND_MIN_PLAYERS || partySize > DND_MAX_PLAYERS) {
    return `A D&D session is for ${DND_MIN_PLAYERS} to ${DND_MAX_PLAYERS} players.`;
  }
  return null;
}

/** On the site: a Dungeon Master switched on, with a fee an admin has set. */
const BOOKABLE = 'h.is_active AND h.offers_dnd AND h.dnd_session_cents IS NOT NULL';

/**
 * Checked at checkout: the Dungeon Master the customer chose, still free for
 * the whole session. Returns their fee. The database's bookings_host_no_overlap
 * constraint is what finally stops two groups taking the same one.
 */
export async function dungeonMasterFor(
  masterId: number,
  date: string,
  timeSlot: string,
  durationMin: number,
): Promise<{ hostId: number; feeCents: number }> {
  if (slotStartsAt(date, timeSlot) - Date.now() < HOST_NOTICE_MS) {
    throw new ApiError(400, 'A D&D session needs to be booked at least 24 hours ahead.', { reason: 'notice' });
  }
  const { rows } = await query<{ fee: number }>(
    `SELECT h.dnd_session_cents AS fee FROM hosts h
      WHERE h.user_id = $5 AND ${BOOKABLE} AND ${FREE_FOR_WINDOW}`,
    [date, timeSlot, durationMin, null, masterId],
  );
  if (!rows[0]) {
    throw new ApiError(409, 'This Dungeon Master is no longer free at that time. Please pick another time.', { reason: 'taken' });
  }
  return { hostId: masterId, feeCents: rows[0].fee };
}

/** Who is asking: this browser's checkout token, or the signed-in account. */
export interface Asker {
  retryTokenHash: string | null;
  accountId: number | null;
}

/**
 * The asker's own unfinished checkout, for a D&D session or for the D&D table
 * alone. It does not count against them, as checkout releases it when they try
 * again (releaseOwnHostHolds uses this same rule).
 */
export const OWN_DND_HOLD = (token: string, account: string) =>
  `(b.status = 'pending_payment' AND b.source = 'online'
    AND (COALESCE(b.host_kind = 'dnd', FALSE) OR b.table_id IN (SELECT id FROM tables WHERE is_dnd))
    AND (COALESCE(b.retry_token_hash = ${token}::text, FALSE) OR COALESCE(b.user_id = ${account}::int, FALSE)))`;

/** The D&D table free for this session. */
export async function findDndTable(
  date: string,
  timeSlot: string,
  durationMin: number,
  asker: Asker,
): Promise<number> {
  const { rows } = await query<{ id: number }>(
    `SELECT t.id FROM tables t
      WHERE t.is_dnd AND t.is_active
        AND NOT EXISTS (SELECT 1 FROM bookings b
                         WHERE b.table_id = t.id AND b.status NOT IN ('cancelled', 'order_complete')
                           AND booking_window(b.booking_date, b.time_slot, b.duration_min)
                               && booking_window($1::date, $2, $3)
                           AND NOT ${OWN_DND_HOLD('$4', '$5')})
      ORDER BY t.id LIMIT 1`,
    [date, timeSlot, durationMin, asker.retryTokenHash, asker.accountId],
  );
  if (!rows[0]) throw new ApiError(409, 'The D&D table was just taken for that time. Please pick another time.', { reason: 'taken' });
  return rows[0].id;
}

export interface DndMaster {
  id: number;
  name: string;
  bio: string;
  photoUrl: string | null;
  feeCents: number;
}

export interface DndDay {
  date: string;
  seatCents: number;
  /** Per Dungeon Master: each start, with the lengths that fit there. */
  masters: { id: number; starts: { timeSlot: string; lengths: number[] }[] }[];
}

/**
 * Every session a group could book in the coming weeks: the Dungeon Master free
 * for all of it, the D&D table free for all of it, and a day's notice.
 */
export async function listDndOpenings(
  asker: Asker = { retryTokenHash: null, accountId: null },
  now = Date.now(),
): Promise<{ masters: DndMaster[]; days: DndDay[]; minPlayers: number; maxPlayers: number }> {
  const out = { masters: [] as DndMaster[], days: [] as DndDay[], minPlayers: DND_MIN_PLAYERS, maxPlayers: DND_MAX_PLAYERS };
  const prices = await getDndSeatPrices();
  const { rows: tables } = await query<{ id: number }>('SELECT id FROM tables WHERE is_dnd AND is_active');
  const { rows: masters } = await query<{
    user_id: number;
    display_name: string;
    bio: string;
    photo_url: string | null;
    fee: number;
  }>(
    `SELECT h.user_id, h.display_name, h.bio, h.photo_url, h.dnd_session_cents AS fee
       FROM hosts h WHERE ${BOOKABLE} ORDER BY h.display_name, h.user_id`,
  );
  if (!tables.length || !masters.length) return out;

  // The service night's date is the UTC date.
  const { rows: windows } = await query<{ host_id: number; d: string; time_slot: string; duration_min: number }>(
    `SELECT host_id, to_char(avail_date, 'YYYY-MM-DD') AS d, time_slot, duration_min
       FROM host_availability
      WHERE host_id = ANY($1::int[])
        AND avail_date BETWEEN (now() AT TIME ZONE 'UTC')::date
                           AND (now() AT TIME ZONE 'UTC')::date + $2::int
      ORDER BY avail_date, time_slot`,
    [masters.map((m) => m.user_id), DAYS_AHEAD],
  );
  const dates = [...new Set(windows.map((w) => w.d))];
  if (!dates.length) return out;

  const { rows: busy } = await query<{
    d: string;
    host_id: number | null;
    table_id: number;
    time_slot: string;
    duration_min: number;
  }>(
    `SELECT to_char(b.booking_date, 'YYYY-MM-DD') AS d, b.host_id, b.table_id, b.time_slot, b.duration_min
       FROM bookings b
      WHERE b.booking_date = ANY($1::date[]) AND b.status NOT IN ('cancelled', 'order_complete')
        AND (b.table_id = ANY($2::int[]) OR b.host_id = ANY($3::int[]))
        AND NOT ${OWN_DND_HOLD('$4', '$5')}`,
    [dates, tables.map((t) => t.id), masters.map((m) => m.user_id), asker.retryTokenHash, asker.accountId],
  );

  const bookable = new Set<number>();
  for (const date of dates) {
    const seatCents = seatOn(prices, date);
    if (seatCents === null) continue;
    const taken = busy.filter((b) => b.d === date);
    const clear = (rows: typeof taken, slot: string, len: number) =>
      rows.every((b) => !overlaps(slot, len, b.time_slot, b.duration_min));
    const day: DndDay = { date, seatCents, masters: [] };
    for (const m of masters) {
      const mine = windows.filter((w) => w.d === date && w.host_id === m.user_id);
      if (!mine.length) continue;
      const booked = taken.filter((b) => b.host_id === m.user_id);
      const starts = START_TIMES.filter((s) => slotStartsAt(date, s) - now >= HOST_NOTICE_MS)
        .map((timeSlot) => {
          const from = toMinutes(timeSlot);
          const lengths = DND_LENGTHS.filter(
            (len) =>
              from + len <= CLOSE_MIN &&
              mine.some((w) => toMinutes(w.time_slot) <= from && toMinutes(w.time_slot) + w.duration_min >= from + len) &&
              clear(booked, timeSlot, len) &&
              tables.some((t) => clear(taken.filter((b) => b.table_id === t.id), timeSlot, len)),
          );
          return { timeSlot, lengths };
        })
        .filter((s) => s.lengths.length > 0);
      if (!starts.length) continue;
      bookable.add(m.user_id);
      day.masters.push({ id: m.user_id, starts });
    }
    if (day.masters.length) out.days.push(day);
  }
  out.masters = masters
    .filter((m) => bookable.has(m.user_id))
    .map((m) => ({ id: m.user_id, name: m.display_name, bio: m.bio, photoUrl: m.photo_url, feeCents: m.fee }));
  return out;
}

/** For the home page: the lowest seat price, or null while no Dungeon Master
 *  can be booked. */
export async function dndOnSale(): Promise<{ fromSeatCents: number } | null> {
  const { days } = await listDndOpenings();
  return days.length ? { fromSeatCents: Math.min(...days.map((d) => d.seatCents)) } : null;
}
