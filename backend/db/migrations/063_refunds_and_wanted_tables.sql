-- Refunds for a table booking staff cancelled, and a table held for a Wanted
-- Board session.
BEGIN;

-- NULL means no decision was recorded (every cancellation before this, and
-- every one that never took money). A number, even 0, is what staff decided:
-- how much goes back to the customer. The rest is the café's, and still counts
-- as revenue. Refunds are made by hand in Tap and ticked off here.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS refund_due_cents INTEGER CHECK (refund_due_cents IS NULL OR refund_due_cents >= 0),
  ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refunded_by INTEGER;

CREATE INDEX IF NOT EXISTS bookings_refund_owed_idx
  ON bookings (staff_cancelled_at)
  WHERE refund_due_cents > 0 AND refunded_at IS NULL;

-- A Wanted Board session holds its table the way an event does: an ordinary
-- booking row (source 'event'), so the overlap rule protects it both ways.
ALTER TABLE wanted_posts
  ADD COLUMN IF NOT EXISTS table_id INTEGER REFERENCES tables (id) ON DELETE SET NULL;
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS wanted_post_id INTEGER REFERENCES wanted_posts (id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS bookings_wanted_hold_unique
  ON bookings (wanted_post_id) WHERE wanted_post_id IS NOT NULL AND status <> 'cancelled';

COMMIT;
