import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../db/pool';
import { ApiError } from '../../middleware/error';
import { afterOpened, openPaymentIfReady, refreshHostFee } from './wanted.payments';

/**
 * The table a Wanted Board session holds. Like an event, it is an ordinary
 * booking row (source 'event', so it stays out of customer and revenue lists),
 * and the overlap rule then protects the table both ways: customers cannot book
 * over the session, and staff cannot put it on a table someone has taken.
 */
const HOLD_EMAIL = 'events@cozyden.local';

/**
 * Blood on the Clocktower is never run without a Game Master (client brief item
 * 20). Judged on the library game only: hosts are linked to library games, and a
 * new post naming it by hand is refused, so it is picked from the list.
 */
export const HOST_REQUIRED = (gameTitle: string) => `COALESCE(${gameTitle} ILIKE '%clocktower%', FALSE)`;
export const isHostRequiredName = (name: string) => /clocktower/i.test(name);

/** Points the hold at the post's current table and time; clears it when there is none. */
export async function syncWantedHold(client: Pick<PoolClient, 'query'>, postId: number): Promise<void> {
  await client.query('DELETE FROM bookings WHERE wanted_post_id = $1', [postId]);
  const { rows } = await client.query<{
    table_id: number | null;
    host_id: number | null;
    host_fee_cents: number;
    d: string;
    start_time: string | null;
    duration_min: number;
    title: string;
  }>(
    `SELECT p.table_id, p.host_id, p.host_fee_cents, to_char(p.session_date, 'YYYY-MM-DD') AS d, p.start_time, p.duration_min,
            COALESCE(g.title, p.game_name) AS title
       FROM wanted_posts p LEFT JOIN games g ON g.id = p.game_id WHERE p.id = $1`,
    [postId],
  );
  const p = rows[0];
  // Posts from before start times cannot hold a table.
  if (!p || p.table_id === null || p.start_time === null) return;
  await client.query('SAVEPOINT wanted_hold');
  try {
    await client.query(
      `INSERT INTO bookings
         (table_id, booking_date, time_slot, guest_name, guest_email, verification_code,
          status, source, duration_min, party_size, wanted_post_id, host_id, host_fee_cents,
          table_fee_cents, items_total_cents, total_cents)
       VALUES ($1,$2,$3,$4,$5,$6,'pending','event',$7,1,$8,$9,$10,0,0,0)`,
      [
        p.table_id,
        p.d,
        p.start_time,
        `Wanted Board: ${p.title}`.slice(0, 120),
        HOLD_EMAIL,
        `WB${postId}-${Date.now().toString(36).toUpperCase()}`,
        p.duration_min,
        postId,
        // The Game Master's time is held with the table, with their fee for pay.
        p.host_id,
        p.host_id ? p.host_fee_cents : 0,
      ],
    );
    await client.query('RELEASE SAVEPOINT wanted_hold');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT wanted_hold');
    const e = err as { code?: string; constraint?: string };
    if (e.code === '23P01' && e.constraint === 'bookings_no_overlap') {
      throw new ApiError(
        409,
        'That table is not free for this session. Pick another table, or another time.',
      );
    }
    if (e.code === '23P01' && e.constraint === 'bookings_host_no_overlap') {
      throw new ApiError(
        409,
        'That Game Master is already booked at this time. Pick another one, or another time.',
      );
    }
    if (e.code === '40P01' || e.code === '40001') {
      throw new ApiError(409, 'Someone else was changing this table. Please try again.');
    }
    throw err;
  }
}

/**
 * Put a post on a table (or take it off with null), and choose its Game Master,
 * inside the caller's transaction. `hostId` undefined keeps the current one. A
 * Game Master's time is held with the table, so a host needs a table; a game that
 * must have a host (Blood on the Clocktower) needs both before it is on the board.
 */
export async function assignTable(
  client: Pick<PoolClient, 'query'>,
  postId: number,
  tableId: number | null,
  hostId?: number | null,
): Promise<void> {
  const { rows: pr } = await client.query<{
    host_id: number | null;
    hosted_by_poster: boolean;
    game_id: number | null;
    host_required: boolean;
    gm_requested: boolean;
    payment_open: boolean;
  }>(
    `SELECT p.host_id, p.hosted_by_poster, p.game_id, p.gm_requested,
            p.payment_opened_at IS NOT NULL AS payment_open,
            ${HOST_REQUIRED('g.title')} AS host_required
       FROM wanted_posts p LEFT JOIN games g ON g.id = p.game_id WHERE p.id = $1`,
    [postId],
  );
  const post = pr[0];
  if (!post) throw new ApiError(404, 'Post not found.');
  const host = hostId === undefined ? post.host_id : hostId;
  // Players are already paying a share of this Game Master's fee: another host
  // can take over at the same fee, but the session cannot lose its host.
  if (post.payment_open && post.host_id !== null && host === null) {
    throw new ApiError(409, 'Payment has opened, so the session must keep a Game Master. Choose another one instead.');
  }
  if (post.payment_open && tableId === null) {
    throw new ApiError(409, 'Payment has opened, so the session needs a table. Pick another one instead.');
  }
  // (One whose host was removed since can be given another.)
  if (post.hosted_by_poster && post.host_id !== null && host !== post.host_id) {
    throw new ApiError(409, 'This session is hosted by the Game Master who posted it.');
  }
  if (host !== null && host !== post.host_id) {
    const { rows: h } = await client.query<{ is_active: boolean; can: boolean }>(
      `SELECT h.is_active,
              EXISTS (SELECT 1 FROM host_games hg WHERE hg.host_id = h.user_id AND hg.game_id = $2) AS can
         FROM hosts h WHERE h.user_id = $1 FOR SHARE OF h`,
      [host, post.game_id],
    );
    if (!h[0] || !h[0].is_active) throw new ApiError(404, 'That Game Master is not available.');
    if (!h[0].can) throw new ApiError(409, 'That Game Master is not set up to host this game.');
  }
  if (host === null && post.host_required) {
    throw new ApiError(409, 'Blood on the Clocktower needs a Game Master. Choose one, with a table.');
  }
  if (host === null && post.gm_requested) {
    throw new ApiError(409, 'This post asked for a Game Master. Choose one, with a table, or reject the post.');
  }
  if (host !== null && tableId === null) {
    throw new ApiError(409, "Choose a table too: the Game Master's time is held with the session's table.");
  }
  if (tableId !== null) {
    const { rows } = await client.query<{ capacity: number; max_players: number; is_active: boolean; start: string | null }>(
      `SELECT t.capacity, p.max_players, t.is_active, p.start_time AS start
         FROM tables t, wanted_posts p WHERE t.id = $1 AND p.id = $2`,
      [tableId, postId],
    );
    const r = rows[0];
    if (!r || !r.is_active) throw new ApiError(404, 'That table is not available.');
    if (r.start === null) throw new ApiError(409, 'This older post has no start time, so it cannot hold a table.');
    if (r.capacity < r.max_players) {
      throw new ApiError(409, `That table seats ${r.capacity}, and this session may have ${r.max_players} players.`);
    }
  }
  await client.query('UPDATE wanted_posts SET table_id = $2, host_id = $3 WHERE id = $1', [postId, tableId, host]);
  await refreshHostFee(client, postId);
  await syncWantedHold(client, postId);
}

export interface PostTable {
  id: number;
  label: string;
  capacity: number;
  /** Seats the session's maximum. */
  fits: boolean;
  /** Free for the session's whole time (its own hold does not count against it). */
  free: boolean;
  current: boolean;
}

/** Tables, with whether each fits the session and is free for it. */
export async function listTablesForPost(postId: number): Promise<PostTable[]> {
  const { rows: post } = await query<{ table_id: number | null; start_time: string | null }>(
    'SELECT table_id, start_time FROM wanted_posts WHERE id = $1',
    [postId],
  );
  if (!post[0]) throw new ApiError(404, 'Post not found.');
  if (post[0].start_time === null) return [];
  const { rows } = await query<{ id: number; label: string; capacity: number; fits: boolean; free: boolean }>(
    `SELECT t.id, t.label, t.capacity, t.capacity >= p.max_players AS fits,
            NOT EXISTS (
              SELECT 1 FROM bookings b
               WHERE b.table_id = t.id AND b.status NOT IN ('cancelled', 'order_complete')
                 AND b.wanted_post_id IS DISTINCT FROM p.id
                 AND booking_window(b.booking_date, b.time_slot, b.duration_min)
                     && booking_window(p.session_date, p.start_time, p.duration_min)
            ) AS free
       FROM tables t, wanted_posts p
      WHERE p.id = $1 AND t.is_active
      ORDER BY t.capacity, t.label`,
    [postId],
  );
  return rows.map((r) => ({ ...r, current: r.id === post[0].table_id }));
}

/** Staff choose (or change, or clear) the table, and the Game Master, of a session on the board. */
export async function setPostTable(postId: number, tableId: number | null, hostId?: number | null): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ status: string }>(
      `SELECT status FROM wanted_posts WHERE id = $1 FOR UPDATE`,
      [postId],
    );
    if (!rows[0]) throw new ApiError(404, 'Post not found.');
    if (!['open', 'completed'].includes(rows[0].status)) {
      throw new ApiError(409, 'Only a session on the board can hold a table.');
    }
    await assignTable(client, postId, tableId, hostId);
    // A table chosen later can be what payment was waiting for.
    return openPaymentIfReady(client, postId);
  }).then((opened) => afterOpened(postId, opened));
}

export interface PostHost {
  id: number;
  name: string;
  /** Set up to host this game. */
  canHost: boolean;
  /** Not booked elsewhere for the session's time (its own hold does not count). */
  free: boolean;
  /** The session sits inside one of the host's own free times. */
  inWindow: boolean;
  current: boolean;
}

/** Game Masters who can host this session's game, for staff to choose from. */
export async function listHostsForPost(postId: number): Promise<{ hosts: PostHost[]; hostRequired: boolean; hostedByPoster: boolean }> {
  const { rows: pr } = await query<{
    host_id: number | null;
    hosted_by_poster: boolean;
    game_id: number | null;
    start_time: string | null;
    host_required: boolean;
    gm_requested: boolean;
  }>(
    `SELECT p.host_id, p.hosted_by_poster, p.game_id, p.start_time, p.gm_requested,
            ${HOST_REQUIRED('g.title')} AS host_required
       FROM wanted_posts p LEFT JOIN games g ON g.id = p.game_id WHERE p.id = $1`,
    [postId],
  );
  const post = pr[0];
  if (!post) throw new ApiError(404, 'Post not found.');
  if (post.start_time === null) return { hosts: [], hostRequired: post.host_required || post.gm_requested, hostedByPoster: post.hosted_by_poster && post.host_id !== null };
  const { rows } = await query<{ id: number; name: string; can_host: boolean; free: boolean; in_window: boolean }>(
    `SELECT h.user_id AS id, h.display_name AS name,
            EXISTS (SELECT 1 FROM host_games hg WHERE hg.host_id = h.user_id AND hg.game_id = p.game_id) AS can_host,
            NOT EXISTS (
              SELECT 1 FROM bookings b
               WHERE b.host_id = h.user_id AND b.status NOT IN ('cancelled', 'order_complete')
                 AND b.wanted_post_id IS DISTINCT FROM p.id
                 AND booking_window(b.booking_date, b.time_slot, b.duration_min)
                     && booking_window(p.session_date, p.start_time, p.duration_min)
            ) AS free,
            EXISTS (
              SELECT 1 FROM host_availability a
               WHERE a.host_id = h.user_id
                 AND booking_window(a.avail_date, a.time_slot, a.duration_min)
                     @> booking_window(p.session_date, p.start_time, p.duration_min)
            ) AS in_window
       FROM hosts h, wanted_posts p
      WHERE p.id = $1
        AND (h.user_id = p.host_id
             OR (h.is_active AND EXISTS (SELECT 1 FROM host_games hg
                                          WHERE hg.host_id = h.user_id AND hg.game_id = p.game_id)))
      ORDER BY h.display_name`,
    [postId],
  );
  return {
    hosts: rows.map((r) => ({
      id: r.id,
      name: r.name,
      canHost: r.can_host,
      free: r.free,
      inWindow: r.in_window,
      current: r.id === post.host_id,
    })),
    hostRequired: post.host_required || post.gm_requested,
    hostedByPoster: post.hosted_by_poster && post.host_id !== null,
  };
}
