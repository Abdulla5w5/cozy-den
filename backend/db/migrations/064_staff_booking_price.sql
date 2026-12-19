-- A booking staff enter now carries the café's normal price, worked out when it
-- is saved; staff may change it. These record the last time staff did so, so
-- the one-off December backfill never overwrites a price set by hand.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS price_edited_at timestamptz;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS price_edited_by integer REFERENCES users(id) ON DELETE SET NULL;
