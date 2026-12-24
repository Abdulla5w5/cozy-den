-- D&D sessions booked online (client, Nov-Dec 2026): a group of 3 to 6 books
-- the D&D table with a Dungeon Master they choose, for 3 or 4 hours.

-- Which table D&D is played at.
ALTER TABLE tables ADD COLUMN IF NOT EXISTS is_dnd BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE tables SET is_dnd = TRUE WHERE label ILIKE '%(D&D)%' AND is_active;

-- One seat for the session, 3 or 4 hours alike: Sunday to Wednesday, and
-- Thursday to Saturday. Null takes D&D off sale on those days. The Dungeon
-- Master's own fee (hosts.dnd_session_cents) is added once on top.
ALTER TABLE pricing_rates
  ADD COLUMN IF NOT EXISTS dnd_offpeak_cents INTEGER DEFAULT 490
    CHECK (dnd_offpeak_cents IS NULL OR dnd_offpeak_cents BETWEEN 0 AND 100000),
  ADD COLUMN IF NOT EXISTS dnd_peak_cents INTEGER DEFAULT 590
    CHECK (dnd_peak_cents IS NULL OR dnd_peak_cents BETWEEN 0 AND 100000);

ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_host_kind_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_host_kind_check
  CHECK (host_kind IN ('normal', 'clocktower', 'dnd'));
