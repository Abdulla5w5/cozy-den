-- A Game Master on a Wanted Board session (client brief items 5, 6, 20-22).
-- Staff attach one when they approve the post, or a Game Master posts a session
-- they host themselves. The host's time is held on the session's table hold (an
-- ordinary bookings row), so bookings_host_no_overlap keeps them in one place.
ALTER TABLE wanted_posts
  ADD COLUMN IF NOT EXISTS host_id INTEGER REFERENCES hosts (user_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS hosted_by_poster BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS wanted_posts_host_idx ON wanted_posts (host_id) WHERE host_id IS NOT NULL;
