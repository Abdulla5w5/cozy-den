import { pool, query, withTransaction } from '../../db/pool';
import { getOverrideMap, getRates, listingPerSeatOn, type Rates } from '../../utils/pricing';
import { paymentProvider } from '../../payment';
import { emailSeatPass, newCheckinToken } from '../checkin/checkin.service';
import { ApiError } from '../../middleware/error';
import { isRealDate } from '../../utils/dates';
import { isValidDuration, isValidStart, slotStartsAt } from '../../utils/slots';
import { announceDecision, announceLatePayment, announceMovedToBuyer, announceSeatCancelled } from './wanted.notices';
import { assignTable, HOST_REQUIRED, isHostRequiredName } from './wanted.tables';
import { notifyStaff } from '../../notifications/notify';
import {
  afterOpened,
  afterPromoted,
  confirmIfReady,
  gmShare,
  openPaymentIfReady,
  PAID_SEATS,
  payCutoff,
  payDeadline,
  SHARE_SEATS,
  promoteWaitlist,
  quoteHostFee,
  REGISTERED,
} from './wanted.payments';

/**
 * The Wanted Board.
 *
 * Two rules carry the whole feature, so they are enforced here rather than in
 * the UI:
 *
 *  1. ACKNOWLEDGMENT. A poster is promising to know the game and teach it. The
 *     API refuses a post without it and the table has a CHECK constraint, so a
 *     browser that skips the checkbox gains nothing.
 *
 *  2. VISIBILITY. The public board exposes COUNTS of members and the poster's
 *     chosen username (on posts made since usernames existed) — no names and
 *     no contact details. Only staff see identities. The two are separate
 *     functions returning separate shapes so that a public response cannot
 *     accidentally carry identity: the public query never selects those
 *     columns at all.
 *
 * A table is held only when staff choose one (on approval, or later): the hold is
 * an ordinary bookings row, so nothing else can book that table at that time.
 */

/** A session must be posted at least this long before it starts. */
export const POST_NOTICE_MS = 24 * 60 * 60 * 1000;

// Seats close when the session starts, and the post leaves the board when it
// ends. Posts from before start times only have a date to go by. The table
// must be aliased p.
const WINDOW = 'booking_window(p.session_date, p.start_time, p.duration_min)';
export const STARTED = `(CASE WHEN p.start_time IS NULL THEN COALESCE(p.session_date < current_date, FALSE)
  ELSE (lower(${WINDOW}) AT TIME ZONE 'Asia/Kuwait') <= now() END)`;
export const ENDED = `(CASE WHEN p.start_time IS NULL THEN COALESCE(p.session_date < current_date, FALSE)
  ELSE (upper(${WINDOW}) AT TIME ZONE 'Asia/Kuwait') <= now() END)`;

export type SessionType = 'males_only' | 'females_only' | 'open';
export type PostStatus = 'pending' | 'open' | 'completed' | 'rejected' | 'cancelled';

export interface PublicPost {
  /** Session length in minutes, and what reserving it costs. */
  durationMin?: number;
  /** What one seat on this listing costs. A member pays this per seat taken. */
  perPlayerCents?: number;
  /** Seats sold or held, and seats still going. */
  seatsTaken?: number;
  seatsLeft?: number;
  id: number;
  gameId: number | null;
  gameTitle: string;
  minPlayers: number;
  maxPlayers: number;
  sessionType: SessionType;
  /** The exact day the session is for (YYYY-MM-DD). Null on posts made before
   *  listings carried a date. */
  sessionDate: string | null;
  /** HH:MM; null on posts made before listings carried a time. */
  startTime: string | null;
  /** Taking no more players: the session has begun. */
  started: boolean;
  /** Over; off the board. */
  ended: boolean;
  imageUrl: string | null;
  /** The poster's chosen username, on posts that show it. */
  postedBy: string | null;
  /** The Game Master hosting the session, by the name they go by at the café. */
  hostName: string | null;
  /** The Game Master posted it and hosts it themselves. */
  hostIsPoster: boolean;
  /** A game that is never run without a Game Master (Blood on the Clocktower). */
  hostRequired: boolean;
  /** 'group': the payment phase (pay once the minimum register). 'legacy': seats sold one by one. */
  payMode: 'group' | 'legacy';
  /** The poster asked for a Game Master. */
  gmRequested: boolean;
  /** Registered players (the poster included, unless they host it), and paid ones. */
  registered: number;
  paidPlayers: number;
  waitlist: number;
  paymentOpen: boolean;
  confirmed: boolean;
  /** When everything must be paid by (4 hours before the start), ISO. */
  payDeadline: string | null;
  /** The Game Master's fee for the session, and one player's share of it (first players up to the minimum). */
  hostFeeCents: number;
  gmShareCents: number;
  /** The share the next payer would be charged now (paid and paying seats count). */
  nextShareCents: number;
  preferredDays: number[];
  status: PostStatus;
  interestCount: number;
  createdAt: string;
}

export interface CreatePostInput {
  /** 2 to 6 hours, the same lengths as a table booking. */
  durationMin?: number;
  gameId?: number | null;
  gameName?: string | null;
  minPlayers: number;
  maxPlayers: number;
  sessionType: SessionType;
  /** YYYY-MM-DD. A listing is a one-off, so it names the actual date. */
  sessionDate: string;
  /** HH:MM, one of the café's start times. */
  startTime: string;
  acknowledgmentConfirmed: boolean;
  /** A Game Master posting a session they will host themselves. */
  asHost?: boolean;
  /** The poster asks for a Game Master to host it (a paid add-on). */
  gmRequested?: boolean;
}

// Public projection. Deliberately selects no identity beyond the username.
const PUBLIC_SELECT = `
  SELECT p.id, p.game_id, COALESCE(g.title, p.game_name) AS game_title,
         p.duration_min,
         COALESCE((SELECT sum(s.seats) FROM wanted_post_seats s
                    WHERE s.post_id = p.id AND s.payment_state NOT IN ('released', 'withdrawn')), 0) AS seats_taken,
         p.min_players, p.max_players, p.session_type,
         p.preferred_days, p.session_date, p.status, p.created_at,
         p.start_time, ${STARTED} AS started, g.image_url,
         p.posted_by, ${ENDED} AS ended,
         gm.display_name AS host_name, p.hosted_by_poster,
         ${HOST_REQUIRED('g.title')} AS host_required,
         p.pay_mode, p.gm_requested, p.host_fee_cents, p.payment_opened_at IS NOT NULL AS payment_open,
         p.confirmed_at IS NOT NULL AS confirmed,
         ${REGISTERED('p')}::int AS registered, ${PAID_SEATS('p')}::int AS paid_players,
         (SELECT count(*)::int FROM wanted_post_waitlist w WHERE w.post_id = p.id) AS waitlist,
         ${SHARE_SEATS('p')}::int AS filled,
         (SELECT count(*) FROM wanted_post_interests i WHERE i.post_id = p.id) AS interest_count
    FROM wanted_posts p
    LEFT JOIN games g ON g.id = p.game_id
    LEFT JOIN hosts gm ON gm.user_id = p.host_id`;

interface PublicRow {
  id: number;
  duration_min: number;
  seats_taken: string;
  game_id: number | null;
  game_title: string;
  min_players: number;
  max_players: number;
  session_type: SessionType;
  preferred_days: number[];
  session_date: string | Date | null;
  start_time: string | null;
  started: boolean;
  ended: boolean;
  image_url: string | null;
  posted_by: string | null;
  host_name: string | null;
  hosted_by_poster: boolean;
  host_required: boolean;
  pay_mode: 'group' | 'legacy';
  gm_requested: boolean;
  host_fee_cents: number;
  payment_open: boolean;
  confirmed: boolean;
  registered: number;
  paid_players: number;
  waitlist: number;
  filled: number;
  status: PostStatus;
  created_at: Date;
  interest_count: string;
}

/**
 * node-postgres hands back a Date for DATE columns, built at LOCAL midnight.
 * Formatting it through toISOString() would shift it a day in any timezone west
 * of UTC, so the calendar parts are read directly.
 */
function toDateString(v: string | Date | null): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
}

function toPublic(r: PublicRow, rates: Rates, overrides: Map<string, number>): PublicPost {
  // Priced exactly as a table booking of the same length on the listing's
  // date (holiday overrides included), not the day it is viewed on. Seats are
  // bought individually, so this is what ONE player pays.
  const perSeatCents = listingPerSeatOn(
    toDateString(r.session_date),
    r.preferred_days,
    rates,
    overrides,
    r.duration_min || 120,
  );
  const taken = Number(r.seats_taken);
  return {
    id: r.id,
    durationMin: r.duration_min,
    perPlayerCents: perSeatCents,
    seatsTaken: taken,
    seatsLeft: Math.max(0, r.max_players - taken),
    gameId: r.game_id,
    gameTitle: r.game_title,
    minPlayers: r.min_players,
    maxPlayers: r.max_players,
    sessionType: r.session_type,
    sessionDate: toDateString(r.session_date),
    startTime: r.start_time,
    started: r.started,
    ended: r.ended,
    imageUrl: r.image_url,
    postedBy: r.posted_by,
    hostName: r.host_name,
    // A Game Master who posted it and has since left the café no longer hosts it.
    hostIsPoster: r.hosted_by_poster && r.host_name !== null,
    hostRequired: r.host_required,
    payMode: r.pay_mode,
    gmRequested: r.gm_requested,
    registered: r.registered,
    paidPlayers: r.paid_players,
    waitlist: r.waitlist,
    paymentOpen: r.payment_open,
    confirmed: r.confirmed,
    payDeadline:
      r.start_time && toDateString(r.session_date)
        ? new Date(payCutoff(toDateString(r.session_date)!, r.start_time)).toISOString()
        : null,
    hostFeeCents: r.host_fee_cents,
    gmShareCents: gmShare(r.host_fee_cents, r.min_players),
    nextShareCents: r.filled < r.min_players ? gmShare(r.host_fee_cents, r.min_players) : 0,
    preferredDays: r.preferred_days,
    status: r.status,
    interestCount: Number(r.interest_count),
    createdAt: r.created_at.toISOString(),
  };
}

/** Create a post. Held as 'pending' until staff approve it. */
export async function createPost(memberId: number, input: CreatePostInput): Promise<PublicPost> {
  // Rule 1. Never trust the client's checkbox.
  if (input.acknowledgmentConfirmed !== true) {
    throw new ApiError(
      400,
      'You must confirm that you know this game and will lead the session before posting.',
    );
  }
  if (input.maxPlayers < input.minPlayers) {
    throw new ApiError(400, 'Maximum players cannot be lower than minimum players.');
  }
  // One exact date, and never one that has already passed.
  const sessionDate = input.sessionDate;
  if (!isRealDate(sessionDate ?? '')) {
    throw new ApiError(400, 'Pick the date you want to play on.');
  }
  const day = new Date(`${sessionDate}T00:00:00Z`);
  const durationMin = input.durationMin ?? 120;
  if (!isValidStart(input.startTime)) throw new ApiError(400, 'Pick a start time.');
  // Also keeps late starts out: too short for the 2-hour minimum.
  if (durationMin < 120 || !isValidDuration(input.startTime, durationMin)) {
    throw new ApiError(400, 'That session would run past closing time. Start earlier or make it shorter.');
  }
  if (slotStartsAt(sessionDate, input.startTime) - Date.now() > 365 * 24 * 60 * 60 * 1000) {
    throw new ApiError(400, 'Pick a date within the next year.');
  }
  if (slotStartsAt(sessionDate, input.startTime) - Date.now() < POST_NOTICE_MS) {
    throw new ApiError(400, 'A session must be posted at least 24 hours before it starts.');
  }
  if (!input.gameId && !input.gameName?.trim()) {
    throw new ApiError(400, 'Pick a game from the library or type its name.');
  }
  // A Game Master is linked to the library game, so this one must come from the list.
  if (!input.gameId && isHostRequiredName(input.gameName ?? '')) {
    throw new ApiError(400, 'Pick Blood on the Clocktower from the game list, so a Game Master can be added.');
  }
  if (input.gameId) {
    const { rows } = await query('SELECT id FROM games WHERE id = $1', [input.gameId]);
    if (!rows[0]) throw new ApiError(404, 'That game is not in the library.');
  }
  // A Game Master hosting it themselves: only a game they are set up to host.
  // They lead it, so they are not one of the players and pay nothing.
  if (input.asHost === true) {
    if (!input.gameId) throw new ApiError(400, 'Pick the game from the library to host it.');
    const { rows } = await query<{ can: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM host_games hg WHERE hg.host_id = h.user_id AND hg.game_id = $2) AS can
         FROM hosts h WHERE h.user_id = $1 AND h.is_active`,
      [memberId, input.gameId],
    );
    if (!rows[0]) throw new ApiError(403, 'Only a Game Master can host a session.');
    if (!rows[0].can) throw new ApiError(400, 'You are not set up to host this game. Ask the café to add it.');
  }
  // A Game Master on request: only for a library game some host can run.
  let gmRequested = input.gmRequested === true && input.asHost !== true;
  if (input.gameId && !input.asHost) {
    const { rows: g } = await query<{ needs: boolean }>(
      `SELECT ${HOST_REQUIRED('title')} AS needs FROM games WHERE id = $1`,
      [input.gameId],
    );
    // Blood on the Clocktower always has one.
    if (g[0]?.needs) gmRequested = true;
  }
  if (gmRequested) {
    if (!input.gameId) throw new ApiError(400, 'Pick the game from the library to ask for a Game Master.');
    const q = await quoteHostFee(input.gameId, input.durationMin ?? 120);
    if (!q.available) throw new ApiError(409, 'No Game Master is available for this game yet.');
  }

  const { rows: poster } = await query<{ username: string | null }>(
    'SELECT username FROM users WHERE id = $1',
    [memberId],
  );
  if (!poster[0]?.username) throw new ApiError(400, 'Choose a username before posting.');

  const { rows } = await query<{ id: number }>(
    `INSERT INTO wanted_posts
       (member_id, game_id, game_name, min_players, max_players,
        session_type, preferred_days, session_date,
        acknowledgment_confirmed, duration_min, start_time, posted_by, host_id, hosted_by_poster,
        gm_requested)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,$10,$11,$12,$13,$14)
     RETURNING id`,
    [
      memberId,
      input.gameId ?? null,
      input.gameId ? null : input.gameName!.trim(),
      input.minPlayers,
      input.maxPlayers,
      input.sessionType,
      // Derived, never sent by the client, so the weekday used for pricing
      // always matches the date the listing is for.
      [day.getUTCDay()],
      sessionDate,
      durationMin,
      input.startTime,
      poster[0].username,
      input.asHost === true ? memberId : null,
      input.asHost === true,
      gmRequested,
    ],
  );
  const post = await getPublicPost(rows[0].id);
  if (!post) throw new ApiError(500, 'Post vanished after creation.');
  // Every staff bell: a post is waiting for approval, flagged when it needs a
  // Game Master (client answer 11B).
  void notifyStaff({
    kind: 'staff_wanted_pending',
    data: {
      game: post.gameTitle,
      user: post.postedBy,
      when: `${post.sessionDate ?? ''} ${post.startTime ?? ''}`.trim(),
      needsHost: (post.hostRequired || post.gmRequested) && !post.hostName,
      hostedBy: post.hostName,
    },
    link: '/staff/dashboard',
    dedupeKey: `staff_wanted_pending:${post.id}`,
  });
  return post;
}

export async function getPublicPost(id: number): Promise<PublicPost | null> {
  const { rows } = await query<PublicRow>(`${PUBLIC_SELECT} WHERE p.id = $1`, [id]);
  return rows[0] ? toPublic(rows[0], await getRates(), await getOverrideMap()) : null;
}

/**
 * The public board: approved posts only, identity-free, and only sessions that
 * have not finished yet.
 *
 * A listing names one session, so once that ends it is not something anyone
 * can join — leaving it up made the board grow without limit and buried the
 * live listings under dead ones. Posts from before listings carried a date have
 * no date to judge, so they stay until staff clear them.
 */
export async function listPublicPosts(): Promise<PublicPost[]> {
  const { rows } = await query<PublicRow>(
    `${PUBLIC_SELECT}
      WHERE p.status IN ('open', 'completed')
        AND NOT ${ENDED}
      ORDER BY CASE p.status WHEN 'open' THEN 0 ELSE 1 END,
               p.session_date NULLS LAST,
               CASE WHEN p.start_time::time < TIME '14:00' THEN 1 ELSE 0 END, p.start_time NULLS LAST,
               p.created_at DESC
      LIMIT 200`,
  );
  const rates = await getRates();
  const overrides = await getOverrideMap();
  return rows.map((r) => toPublic(r, rates, overrides));
}

/** A member's own posts, including ones still awaiting approval. */
export async function listMyPosts(memberId: number): Promise<PublicPost[]> {
  const { rows } = await query<PublicRow>(
    `${PUBLIC_SELECT} WHERE p.member_id = $1 ORDER BY p.created_at DESC`,
    [memberId],
  );
  const rates = await getRates();
  const overrides = await getOverrideMap();
  return rows.map((r) => toPublic(r, rates, overrides));
}

/** The posts a member has paid a seat on, and those whose waiting list they are on. */
export async function myPaymentState(memberId: number): Promise<{ paidIn: number[]; waitlistIn: number[] }> {
  const { rows: paid } = await query<{ post_id: number }>(
    `SELECT DISTINCT post_id FROM wanted_post_seats WHERE member_id = $1 AND payment_state = 'paid'`,
    [memberId],
  );
  const { rows: wait } = await query<{ post_id: number }>(
    'SELECT post_id FROM wanted_post_waitlist WHERE member_id = $1',
    [memberId],
  );
  return { paidIn: paid.map((r) => r.post_id), waitlistIn: wait.map((r) => r.post_id) };
}

/** Post ids this member has already registered interest in (to drive the UI). */
export async function myInterestPostIds(memberId: number): Promise<number[]> {
  const { rows } = await query<{ post_id: number }>(
    'SELECT post_id FROM wanted_post_interests WHERE member_id = $1',
    [memberId],
  );
  return rows.map((r) => r.post_id);
}

/**
 * Register interest. Locks the post row so two members registering at the same
 * moment cannot both slip past the capacity check; the post auto-completes on
 * reaching max_players and accepts nothing further.
 */
export async function registerInterest(
  postId: number,
  member: { id: number; name: string; email: string },
): Promise<{ interestCount: number; status: PostStatus }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: postRows } = await client.query<{
      id: number;
      member_id: number;
      status: PostStatus;
      max_players: number;
      expired: boolean;
      pay_mode: string;
      host_id: number | null;
      registered: number;
    }>(
      `SELECT p.id, p.member_id, p.status, p.max_players, ${STARTED} AS expired,
              p.pay_mode, p.host_id, 0 AS registered
         FROM wanted_posts p WHERE p.id = $1 FOR UPDATE`,
      [postId],
    );
    const post = postRows[0];
    if (!post) throw new ApiError(404, 'Post not found.');
    // The board hides these, but a link in an old chat still resolves here.
    if (post.expired) throw new ApiError(409, 'This session has already started or passed.');
    if (post.status === 'pending') throw new ApiError(409, 'This post is awaiting staff approval.');
    if (post.status !== 'open') throw new ApiError(409, 'This post is no longer accepting players.');
    if (post.member_id === member.id) {
      throw new ApiError(409, 'You posted this — you are already counted.');
    }
    if (post.host_id === member.id) throw new ApiError(409, 'You are hosting this session.');
    // Counted after the lock: two registrations for the last place both see each other.
    const { rows: regCount } = await client.query<{ n: number }>(
      `SELECT ${REGISTERED('p')}::int AS n FROM wanted_posts p WHERE p.id = $1`,
      [postId],
    );
    post.registered = regCount[0].n;
    // Registrations stop at the maximum; the waiting list takes over.
    if (post.pay_mode === 'group' && post.registered >= post.max_players) {
      throw new ApiError(409, 'This session is full. Join the waiting list instead.');
    }

    try {
      await client.query(
        `INSERT INTO wanted_post_interests (post_id, member_id, contact_snapshot)
         VALUES ($1, $2, $3)`,
        [postId, member.id, `${member.name} <${member.email}>`],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new ApiError(409, 'You have already registered interest in this post.');
      }
      throw err;
    }

    const { rows: countRows } = await client.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM wanted_post_interests WHERE post_id = $1',
      [postId],
    );
    const count = Number(countRows[0].n);

    // Interest no longer closes a listing: only paid seats do (confirmListing).
    // Otherwise a handful of accounts could shut out paying players.
    await client.query('DELETE FROM wanted_post_waitlist WHERE post_id = $1 AND member_id = $2', [postId, member.id]);
    // The minimum is in: payment opens for everyone registered.
    const opened = await openPaymentIfReady(client, postId);
    await client.query('COMMIT');
    afterOpened(postId, opened);
    return { interestCount: count, status: post.status };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Take back a free registration. Refused while the member has a seat paid or being paid. */
export async function withdrawInterest(postId: number, memberId: number): Promise<void> {
  // Free before paying. A paid seat is cancelled separately, by its own rules.
  const promoted = await withTransaction(async (client) => {
    await client.query('SELECT 1 FROM wanted_posts WHERE id = $1 FOR UPDATE', [postId]);
    const { rows: paid } = await client.query(
      `SELECT 1 FROM wanted_post_seats
        WHERE post_id = $1 AND member_id = $2 AND payment_state IN ('paid', 'pending_payment')`,
      [postId, memberId],
    );
    if (paid[0]) throw new ApiError(409, 'You have paid (or are paying) for a seat. Cancel the seat instead.');
    const { rowCount } = await client.query(
      'DELETE FROM wanted_post_interests WHERE post_id = $1 AND member_id = $2',
      [postId, memberId],
    );
    if (!rowCount) throw new ApiError(404, 'You are not registered on this post.');
    return promoteWaitlist(client, postId);
  });
  afterPromoted(postId, promoted);
}

// ---------- Staff-only views ----------

export interface StaffPost extends PublicPost {

  posterName: string;
  posterEmail: string;
  interested: { name: string; contact: string; registeredAt: string }[];
  /** Who actually bought seats, and how many. Staff need this to run the
   *  session; the public board never sees it. */
  seatBuyers: {
    id: number;
    name: string;
    contact: string;
    seats: number;
    amountCents: number;
    paid: boolean;
    refunded: boolean;
    /** The player cancelled their paid seat: the money is owed back. */
    withdrawn: boolean;
  }[];
  /** What staff told the players when they cancelled. */
  cancelNote: string | null;
  /** The table the session holds, if staff have chosen one. */
  tableId: number | null;
  tableLabel: string | null;
  /** The Game Master, whose time is held with the table. */
  hostId: number | null;
}

/** Full detail including identities — staff routes only. */
export async function listPostsForStaff(status?: PostStatus): Promise<StaffPost[]> {
  const { rows } = await query<PublicRow & {
      poster_name: string;
      poster_email: string;
      cancel_note: string | null;
      table_id: number | null;
      table_label: string | null;
      host_id: number | null;
    }
  >(
    `SELECT p.id, p.game_id, COALESCE(g.title, p.game_name) AS game_title,
            p.duration_min,
            COALESCE((SELECT sum(s.seats) FROM wanted_post_seats s
                       WHERE s.post_id = p.id AND s.payment_state NOT IN ('released', 'withdrawn')), 0) AS seats_taken,
            p.min_players, p.max_players, p.session_type,
            p.preferred_days, p.session_date, p.status, p.created_at,
            p.start_time, ${STARTED} AS started, ${ENDED} AS ended, g.image_url,
            p.posted_by,
            (SELECT count(*) FROM wanted_post_interests i WHERE i.post_id = p.id)
              AS interest_count,
            u.name AS poster_name, u.email AS poster_email, p.cancel_note,
            p.table_id, tb.label AS table_label,
            p.host_id, gm.display_name AS host_name, p.hosted_by_poster,
            ${HOST_REQUIRED('g.title')} AS host_required,
            p.pay_mode, p.gm_requested, p.host_fee_cents, p.payment_opened_at IS NOT NULL AS payment_open,
            p.confirmed_at IS NOT NULL AS confirmed,
            ${REGISTERED('p')}::int AS registered, ${PAID_SEATS('p')}::int AS paid_players,
            (SELECT count(*)::int FROM wanted_post_waitlist w WHERE w.post_id = p.id) AS waitlist,
            ${SHARE_SEATS('p')}::int AS filled
       FROM wanted_posts p
       LEFT JOIN games g ON g.id = p.game_id
       LEFT JOIN tables tb ON tb.id = p.table_id
       LEFT JOIN hosts gm ON gm.user_id = p.host_id
       JOIN users u ON u.id = p.member_id
      WHERE ($1::text IS NULL OR p.status = $1)
      ORDER BY CASE p.status WHEN 'pending' THEN 0 WHEN 'open' THEN 1 ELSE 2 END,
               p.created_at DESC`,
    [status ?? null],
  );
  if (rows.length === 0) return [];

  const { rows: interests } = await query<{
    post_id: number;
    name: string;
    contact_snapshot: string;
    created_at: Date;
  }>(
    `SELECT i.post_id, u.name, i.contact_snapshot, i.created_at
       FROM wanted_post_interests i
       JOIN users u ON u.id = i.member_id
      WHERE i.post_id = ANY($1::int[])
      ORDER BY i.created_at`,
    [rows.map((r) => r.id)],
  );
  const byPost = new Map<number, StaffPost['interested']>();
  for (const i of interests) {
    const list = byPost.get(i.post_id) ?? [];
    list.push({
      name: i.name,
      contact: i.contact_snapshot,
      registeredAt: i.created_at.toISOString(),
    });
    byPost.set(i.post_id, list);
  }

  const { rows: seatRows } = await query<{
    post_id: number;
    name: string;
    email: string;
    id: number;
    seats: number;
    amount_cents: number;
    refunded: boolean;
    payment_state: string;
  }>(
    `SELECT s.id, s.post_id, u.name, u.email, s.seats, s.amount_cents, s.payment_state,
            s.refunded_at IS NOT NULL AS refunded
       FROM wanted_post_seats s
       JOIN users u ON u.id = s.member_id
      WHERE s.post_id = ANY($1::int[]) AND s.payment_state <> 'released'
      ORDER BY s.created_at`,
    [rows.map((r) => r.id)],
  );
  const seatsByPost = new Map<number, StaffPost['seatBuyers']>();
  for (const b of seatRows) {
    const list = seatsByPost.get(b.post_id) ?? [];
    list.push({
      id: b.id,
      name: b.name,
      contact: b.email,
      seats: b.seats,
      amountCents: b.amount_cents,
      refunded: b.refunded,
      paid: b.payment_state === 'paid',
      withdrawn: b.payment_state === 'withdrawn',
    });
    seatsByPost.set(b.post_id, list);
  }

  const rates = await getRates();
  const overrides = await getOverrideMap();
  return rows.map((r) => ({
    ...toPublic(r, rates, overrides),
    posterName: r.poster_name,
    posterEmail: r.poster_email,
    interested: byPost.get(r.id) ?? [],
    seatBuyers: seatsByPost.get(r.id) ?? [],
    cancelNote: r.cancel_note,
    tableId: r.table_id,
    tableLabel: r.table_label,
    hostId: r.host_id,
  }));
}

/**
 * Staff approval gate: 'pending' -> 'open' (published) or 'rejected' (hidden).
 * Approving can also put the session on a table, in the same step: if that
 * table is not free the post stays as it was.
 */
export async function moderatePost(
  id: number,
  decision: 'approve' | 'reject',
  tableId: number | null = null,
  hostId?: number | null,
): Promise<PublicPost> {
  const next: PostStatus = decision === 'approve' ? 'open' : 'rejected';
  // A session that has already begun cannot be published, only rejected.
  const result = await withTransaction(async (client) => {
    const done = await client.query(
      `UPDATE wanted_posts p SET status = $2
        WHERE p.id = $1 AND p.status = 'pending' AND ($2 = 'rejected' OR NOT ${STARTED})`,
      [id, next],
    );
    // Its table and Game Master, checked with it: a session that must have a
    // host, or whose poster hosts it, cannot go up without them.
    let opened: Awaited<ReturnType<typeof openPaymentIfReady>> | null = null;
    if (done.rowCount && decision === 'approve') {
      await assignTable(client, id, tableId, hostId);
      // Enough players may have registered already (the poster alone, for a minimum of 1).
      opened = await openPaymentIfReady(client, id);
    }
    return done.rowCount ? { n: done.rowCount, opened } : null;
  });
  const rowCount = result?.n ?? 0;
  afterOpened(id, result?.opened);
  if (!rowCount) {
    const { rows } = await query<{ status: PostStatus }>(
      'SELECT status FROM wanted_posts WHERE id = $1',
      [id],
    );
    throw new ApiError(
      409,
      rows[0]?.status === 'pending'
        ? 'This session has already started or passed, so it can only be rejected.'
        : 'That post is not awaiting approval.',
    );
  }
  void announceDecision(id, decision);
  const post = await getPublicPost(id);
  if (!post) throw new ApiError(404, 'Post not found.');
  return post;
}

/**
 * Permanently remove one post. Its interest rows and seat rows are removed by
 * the database's ON DELETE CASCADE foreign keys, keeping the operation atomic
 * even if a post has many of either.
 *
 * A listing somebody has PAID for is refused, because deleting it would destroy
 * the only record that the money was taken while doing nothing about the money
 * itself. Staff refund first, and the listing can go once no paid seat remains.
 */
export async function deletePost(id: number): Promise<void> {
  // One transaction with the post locked, so a seat cannot be bought between
  // the check and the delete. Seats being paid for right now count too.
  await withTransaction(async (client) => {
    const { rows: post } = await client.query('SELECT id FROM wanted_posts WHERE id = $1 FOR UPDATE', [
      id,
    ]);
    if (!post[0]) throw new ApiError(404, 'Post not found.');
    const { rows } = await client.query<{ paid: string; paying: string }>(
      `SELECT COALESCE(sum(seats) FILTER (WHERE payment_state IN ('paid', 'withdrawn') AND refunded_at IS NULL
                AND (amount_cents > 0 OR (SELECT status FROM wanted_posts WHERE id = $1) <> 'cancelled')), 0)::text AS paid,
              -- A released hold's payment page can still be paid for a while.
              COALESCE(sum(seats) FILTER (WHERE payment_state = 'pending_payment'
                OR (payment_state = 'released' AND payment_ref LIKE 'chg\\_%'
                    AND created_at > now() - interval '1 hour')), 0)::text AS paying
         FROM wanted_post_seats WHERE post_id = $1`,
      [id],
    );
    if (Number(rows[0].paid) > 0) {
      throw new ApiError(
        409,
        'Players have paid for seats on this listing. Refund them first — deleting it ' +
          'would remove the record of their payment.',
      );
    }
    if (Number(rows[0].paying) > 0) {
      throw new ApiError(
        409,
        'Someone is paying for a seat on this listing right now. Try again in a few minutes.',
      );
    }
    await client.query('DELETE FROM wanted_posts WHERE id = $1', [id]);
  });
}

// ---------- Reserving a listing ----------
/**
 * Seats, not tables.
 *
 * A listing holds max_players seats and they are sold one at a time: a member
 * buys the seats they are actually taking, the listing counts down, and it
 * completes when the last seat goes. A held seat already counts as gone, so two
 * people cannot buy the last one twice.
 *
 * Price comes from the post — its length and its date — never from the request,
 * so a tampered client cannot buy a six-hour seat at the two-hour price. The
 * only thing the client chooses is HOW MANY seats, and that is checked against
 * what is left.
 */
export async function perSeatCentsFor(postId: number): Promise<{
  durationMin: number;
  perSeatCents: number;
  seatsLeft: number;
  maxPlayers: number;
}> {
  const { rows } = await query<{
    duration_min: number;
    preferred_days: number[];
    session_date: string | Date | null;
    max_players: number;
    taken: string;
  }>(
    `SELECT p.duration_min, p.preferred_days, p.session_date, p.max_players,
            COALESCE((SELECT sum(s.seats) FROM wanted_post_seats s
                       WHERE s.post_id = p.id AND s.payment_state NOT IN ('released', 'withdrawn')), 0) AS taken
       FROM wanted_posts p WHERE p.id = $1`,
    [postId],
  );
  if (!rows[0]) throw new ApiError(404, 'Post not found.');
  return {
    durationMin: rows[0].duration_min,
    // Priced by the listing's own day rather than whenever it happens to be
    // reserved, so the price the board quotes and the price charged agree.
    perSeatCents: listingPerSeatOn(
      toDateString(rows[0].session_date),
      rows[0].preferred_days,
      await getRates(),
      await getOverrideMap(),
      rows[0].duration_min,
    ),
    seatsLeft: Math.max(0, rows[0].max_players - Number(rows[0].taken)),
    maxPlayers: rows[0].max_players,
  };
}

export interface SeatHold {
  /** The seat row's id. Everything downstream — the charge metadata, the sweep,
   *  the release — refers to the HOLD, not to the post. */
  holdId: number;
  amountCents: number;
  seats: number;
  /** The part of amountCents that is a share of the Game Master's fee. */
  gmShareCents?: number;
}

/**
 * Take `seats` seats on this listing for this member.
 *
 * The post row is locked for the duration so the count of seats already sold
 * cannot move under us: two members buying the last seat at the same moment
 * are serialised, and the second one is told it has gone.
 */
/**
 * Clear this member's OWN abandoned holds on this listing before counting what
 * is left. A member whose payment page died is otherwise blocked by their own
 * held seats — on a listing with one seat going, by exactly the seat they were
 * trying to buy. The charge is re-asked of the gateway first, so a payment that
 * did go through is settled rather than thrown away.
 */
async function clearOwnAbandonedHolds(postId: number, memberId: number): Promise<void> {
  // These are always the signed-in member's own holds (matched on member_id,
  // never on anything typed), so an open charge is released at once: paid
  // ones are confirmed and declined ones released by finalize first. If the
  // member pays the old page after all, confirmListing reinstates the seats
  // rather than losing the money.
  const { rows } = await query<{ id: number; payment_ref: string | null; stale: boolean }>(
    `SELECT id, payment_ref, created_at < now() - interval '5 minutes' AS stale
       FROM wanted_post_seats
      WHERE post_id = $1 AND member_id = $2 AND payment_state = 'pending_payment'`,
    [postId, memberId],
  );
  for (const row of rows) {
    if (row.payment_ref?.startsWith('chg_')) {
      if (!paymentProvider.retrieveCharge) continue;
      try {
        const outcome = await finalizeListingCharge(row.payment_ref);
        if (outcome === 'pending') await releaseListing(row.id);
      } catch (err) {
        console.error('[wanted] could not re-check an earlier charge', err);
      }
      continue;
    }
    await releaseListing(row.id);
  }
}

export async function holdSeats(
  postId: number,
  memberId: number,
  seats: number,
  /** What the customer was looking at; a moved session is not sold unseen. */
  expected?: {
    sessionDate: string | null;
    startTime: string | null;
    durationMin: number;
    perPlayerCents: number;
    /** The Game Master share the card showed. */
    shareCents?: number;
  },
): Promise<SeatHold> {
  await clearOwnAbandonedHolds(postId, memberId);
  // Read the rates BEFORE taking a client. getRates() goes to the pool for a
  // client of its own, and asking for one while already holding one deadlocks
  // the pool the moment there are as many concurrent buyers as there are
  // clients: every transaction sits on a client waiting for a client.
  const rates = await getRates();
  const overrides = await getOverrideMap();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: postRows } = await client.query<{
      status: PostStatus;
      duration_min: number;
      preferred_days: number[];
      session_date: string | Date | null;
      max_players: number;
      expired: boolean;
      start_time: string | null;
      change_no: number;
      host_id: number | null;
      pay_mode: string;
      member_id: number;
      hosted_by_poster: boolean;
      min_players: number;
      host_fee_cents: number;
      payment_open: boolean;
      confirmed: boolean;
      registered: number;
    }>(
      `SELECT p.status, p.duration_min, p.preferred_days, p.session_date, p.max_players,
              p.start_time, p.change_no, p.host_id, p.pay_mode, p.member_id, p.hosted_by_poster,
              p.min_players, p.host_fee_cents, p.payment_opened_at IS NOT NULL AS payment_open,
              p.confirmed_at IS NOT NULL AS confirmed, 0 AS registered,
              ${STARTED} AS expired
         FROM wanted_posts p WHERE p.id = $1 FOR UPDATE`,
      [postId],
    );
    const post = postRows[0];
    if (!post) throw new ApiError(404, 'Post not found.');
    if (post.expired) throw new ApiError(409, 'This session has already started or passed.');
    if (post.status !== 'open') throw new ApiError(409, 'This listing is not taking players.');
    // The Game Master leads the session: they are not one of its players.
    if (post.host_id !== null && post.host_id === memberId) {
      throw new ApiError(409, 'You are hosting this session, so you do not need a seat.');
    }

    // The payment phase: one seat each, for registered players, once payment is open.
    let gmShareCents = 0;
    if (post.pay_mode === 'group') {
      seats = 1;
      // Counted after the lock, so the previous holder's changes are seen.
      const { rows: regCount } = await client.query<{ n: number }>(
        `SELECT ${REGISTERED('p')}::int AS n FROM wanted_posts p WHERE p.id = $1`,
        [postId],
      );
      post.registered = regCount[0].n;
      if (!post.payment_open) throw new ApiError(409, 'Payment opens once the minimum players have registered.');
      const { rows: mine } = await client.query(
        `SELECT 1 FROM wanted_post_seats
          WHERE post_id = $1 AND member_id = $2 AND payment_state IN ('paid', 'pending_payment')`,
        [postId, memberId],
      );
      if (mine[0]) throw new ApiError(409, 'You already have a seat on this session.');
      const { rows: reg } = await client.query(
        'SELECT 1 FROM wanted_post_interests WHERE post_id = $1 AND member_id = $2',
        [postId, memberId],
      );
      const registered = !!reg[0] || (post.member_id === memberId && !post.hosted_by_poster);
      if (!post.confirmed) {
        if (!post.start_time || Date.now() >= payCutoff(toDateString(post.session_date)!, post.start_time)) {
          throw new ApiError(409, 'The time to pay for this session has passed.');
        }
        if (!registered) throw new ApiError(409, 'Register for this session first.');
      } else if (!registered) {
        // Confirmed with places left: anyone can join and pay straight away.
        if (post.registered >= post.max_players) {
          throw new ApiError(409, 'This session is full. Join the waiting list instead.');
        }
        const { rows: u } = await client.query<{ name: string; email: string }>(
          'SELECT name, email FROM users WHERE id = $1',
          [memberId],
        );
        await client.query(
          `INSERT INTO wanted_post_interests (post_id, member_id, contact_snapshot)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [postId, memberId, `${u[0]?.name ?? ''} <${u[0]?.email ?? ''}>`],
        );
        await client.query('DELETE FROM wanted_post_waitlist WHERE post_id = $1 AND member_id = $2', [postId, memberId]);
      }
      // The first players up to the minimum carry the Game Master's fee between them.
      const { rows: filled } = await client.query<{ n: number; paid: number }>(
        `SELECT ${SHARE_SEATS('p')}::int AS n,
                (SELECT count(*) FROM wanted_post_seats s WHERE s.post_id = p.id
                    AND s.payment_state = 'paid' AND s.gm_share_cents > 0)::int AS paid
           FROM wanted_posts p WHERE p.id = $1`,
        [postId],
      );
      if (filled[0].n < post.min_players) {
        gmShareCents = gmShare(post.host_fee_cents, post.min_players);
      } else if (post.host_fee_cents > 0 && filled[0].paid < post.min_players) {
        // The last shares are on payments still in progress. Pricing this seat
        // without a share now would leave the fee short if one of those is
        // abandoned, so wait for them to finish (or lapse).
        throw new ApiError(409, 'Another player is paying for their seat right now. Try again in a few minutes.');
      }
      // The price the card showed must still be the price.
      if (expected?.shareCents !== undefined && expected.shareCents !== gmShareCents) {
        throw new ApiError(409, 'The price for your seat has just changed. Check it and try again.');
      }
    }

    const { rows: takenRows } = await client.query<{ taken: string }>(
      `SELECT COALESCE(sum(seats), 0)::text AS taken
         FROM wanted_post_seats WHERE post_id = $1 AND payment_state NOT IN ('released', 'withdrawn')`,
      [postId],
    );
    const left = post.max_players - Number(takenRows[0].taken);
    if (left <= 0) throw new ApiError(409, 'This listing is full.');
    if (seats > left) {
      throw new ApiError(409, `Only ${left} seat${left === 1 ? '' : 's'} left on this listing.`);
    }

    const perSeat = listingPerSeatOn(
      toDateString(post.session_date),
      post.preferred_days,
      rates,
      overrides,
      post.duration_min,
    );
    if (
      expected &&
      (expected.sessionDate !== toDateString(post.session_date) ||
        expected.startTime !== post.start_time ||
        expected.durationMin !== post.duration_min ||
        expected.perPlayerCents !== perSeat)
    ) {
      throw new ApiError(409, 'This session has just changed. Check the new details and try again.');
    }
    const amountCents = perSeat * seats + gmShareCents;

    const { rows: held } = await client.query<{ id: number }>(
      `INSERT INTO wanted_post_seats
         (post_id, member_id, seats, amount_cents, payment_state, checkin_token,
          held_change_no, held_date, held_start, held_duration, gm_share_cents)
       VALUES ($1, $2, $3, $4, 'pending_payment', $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        postId,
        memberId,
        seats,
        amountCents,
        newCheckinToken(),
        post.change_no,
        toDateString(post.session_date),
        post.start_time,
        post.duration_min,
        gmShareCents,
      ],
    );
    await client.query('COMMIT');
    return { holdId: held[0].id, amountCents, seats, gmShareCents };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Payment failed or was abandoned — the seats go back on the board. */
export async function releaseListing(holdId: number): Promise<void> {
  // Marked, not deleted: a slow payment landing afterwards still finds it.
  await query(
    `UPDATE wanted_post_seats SET payment_state = 'released'
      WHERE id = $1 AND payment_state = 'pending_payment'`,
    [holdId],
  );
}

/**
 * The money arrived; the seats are sold. A listing whose last seat has just
 * gone is completed in the same transaction, so the board never shows a full
 * listing as still open.
 *
 * Money landing on a session staff have cancelled meanwhile is recorded the
 * same way, so it shows among the payments to refund, but gives no pass.
 */
export async function confirmListing(
  holdId: number,
  paymentRef: string,
): Promise<'confirmed' | 'cancelled'> {
  // A hold released a moment before a slow payment landed is reinstated: the
  // money is real, so the seats are the customer's even if that oversells the
  // listing, and staff are told.
  const { rows } = await query<{ post_id: number; was: string }>(
    `UPDATE wanted_post_seats s SET payment_state = 'paid', payment_ref = $2
       FROM (SELECT id, payment_state AS was FROM wanted_post_seats WHERE id = $1) old
      WHERE s.id = old.id AND s.payment_state IN ('pending_payment', 'released')
      RETURNING s.post_id, old.was`,
    [holdId, paymentRef],
  );
  const { rows: post } = await query<{ status: PostStatus; moved: boolean; amount_cents: number }>(
    `SELECT p.status, s.amount_cents,
            COALESCE(p.change_no > s.held_change_no, FALSE) AS moved
       FROM wanted_post_seats s JOIN wanted_posts p ON p.id = s.post_id
      WHERE s.id = $1`,
    [holdId],
  );
  const outcome = post[0]?.status === 'cancelled' ? 'cancelled' : 'confirmed';
  if (!rows[0]) return outcome;
  if (outcome === 'cancelled') {
    if (post[0].amount_cents > 0) {
      console.error(`[wanted] PAID charge ${paymentRef} landed on a cancelled session (hold ${holdId}).`);
    }
    void announceLatePayment(holdId);
    return outcome;
  }
  // The payment phase prices a seat when it is held (the Game Master share goes
  // to the first players). A payment landing on a hold that had already lapsed
  // is refunded instead of reinstated: the player may have paid again since
  // (two seats) and the share may have gone to someone else (collected twice).
  if (rows[0].was === 'released') {
    const { rows: mode } = await query<{ pay_mode: string }>(
      'SELECT pay_mode FROM wanted_posts WHERE id = $1',
      [rows[0].post_id],
    );
    if (mode[0]?.pay_mode === 'group') {
      await query(
        `UPDATE wanted_post_seats SET payment_state = 'withdrawn', withdrawn_at = now() WHERE id = $1`,
        [holdId],
      );
      console.error(`[wanted] payment ${paymentRef} landed on lapsed hold ${holdId}: refund in full`);
      void announceSeatCancelled(holdId, 'late');
      return outcome;
    }
  }
  emailSeatPass('wanted', holdId);
  // It moved while they were paying.
  if (post[0]?.moved) void announceMovedToBuyer(holdId);
  if (rows[0].was === 'released') {
    console.error(
      `[wanted] PAID charge ${paymentRef} landed on released hold ${holdId}; ` +
        'reinstated it — check the listing is not oversold.',
    );
  }
  // The minimum have paid: the session is confirmed.
  await confirmIfReady(rows[0].post_id);
  // The post locked first: staff may be changing its maximum at this moment.
  await withTransaction(async (client) => {
    await client.query('SELECT 1 FROM wanted_posts WHERE id = $1 FOR UPDATE', [rows[0].post_id]);
    await client.query(
      `UPDATE wanted_posts p
          SET status = 'completed'
        WHERE p.id = $1 AND p.status = 'open'
          AND (SELECT COALESCE(sum(s.seats), 0) FROM wanted_post_seats s
                WHERE s.post_id = p.id AND s.payment_state = 'paid') >= p.max_players`,
      [rows[0].post_id],
    );
  });
  return outcome;
}

/**
 * Record the gateway charge against the held seats, at the moment the charge is
 * opened. Without it the sweep would have nothing to ask Tap about and could
 * only release by age, taking seats away from someone who had paid.
 */
export async function attachListingCharge(holdId: number, chargeId: string): Promise<void> {
  await query(
    `UPDATE wanted_post_seats SET payment_ref = $2
      WHERE id = $1 AND payment_state = 'pending_payment'`,
    [holdId, chargeId],
  );
}

/**
 * Settle a seat charge from the gateway's own answer. Shared by the return, the
 * webhook and the sweep; the charge is always re-retrieved, never believed.
 */
export async function finalizeListingCharge(
  chargeId: string,
): Promise<'paid' | 'failed' | 'pending' | 'review'> {
  if (!paymentProvider.retrieveCharge) return 'failed';
  const charge = await paymentProvider.retrieveCharge(chargeId);
  const holdId = Number(charge.metadata?.holdId ?? 0);
  if (!holdId) return 'failed';
  if (charge.paid) {
    // The charge must be the one recorded for this hold, for its amount.
    const { rows } = await query<{ amount_cents: number; payment_ref: string | null }>(
      'SELECT amount_cents, payment_ref FROM wanted_post_seats WHERE id = $1',
      [holdId],
    );
    const hold = rows[0];
    const wrongCharge = hold?.payment_ref?.startsWith('chg_') && hold.payment_ref !== chargeId;
    const wrongAmount =
      hold && (charge.amountMillis === undefined || charge.amountMillis !== hold.amount_cents * 10);
    if (!hold || wrongCharge || wrongAmount) {
      console.error(
        `[wanted] paid charge ${chargeId} does not match hold ${holdId} ` +
          `(amount ${charge.amountMillis ?? 'unknown'}) — needs staff review`,
      );
      // Not 'pending': the sweep would then release the paid-for seats.
      return 'review';
    }
    // 'review' tells the customer not to pay again and that we will be in touch.
    return (await confirmListing(holdId, chargeId)) === 'cancelled' ? 'review' : 'paid';
  }
  // Only a declined charge frees the seats. An unfinished one leaves them held
  // until the age check decides it was abandoned.
  if (charge.failed) {
    await releaseListing(holdId);
    return 'failed';
  }
  return 'pending';
}

/** Seat holds old enough to be worth re-checking, oldest first. */
export async function listStaleListingHolds(
  staleAfterMin: number,
  expiryMin: number,
  limit: number,
): Promise<{ id: number; paymentRef: string | null; expirable: boolean }[]> {
  const { rows } = await query<{ id: number; payment_ref: string | null; expirable: boolean }>(
    `SELECT id, payment_ref,
            created_at < now() - ($2 || ' minutes')::interval AS expirable
       FROM wanted_post_seats
      WHERE payment_state = 'pending_payment'
        AND created_at < now() - ($1 || ' minutes')::interval
      ORDER BY created_at
      LIMIT ${limit}`,
    [String(staleAfterMin), String(expiryMin)],
  );
  return rows.map((r) => ({ id: r.id, paymentRef: r.payment_ref, expirable: r.expirable }));
}
