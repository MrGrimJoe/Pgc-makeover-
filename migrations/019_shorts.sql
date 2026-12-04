-- 019_shorts.sql: the Shorts section (a separate scroll of streamed videos, never mixed into the student feed).
--
-- Nothing here is a video file. A row holds the video's id and small metadata (title, channel, length, topic
-- tags) so the ranking has something to work with; the phone streams the video from the provider's own embedded
-- player. Metadata is refreshed or dropped after expires_at (30 days, the longest the provider lets it be kept).
CREATE TABLE IF NOT EXISTS shorts (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 6 AND 20),
  source TEXT NOT NULL DEFAULT 'youtube',
  title TEXT NOT NULL,
  channel_title TEXT NOT NULL,
  duration_s INTEGER NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  published_at TEXT,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unplayable', 'hidden')),
  likes_count INTEGER NOT NULL DEFAULT 0,
  views_count INTEGER NOT NULL DEFAULT 0,
  skips_count INTEGER NOT NULL DEFAULT 0,
  reports_count INTEGER NOT NULL DEFAULT 0,
  unplayable_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shorts_pool ON shorts(status, fetched_at);

-- One row per person and short: what they did with it. Doubles as the "already seen" list.
CREATE TABLE IF NOT EXISTS short_signals (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  short_id TEXT NOT NULL REFERENCES shorts(id) ON DELETE CASCADE,
  seen_at TEXT NOT NULL,
  watch_ms INTEGER NOT NULL DEFAULT 0,
  liked INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  reported INTEGER NOT NULL DEFAULT 0,
  unplayable INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, short_id)
);
CREATE INDEX IF NOT EXISTS idx_short_signals_user ON short_signals(user_id, seen_at);

-- What each person is into, on the Shorts topic list only (see shared/shorts.ts). Weights decay like feed signals.
CREATE TABLE IF NOT EXISTS short_interests (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, topic)
);

-- Which topic the ingest job asked the provider about, and when, so the hourly job rotates and stays inside the quota.
CREATE TABLE IF NOT EXISTS shorts_ingest_log (
  topic TEXT PRIMARY KEY,
  last_run_at TEXT NOT NULL,
  last_added INTEGER NOT NULL DEFAULT 0
);
