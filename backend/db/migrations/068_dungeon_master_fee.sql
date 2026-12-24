-- Each Dungeon Master's own fee for one D&D session, for the whole group, on
-- top of the seats (client, Nov 2026). Set by an admin. NULL: not set yet, so
-- they cannot be booked for D&D.
ALTER TABLE hosts
  ADD COLUMN IF NOT EXISTS dnd_session_cents INTEGER
    CHECK (dnd_session_cents IS NULL OR dnd_session_cents BETWEEN 0 AND 100000);
