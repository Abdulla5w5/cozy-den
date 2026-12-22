-- Wanted Board payment phase (client brief items 4-13, 19; answers Dec 2026).
-- Registration is free. Once the minimum have registered, payment opens and
-- each player pays their own seat (the normal table price per person) plus, for
-- the first players up to the minimum, a share of the Game Master's fee. The
-- session is confirmed once the minimum have paid. Everything must be paid by
-- one deadline, 4 hours before the start, or the session is cancelled and every
-- payment refunded (by hand, ticked off by staff).
ALTER TABLE wanted_posts
  -- Posts that already had paid seats when this started finish the old way.
  ADD COLUMN IF NOT EXISTS pay_mode TEXT NOT NULL DEFAULT 'group'
    CHECK (pay_mode IN ('legacy', 'group')),
  ADD COLUMN IF NOT EXISTS gm_requested BOOLEAN NOT NULL DEFAULT FALSE,
  -- The Game Master's fee for the whole session, fixed when the host is assigned.
  ADD COLUMN IF NOT EXISTS host_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (host_fee_cents >= 0),
  ADD COLUMN IF NOT EXISTS payment_opened_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pay_reminder_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;

UPDATE wanted_posts p SET pay_mode = 'legacy'
 WHERE pay_mode = 'group'
   AND (EXISTS (SELECT 1 FROM wanted_post_seats s WHERE s.post_id = p.id AND s.payment_state = 'paid')
        -- Older posts with no start time have no deadline to work to.
        OR p.start_time IS NULL);

-- A player who cancelled a paid seat: the seat is free again and the money is
-- owed back (refunded by hand, then ticked).
ALTER TABLE wanted_post_seats DROP CONSTRAINT IF EXISTS wanted_post_seats_payment_state_check;
ALTER TABLE wanted_post_seats ADD CONSTRAINT wanted_post_seats_payment_state_check
  CHECK (payment_state IN ('pending_payment', 'paid', 'released', 'withdrawn'));
ALTER TABLE wanted_post_seats
  -- The part of amount_cents that is a share of the Game Master's fee.
  ADD COLUMN IF NOT EXISTS gm_share_cents INTEGER NOT NULL DEFAULT 0 CHECK (gm_share_cents >= 0),
  ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;

-- Players waiting for a place once a session is full, first come first served.
CREATE TABLE IF NOT EXISTS wanted_post_waitlist (
  post_id          INTEGER NOT NULL REFERENCES wanted_posts (id) ON DELETE CASCADE,
  member_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  contact_snapshot TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, member_id)
);
