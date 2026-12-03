import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../db/pool';
import { ApiError } from '../../middleware/error';

/**
 * The table a Wanted Board session holds. Like an event, it is an ordinary
 * booking row (source 'event', so it stays out of customer and revenue lists),
 * and the overlap rule then protects the table both ways: customers cannot book
 * over the session, and staff cannot put it on a table someone has taken.
 */
const HOLD_EMAIL = 'events@cozyden.local';

/** Points the hold at the post's current table and time; clears it when there is none. */
export async function syncWantedHold(client: Pick<PoolClient, 'query'>, postId: number): Promise<void> {
  await client.query('DELETE FROM bookings WHERE wanted_post_id = $1', [postId]);
  const { rows } = await client.query<{
    table_id: number | null;
    d: string;
    start_time: string | null;
    duration_min: number;
    title: string;
  }>(
    `SELECT p.table_id, to_char(p.session_date, 'YYYY-MM-DD') AS d, p.start_time, p.duration_min,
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
          status, source, duration_min, party_size, wanted_post_id,
          table_fee_cents, items_total_cents, total_cents)
       VALUES ($1,$2,$3,$4,$5,$6,'pending','event',$7,1,$8,0,0,0)`,
      [
        p.table_id,
        p.d,
        p.start_time,
        `Wanted Board: ${p.title}`.slice(0, 120),
        HOLD_EMAIL,
        `WB${postId}-${Date.now().toString(36).toUpperCase()}`,
        p.duration_min,
        postId,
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
    if (e.code === '40P01' || e.code === '40001') {
      throw new ApiError(409, 'Someone else was changing this table. Please try again.');
    }
    throw err;
  }
}

/** Put a post on a table (or take it off with null), inside the caller's transaction. */
export async function assignTable(
  client: Pick<PoolClient, 'query'>,
  postId: number,
  tableId: number | null,
): Promise<void> {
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
  await client.query('UPDATE wanted_posts SET table_id = $2 WHERE id = $1', [postId, tableId]);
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

/** Staff choose (or change, or clear) the table of a session that is on the board. */
export async function setPostTable(postId: number, tableId: number | null): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ status: string }>(
      `SELECT status FROM wanted_posts WHERE id = $1 FOR UPDATE`,
      [postId],
    );
    if (!rows[0]) throw new ApiError(404, 'Post not found.');
    if (!['open', 'completed'].includes(rows[0].status)) {
      throw new ApiError(409, 'Only a session on the board can hold a table.');
    }
    await assignTable(client, postId, tableId);
  });
}
