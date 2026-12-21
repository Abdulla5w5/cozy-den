-- Members cancel or move their own table bookings online (client answers 15A,
-- 16A, 17A, Dec 2026). A cancellation's refund joins the staff refund list as
-- before; a move that costs more is paid through the gateway first.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS rescheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by_customer BOOLEAN NOT NULL DEFAULT FALSE,
  -- Where a moved booking was first: the Terms' refund is judged from the
  -- earlier of this and its new start, so moving cannot improve a refund.
  ADD COLUMN IF NOT EXISTS original_date DATE,
  ADD COLUMN IF NOT EXISTS original_slot TEXT;

-- A move waiting on its extra payment. The new time is held meanwhile by an
-- ordinary bookings row (hold_id), so nobody can take it during the payment.
CREATE TABLE IF NOT EXISTS booking_reschedules (
  id              SERIAL PRIMARY KEY,
  booking_id      INTEGER NOT NULL REFERENCES bookings (id) ON DELETE CASCADE,
  hold_id         INTEGER REFERENCES bookings (id) ON DELETE SET NULL,
  -- The booking as it was when the move was asked for: if staff change it
  -- meanwhile, the payment does not move it over their change.
  from_date       DATE NOT NULL,
  from_slot       TEXT NOT NULL,
  from_table      INTEGER NOT NULL,
  from_duration   INTEGER NOT NULL,
  from_party      INTEGER NOT NULL,
  from_half       SMALLINT,
  new_date        DATE NOT NULL,
  new_slot        TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  -- What the gateway actually took, when it differs from amount_cents.
  taken_cents     INTEGER,
  status          TEXT NOT NULL DEFAULT 'pending_payment'
                  CHECK (status IN ('pending_payment', 'applied', 'failed', 'expired',
                                    'superseded', 'cancelled', 'paid_unapplied')),
  payment_ref     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at      TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  -- Money taken for a move that could not happen: refunded by hand in Tap.
  refunded_at     TIMESTAMPTZ,
  refunded_by     INTEGER REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS booking_reschedules_one_open
  ON booking_reschedules (booking_id) WHERE status = 'pending_payment';
CREATE INDEX IF NOT EXISTS booking_reschedules_payment_ref ON booking_reschedules (payment_ref);
